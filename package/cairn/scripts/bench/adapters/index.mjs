import { createBrowserUseAdapter } from "./browser-use.mjs";
import { createChromeDevtoolsMcpAdapter } from "./chrome-devtools-mcp.mjs";
import { createLightpandaCdpAdapter } from "./lightpanda-cdp.mjs";
import { createStagehandAdapter } from "./stagehand.mjs";

export const COMPETITOR_REGISTRY = Object.freeze({
  "chrome-devtools-mcp": Object.freeze({
    id: "chrome-devtools-mcp",
    label: "Chrome DevTools MCP",
    transport: "stdio-mcp",
    npmPackage: "chrome-devtools-mcp",
    factory: createChromeDevtoolsMcpAdapter,
  }),
  stagehand: Object.freeze({
    id: "stagehand",
    label: "Stagehand",
    transport: "cdp-local-browser",
    npmPackage: "@browserbasehq/stagehand",
    factory: createStagehandAdapter,
  }),
  "browser-use": Object.freeze({
    id: "browser-use",
    label: "browser-use",
    transport: "playwright-dom-service",
    npmPackage: "browser-use",
    factory: createBrowserUseAdapter,
  }),
  "lightpanda-cdp": Object.freeze({
    id: "lightpanda-cdp",
    label: "Lightpanda CDP",
    transport: "raw-cdp-websocket",
    npmPackage: "@lightpanda/browser-linux-x64",
    factory: createLightpandaCdpAdapter,
  }),
});

/**
 * Create a normalized competitor adapter by name.
 */
export function createCompetitorAdapter(name, options = {}) {
  const key = String(name ?? "").trim();
  const entry = COMPETITOR_REGISTRY[key];
  if (!entry) {
    const supported = Object.keys(COMPETITOR_REGISTRY).join(", ");
    throw new Error(
      `Unsupported competitor adapter "${key}". Supported: ${supported}`,
    );
  }
  return entry.factory(options);
}

export {
  createBrowserUseAdapter,
  createChromeDevtoolsMcpAdapter,
  createLightpandaCdpAdapter,
  createStagehandAdapter,
};
