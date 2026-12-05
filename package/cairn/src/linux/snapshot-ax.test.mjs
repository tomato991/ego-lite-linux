// Vendored from citrolabs/ego-lite PR #291 (MIT). See NOTICE.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LinuxSnapshot } from "../../dist/src/linux/snapshot-ax.js";
import { estimateTokens } from "../../dist/src/snapshot-tokens.js";
const nodes = [
  {
    nodeId: "root",
    backendDOMNodeId: 1,
    role: { value: "RootWebArea" },
    childIds: ["button", "text"],
  },
  {
    nodeId: "button",
    backendDOMNodeId: 2,
    role: { value: "button" },
    name: { value: "Continue" },
  },
  {
    nodeId: "text",
    backendDOMNodeId: 3,
    role: { value: "StaticText" },
    name: { value: "offscreen" },
  },
];
function fixture() {
  let id;
  return new LinuxSnapshot(async (method, params) => {
    if (method === "Accessibility.getFullAXTree") return { nodes };
    if (method === "Page.getFrameTree")
      return { frameTree: { frame: { id: "main" } } };
    if (method === "DOM.resolveNode") {
      id = params.backendNodeId;
      return { object: { objectId: String(id) } };
    }
    if (method === "Runtime.callFunctionOn")
      return { result: { value: { visible: id !== 3, loc: "css:#continue" } } };
    return {};
  });
}
test("snapshot emits parseable refs and zero means unlimited", async () => {
  const result = await fixture().snapshot({ maxResultLength: 0 });
  assert.match(result.content, /button "Continue" \[ref=2\]/);
  assert.equal(result.refs.length, 3);
  assert.equal(result.refs[1].frameId, undefined);
  assert.equal(result.refs[1].frameProvenance, "page");
});
test("viewport, interactive and subtree filters affect output", async () => {
  assert.doesNotMatch(
    (await fixture().snapshot({ scope: "only_within_viewport" })).content,
    /offscreen/,
  );
  assert.equal(
    (await fixture().snapshot({ interactiveOnly: true })).refs.length,
    1,
  );
  assert.equal(
    (await fixture().snapshot({ scope: "subtree", root: 2 })).refs[0]
      .backendNodeId,
    2,
  );
  await assert.rejects(fixture().snapshot({ scope: "subtree", root: 99 }), {
    error_code: "EGO_SNAPSHOT_FAILED",
  });
});
test("truncation does not emit refs absent from content", async () => {
  const result = await fixture().snapshot({ maxResultLength: 25 });
  assert.ok(result.content.length <= 25);
  for (const ref of result.refs)
    assert.ok(result.content.includes(`[ref=${ref.backendNodeId}]`));
});
test("snapshot failures reject with a stable code", async () => {
  await assert.rejects(
    new LinuxSnapshot(async () => {
      throw new Error("CDP broke");
    }).snapshot(),
    { error_code: "EGO_SNAPSHOT_FAILED" },
  );
});

test("refs carry structured fingerprints with interactive attributes only", async () => {
  const tree = [
    {
      nodeId: "root",
      backendDOMNodeId: 1,
      role: { value: "RootWebArea" },
      name: { value: "Demo" },
      childIds: ["save", "email", "text"],
    },
    {
      nodeId: "save",
      backendDOMNodeId: 2,
      role: { value: "button" },
      name: { value: "Save" },
    },
    {
      nodeId: "email",
      backendDOMNodeId: 3,
      role: { value: "textbox" },
      name: { value: "Email" },
    },
    {
      nodeId: "text",
      backendDOMNodeId: 4,
      role: { value: "StaticText" },
      name: { value: "Label" },
    },
  ];
  const attrCalls = [];
  const make = () =>
    new LinuxSnapshot(async (method, params) => {
      if (method === "Accessibility.getFullAXTree") return { nodes: tree };
      if (method === "DOM.pushNodesByBackendIdsToFrontend")
        return { nodeIds: params.backendNodeIds };
      if (method === "DOM.getAttributes") {
        attrCalls.push(params.nodeId);
        if (params.nodeId === 3) throw new Error("detached");
        return {
          attributes: [
            "id",
            "save",
            "data-testid",
            "t-save",
            "name",
            "save",
            "class",
            "primary",
          ],
        };
      }
      return {};
    });

  const pruned = await make().snapshot({ mode: "interactive" });
  const byId = new Map(pruned.refs.map((ref) => [ref.backendNodeId, ref]));
  assert.deepEqual(
    { ...byId.get(2).fingerprint, landmarkPath: undefined },
    {
      role: "button",
      normalizedName: "save",
      landmarkPath: undefined,
      id: "save",
      testid: "t-save",
      attrName: "save",
      index: 0,
      uniqueAtCapture: true,
      name: "Save",
    },
  );
  // A failed attribute read leaves the fingerprint in place without attrs.
  assert.equal(byId.get(3).fingerprint.id, undefined);
  assert.equal(byId.get(1).fingerprint.role, "RootWebArea");
  // Attributes are read only for interactive refs.
  assert.deepEqual(new Set(attrCalls), new Set([2, 3]));
  assert.doesNotMatch(pruned.content, /fingerprint/);

  attrCalls.length = 0;
  const legacy = await make().snapshot({});
  assert.equal(
    legacy.refs.find((ref) => ref.backendNodeId === 2).fingerprint.id,
    "save",
  );
  assert.equal(
    legacy.refs.find((ref) => ref.backendNodeId === 4).fingerprint.role,
    "StaticText",
  );
  assert.deepEqual(new Set(attrCalls), new Set([2, 3]));
});

test("nodes without a backend id inherit an invisible ancestor", async () => {
  const tree = [
    {
      nodeId: "a",
      backendDOMNodeId: 1,
      role: { value: "generic" },
      childIds: ["b"],
    },
    {
      nodeId: "b",
      role: { value: "generic" },
      childIds: ["c"],
    },
    { nodeId: "c", role: { value: "StaticText" }, name: { value: "Hidden" } },
  ];
  const snapshot = new LinuxSnapshot(async (method, params) => {
    if (method === "Accessibility.getFullAXTree") return { nodes: tree };
    if (method === "DOM.resolveNode")
      return { object: { objectId: String(params.backendNodeId) } };
    if (method === "Runtime.callFunctionOn")
      return { result: { value: { visible: false } } };
    return {};
  });
  const result = await snapshot.snapshot({ scope: "only_within_viewport" });
  assert.equal(result.content, "");
  assert.equal(result.refs.length, 0);
});

test("geometry probes are batched with bounded concurrency and keep order", async () => {
  const count = 50;
  const tree = [
    {
      nodeId: "root",
      backendDOMNodeId: 1,
      role: { value: "generic" },
      childIds: Array.from({ length: count }, (_, index) => `n${index}`),
    },
    ...Array.from({ length: count }, (_, index) => ({
      nodeId: `n${index}`,
      backendDOMNodeId: index + 2,
      role: { value: "button" },
      name: { value: `B${index}` },
    })),
  ];
  let inFlight = 0;
  let peak = 0;
  const snapshot = new LinuxSnapshot(async (method, params) => {
    if (method === "Accessibility.getFullAXTree") return { nodes: tree };
    if (method === "DOM.resolveNode")
      return { object: { objectId: String(params.backendNodeId) } };
    if (method === "Runtime.callFunctionOn") {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight--;
      return { result: { value: { visible: true, loc: "css:#x" } } };
    }
    return {};
  });
  const result = await snapshot.snapshot({
    scope: "only_within_viewport",
    includeStableLocator: true,
  });
  assert.ok(peak <= 16, `peak ${peak}`);
  assert.ok(peak > 1, `peak ${peak}`);
  assert.equal(result.refs.length, count + 1);
  const order = result.refs.map((ref) => ref.name).slice(1);
  assert.deepEqual(
    order,
    Array.from({ length: count }, (_, index) => `B${index}`),
  );
  assert.equal(result.refs[1].loc, "css:#x");
});

// --- pruning modes -------------------------------------------------------

function pruningNodes() {
  return [
    {
      nodeId: "n0",
      backendDOMNodeId: 1,
      role: { value: "RootWebArea" },
      name: { value: "Demo" },
      childIds: [
        "n1",
        "n2",
        "n4",
        "n5",
        "n6",
        "n7",
        "n8",
        "n9",
        "n10",
        "n12",
        "n13",
        "n15",
      ],
    },
    {
      nodeId: "n1",
      backendDOMNodeId: 2,
      role: { value: "generic" },
      name: { value: "" },
      childIds: ["n3"],
    },
    {
      nodeId: "n3",
      backendDOMNodeId: 4,
      role: { value: "button" },
      name: { value: "Save" },
      childIds: [],
    },
    {
      nodeId: "n2",
      backendDOMNodeId: 3,
      role: { value: "StaticText" },
      name: { value: "Hello" },
      childIds: [],
    },
    {
      nodeId: "n4",
      backendDOMNodeId: 5,
      role: { value: "StaticText" },
      name: { value: "  " },
      childIds: [],
    },
    { nodeId: "n5", role: { value: "img" }, name: { value: "" }, childIds: [] },
    {
      nodeId: "n6",
      backendDOMNodeId: 6,
      role: { value: "img" },
      name: { value: "Logo" },
      childIds: [],
    },
    {
      nodeId: "n7",
      role: { value: "generic" },
      name: { value: "" },
      childIds: [],
    },
    {
      nodeId: "n8",
      backendDOMNodeId: 8,
      role: { value: "link" },
      name: { value: "Home" },
      childIds: [],
    },
    {
      nodeId: "n9",
      backendDOMNodeId: 9,
      role: { value: "link" },
      name: { value: "Home" },
      childIds: [],
    },
    {
      nodeId: "n10",
      backendDOMNodeId: 10,
      role: { value: "heading" },
      name: { value: "Welcome" },
      childIds: ["n11"],
    },
    {
      nodeId: "n11",
      backendDOMNodeId: 11,
      role: { value: "StaticText" },
      name: { value: "Welcome" },
      childIds: [],
    },
    {
      nodeId: "n12",
      backendDOMNodeId: 12,
      role: { value: "paragraph" },
      name: { value: "Body text" },
      childIds: [],
    },
    {
      nodeId: "n13",
      backendDOMNodeId: 13,
      role: { value: "navigation" },
      name: { value: "Menu" },
      childIds: ["n14"],
    },
    {
      nodeId: "n14",
      backendDOMNodeId: 14,
      role: { value: "link" },
      name: { value: "Docs" },
      childIds: [],
    },
    {
      nodeId: "n15",
      backendDOMNodeId: 15,
      role: { value: "generic" },
      name: { value: "Ignored" },
      ignored: true,
      childIds: ["n16"],
    },
    {
      nodeId: "n16",
      backendDOMNodeId: 16,
      role: { value: "button" },
      name: { value: "Ghost" },
      childIds: [],
    },
  ];
}

function pruningFixture(nodes = pruningNodes(), extra = () => ({})) {
  return new LinuxSnapshot(async (method, params) => {
    if (method === "Accessibility.getFullAXTree") return { nodes };
    if (method === "DOM.resolveNode")
      return { object: { objectId: String(params.backendNodeId) } };
    if (method === "Runtime.callFunctionOn")
      return { result: { value: extra(params.objectId) } };
    return {};
  });
}

test("omitting mode keeps the legacy output byte for byte", async () => {
  const expected = [
    'RootWebArea "Demo" [ref=1]',
    "  generic [ref=2]",
    '    button "Save" [ref=4]',
    '  StaticText "Hello" [ref=3]',
    '  StaticText "  " [ref=5]',
    "  img",
    '  img "Logo" [ref=6]',
    "  generic",
    '  link "Home" [ref=8]',
    '  link "Home" [ref=9]',
    '  heading "Welcome" [ref=10]',
    '    StaticText "Welcome" [ref=11]',
    '  paragraph "Body text" [ref=12]',
    '  navigation "Menu" [ref=13]',
    '    link "Docs" [ref=14]',
    '  button "Ghost" [ref=16]',
  ].join("\n");
  const legacy = await pruningFixture().snapshot({});
  assert.equal(legacy.content, expected);
  const explicit = await pruningFixture().snapshot({ mode: "legacy" });
  assert.equal(explicit.content, expected);
  const saved = process.env.EGO_SNAPSHOT_PRUNE;
  process.env.EGO_SNAPSHOT_PRUNE = "0";
  try {
    assert.equal(
      (await pruningFixture().snapshot({ mode: "full" })).content,
      expected,
    );
  } finally {
    if (saved === undefined) delete process.env.EGO_SNAPSHOT_PRUNE;
    else process.env.EGO_SNAPSHOT_PRUNE = saved;
  }
});

test("full mode prunes empty containers, decoration and duplicate text", async () => {
  const result = await pruningFixture().snapshot({ mode: "full" });
  assert.equal(
    result.content,
    [
      'RootWebArea "Demo" [ref=1]',
      '  button "Save" [ref=4]',
      '  StaticText "Hello" [ref=3]',
      '  img "Logo" [ref=6]',
      '  link "Home" [ref=8]',
      '  link "Home" [ref=9]',
      '  heading "Welcome" [ref=10]',
      '  paragraph "Body text" [ref=12]',
      '  navigation "Menu" [ref=13]',
      '    link "Docs" [ref=14]',
      '  button "Ghost" [ref=16]',
    ].join("\n"),
  );
  assert.equal(result.pruned.mode, "full");
});

test("interactive mode keeps targets and context and never dedupes refs", async () => {
  const full = await pruningFixture().snapshot({ mode: "full" });
  const interactive = await pruningFixture().snapshot({ mode: "interactive" });
  assert.equal(
    interactive.content,
    [
      'RootWebArea "Demo" [ref=1]',
      '  button "Save" [ref=4]',
      '  link "Home" [ref=8]',
      '  link "Home" [ref=9]',
      '  heading "Welcome" [ref=10]',
      '  navigation "Menu" [ref=13]',
      '    link "Docs" [ref=14]',
      '  button "Ghost" [ref=16]',
    ].join("\n"),
  );
  const interactiveIds = new Set(
    interactive.refs.map((ref) => ref.backendNodeId),
  );
  const fullInteractive = full.refs
    .filter((ref) =>
      [
        "button",
        "link",
        "textbox",
        "searchbox",
        "checkbox",
        "radio",
        "combobox",
        "listbox",
        "option",
        "slider",
        "spinbutton",
        "switch",
        "tab",
        "menuitem",
        "menuitemcheckbox",
        "menuitemradio",
        "treeitem",
      ].includes(ref.role),
    )
    .map((ref) => ref.backendNodeId);
  for (const id of fullInteractive)
    assert.ok(interactiveIds.has(id), `missing ${id}`);
});

test("text mode drops navigation subtrees with a note", async () => {
  const result = await pruningFixture().snapshot({ mode: "text" });
  assert.equal(
    result.content,
    [
      'RootWebArea "Demo" [ref=1]',
      '  button "Save" [ref=4]',
      '  StaticText "Hello" [ref=3]',
      '  link "Home" [ref=8]',
      '  heading "Welcome" [ref=10]',
      '  paragraph "Body text" [ref=12]',
      '  note "omitted navigation: 2 nodes"',
      '  button "Ghost" [ref=16]',
    ].join("\n"),
  );
});

test("long names are truncated in content but kept whole in refs", async () => {
  const longName = "x".repeat(260);
  const nodes = [
    {
      nodeId: "a",
      backendDOMNodeId: 1,
      role: { value: "RootWebArea" },
      name: { value: "Demo" },
      childIds: ["b"],
    },
    {
      nodeId: "b",
      backendDOMNodeId: 2,
      role: { value: "button" },
      name: { value: longName },
      childIds: [],
    },
  ];
  const full = await pruningFixture(nodes).snapshot({ mode: "full" });
  assert.match(full.content, /…\(\+60\)/);
  const ref = full.refs.find((item) => item.backendNodeId === 2);
  assert.equal(ref.name, longName);
});

test("maxTokens keeps the estimate under budget and reports drops", async () => {
  const result = await pruningFixture().snapshot({
    mode: "full",
    maxTokens: 80,
  });
  assert.ok(result.pruned.estTokens <= 80, String(result.pruned.estTokens));
  assert.match(
    result.content,
    /note "truncated: -\d+ text, -\d+ interactive after @\d+; use scope:subtree root:@\d+"/,
  );
  assert.ok(
    result.pruned.droppedByTier &&
      Object.values(result.pruned.droppedByTier).some((count) => count > 0),
  );
  const lines = result.content.split("\n");
  let previous = 0;
  for (const line of lines) {
    const indent = line.length - line.trimStart().length;
    assert.equal(indent % 2, 0);
    assert.ok(indent <= previous + 2);
    previous = indent;
  }
});

test("mode validation rejects incompatible options", async () => {
  await assert.rejects(pruningFixture().snapshot({ mode: "nope" }), {
    error_code: "EGO_INVALID_ARGUMENT",
  });
  await assert.rejects(pruningFixture().snapshot({ maxTokens: 10 }), {
    error_code: "EGO_INVALID_ARGUMENT",
  });
  await assert.rejects(
    pruningFixture().snapshot({ mode: "full", maxTokens: 0 }),
    { error_code: "EGO_INVALID_ARGUMENT" },
  );
  await assert.rejects(
    pruningFixture().snapshot({ mode: "full", interactiveOnly: true }),
    { error_code: "EGO_INVALID_ARGUMENT" },
  );
});

test("viewport mode reports offscreen buckets and stays deterministic", async () => {
  const geometry = (objectId) => {
    const id = Number(objectId);
    if (id === 8) return { visible: false, above: true, below: false };
    if (id === 10 || id === 12)
      return { visible: false, above: false, below: true };
    return { visible: true, above: false, below: false };
  };
  const snapshot = pruningFixture(undefined, geometry);
  const first = await snapshot.snapshot({
    mode: "full",
    scope: "only_within_viewport",
  });
  const second = await snapshot.snapshot({
    mode: "full",
    scope: "only_within_viewport",
  });
  assert.equal(first.content, second.content);
  assert.doesNotMatch(first.content, /link "Home" \[ref=8\]/);
  assert.equal(first.offscreen.above.nodes, 1);
  assert.equal(first.offscreen.above.interactive, 1);
  assert.ok(first.offscreen.below.nodes >= 2);
  assert.ok(first.offscreen.below.headings.includes("Welcome"));
});

test("diff snapshots fall back first and then report changes", async () => {
  const makeTree = (rename) => {
    const children = [];
    const nodes = [
      {
        nodeId: "r",
        backendDOMNodeId: 1,
        role: { value: "RootWebArea" },
        name: { value: "Demo" },
        childIds: [],
      },
    ];
    for (let index = 0; index < 20; index++) {
      const id = index + 2;
      const name = rename && index === 1 ? "Run now" : `Run ${index}`;
      children.push(`b${index}`);
      nodes.push({
        nodeId: `b${index}`,
        backendDOMNodeId: id,
        role: { value: "button" },
        name: { value: name },
        childIds: [],
      });
    }
    nodes[0].childIds = children;
    return nodes;
  };
  const make = (nodes) =>
    new LinuxSnapshot(async (method) => {
      if (method === "Accessibility.getFullAXTree") return { nodes };
      return {};
    });
  const input = {
    hasOtherOptionsBaseline: false,
    optionsKey: "k",
    documentKey: "frame:loader",
    spaEpoch: 0,
  };
  const first = await make(makeTree(false)).snapshot({ diff: true }, input);
  assert.equal(first.diff.fullFallback, true);
  assert.equal(first.diff.reason, "first");
  assert.equal(first.diffText, first.content);
  assert.ok(first.diffNodes.length >= 20);
  assert.ok(first.diffNodes.every((item) => item.key.includes("frame:loader")));
  const baseline = {
    seq: 1,
    snapshotId: "snap-1",
    optionsKey: "k",
    documentKey: "frame:loader",
    spaEpoch: 0,
    truncated: false,
    nodes: first.diffNodes,
  };
  const second = await make(makeTree(true)).snapshot(
    { diff: true },
    { ...input, baseline },
  );
  assert.equal(second.diff.fullFallback, false);
  assert.equal(second.diff.changed.length, 1);
  assert.equal(second.diff.changed[0].role, "button");
  assert.match(second.diffText, /Run now/);
  const navigation = await make(makeTree(true)).snapshot(
    { diff: true },
    { ...input, baseline, documentKey: "frame:other" },
  );
  assert.equal(navigation.diff.reason, "navigation");
  assert.equal(navigation.diff.fullFallback, true);
});

test("diff falls back on ref churn and on a too-large diff", async () => {
  const buttons = (count) => {
    const nodes = [
      {
        nodeId: "r",
        backendDOMNodeId: 1,
        role: { value: "RootWebArea" },
        name: { value: "Demo" },
        childIds: [],
      },
    ];
    for (let index = 0; index < count; index++) {
      nodes[0].childIds.push(`b${index}`);
      nodes.push({
        nodeId: `b${index}`,
        backendDOMNodeId: index + 2,
        role: { value: "button" },
        name: { value: `Run ${index}` },
        childIds: [],
      });
    }
    return nodes;
  };
  const make = (nodes) =>
    new LinuxSnapshot(async (method) => {
      if (method === "Accessibility.getFullAXTree") return { nodes };
      return {};
    });
  const input = {
    hasOtherOptionsBaseline: false,
    optionsKey: "k",
    documentKey: "d",
    spaEpoch: 0,
  };
  const first = await make(buttons(20)).snapshot({ diff: true }, input);
  const baseline = {
    seq: 1,
    snapshotId: "s",
    optionsKey: "k",
    documentKey: "d",
    spaEpoch: 0,
    truncated: false,
    nodes: first.diffNodes,
  };
  const churn = await make(buttons(4)).snapshot(
    { diff: true },
    { ...input, baseline },
  );
  assert.equal(churn.diff.fullFallback, true);
  assert.equal(churn.diff.reason, "ref-churn");

  const tinyFirst = await make(buttons(1)).snapshot({ diff: true }, input);
  const tinyBaseline = {
    ...baseline,
    nodes: tinyFirst.diffNodes,
  };
  const tinyNext = buttons(1);
  tinyNext[1].name = { value: "Completely different label" };
  const tooLarge = await make(tinyNext).snapshot(
    { diff: true },
    { ...input, baseline: tinyBaseline },
  );
  assert.equal(tooLarge.diff.fullFallback, true);
  assert.equal(tooLarge.diff.reason, "too-large");
});

// --- semantic compression -------------------------------------------------

function tableTree({ rows = 2, buttonRow = -1, cells = 3, cellText } = {}) {
  const label = cellText ?? ((row, cell) => `r${row}c${cell}`);
  const tree = [
    {
      nodeId: "root",
      backendDOMNodeId: 1,
      role: { value: "RootWebArea" },
      name: { value: "Demo" },
      childIds: ["table"],
    },
    {
      nodeId: "table",
      backendDOMNodeId: 2,
      role: { value: "table" },
      name: { value: "Users" },
      childIds: [],
    },
  ];
  let backend = 100;
  for (let row = 0; row < rows; row++) {
    const rowId = `r${row}`;
    tree[1].childIds.push(rowId);
    const rowNode = {
      nodeId: rowId,
      backendDOMNodeId: 10 + row,
      role: { value: "row" },
      childIds: [],
    };
    tree.push(rowNode);
    for (let cell = 0; cell < cells; cell++) {
      const cellId = `${rowId}c${cell}`;
      rowNode.childIds.push(cellId);
      tree.push({
        nodeId: cellId,
        backendDOMNodeId: backend++,
        role: { value: "cell" },
        childIds: [`${cellId}t`],
      });
      tree.push({
        nodeId: `${cellId}t`,
        backendDOMNodeId: backend++,
        role: { value: "StaticText" },
        name: { value: label(row, cell) },
      });
    }
    if (row === buttonRow) {
      const buttonId = `${rowId}b`;
      rowNode.childIds.push(buttonId);
      tree.push({
        nodeId: buttonId,
        backendDOMNodeId: backend++,
        role: { value: "button" },
        name: { value: `Edit ${row}` },
      });
    }
  }
  return tree;
}

function tableFixture(tree) {
  return new LinuxSnapshot(async (method) => {
    if (method === "Accessibility.getFullAXTree") return { nodes: tree };
    return {};
  });
}

async function withSemanticEnv(value, run) {
  const saved = process.env.EGO_SNAPSHOT_SEMANTIC;
  if (value === undefined) delete process.env.EGO_SNAPSHOT_SEMANTIC;
  else process.env.EGO_SNAPSHOT_SEMANTIC = value;
  try {
    return await run();
  } finally {
    if (saved === undefined) delete process.env.EGO_SNAPSHOT_SEMANTIC;
    else process.env.EGO_SNAPSHOT_SEMANTIC = saved;
  }
}

test("semantic compression folds a 100-row text table in full mode", async () => {
  const tree = tableTree({ rows: 100 });
  const before = await withSemanticEnv("0", () =>
    tableFixture(tree).snapshot({ mode: "full", scope: "full_page" }),
  );
  const after = await tableFixture(tree).snapshot({
    mode: "full",
    scope: "full_page",
  });
  const beforeTokens = estimateTokens(before.content);
  const afterTokens = estimateTokens(after.content);
  assert.ok(
    afterTokens <= beforeTokens * 0.4,
    `tokens ${afterTokens} vs ${beforeTokens}`,
  );
  assert.equal((after.content.match(/^ {4}row /gm) ?? []).length, 100);
  assert.match(after.content, /row "r0c0 \| r0c1 \| r0c2"/);
  assert.ok(after.refs.some((ref) => ref.backendNodeId === 2));
  assert.ok(!after.refs.some((ref) => ref.backendNodeId === 100));
  for (const ref of after.refs)
    assert.match(after.content, new RegExp(`\\[ref=${ref.backendNodeId}\\]`));
});

test("a row with a button keeps its structure and the button ref", async () => {
  const tree = tableTree({ rows: 2, buttonRow: 0 });
  const after = await tableFixture(tree).snapshot({
    mode: "full",
    scope: "full_page",
  });
  const button = after.refs.find((ref) => ref.role === "button");
  assert.ok(button);
  assert.match(after.content, /button "Edit 0" \[ref=\d+\]/);
  assert.match(after.content, /row "r0c0 \| r0c1 \| r0c2"/);
  assert.match(after.content, /row "r1c0 \| r1c1 \| r1c2"/);
  // The button row keeps cell lines; the text-only row is one line.
  assert.equal((after.content.match(/^ {6}cell/gm) ?? []).length, 3);
});

test("legacy snapshots stay byte-for-byte unchanged", async () => {
  const tree = tableTree({ rows: 1, buttonRow: 0 });
  const legacy = await tableFixture(tree).snapshot({});
  const explicit = await tableFixture(tree).snapshot({ mode: "legacy" });
  const disabled = await withSemanticEnv("0", () =>
    tableFixture(tree).snapshot({}),
  );
  const expected = [
    'RootWebArea "Demo" [ref=1]',
    '  table "Users" [ref=2]',
    "    row [ref=10]",
    "      cell [ref=100]",
    '        StaticText "r0c0" [ref=101]',
    "      cell [ref=102]",
    '        StaticText "r0c1" [ref=103]',
    "      cell [ref=104]",
    '        StaticText "r0c2" [ref=105]',
    '      button "Edit 0" [ref=106]',
  ].join("\n");
  assert.equal(legacy.content, expected);
  assert.equal(explicit.content, expected);
  assert.equal(disabled.content, expected);
});

test("nested tables compress inner rows and keep the outer row", async () => {
  const tree = [
    {
      nodeId: "root",
      backendDOMNodeId: 1,
      role: { value: "RootWebArea" },
      name: { value: "Demo" },
      childIds: ["outer"],
    },
    {
      nodeId: "outer",
      backendDOMNodeId: 2,
      role: { value: "table" },
      name: { value: "Outer" },
      childIds: ["orow"],
    },
    {
      nodeId: "orow",
      backendDOMNodeId: 10,
      role: { value: "row" },
      childIds: ["ocell", "icell"],
    },
    {
      nodeId: "ocell",
      backendDOMNodeId: 11,
      role: { value: "cell" },
      childIds: ["otext"],
    },
    {
      nodeId: "otext",
      backendDOMNodeId: 12,
      role: { value: "StaticText" },
      name: { value: "label" },
    },
    {
      nodeId: "icell",
      backendDOMNodeId: 13,
      role: { value: "cell" },
      childIds: ["inner"],
    },
    {
      nodeId: "inner",
      backendDOMNodeId: 3,
      role: { value: "table" },
      name: { value: "Inner" },
      childIds: ["irow"],
    },
    {
      nodeId: "irow",
      backendDOMNodeId: 20,
      role: { value: "row" },
      childIds: ["a", "b"],
    },
    {
      nodeId: "a",
      backendDOMNodeId: 21,
      role: { value: "cell" },
      childIds: ["at"],
    },
    {
      nodeId: "at",
      backendDOMNodeId: 22,
      role: { value: "StaticText" },
      name: { value: "a" },
    },
    {
      nodeId: "b",
      backendDOMNodeId: 23,
      role: { value: "cell" },
      childIds: ["bt"],
    },
    {
      nodeId: "bt",
      backendDOMNodeId: 24,
      role: { value: "StaticText" },
      name: { value: "b" },
    },
  ];
  const after = await tableFixture(tree).snapshot({
    mode: "full",
    scope: "full_page",
  });
  assert.match(after.content, /row "a \| b"/);
  assert.match(after.content, /row "label"/);
  assert.match(after.content, /table "Inner"/);
  assert.ok(after.refs.some((ref) => ref.backendNodeId === 2));
  assert.ok(after.refs.some((ref) => ref.backendNodeId === 3));
  assert.ok(!after.refs.some((ref) => ref.backendNodeId === 20));
});

test("maxCells appends an overflow marker", async () => {
  const tree = tableTree({ rows: 1, cells: 55, cellText: (r, c) => `c${c}` });
  const after = await tableFixture(tree).snapshot({
    mode: "full",
    scope: "full_page",
  });
  // The row name may be truncated further by the snapshot name limit; either
  // way the overflow marker must survive.
  assert.match(after.content, /…\(\+\d+\)/);
});

test("EGO_SNAPSHOT_SEMANTIC=0 disables folding", async () => {
  const tree = tableTree({ rows: 2 });
  const disabled = await withSemanticEnv("0", () =>
    tableFixture(tree).snapshot({ mode: "full", scope: "full_page" }),
  );
  assert.match(disabled.content, /cell \[ref=100\]/);
  assert.ok(disabled.refs.some((ref) => ref.backendNodeId === 100));
  const enabled = await tableFixture(tree).snapshot({
    mode: "full",
    scope: "full_page",
  });
  assert.notEqual(enabled.content, disabled.content);
});

test("interactive and text modes stay stable on table pages", async () => {
  const tree = tableTree({ rows: 20, buttonRow: 19 });
  for (const mode of ["interactive", "text"]) {
    const before = await withSemanticEnv("0", () =>
      tableFixture(tree).snapshot({ mode, scope: "full_page" }),
    );
    const after = await tableFixture(tree).snapshot({
      mode,
      scope: "full_page",
    });
    assert.equal(after.content, before.content);
    assert.match(after.content, /button "Edit 19"/);
  }
});

function listTree(items = 100) {
  const tree = [
    {
      nodeId: "root",
      backendDOMNodeId: 1,
      role: { value: "RootWebArea" },
      name: { value: "Demo" },
      childIds: ["list"],
    },
    {
      nodeId: "list",
      backendDOMNodeId: 2,
      role: { value: "list" },
      name: { value: "Links" },
      childIds: [],
    },
  ];
  let backend = 100;
  for (let item = 0; item < items; item++) {
    const itemId = `li${item}`;
    tree[1].childIds.push(itemId);
    tree.push({
      nodeId: itemId,
      backendDOMNodeId: 10 + item,
      role: { value: "listitem" },
      childIds: [`${itemId}t`],
    });
    tree.push({
      nodeId: `${itemId}t`,
      backendDOMNodeId: backend++,
      role: { value: "StaticText" },
      name: { value: `item ${item}` },
    });
  }
  return tree;
}

test("text-only list items fold into one line each", async () => {
  const tree = listTree(100);
  const before = await withSemanticEnv("0", () =>
    tableFixture(tree).snapshot({ mode: "full", scope: "full_page" }),
  );
  const after = await tableFixture(tree).snapshot({
    mode: "full",
    scope: "full_page",
  });
  assert.ok(after.content.includes('listitem "item 0"'));
  assert.equal((after.content.match(/listitem /g) ?? []).length, 100);
  assert.ok(estimateTokens(after.content) < estimateTokens(before.content));
  assert.ok(after.refs.some((ref) => ref.backendNodeId === 2));
});

// --- OOPIF frame recursion -------------------------------------------------

function oopifMainTree() {
  return [
    {
      nodeId: "root",
      backendDOMNodeId: 1,
      role: { value: "RootWebArea" },
      name: { value: "Demo" },
      childIds: ["main"],
    },
    {
      nodeId: "main",
      backendDOMNodeId: 5,
      role: { value: "main" },
      childIds: ["iframe", "heading"],
    },
    {
      nodeId: "heading",
      backendDOMNodeId: 6,
      role: { value: "heading" },
      name: { value: "Parent" },
    },
    {
      nodeId: "iframe",
      backendDOMNodeId: 2,
      role: { value: "Iframe" },
      childIds: [],
    },
  ];
}

function oopifChildTree(buttonId = 4) {
  return [
    {
      nodeId: "croot",
      backendDOMNodeId: 7,
      role: { value: "RootWebArea" },
      childIds: ["button"],
    },
    {
      nodeId: "button",
      backendDOMNodeId: buttonId,
      role: { value: "button" },
      name: { value: "Frame action" },
    },
  ];
}

function oopifFrame(frameId, ownerBackendNodeId, childNodes, parentFrameId) {
  return {
    frameId,
    ownerBackendNodeId,
    ...(parentFrameId === undefined ? {} : { parentFrameId }),
    cdp: async (method) => {
      if (method === "Accessibility.getFullAXTree")
        return { nodes: childNodes };
      return {};
    },
  };
}

test("OOPIF trees nest under their owner and carry frame provenance", async () => {
  const snapshot = new LinuxSnapshot(async (method) => {
    if (method === "Accessibility.getFullAXTree")
      return { nodes: oopifMainTree() };
    return {};
  });
  const result = await snapshot.snapshot(
    { mode: "full", scope: "full_page" },
    undefined,
    [oopifFrame("F1", 2, oopifChildTree())],
  );
  assert.match(
    result.content,
    /Iframe \[ref=2\]\n {6}root \[ref=\d+\]\n {8}button "Frame action" \[ref=\d+\]/,
  );
  const pageRefs = result.refs.filter((ref) => ref.frameProvenance === "page");
  const frameRefs = result.refs.filter(
    (ref) => ref.frameProvenance === "frame",
  );
  assert.deepEqual(
    pageRefs.map((ref) => ref.backendNodeId),
    [1, 5, 2, 6],
  );
  assert.ok(pageRefs.every((ref) => ref.frameId === undefined));
  assert.deepEqual(
    frameRefs.map((ref) => ref.backendNodeId),
    [7, 4],
  );
  assert.ok(frameRefs.every((ref) => ref.frameId === "F1"));
  for (const ref of result.refs)
    assert.match(result.content, new RegExp(`\\[ref=${ref.backendNodeId}\\]`));
});

test("legacy snapshots ignore frame data byte for byte", async () => {
  const make = () =>
    new LinuxSnapshot(async (method) => {
      if (method === "Accessibility.getFullAXTree")
        return { nodes: oopifMainTree() };
      return {};
    });
  const plain = await make().snapshot({});
  const withFrames = await make().snapshot({}, undefined, [
    oopifFrame("F1", 2, oopifChildTree()),
  ]);
  assert.equal(withFrames.content, plain.content);
  assert.equal(withFrames.refs.length, plain.refs.length);
  assert.ok(withFrames.refs.every((ref) => ref.frameId === undefined));
});

test("an unreadable owner appends an orphan frame without losing refs", async () => {
  const snapshot = new LinuxSnapshot(async (method) => {
    if (method === "Accessibility.getFullAXTree")
      return { nodes: oopifMainTree() };
    return {};
  });
  const result = await snapshot.snapshot(
    { mode: "full", scope: "full_page" },
    undefined,
    [oopifFrame("F9", 999, oopifChildTree())],
  );
  assert.match(result.content, /note "orphan frame F9"/);
  assert.match(result.content, /root \[ref=\d+\]/);
  assert.match(result.content, /button "Frame action" \[ref=\d+\]/);
  const frameRefs = result.refs.filter(
    (ref) => ref.frameProvenance === "frame",
  );
  assert.equal(frameRefs.length, 2);
  assert.ok(frameRefs.every((ref) => ref.frameId === "F9"));
});

test("nested OOPIFs nest two levels regardless of input order", async () => {
  const innerOwnerTree = oopifChildTree(4);
  innerOwnerTree[0].childIds.push("inner-owner");
  innerOwnerTree.push({
    nodeId: "inner-owner",
    backendDOMNodeId: 3,
    role: { value: "Iframe" },
  });
  const innerTree = [
    {
      nodeId: "iroot",
      backendDOMNodeId: 8,
      role: { value: "RootWebArea" },
      childIds: ["deep"],
    },
    {
      nodeId: "deep",
      backendDOMNodeId: 9,
      role: { value: "link" },
      name: { value: "Deep link" },
    },
  ];
  const snapshot = new LinuxSnapshot(async (method) => {
    if (method === "Accessibility.getFullAXTree")
      return { nodes: oopifMainTree() };
    return {};
  });
  const result = await snapshot.snapshot(
    { mode: "full", scope: "full_page" },
    undefined,
    [
      oopifFrame("INNER", 3, innerTree, "OUTER"),
      oopifFrame("OUTER", 2, innerOwnerTree),
    ],
  );
  assert.match(
    result.content,
    /Iframe \[ref=2\]\n {6}root \[ref=\d+\]\n {8}button "Frame action" \[ref=\d+\]\n {8}Iframe \[ref=\d+\]\n {10}root \[ref=\d+\]\n {12}link "Deep link" \[ref=\d+\]/,
  );
  const outer = result.refs.find((ref) => ref.backendNodeId === 4);
  const link = result.refs.find((ref) => ref.backendNodeId === 9);
  assert.equal(outer.frameId, "OUTER");
  assert.equal(link.frameId, "INNER");
});

test("same-process iframe content is not duplicated", async () => {
  const tree = oopifMainTree();
  tree[3].childIds = ["inline"];
  tree.push({
    nodeId: "inline",
    backendDOMNodeId: 11,
    role: { value: "button" },
    name: { value: "Inline action" },
  });
  const snapshot = new LinuxSnapshot(async (method) => {
    if (method === "Accessibility.getFullAXTree") return { nodes: tree };
    return {};
  });
  const result = await snapshot.snapshot({ mode: "full", scope: "full_page" });
  assert.equal((result.content.match(/Inline action/g) ?? []).length, 1);
});

test("same-process frames merge under their owner with frame provenance", async () => {
  const calls = [];
  const snapshot = new LinuxSnapshot(async (method) => {
    if (method === "Accessibility.getFullAXTree")
      return { nodes: oopifMainTree() };
    return {};
  });
  const result = await snapshot.snapshot(
    { mode: "full", scope: "full_page" },
    undefined,
    [
      {
        frameId: "SAME",
        ownerBackendNodeId: 2,
        cdp: async (method) => {
          calls.push(method);
          if (method === "Accessibility.getFullAXTree")
            return { nodes: oopifChildTree() };
          return {};
        },
      },
    ],
  );
  assert.match(
    result.content,
    /Iframe \[ref=2\]\n {6}root \[ref=\d+\]\n {8}button "Frame action" \[ref=\d+\]/,
  );
  assert.ok(calls.includes("Accessibility.getFullAXTree"));
  const button = result.refs.find((ref) => ref.name === "Frame action");
  assert.equal(button.frameId, "SAME");
  assert.equal(button.frameProvenance, "frame");
  const parent = result.refs.find((ref) => ref.name === "Parent");
  assert.equal(parent.frameId, undefined);
});

test("a frame whose content is already inlined is not merged twice", async () => {
  const tree = oopifMainTree();
  tree[3].childIds = ["inline"];
  tree.push({
    nodeId: "inline",
    backendDOMNodeId: 11,
    role: { value: "button" },
    name: { value: "Inline action" },
  });
  const snapshot = new LinuxSnapshot(async (method) => {
    if (method === "Accessibility.getFullAXTree") return { nodes: tree };
    return {};
  });
  const result = await snapshot.snapshot(
    { mode: "full", scope: "full_page" },
    undefined,
    [oopifFrame("F1", 2, oopifChildTree())],
  );
  assert.equal((result.content.match(/Inline action/g) ?? []).length, 1);
  assert.doesNotMatch(result.content, /Frame action/);
  assert.doesNotMatch(result.content, /orphan frame/);
});

test("interactive and text modes keep the OOPIF owner chain", async () => {
  for (const mode of ["interactive", "text"]) {
    const snapshot = new LinuxSnapshot(async (method) => {
      if (method === "Accessibility.getFullAXTree")
        return { nodes: oopifMainTree() };
      return {};
    });
    const result = await snapshot.snapshot(
      { mode, scope: "full_page" },
      undefined,
      [oopifFrame("F1", 2, oopifChildTree())],
    );
    assert.match(
      result.content,
      /Iframe \[ref=\d+\]\n +root \[ref=\d+\]\n +button "Frame action" \[ref=\d+\]/,
      mode,
    );
    assert.doesNotMatch(result.content, /orphan frame/, mode);
    const button = result.refs.find((ref) => ref.role === "button");
    assert.equal(button.frameId, "F1", mode);
  }
});

test("renderTree surfaces live control values, masks passwords, and keeps boolean states compact", async () => {
  const tree = [
    {
      nodeId: "root",
      backendDOMNodeId: 1,
      role: { value: "RootWebArea" },
      name: { value: "Form Demo" },
      childIds: ["code", "pwd", "agree", "btn"],
    },
    {
      nodeId: "code",
      backendDOMNodeId: 2,
      role: { value: "textbox" },
      name: { value: "Project Code" },
      value: { value: "CAIRN-PRJ-1" },
    },
    {
      nodeId: "pwd",
      backendDOMNodeId: 3,
      role: { value: "textbox" },
      name: { value: "Admin Password" },
      value: { value: "s3cr3t-pass" },
    },
    {
      nodeId: "agree",
      backendDOMNodeId: 4,
      role: { value: "checkbox" },
      name: { value: "Confirm" },
      properties: [{ name: "checked", value: { value: true } }],
    },
    {
      nodeId: "btn",
      backendDOMNodeId: 5,
      role: { value: "button" },
      name: { value: "Next" },
      properties: [{ name: "disabled", value: { value: true } }],
    },
  ];
  const snapshot = new LinuxSnapshot(async (method) => {
    if (method === "Accessibility.getFullAXTree") return { nodes: tree };
    return {};
  });
  for (const mode of ["full", "interactive"]) {
    const res = await snapshot.snapshot({ mode, scope: "full_page" });
    assert.match(
      res.content,
      /textbox "Project Code" value="CAIRN-PRJ-1" \[ref=2\]/,
      mode,
    );
    assert.match(
      res.content,
      /textbox "Admin Password" value="\*\*\*" \[ref=3\]/,
      mode,
    );
    assert.doesNotMatch(res.content, /s3cr3t-pass/, mode);
    assert.match(res.content, /checkbox "Confirm" \[checked\] \[ref=4\]/, mode);
    assert.match(res.content, /button "Next" \[disabled\] \[ref=5\]/, mode);
  }
});
