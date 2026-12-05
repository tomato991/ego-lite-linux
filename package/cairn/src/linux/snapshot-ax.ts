// Vendored from citrolabs/ego-lite PR #291 (MIT). See NOTICE.
// Modified for the Linux port in this fork; see NOTICE.
import type { CdpCall } from "./bridge.js";
import { egoError, invalid } from "./task-spaces.js";
import { estimateTokens, truncateSnapshotName } from "../snapshot-tokens.js";
import {
  buildFingerprints,
  type RefFingerprint,
  type SnapshotNode,
} from "./ref-fingerprint.js";
import { compressNodes } from "./snapshot-semantic.js";
import {
  axNodeFields,
  computeSnapshotDiff,
  fallbackDiff,
  fallbackReason,
  nodeKey,
  weakNodeKey,
  type DiffBaseline,
  type DiffNode,
  type SnapshotDiff,
} from "./snapshot-diff.js";

export type SnapshotMode = "full" | "interactive" | "text" | "legacy";

export interface SnapshotOptions {
  scope?: "only_within_viewport" | "full_page" | "subtree";
  root?: number;
  interactiveOnly?: boolean;
  includeActionMarks?: boolean;
  includeStableLocator?: boolean;
  maxResultLength?: number;
  mode?: SnapshotMode;
  maxTokens?: number;
  diff?: boolean;
}

export type SnapshotDiffInput = {
  baseline?: DiffBaseline;
  hasOtherOptionsBaseline: boolean;
  optionsKey: string;
  documentKey: string;
  spaEpoch: number;
};

/**
 * One child frame whose AX tree is merged under its owner, whether it is
 * out-of-process or same-process. `cdp` reads that frame's document: an OOPIF
 * binds it to the child target's session, while a same-process frame reuses
 * the Page session and scopes `Accessibility.getFullAXTree` by `frameId`.
 * `ownerBackendNodeId` is resolved in the session that owns the parent
 * document, which is the only place the owner element exists.
 */
export type SnapshotFrame = {
  frameId: string;
  ownerBackendNodeId?: number;
  /** Frame that owns this iframe element; absent for a direct page child. */
  parentFrameId?: string;
  cdp: CdpCall;
};
const interactiveRoles = new Set([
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
]);
// Nodes kept by interactive mode even when they are not actionable.
const interactiveContextRoles = new Set([
  ...interactiveRoles,
  "heading",
  "dialog",
  "alertdialog",
  "alert",
  "status",
  "form",
  "search",
  // Frame owners stay so merged OOPIF subtrees keep their nesting.
  "Iframe",
  "iframe",
]);
// Landmarks and row/list ancestors worth keeping for interactive context.
const structuralAncestorRoles = new Set([
  "banner",
  "complementary",
  "contentinfo",
  "form",
  "main",
  "navigation",
  "region",
  "search",
  "dialog",
  "alertdialog",
  "row",
  "listitem",
]);
const omittedLandmarkRoles = new Set([
  "banner",
  "navigation",
  "contentinfo",
  "complementary",
]);
const containerRoles = new Set([
  "generic",
  "none",
  "presentation",
  "GenericContainer",
  "group",
  "list",
  "listitem",
  "section",
  "article",
  "main",
  "navigation",
  "banner",
  "contentinfo",
  "complementary",
  "form",
  "region",
  "tablist",
  "toolbar",
  "menu",
  "menubar",
  "table",
  "row",
  "grid",
  "tree",
]);
const namelessContainerRoles = new Set([
  "generic",
  "none",
  "presentation",
  "GenericContainer",
]);
const decorativeRoles = new Set([
  "img",
  "graphics-symbol",
  "separator",
  "LineBreak",
]);
const headingRoles = new Set([
  "heading",
  "dialog",
  "alertdialog",
  "alert",
  "status",
]);
const probeFunction =
  "function () { const e = this.nodeType === 1 ? this : this.parentElement; if (!e) return { visible: false }; const r = e.getBoundingClientRect(); const s = getComputedStyle(e); let attrs = null; if (e.getAttribute) { const id = e.getAttribute('id'); const testid = e.getAttribute('data-testid') ?? e.getAttribute('data-test'); const name = e.getAttribute('name'); const type = e.getAttribute('type'); const href = e.getAttribute('href'); if (id !== null || testid !== null || name !== null || type !== null || href !== null) { attrs = {}; if (id !== null) attrs.id = id; if (testid !== null) attrs.testid = testid; if (name !== null) attrs.name = name; if (type !== null) attrs.type = type; if (href !== null) attrs.href = href; } } return { visible: r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth && s.visibility !== 'hidden' && s.display !== 'none', above: r.bottom <= 0, below: r.top >= innerHeight, loc: this.id && document.querySelectorAll('#' + CSS.escape(this.id)).length === 1 ? 'css:#' + CSS.escape(this.id) : undefined, attrs }; }";
const probeConcurrency = 16;
const fingerprintConcurrency = 16;
const defaultNameLimit = 200;
const textNameLimit = 400;
const budgetNameLimit = 80;
const shortTextLimit = 120;

type Decision = {
  role: string;
  name: string;
  id?: number;
  visible: boolean;
  include: boolean;
  loc?: string;
  frameId?: string;
};

/** Run `task` over `items` with a fixed number of in-flight calls. */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await task(items[index]);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

type PNode = {
  role: string;
  name: string;
  id?: number;
  nodeId: string;
  order: number;
  focusable: boolean;
  note: boolean;
  children: PNode[];
  tier: 0 | 1 | 2 | 3 | 4;
  loc?: string;
  attrs?: SnapshotNode["attrs"] | null;
  fields?: Record<string, string | number | boolean | null>;
  frameId?: string;
  frameProvenance?: "page" | "frame";
};

type SnapshotRefEntry = {
  backendNodeId?: number;
  fingerprint?: RefFingerprint;
  [key: string]: unknown;
};

// Structural roles compressed by snapshot-semantic. Their text-only children
// are folded into a single row/item line; refs on those containers are dropped
// with the folded children, so only actionable refs keep a subtree intact.
const semanticStructureRoles = new Set([
  "table",
  "grid",
  "treegrid",
  "list",
  "listbox",
  "menu",
  "definitionlist",
  "descriptionlist",
]);

/**
 * Keep backend ids only for actionable nodes inside table/list structures;
 * text cells and structural rows must stay ref-free for semantic compression
 * to fold them. Everything outside those structures keeps its refs.
 */
function semanticInputNodes(nodes: PNode[], insideStructure = false): PNode[] {
  return nodes.map((node) => {
    const structure = semanticStructureRoles.has(node.role.toLowerCase());
    const inside = insideStructure || structure;
    const keepRef =
      !inside || structure || interactiveRoles.has(node.role) || node.focusable;
    return {
      ...node,
      ...(keepRef ? {} : { id: undefined }),
      children: semanticInputNodes(node.children, inside),
    };
  });
}

function readFingerprintAttrs(
  attributes: unknown,
): SnapshotNode["attrs"] | undefined {
  if (!Array.isArray(attributes)) return undefined;
  const pairs = new Map<string, string>();
  for (let index = 0; index + 1 < attributes.length; index += 2)
    pairs.set(String(attributes[index]), String(attributes[index + 1]));
  const attrs: NonNullable<SnapshotNode["attrs"]> = {};
  const id = pairs.get("id");
  if (id !== undefined) attrs.id = id;
  const testid = pairs.get("data-testid") ?? pairs.get("data-test");
  if (testid !== undefined) attrs.testid = testid;
  const name = pairs.get("name");
  if (name !== undefined) attrs.name = name;
  const type = pairs.get("type");
  if (type !== undefined) attrs.type = type;
  const href = pairs.get("href");
  if (href !== undefined) attrs.href = href;
  return Object.keys(attrs).length ? attrs : undefined;
}

/**
 * Collect structured fingerprints for the rendered nodes and attach them to
 * the matching refs. Attributes are read only for interactive refs, in
 * bounded parallel batches; a failed read leaves that node without attrs.
 */
async function attachFingerprints(
  nodes: SnapshotNode[],
  refs: SnapshotRefEntry[],
  cdp: CdpCall,
  frameCdp?: ReadonlyMap<string, CdpCall>,
): Promise<void> {
  if (!nodes.length || !refs.length) return;
  const refIds = new Set(
    refs
      .map((ref) => ref.backendNodeId)
      .filter((id): id is number => Number.isSafeInteger(id)),
  );
  const targets = nodes.filter(
    (node) =>
      node.backendNodeId !== undefined &&
      refIds.has(node.backendNodeId) &&
      interactiveRoles.has(node.role) &&
      (node as SnapshotNode & { attrs?: unknown }).attrs === undefined,
  );
  for (const node of nodes) {
    if ((node as SnapshotNode & { attrs?: unknown }).attrs === null) {
      delete (node as SnapshotNode & { attrs?: unknown }).attrs;
    }
  }
  const byFrame = new Map<string, SnapshotNode[]>();
  for (const node of targets) {
    const key = node.frameId ?? "";
    const group = byFrame.get(key) ?? [];
    group.push(node);
    byFrame.set(key, group);
  }
  for (const [frameId, group] of byFrame) {
    const call = frameId === "" ? cdp : frameCdp?.get(frameId);
    if (!call) continue;
    let nodeIds: number[] = [];
    try {
      // The frontend node ids used by getAttributes need a requested document.
      await call("DOM.getDocument", { depth: 0 });
      const pushed = await call("DOM.pushNodesByBackendIdsToFrontend", {
        backendNodeIds: group.map((node) => node.backendNodeId),
      });
      if (
        Array.isArray(pushed?.nodeIds) &&
        pushed.nodeIds.length === group.length
      )
        nodeIds = pushed.nodeIds;
    } catch {
      // Attribute capture is best effort; the name-based fingerprint stands.
    }
    await mapLimit(
      group.flatMap((node, index) =>
        nodeIds[index] === undefined ? [] : [{ node, nodeId: nodeIds[index] }],
      ),
      fingerprintConcurrency,
      async ({ node, nodeId }) => {
        try {
          const response = await call("DOM.getAttributes", { nodeId });
          const attrs = readFingerprintAttrs(response?.attributes);
          if (attrs) node.attrs = attrs;
        } catch {
          // An element that detached mid-snapshot still gets a fingerprint.
        }
      },
    );
  }
  const distinctFrames = new Set(
    refs.map((ref) => (typeof ref.frameId === "string" ? ref.frameId : "")),
  );
  if (distinctFrames.size <= 1) {
    const fingerprints = buildFingerprints(nodes);
    for (const ref of refs) {
      if (ref.backendNodeId === undefined) continue;
      const fingerprint = fingerprints.get(ref.backendNodeId);
      if (fingerprint) ref.fingerprint = fingerprint;
    }
    return;
  }
  const byFrameFingerprints = new Map<string, Map<number, RefFingerprint>>();
  for (const frameKey of distinctFrames) {
    const scopedNodes = nodes.map((node) =>
      (node.frameId ?? "") === frameKey
        ? node
        : { ...node, backendNodeId: undefined },
    );
    byFrameFingerprints.set(frameKey, buildFingerprints(scopedNodes));
  }
  for (const ref of refs) {
    if (ref.backendNodeId === undefined) continue;
    const frameKey = typeof ref.frameId === "string" ? ref.frameId : "";
    const fingerprint = byFrameFingerprints
      .get(frameKey)
      ?.get(ref.backendNodeId);
    if (fingerprint) ref.fingerprint = fingerprint;
  }
}

function collectSnapshotNodes(roots: PNode[]): SnapshotNode[] {
  const out: SnapshotNode[] = [];
  const visit = (node: PNode, depth: number) => {
    out.push({
      ...(node.id === undefined ? {} : { backendNodeId: node.id }),
      role: node.role,
      name: node.name,
      depth,
      ...(node.attrs !== undefined ? { attrs: node.attrs } : {}),
      ...(node.frameId ? { frameId: node.frameId } : {}),
    } as SnapshotNode & { attrs?: SnapshotNode["attrs"] | null });
    for (const child of node.children) visit(child, depth + 1);
  };
  for (const root of roots) visit(root, 0);
  return out;
}

function markFrameProvenance(nodes: PNode[], frameId: string): void {
  for (const node of nodes) {
    node.frameId ??= frameId;
    node.frameProvenance = "frame";
    markFrameProvenance(node.children, frameId);
  }
}

function findFrameOwner(
  nodes: PNode[],
  ownerBackendNodeId: number,
  frameId: string | undefined,
): PNode | undefined {
  for (const node of nodes) {
    if (
      node.id === ownerBackendNodeId &&
      node.frameId === frameId &&
      node.role.toLowerCase() === "iframe"
    )
      return node;
    const found = findFrameOwner(node.children, ownerBackendNodeId, frameId);
    if (found) return found;
  }
  return undefined;
}

type ProbeState = {
  visible: boolean;
  above: boolean;
  below: boolean;
};

function isFocusable(node: any): boolean {
  return Boolean(
    (node.properties ?? []).some(
      (property: any) =>
        property?.name === "focusable" && property?.value?.value === true,
    ),
  );
}

function countAxNodes(
  node: any,
  tree: Map<string, any>,
  seen = new Set<string>(),
) {
  if (!node || seen.has(node.nodeId)) return 0;
  seen.add(node.nodeId);
  let total = 1;
  for (const child of node.childIds ?? [])
    total += countAxNodes(tree.get(child), tree, seen);
  return total;
}

function noteNode(name: string, order: number): PNode {
  return {
    role: "note",
    name,
    nodeId: `note-${order}`,
    order,
    focusable: false,
    note: true,
    children: [],
    tier: 0,
  };
}

/**
 * Build the pruned tree. Rules P1-P7 apply to every mode; P8 (repeated
 * navigation links) applies to text mode. Interactive mode intentionally does
 * not dedupe links: its ref set must remain a superset of the full tree's
 * interactive refs for the same document.
 */
function buildPruned(
  node: any,
  parentName: string,
  mode: Exclude<SnapshotMode, "legacy">,
  seenLinks: Set<string>,
  tree: Map<string, any>,
  state: { order: number },
  rootFrameId?: string,
  activeFrameId?: string,
): PNode[] {
  if (!node) return [];
  const role = node.role?.value ?? "generic";
  const name = node.name?.value ?? "";
  const id = node.backendDOMNodeId;
  const focusable = isFocusable(node);
  const childFrameId =
    typeof node.frameId === "string" &&
    node.frameId !== "" &&
    node.frameId !== rootFrameId
      ? node.frameId
      : activeFrameId;

  if (mode === "text" && omittedLandmarkRoles.has(role)) {
    const count = countAxNodes(node, tree);
    const note = noteNode(`omitted ${role}: ${count} nodes`, state.order++);
    return [note];
  }

  const children = (node.childIds ?? []).flatMap((childId) =>
    buildPruned(
      tree.get(childId),
      name,
      mode,
      seenLinks,
      tree,
      state,
      rootFrameId,
      childFrameId,
    ),
  );

  // P1: ignored nodes disappear, their children move up.
  if (node.ignored) return children;

  // P3: empty or duplicate text runs never carry information of their own.
  if (role === "StaticText" || role === "InlineTextBox") {
    if (!name.trim()) return children;
    if (parentName && name && parentName.includes(name)) return children;
    if (mode === "text" && [...name].length > shortTextLimit) return children;
    return [makeNode(node, role, name, id, children, state, childFrameId)];
  }

  // P4: decorative nodes without a name.
  if (!name && decorativeRoles.has(role)) return children;

  // P2: unnamed structural containers collapse; their children move up.
  if (!name && namelessContainerRoles.has(role) && !focusable) return children;

  if (mode === "text") {
    const allowed =
      role === "RootWebArea" ||
      role === "heading" ||
      role === "paragraph" ||
      role === "note" ||
      interactiveContextRoles.has(role);
    if (!allowed) return children;
  }

  // P8: repeated navigation/footer links keep their first occurrence.
  if (mode === "text" && name && interactiveRoles.has(role)) {
    const key = `${role}\u0000${name}`;
    if (seenLinks.has(key)) return children;
    seenLinks.add(key);
  }

  // P5: an unnamed empty container adds nothing.
  if (
    !name &&
    !focusable &&
    containerRoles.has(role) &&
    children.length === 0 &&
    role !== "RootWebArea"
  )
    return [];

  return [makeNode(node, role, name, id, children, state, childFrameId)];
}

function makeNode(
  node: any,
  role: string,
  name: string,
  id: number | undefined,
  children: PNode[],
  state: { order: number },
  frameId?: string,
): PNode {
  return {
    role,
    name,
    ...(id === undefined ? {} : { id }),
    nodeId: node.nodeId,
    order: state.order++,
    focusable: isFocusable(node),
    note: false,
    children,
    tier: 0,
    fields: axNodeFields(node),
    ...(frameId !== undefined ? { frameId, frameProvenance: "frame" } : {}),
  };
}

/** Keep interactive targets plus up to two named ancestors of each. */
function filterInteractive(root: PNode): PNode[] {
  const parents = new Map<PNode, PNode>();
  const visit = (node: PNode) => {
    for (const child of node.children) {
      parents.set(child, node);
      visit(child);
    }
  };
  visit(root);
  const keep = new Set<PNode>([root]);
  const markKept = (node: PNode) => {
    if (interactiveContextRoles.has(node.role) || node.note) keep.add(node);
    for (const child of node.children) markKept(child);
  };
  markKept(root);
  for (const node of [...keep]) {
    let current = parents.get(node);
    let named = 0;
    while (current && named < 2) {
      if (current.name) {
        named += 1;
        if (structuralAncestorRoles.has(current.role)) keep.add(current);
      }
      current = parents.get(current);
    }
  }
  const rebuild = (node: PNode): PNode[] => {
    const children = node.children.flatMap(rebuild);
    if (!keep.has(node)) return children;
    return [{ ...node, children }];
  };
  return rebuild(root);
}

function assignTiers(node: PNode) {
  if (node.note) node.tier = 2;
  else if (interactiveRoles.has(node.role)) node.tier = 1;
  else if (headingRoles.has(node.role)) node.tier = 2;
  else if (
    (node.role === "StaticText" || node.role === "InlineTextBox") &&
    [...node.name].length <= shortTextLimit
  )
    node.tier = 3;
  else node.tier = 4;
  for (const child of node.children) assignTiers(child);
}

/** True when a kept descendant belongs to a tier that must survive longer. */
function hasKeptLowerTier(
  node: PNode,
  tier: number,
  dropped: Set<PNode>,
): boolean {
  for (const child of node.children) {
    if (!dropped.has(child) && child.tier > 0 && child.tier < tier) return true;
    if (hasKeptLowerTier(child, tier, dropped)) return true;
  }
  return false;
}

function collectNodes(nodes: PNode[], out: PNode[] = []): PNode[] {
  for (const node of nodes) {
    out.push(node);
    collectNodes(node.children, out);
  }
  return out;
}

type OffscreenBucket = {
  nodes: number;
  interactive: number;
  headings: string[];
};
type Offscreen = { above: OffscreenBucket; below: OffscreenBucket };

function emptyOffscreen(): Offscreen {
  return {
    above: { nodes: 0, interactive: 0, headings: [] },
    below: { nodes: 0, interactive: 0, headings: [] },
  };
}

/**
 * Probe only the nodes that survived pruning, level by level. Nodes without a
 * backend id inherit their parent's visibility.
 */
async function filterViewport(
  roots: PNode[],
  cdp: CdpCall,
  includeStableLocator: boolean,
): Promise<{ tree: PNode[]; offscreen: Offscreen }> {
  const offscreen = emptyOffscreen();
  const states = new Map<PNode, ProbeState>();
  const pending = collectNodes(roots).filter((node) => node.id !== undefined);
  const probes = pending.length
    ? await mapLimit(pending, probeConcurrency, async (node) => {
        const { object } = await cdp("DOM.resolveNode", {
          backendNodeId: node.id,
          objectGroup: "ego-snapshot",
        });
        if (!object?.objectId)
          return {
            visible: false,
            above: false,
            below: false,
            loc: undefined,
          };
        const { result } = await cdp("Runtime.callFunctionOn", {
          objectId: object.objectId,
          functionDeclaration: probeFunction,
          returnByValue: true,
        });
        return {
          visible: Boolean(result?.value?.visible),
          above: Boolean(result?.value?.above),
          below: Boolean(result?.value?.below),
          loc: result?.value?.loc,
          attrs: result?.value?.attrs as
            | SnapshotNode["attrs"]
            | null
            | undefined,
        };
      })
    : [];
  const probedByNode = new Map<PNode, (typeof probes)[number]>();
  for (let i = 0; i < pending.length; i += 1) {
    probedByNode.set(pending[i], probes[i]);
  }
  let level: Array<{ node: PNode; inherited: ProbeState }> = roots.map(
    (node) => ({
      node,
      inherited: { visible: true, above: false, below: false },
    }),
  );
  while (level.length) {
    const current = level;
    level = [];
    for (const item of current) {
      const { node, inherited } = item;
      let state: ProbeState = inherited;
      if (node.id !== undefined) {
        const probe = probedByNode.get(node);
        state = probe
          ? {
              visible: probe.visible,
              above: probe.above,
              below: probe.below,
            }
          : { visible: true, above: false, below: false };
        if (includeStableLocator && probe?.loc) node.loc = probe.loc;
        if (probe?.attrs !== undefined) node.attrs = probe.attrs;
      }
      states.set(node, state);
      if (!state.visible) {
        const bucket = state.above
          ? offscreen.above
          : state.below
            ? offscreen.below
            : undefined;
        if (bucket) {
          bucket.nodes += 1;
          if (interactiveRoles.has(node.role)) bucket.interactive += 1;
          if (
            node.role === "heading" &&
            node.name &&
            bucket.headings.length < 3
          )
            bucket.headings.push(node.name);
        }
      }
      for (const child of node.children)
        level.push({ node: child, inherited: state });
    }
  }
  const rebuild = (node: PNode): PNode[] => {
    const children = node.children.flatMap(rebuild);
    if (states.get(node)?.visible === false) return children;
    return [{ ...node, children }];
  };
  return { tree: roots.flatMap(rebuild), offscreen };
}

type RenderOptions = {
  nameLimit: number;
  maxResultLength?: number;
  dropped?: Set<PNode>;
  cleanup?: boolean;
  collect?: boolean;
  keyPrefix?: string;
};

function formatNodeStateSuffix(node: PNode, displayName: string): string {
  const fields = node.fields;
  if (!fields) return "";
  const parts: string[] = [];
  const rawValue = fields.value;
  if (
    ((typeof rawValue === "string" && rawValue.length > 0) ||
      typeof rawValue === "number") &&
    String(rawValue) !== displayName
  ) {
    const renderedValue =
      typeof rawValue === "string"
        ? truncateSnapshotName(rawValue, 80)
        : String(rawValue);
    parts.push(`value=${JSON.stringify(renderedValue)}`);
  }
  if (fields.checked === true) parts.push("[checked]");
  else if (fields.checked === "mixed") parts.push("[checked=mixed]");
  if (fields.selected === true) parts.push("[selected]");
  if (fields.disabled === true) parts.push("[disabled]");
  if (typeof fields.expanded === "boolean") {
    parts.push(fields.expanded ? "[expanded]" : "[collapsed]");
  }
  return parts.length > 0 ? ` ${parts.join(" ")}` : "";
}

function renderTree(nodes: PNode[], options: RenderOptions) {
  const lines: string[] = [];
  const refs: Array<any> = [];
  const records: DiffNode[] = [];
  let length = 0;
  const kept = new Map<PNode, boolean>();
  // A container that lost all its children and has no name is noise once a
  // budget removed content; keep it while rendering the unpruned modes.
  const isKept = (node: PNode): boolean => {
    if (options.dropped?.has(node)) return false;
    const cached = kept.get(node);
    if (cached !== undefined) return cached;
    let hasChild = false;
    for (const child of node.children) if (isKept(child)) hasChild = true;
    const result =
      hasChild ||
      Boolean(node.name) ||
      node.note ||
      interactiveRoles.has(node.role);
    kept.set(node, result);
    return result;
  };
  const visit = (
    node: PNode,
    depth: number,
    parentKey: string | undefined,
    siblingIndex: number,
    ancestors: Array<{ role: string; name: string }>,
  ) => {
    if (options.dropped?.has(node)) return;
    if (options.cleanup && !isKept(node)) return;
    const frameId = node.frameId;
    const key =
      node.id !== undefined
        ? nodeKey(options.keyPrefix, node.id, "", frameId)
        : nodeKey(
            options.keyPrefix,
            undefined,
            weakNodeKey(parentKey, node.role, siblingIndex),
            frameId,
          );
    let wrote = false;
    const displayName = node.note
      ? node.name
      : truncateSnapshotName(node.name, options.nameLimit);
    const stateSuffix = formatNodeStateSuffix(node, displayName);
    const line = `${"  ".repeat(depth)}${node.role}${displayName ? ` ${JSON.stringify(displayName)}` : ""}${stateSuffix}${node.id ? ` [ref=${node.id}]` : ""}`;
    const nextLength = length + line.length + (lines.length ? 1 : 0);
    if (!options.maxResultLength || nextLength <= options.maxResultLength) {
      lines.push(line);
      length = nextLength;
      wrote = true;
      if (node.id)
        refs.push({
          backendNodeId: node.id,
          role: node.role,
          name: node.name,
          frameProvenance: node.frameProvenance ?? "page",
          ...(node.frameId ? { frameId: node.frameId } : {}),
          ...(node.loc ? { loc: node.loc } : {}),
        });
      if (options.collect)
        records.push({
          key,
          ...(node.id === undefined ? {} : { backendNodeId: node.id }),
          ...(frameId === undefined ? {} : { frameId }),
          role: node.role,
          name: node.name,
          fields: node.fields,
          order: records.length,
          ...(parentKey === undefined ? {} : { parentKey }),
          ancestors: ancestors.slice(0, 2),
        });
    }
    const childAncestors = wrote
      ? [{ role: node.role, name: node.name }, ...ancestors].slice(0, 2)
      : ancestors;
    const indices = new Map<string, number>();
    for (const child of node.children) {
      const index = indices.get(child.role) ?? 0;
      indices.set(child.role, index + 1);
      visit(
        child,
        depth + (wrote ? 1 : 0),
        wrote ? key : parentKey,
        index,
        childAncestors,
      );
    }
  };
  const indices = new Map<string, number>();
  for (const node of nodes) {
    const index = indices.get(node.role) ?? 0;
    indices.set(node.role, index + 1);
    visit(node, 0, undefined, index, []);
  }
  const content = lines.join("\n");
  return {
    content,
    refs,
    estTokens: estimateTokens(content),
    ...(options.collect ? { nodes: records } : {}),
  };
}

type DroppedCounts = { T1: number; T2: number; T3: number; T4: number };

function countDropped(nodes: PNode[], dropped: Set<PNode>): DroppedCounts {
  const counts: DroppedCounts = { T1: 0, T2: 0, T3: 0, T4: 0 };
  const visit = (node: PNode) => {
    if (dropped.has(node)) {
      const tier = `T${node.tier}` as keyof DroppedCounts;
      if (tier in counts) counts[tier] += 1;
      for (const child of node.children) visit(child);
      return;
    }
    for (const child of node.children) visit(child);
  };
  for (const node of nodes) visit(node);
  return counts;
}

function truncationNote(
  nodes: PNode[],
  dropped: Set<PNode>,
  counts: DroppedCounts,
): string {
  const all = collectNodes(nodes);
  const droppedNodes = all
    .filter((node) => dropped.has(node))
    .sort((a, b) => a.order - b.order);
  const keptNodes = all
    .filter((node) => !dropped.has(node) && node.id !== undefined)
    .sort((a, b) => a.order - b.order);
  const firstDropped = droppedNodes[0];
  const lastKept = keptNodes
    .filter((node) => node.order < (firstDropped?.order ?? Infinity))
    .at(-1);
  const after = firstDropped?.id ?? lastKept?.id ?? 0;
  const root = lastKept?.id ?? after;
  const text = counts.T2 + counts.T3 + counts.T4;
  const interactive = counts.T1;
  return `note "truncated: -${text} text, -${interactive} interactive after @${after}; use scope:subtree root:@${root}"`;
}

type BudgetTrial = {
  trial: Set<PNode>;
  body: { content: string; refs: Array<any>; estTokens: number };
  counts: DroppedCounts;
  note: string;
  total: number;
};

type BudgetResult = {
  content: string;
  refs: Array<any>;
  estTokens: number;
  droppedByTier: DroppedCounts;
  note?: string;
  nodes?: DiffNode[];
};

function applyBudget(
  nodes: PNode[],
  maxTokens: number,
  nameLimit: number,
  maxResultLength: number | undefined,
  collect = false,
  keyPrefix?: string,
): BudgetResult {
  let currentLimit = nameLimit;
  const render = (
    options: Omit<RenderOptions, "nameLimit" | "maxResultLength"> = {},
  ) =>
    renderTree(nodes, {
      nameLimit: currentLimit,
      maxResultLength,
      collect,
      keyPrefix,
      ...options,
    });
  let rendered = render({});
  if (rendered.estTokens <= maxTokens) {
    return {
      content: rendered.content,
      refs: rendered.refs,
      estTokens: rendered.estTokens,
      droppedByTier: { T1: 0, T2: 0, T3: 0, T4: 0 },
      ...(collect ? { nodes: rendered.nodes } : {}),
    };
  }
  // 1. Shrink long names before dropping any node.
  currentLimit = Math.min(currentLimit, budgetNameLimit);
  rendered = render({});
  if (rendered.estTokens > maxTokens) {
    const dropped = new Set<PNode>();
    let last: BudgetTrial | undefined;
    for (const tier of [4, 3, 2, 1] as const) {
      const candidates = collectNodes(nodes)
        .filter(
          (node) =>
            node.tier === tier &&
            !dropped.has(node) &&
            !hasKeptLowerTier(node, tier, dropped),
        )
        .sort((a, b) => b.order - a.order);
      if (!candidates.length) continue;
      const measure: (count: number) => BudgetTrial = (count) => {
        const trial = new Set(dropped);
        for (let index = 0; index < count; index += 1)
          trial.add(candidates[index]);
        const body = render({
          dropped: trial,
          cleanup: trial.size > 0,
        });
        const counts = countDropped(nodes, trial);
        const note = truncationNote(nodes, trial, counts);
        const total = body.estTokens + (trial.size ? estimateTokens(note) : 0);
        return { trial, body, counts, note, total };
      };
      let low = 1;
      let high = candidates.length;
      let best: ReturnType<typeof measure> | undefined;
      while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        const measured = measure(middle);
        if (measured.total <= maxTokens) {
          best = measured;
          high = middle - 1;
        } else {
          low = middle + 1;
        }
      }
      if (!best) {
        for (const candidate of candidates) dropped.add(candidate);
        last = measure(candidates.length);
        continue;
      }
      return finish(best);
    }
    if (last) return finish(last);
  }
  return {
    content: rendered.content,
    refs: rendered.refs,
    estTokens: rendered.estTokens,
    droppedByTier: { T1: 0, T2: 0, T3: 0, T4: 0 },
    ...(collect ? { nodes: rendered.nodes } : {}),
  };
}

function finish(measured: {
  body: { content: string; refs: Array<any>; nodes?: DiffNode[] };
  note: string;
  counts: DroppedCounts;
}): BudgetResult {
  const finalContent = measured.body.content
    ? `${measured.body.content}\n${measured.note}`
    : measured.note;
  return {
    content: finalContent,
    refs: measured.body.refs,
    estTokens: estimateTokens(finalContent),
    droppedByTier: measured.counts,
    note: measured.note,
    ...(measured.body.nodes ? { nodes: measured.body.nodes } : {}),
  };
}

function validateOptions(opts: SnapshotOptions) {
  if (!opts || typeof opts !== "object")
    invalid("Snapshot options must be an object");
  const scope = opts.scope ?? "full_page";
  if (!["full_page", "subtree", "only_within_viewport"].includes(scope))
    invalid("Invalid snapshot scope");
  if (scope === "subtree" && (!Number.isInteger(opts.root) || opts.root <= 0))
    invalid("Subtree snapshot requires a backend node root");
  if (scope !== "subtree" && opts.root !== undefined)
    invalid("root requires subtree scope");
  if (
    opts.maxResultLength !== undefined &&
    (!Number.isInteger(opts.maxResultLength) || opts.maxResultLength < 0)
  )
    invalid("maxResultLength must be a non-negative integer");
  if (
    opts.mode !== undefined &&
    !["full", "interactive", "text", "legacy"].includes(opts.mode)
  )
    invalid("Invalid snapshot mode");
  if (
    opts.maxTokens !== undefined &&
    (!Number.isInteger(opts.maxTokens) || opts.maxTokens < 1)
  )
    invalid("maxTokens must be a positive integer");
  if (opts.maxTokens !== undefined && opts.mode === undefined)
    invalid("maxTokens requires a snapshot mode");
  if (opts.mode !== undefined && opts.interactiveOnly !== undefined)
    invalid("mode cannot be combined with interactiveOnly");
  if (opts.diff !== undefined && typeof opts.diff !== "boolean")
    invalid("diff must be a boolean");
  return scope;
}

function withDiff(
  base: { content: string; refs: Array<any>; [key: string]: unknown },
  diffContext: SnapshotDiffInput | undefined,
  records: DiffNode[] | undefined,
  truncated: boolean,
) {
  if (!diffContext) return base;
  const fullTokens = estimateTokens(base.content);
  const reason = fallbackReason({
    baseline: diffContext.baseline,
    hasOtherOptionsBaseline: diffContext.hasOtherOptionsBaseline,
    documentKey: diffContext.documentKey,
    spaEpoch: diffContext.spaEpoch,
    optionsKey: diffContext.optionsKey,
    truncated,
  });
  if (reason)
    return {
      ...base,
      diff: fallbackDiff(diffContext.baseline, reason),
      diffText: base.content,
      diffNodes: records ?? [],
      diffTruncated: truncated,
    };
  const computed = computeSnapshotDiff(
    diffContext.baseline as DiffBaseline,
    records ?? [],
    fullTokens,
  );
  let fallback: "ref-churn" | "too-large" | undefined;
  if (computed.baselineMissingRatio > 0.5) fallback = "ref-churn";
  else if (estimateTokens(computed.diffText) > fullTokens * 0.3)
    fallback = "too-large";
  if (fallback)
    return {
      ...base,
      diff: fallbackDiff(diffContext.baseline, fallback),
      diffText: base.content,
      diffNodes: records ?? [],
      diffTruncated: truncated,
    };
  return {
    ...base,
    diff: computed.diff,
    diffText: computed.diffText,
    diffNodes: records ?? [],
    diffTruncated: truncated,
  };
}

export class LinuxSnapshot {
  private axEnabled: boolean;
  constructor(
    private cdp: CdpCall,
    internal?: { axEnabled?: boolean },
  ) {
    this.axEnabled = Boolean(internal?.axEnabled);
  }
  async snapshot(
    opts: SnapshotOptions = {},
    diffInput?: SnapshotDiffInput,
    frames: SnapshotFrame[] = [],
  ) {
    const scope = validateOptions(opts);
    const mode = opts.mode;
    const wantsDiff =
      opts.diff === true && process.env.EGO_SNAPSHOT_DIFF !== "0";
    const diffContext = wantsDiff ? diffInput : undefined;
    const pruning =
      mode !== undefined &&
      mode !== "legacy" &&
      process.env.EGO_SNAPSHOT_PRUNE !== "0";
    if (!pruning) return this.legacySnapshot(opts, scope, diffContext);
    try {
      const { root, tree, nodes } = await this.axTree(scope, opts.root);
      const state = { order: 0 };
      const seenLinks = new Set<string>();
      const pruned = buildPruned(
        root,
        "",
        mode as Exclude<SnapshotMode, "legacy">,
        seenLinks,
        tree,
        state,
        typeof root?.frameId === "string" ? root.frameId : undefined,
      );
      let treeNodes = pruned;
      if (mode === "interactive" && treeNodes.length)
        treeNodes = filterInteractive(treeNodes[0]);
      let offscreen: Offscreen | undefined;
      if (scope === "only_within_viewport" && treeNodes.length) {
        const filtered = await filterViewport(
          treeNodes,
          this.cdp,
          opts.includeStableLocator === true,
        );
        treeNodes = filtered.tree;
        offscreen = filtered.offscreen;
      }
      const frameCdp = new Map<string, CdpCall>();
      for (const frame of frames) frameCdp.set(frame.frameId, frame.cdp);
      if (frames.length && scope !== "subtree")
        treeNodes = await this.mergeFrames(
          treeNodes,
          mode as Exclude<SnapshotMode, "legacy">,
          frames,
        );
      if (treeNodes.length && process.env.EGO_SNAPSHOT_SEMANTIC !== "0")
        treeNodes = compressNodes(semanticInputNodes(treeNodes));
      for (const node of treeNodes) assignTiers(node);
      const maxName = mode === "text" ? textNameLimit : defaultNameLimit;
      let content: string;
      let refs: Array<any>;
      let estTokens: number;
      let droppedByTier: DroppedCounts | null = null;
      let records: DiffNode[] | undefined;
      if (opts.maxTokens !== undefined) {
        const budget = applyBudget(
          treeNodes,
          opts.maxTokens,
          maxName,
          opts.maxResultLength,
          Boolean(diffContext),
          diffContext?.documentKey,
        );
        content = budget.content;
        refs = budget.refs;
        estTokens = budget.estTokens;
        droppedByTier = budget.droppedByTier;
        records = budget.nodes;
      } else {
        const rendered = renderTree(treeNodes, {
          nameLimit: maxName,
          maxResultLength: opts.maxResultLength,
          collect: Boolean(diffContext),
          keyPrefix: diffContext?.documentKey,
        });
        content = rendered.content;
        refs = rendered.refs;
        estTokens = rendered.estTokens;
        records = (rendered as { nodes?: DiffNode[] }).nodes;
      }
      await attachFingerprints(
        collectSnapshotNodes(treeNodes),
        refs,
        this.cdp,
        frameCdp.size ? frameCdp : undefined,
      );
      const truncated = Boolean(
        droppedByTier &&
        Object.values(droppedByTier).some((count) => count > 0),
      );
      const base = {
        content,
        refs,
        ...(offscreen ? { offscreen } : {}),
        pruned: {
          mode,
          maxTokens: opts.maxTokens ?? null,
          estTokens,
          ...(droppedByTier ? { droppedByTier } : {}),
        },
      };
      return withDiff(base, diffContext, records, truncated);
    } catch (error) {
      if (error.error_code) throw error;
      throw egoError("EGO_SNAPSHOT_FAILED", error.message ?? String(error));
    } finally {
      void this.cdp("Runtime.releaseObjectGroup", {
        objectGroup: "ego-snapshot",
      }).catch(() => {});
    }
  }

  private async frameForest(
    frame: SnapshotFrame,
    mode: Exclude<SnapshotMode, "legacy">,
  ): Promise<PNode[]> {
    await frame.cdp("Accessibility.enable").catch(() => {});
    const { nodes = [] } = await frame.cdp("Accessibility.getFullAXTree");
    if (!nodes.length) return [];
    const tree = new Map<string, any>(
      nodes.map((node: any) => [node.nodeId, node]),
    );
    const root = nodes[0];
    if (!root) return [];
    const forest = buildPruned(
      root,
      "",
      mode,
      new Set<string>(),
      tree,
      { order: 0 },
      typeof root?.frameId === "string" ? root.frameId : undefined,
    );
    let result = forest;
    if (mode === "interactive" && result.length)
      result = filterInteractive(result[0]);
    if (result.length) result[0].role = "root";
    markFrameProvenance(result, frame.frameId);
    return result;
  }

  /**
   * Merge every child-frame forest under its owner Iframe node: OOPIF and
   * same-process frames share this path. Frames whose owner is not in the
   * current tree (pruned away, or an unreadable owner) are appended with an
   * orphan note so their refs are never lost. Frames are retried after each
   * successful merge so nesting order does not matter. An owner that already
   * has children means the frame's document was inlined by the browser; it is
   * left alone instead of merged twice.
   */
  private async mergeFrames(
    roots: PNode[],
    mode: Exclude<SnapshotMode, "legacy">,
    frames: SnapshotFrame[],
  ): Promise<PNode[]> {
    const forests = new Map<SnapshotFrame, PNode[]>();
    for (const frame of frames) {
      try {
        forests.set(frame, await this.frameForest(frame, mode));
      } catch {
        forests.set(frame, []);
      }
    }
    const pending = frames.filter((frame) => (forests.get(frame) ?? []).length);
    const frameIds = new Set(frames.map((frame) => frame.frameId));
    let progress = true;
    while (pending.length && progress) {
      progress = false;
      for (let index = 0; index < pending.length; index++) {
        const frame = pending[index];
        if (frame.ownerBackendNodeId === undefined) continue;
        const scope =
          frame.parentFrameId && frameIds.has(frame.parentFrameId)
            ? frame.parentFrameId
            : undefined;
        const owner = findFrameOwner(roots, frame.ownerBackendNodeId, scope);
        if (!owner) continue;
        if (owner.children.length) {
          pending.splice(index--, 1);
          progress = true;
          continue;
        }
        owner.children.push(...forests.get(frame)!);
        pending.splice(index--, 1);
        progress = true;
      }
    }
    let order = 0;
    for (const frame of pending) {
      roots.push(
        noteNode(
          `orphan frame ${frame.frameId}`,
          Number.MAX_SAFE_INTEGER - order,
        ),
        ...forests.get(frame)!,
      );
      order += 1;
    }
    return roots;
  }

  private async axTree(scope: string, rootBackendId?: number) {
    if (!this.axEnabled) await this.cdp("Accessibility.enable");
    const { nodes = [] } = await this.cdp("Accessibility.getFullAXTree");
    const tree = new Map<string, any>(
      nodes.map((node: any) => [node.nodeId, node]),
    );
    const root =
      scope === "subtree"
        ? nodes.find((n: any) => n.backendDOMNodeId === rootBackendId)
        : nodes[0];
    if (!root)
      throw egoError(
        "EGO_SNAPSHOT_FAILED",
        "Snapshot root is not available in this document",
      );
    return { root, tree, nodes };
  }

  /** The original output path. Kept verbatim so default output stays stable. */
  private async legacySnapshot(
    opts: SnapshotOptions,
    scope: string,
    diffContext?: SnapshotDiffInput,
  ) {
    try {
      await this.cdp("Accessibility.enable");
      const { nodes = [] } = await this.cdp("Accessibility.getFullAXTree");
      const tree = new Map<string, any>(
        nodes.map((node: any) => [node.nodeId, node]),
      );
      const root =
        scope === "subtree"
          ? nodes.find((n: any) => n.backendDOMNodeId === opts.root)
          : nodes[0];
      if (!root)
        throw egoError(
          "EGO_SNAPSHOT_FAILED",
          "Snapshot root is not available in this document",
        );
      const probe =
        scope === "only_within_viewport" || opts.includeStableLocator === true;
      const decisions = new Map<string, Decision>();
      const depths = new Map<string, number>();
      const rootFrameId =
        typeof root?.frameId === "string" ? root.frameId : undefined;
      // Decide visibility level by level so a node's geometry probe is batched
      // with its siblings. Children still inherit the final parent visibility,
      // exactly as the per-node depth-first walk did.
      let level: Array<{
        node: any;
        parentVisible: boolean;
        depth: number;
        frameId?: string;
      }> = [{ node: root, parentVisible: true, depth: 0 }];
      while (level.length) {
        const current = level;
        level = [];
        const processed: Array<{ node: any; decision: Decision }> = [];
        const pending: Decision[] = [];
        for (const { node, parentVisible, depth, frameId } of current) {
          if (!node || decisions.has(node.nodeId)) continue;
          depths.set(node.nodeId, depth);
          const role = node.role?.value ?? "generic";
          const name = node.name?.value ?? "";
          const id = node.backendDOMNodeId;
          const visible = id ? true : parentVisible;
          const include =
            visible &&
            !node.ignored &&
            (!opts.interactiveOnly || interactiveRoles.has(role));
          const childFrameId =
            typeof node.frameId === "string" &&
            node.frameId !== "" &&
            node.frameId !== rootFrameId
              ? node.frameId
              : frameId;
          const decision: Decision = {
            role,
            name,
            id,
            visible,
            include,
            ...(childFrameId !== undefined ? { frameId: childFrameId } : {}),
          };
          decisions.set(node.nodeId, decision);
          processed.push({ node, decision });
          if (include && id && probe) pending.push(decision);
        }
        const results = pending.length
          ? await mapLimit(pending, probeConcurrency, async (decision) => {
              const { object } = await this.cdp("DOM.resolveNode", {
                backendNodeId: decision.id,
                objectGroup: "ego-snapshot",
              });
              if (!object?.objectId) return undefined;
              const { result } = await this.cdp("Runtime.callFunctionOn", {
                objectId: object.objectId,
                functionDeclaration: probeFunction,
                returnByValue: true,
              });
              return { value: result?.value };
            })
          : [];
        pending.forEach((decision, index) => {
          const probed = results[index];
          if (!probed) {
            if (scope === "only_within_viewport") decision.include = false;
            return;
          }
          if (scope === "only_within_viewport" && !probed.value?.visible) {
            decision.include = false;
            decision.visible = false;
          }
          if (opts.includeStableLocator) decision.loc = probed.value?.loc;
        });
        // Children inherit the parent's final visibility, after its probe.
        for (const { node, decision } of processed)
          for (const child of node.childIds ?? [])
            level.push({
              node: tree.get(child),
              parentVisible: decision.visible,
              depth: (depths.get(node.nodeId) ?? 0) + 1,
              ...(decision.frameId !== undefined
                ? { frameId: decision.frameId }
                : {}),
            });
      }
      const refs: Array<any> = [];
      const snapshotNodes: SnapshotNode[] = [];
      const lines: string[] = [];
      const records: DiffNode[] = [];
      const emitted = new Set<string>();
      const collect = Boolean(diffContext);
      let length = 0;
      const visit = (
        node: any,
        depth: number,
        parentKey: string | undefined,
        siblingIndex: number,
        ancestors: Array<{ role: string; name: string }>,
      ) => {
        if (!node || emitted.has(node.nodeId)) return;
        const decision = decisions.get(node.nodeId);
        if (!decision) return;
        emitted.add(node.nodeId);
        snapshotNodes.push({
          ...(decision.id === undefined ? {} : { backendNodeId: decision.id }),
          role: decision.role,
          name: decision.name,
          depth: depths.get(node.nodeId) ?? 0,
          ...(decision.frameId !== undefined
            ? { frameId: decision.frameId }
            : {}),
        });
        const key =
          decision.id !== undefined
            ? nodeKey(
                diffContext?.documentKey,
                decision.id,
                "",
                decision.frameId,
              )
            : nodeKey(
                diffContext?.documentKey,
                undefined,
                weakNodeKey(parentKey, decision.role, siblingIndex),
                decision.frameId,
              );
        let wrote = false;
        if (decision.include) {
          const line = `${"  ".repeat(depth)}${decision.role}${decision.name ? ` ${JSON.stringify(decision.name)}` : ""}${decision.id ? ` [ref=${decision.id}]` : ""}`;
          const nextLength = length + line.length + (lines.length ? 1 : 0);
          if (!opts.maxResultLength || nextLength <= opts.maxResultLength) {
            lines.push(line);
            length = nextLength;
            wrote = true;
            if (decision.id)
              refs.push({
                backendNodeId: decision.id,
                role: decision.role,
                name: decision.name,
                // Main-document refs must not carry a frameId: the SDK treats
                // that field as an iframe and tries to resolve its frame owner.
                frameProvenance: decision.frameId ? "frame" : "page",
                ...(decision.frameId ? { frameId: decision.frameId } : {}),
                ...(decision.loc ? { loc: decision.loc } : {}),
              });
            if (collect)
              records.push({
                key,
                ...(decision.id === undefined
                  ? {}
                  : { backendNodeId: decision.id }),
                ...(decision.frameId === undefined
                  ? {}
                  : { frameId: decision.frameId }),
                role: decision.role,
                name: decision.name,
                fields: axNodeFields(node),
                order: records.length,
                ...(parentKey === undefined ? {} : { parentKey }),
                ancestors: ancestors.slice(0, 2),
              });
          }
        }
        const childAncestors = wrote
          ? [{ role: decision.role, name: decision.name }, ...ancestors].slice(
              0,
              2,
            )
          : ancestors;
        const indices = new Map<string, number>();
        for (const child of node.childIds ?? []) {
          const childNode = tree.get(child);
          const role = childNode?.role?.value ?? "generic";
          const index = indices.get(role) ?? 0;
          indices.set(role, index + 1);
          visit(
            childNode,
            depth + (wrote ? 1 : 0),
            wrote ? key : parentKey,
            index,
            childAncestors,
          );
        }
      };
      const indices = new Map<string, number>();
      const rootRole = root.role?.value ?? "generic";
      indices.set(rootRole, 1);
      visit(root, 0, undefined, 0, []);
      await attachFingerprints(snapshotNodes, refs, this.cdp);
      const content = lines.join("\n");
      return withDiff(
        { content, refs },
        diffContext,
        collect ? records : undefined,
        false,
      );
    } catch (error) {
      if (error.error_code) throw error;
      throw egoError("EGO_SNAPSHOT_FAILED", error.message ?? String(error));
    } finally {
      await this.cdp("Runtime.releaseObjectGroup", {
        objectGroup: "ego-snapshot",
      }).catch(() => {});
    }
  }
}
