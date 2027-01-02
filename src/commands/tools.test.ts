import { describe, expect, it } from "vitest";
import { EXIT_CODES, runCli } from "../cli.js";
import {
  PLATFORM_TOOLS_PUBLIC_URL,
  PLATFORM_TOOLS_REFERENCE_MD,
  PLATFORM_TOOL_COUNTS,
  PLATFORM_TOOL_GROUPS,
} from "../platform-tools-catalog.js";
import { assertNoInternalCostLeak } from "../security.js";

const BANNED_PATTERNS = [
  /kitesurf/i,
  /perplexity/i,
  /parallel\.ai/i,
  /composio/i,
  /brave/i,
  /\bexa\b/i,
  /openrouter/i,
  /SpecialistDataDO/i,
  /\b3x\b/i,
  /markup/i,
];

function captureCli(argv: string[]) {
  let stdout = "";
  let stderr = "";
  return {
    run: () =>
      runCli(argv, {
        io: {
          stdout: (chunk) => {
            stdout += chunk;
          },
          stderr: (chunk) => {
            stderr += chunk;
          },
        },
        env: {},
      }),
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

describe("agenticos tools (offline)", () => {
  it("bundles the expected catalog counts, URL, and leak-free reference Markdown", () => {
    expect(PLATFORM_TOOL_COUNTS).toEqual({
      builtInTools: 39,
      connectors: 8,
      metered: 5,
      included: 42,
      total: 47,
    });
    expect(PLATFORM_TOOLS_PUBLIC_URL).toBe("https://developers.agenticos.hk/tool-library");
    expect(() => assertNoInternalCostLeak(PLATFORM_TOOLS_REFERENCE_MD)).not.toThrow();

    for (const pattern of BANNED_PATTERNS) {
      expect(PLATFORM_TOOLS_REFERENCE_MD).not.toMatch(pattern);
      expect(JSON.stringify(PLATFORM_TOOL_GROUPS)).not.toMatch(pattern);
    }
  });

  it("lists all built-in tools and connectors offline via --json", async () => {
    const cap = captureCli(["tools", "--json"]);
    expect(await cap.run()).toBe(EXIT_CODES.OK);
    expect(cap.stderr).toBe("");
    const parsed = JSON.parse(cap.stdout) as {
      ok: boolean;
      counts: { builtInTools: number; connectors: number; metered: number; total: number };
      items: Array<{ name: string }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.counts.builtInTools).toBe(39);
    expect(parsed.counts.connectors).toBe(8);
    expect(parsed.counts.metered).toBe(5);
    expect(parsed.items).toHaveLength(parsed.counts.total);
  });

  it("filters --metered to the exact 5 metered tools", async () => {
    const cap = captureCli(["tools", "--metered", "--json"]);
    expect(await cap.run()).toBe(EXIT_CODES.OK);
    const parsed = JSON.parse(cap.stdout) as { items: Array<{ name: string }> };
    expect(parsed.items.map((item) => item.name)).toEqual([
      "web_search",
      "fetch_url",
      "generate_pdf",
      "generate_image",
      "generate_video",
    ]);
  });

  it("filters --run-js and --capability offline", async () => {
    const runJsCap = captureCli(["tools", "--run-js", "--json"]);
    expect(await runJsCap.run()).toBe(EXIT_CODES.OK);
    const runJsParsed = JSON.parse(runJsCap.stdout) as { items: Array<{ runJs: boolean }> };
    expect(runJsParsed.items.length).toBeGreaterThan(10);
    expect(runJsParsed.items.every((item) => item.runJs)).toBe(true);

    const webCap = captureCli(["tools", "--capability", "webBrowsing", "--json"]);
    expect(await webCap.run()).toBe(EXIT_CODES.OK);
    const webParsed = JSON.parse(webCap.stdout) as { items: Array<{ name: string }> };
    expect(webParsed.items.map((item) => item.name)).toEqual(["web_search", "fetch_url"]);
  });

  it("renders detailed single-tool inspection with retail token charges and zero leaks", async () => {
    const cap = captureCli(["tools", "web_search"]);
    expect(await cap.run()).toBe(EXIT_CODES.OK);
    expect(cap.stdout).toContain("web_search — Read-only · run_js");
    expect(cap.stdout).toContain("User charge: ~3,000 tok");
    expect(cap.stdout).toContain("capabilities.webBrowsing");
    expect(cap.stdout).toContain("country");
    expect(cap.stdout).toContain("https://developers.agenticos.hk/tool-library");
    for (const pattern of BANNED_PATTERNS) {
      expect(cap.stdout).not.toMatch(pattern);
    }
    expect(() => assertNoInternalCostLeak(cap.stdout)).not.toThrow();
  });
});
