import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startDevServer, type DevServerHandle } from "./commands/dev.js";
import { initCommand } from "./commands/init.js";
import { DEV_SKILL_URI, SKILLS_EXTENSION_ID } from "./dev-mcp-skills.js";
import { PLATFORM_TOOLS_REFERENCE_MD } from "./platform-tools-catalog.js";
import { assertNoInternalCostLeak } from "./security.js";

const tempDirs: string[] = [];
const handles: DevServerHandle[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aos-partner-dev-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (handles.length > 0) {
    const handle = handles.pop();
    if (handle) await handle.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("dev server + Streamable HTTP MCP round-trip", () => {
  it("serves GET /health, POST /chat, and Streamable HTTP MCP initialize, tools/list, and tools/call", async () => {
    const workspace = makeTempDir();
    const specialistDir = join(workspace, "grant-helper");
    initCommand({
      slug: "grant-helper",
      targetDir: specialistDir,
      name: "Grant Helper",
      category: "finance",
    });

    const server = await startDevServer({ dir: specialistDir, host: "127.0.0.1", port: 0 });
    handles.push(server);

    // 1. Health endpoint
    const healthRes = await fetch(server.healthUrl);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as {
      status: string;
      slug: string;
      roleId: string;
      transport: string;
    };
    expect(healthJson).toMatchObject({
      status: "ok",
      slug: "grant-helper",
      roleId: "grant-helper",
      transport: "streamable-http",
    });

    // 2. Interactive /chat endpoint
    const chatRes = await fetch(server.chatUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Audit my BUD fund checklist", threadId: "t_local_1" }),
    });
    expect(chatRes.status).toBe(200);
    const chatJson = (await chatRes.json()) as {
      roleId: string;
      threadId: string;
      reply: string;
      estimatedTokens: number;
    };
    expect(chatJson.roleId).toBe("grant-helper");
    expect(chatJson.threadId).toBe("t_local_1");
    expect(chatJson.reply).toContain("Grant Helper");
    expect(chatJson.estimatedTokens).toBeGreaterThan(0);
    assertNoInternalCostLeak(chatJson, "dev-chat-response");

    // 3. Streamable HTTP MCP initialize
    const initRes = await fetch(server.mcpUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "vitest-mcp-client", version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get("mcp-session-id")).toBeTruthy();
    const initJson = (await initRes.json()) as {
      jsonrpc: string;
      id: number;
      result: {
        protocolVersion: string;
        serverInfo: { name: string };
        capabilities: { tools: { listChanged: boolean } };
      };
    };
    expect(initJson.jsonrpc).toBe("2.0");
    expect(initJson.id).toBe(1);
    expect(initJson.result.serverInfo.name).toBe("agenticos-grant-helper");

    // 4. notifications/initialized notification
    const notifyRes = await fetch(server.mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notifyRes.status).toBe(202);

    // 5. tools/list
    const listRes = await fetch(server.mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(listJson.result.tools.map((tool) => tool.name)).toEqual([
      "ask",
      "run_task",
      "list_skills",
    ]);

    // 6. tools/call -> ask
    const askRes = await fetch(server.mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "ask",
          arguments: { message: "What documents are needed?" },
        },
      }),
    });
    expect(askRes.status).toBe(200);
    const askJson = (await askRes.json()) as {
      result: {
        content: Array<{ type: string; text: string }>;
        structuredContent: { roleId: string; estimatedTokens: number };
      };
    };
    expect(askJson.result.content[0]?.text).toContain("Grant Helper");
    expect(askJson.result.structuredContent.roleId).toBe("grant-helper");
    assertNoInternalCostLeak(askJson, "mcp-ask-response");

    // 7. tools/call -> run_task
    const taskRes = await fetch(server.mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "run_task",
          arguments: { task: "Verify SME application budget", inputs: { amountHkd: 450000 } },
        },
      }),
    });
    expect(taskRes.status).toBe(200);
    const taskJson = (await taskRes.json()) as {
      result: {
        content: Array<{ type: string; text: string }>;
        structuredContent: { status: string; skillsApplied: string[] };
      };
    };
    expect(taskJson.result.structuredContent.status).toBe("done");
    expect(taskJson.result.structuredContent.skillsApplied).toEqual(["skills/checklist.md"]);
    assertNoInternalCostLeak(taskJson, "mcp-run-task-response");

    // 8. tools/call -> list_skills
    const skillsRes = await fetch(server.mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "list_skills",
          arguments: {},
        },
      }),
    });
    expect(skillsRes.status).toBe(200);
    const skillsJson = (await skillsRes.json()) as {
      result: {
        structuredContent: {
          skills: Array<{ path: string; title: string }>;
        };
      };
    };
    expect(skillsJson.result.structuredContent.skills).toHaveLength(1);
    expect(skillsJson.result.structuredContent.skills[0]?.path).toBe("skills/checklist.md");

    // 9. Negative MCP / HTTP error paths & idempotent close()
    const getMcpRes = await fetch(server.mcpUrl, { method: "GET" });
    expect(getMcpRes.status).toBe(405);

    const parseErrRes = await fetch(server.mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad-json",
    });
    expect(parseErrRes.status).toBe(400);
    expect((await parseErrRes.json()) as { error: { code: number } }).toMatchObject({
      error: { code: -32700 },
    });

    const invalidReqRes = await fetch(server.mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "1.0", id: "req-42" }),
    });
    expect(invalidReqRes.status).toBe(400);
    expect(await invalidReqRes.json()).toMatchObject({
      jsonrpc: "2.0",
      id: "req-42",
      error: { code: -32600 },
    });

    const unknownMethodRes = await fetch(server.mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "resources/unknown" }),
    });
    expect(unknownMethodRes.status).toBe(200);
    expect(await unknownMethodRes.json()).toMatchObject({
      id: 99,
      error: { code: -32601 },
    });

    const unknownToolRes = await fetch(server.mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 100,
        method: "tools/call",
        params: { name: "nonexistent_tool", arguments: {} },
      }),
    });
    expect(unknownToolRes.status).toBe(200);
    expect(await unknownToolRes.json()).toMatchObject({
      id: 100,
      error: { code: -32602 },
    });

    // Graceful + idempotent shutdown
    await server.close();
    await server.close();
    handles.pop();
    await expect(fetch(server.healthUrl)).rejects.toThrow();
  });

  it("serves Dev Console UI, supports cloud-mode multi-turn + Canvas + /trace + MCP forwarding, and hot-reloads safely", async () => {
    const workspace = makeTempDir();
    const specialistDir = join(workspace, "cloud-dev-bot");
    initCommand({
      slug: "cloud-dev-bot",
      targetDir: specialistDir,
      name: "Cloud Dev Bot",
      category: "operations",
    });

    const seenBodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v2/partners/dev-session/turn")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seenBodies.push(body);
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              roleId: "cloud-dev-bot",
              slug: "cloud-dev-bot",
              reply: `Cloud reply #${seenBodies.length}`,
              modelLabel: "gemini-2.5-flash",
              tokensUsed: 120,
              latencyMs: 55,
              toolsCalled: [{ name: "search_items", ok: true, latencyMs: 18, summary: "2 items", resultStatus: "redacted", resultJson: '{"items":"[redacted]"}' }],
              surfacesRendered: ["metrics"],
              surfacePayloads: [{ kind: "metrics", title: "KPIs", fallbackText: "Score: 98" }],
              artifact: {
                id: "art_dev_1",
                kind: "html",
                title: "Summary Report",
                html: "<!doctype html><html><body><h1>Report</h1></body></html>",
                version: 1,
              },
              canvasPublished: true,
              canvasSandboxWarnings: [],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const server = await startDevServer({
      dir: specialistDir,
      host: "127.0.0.1",
      port: 0,
      cloud: true,
      watch: false,
      apiUrl: "https://api.example.test",
      apiKey: ["aosk", "live", "devserverkey1234"].join("_"),
      fetchImpl: mockFetch,
    });
    handles.push(server);
    expect(server.mode).toBe("cloud");

    // 1. Dev Console HTML with strict opaque sandbox iframes + production CSP parity
    const consoleRes = await fetch(server.consoleUrl);
    expect(consoleRes.status).toBe(200);
    const consoleHtml = await consoleRes.text();
    expect(consoleHtml).toContain("Cloud Dev Bot");
    expect(consoleHtml).toContain('sandbox="allow-scripts allow-modals allow-downloads"');
    expect(consoleHtml).not.toContain("allow-same-origin");
    expect(consoleHtml).toContain("'wasm-unsafe-eval' blob:");
    expect(consoleHtml).toContain("worker-src blob:");
    expect(consoleHtml).toContain("connect-src 'none'");

    // 2. First cloud /chat turn
    const chat1 = await fetch(server.chatUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "First turn", threadId: "t_cloud_1" }),
    });
    expect(chat1.status).toBe(200);
    const chat1Json = (await chat1.json()) as {
      mode: string;
      reply: string;
      canvasPublished: boolean;
      toolsCalled: Array<{ name: string }>;
      artifact: { title: string } | null;
    };
    expect(chat1Json.mode).toBe("cloud");
    expect(chat1Json.reply).toBe("Cloud reply #1");
    expect(chat1Json.canvasPublished).toBe(true);
    expect(chat1Json.toolsCalled[0]?.name).toBe("search_items");
    expect(chat1Json.artifact?.title).toBe("Summary Report");

    // 3. Hot-reload valid edit + second turn receives updated prompt & history
    const promptPath = join(specialistDir, "prompts/system.md");
    writeFileSync(promptPath, `${readFileSync(promptPath, "utf8")}\nHOT_RELOAD_MARKER\n`, "utf8");
    const reloadOk = server.reload();
    expect(reloadOk.ok).toBe(true);
    expect(reloadOk.reloadCount).toBe(1);

    const chat2 = await fetch(server.chatUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Second turn", threadId: "t_cloud_1" }),
    });
    expect(chat2.status).toBe(200);
    expect((seenBodies[1]?.history as Array<{ role: string }>)?.length).toBe(2);
    const sentFiles = seenBodies[1]?.files as Array<{ path: string; content: string }>;
    expect(sentFiles.find((f) => f.path === "prompts/system.md")?.content).toContain(
      "HOT_RELOAD_MARKER",
    );

    // 4. Malformed reload retains last good bundle and reports error cleanly
    writeFileSync(join(specialistDir, "agenticos.specialist.json"), "{not-valid-json", "utf8");
    const reloadBad = server.reload();
    expect(reloadBad.ok).toBe(false);
    expect(reloadBad.error).toBeTruthy();

    // 5. MCP ask routes through cloud dev-session runner using retained good bundle
    const mcpRes = await fetch(server.mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "ask", arguments: { message: "Via MCP" } },
      }),
    });
    expect(mcpRes.status).toBe(200);
    const mcpJson = (await mcpRes.json()) as { result: { content: Array<{ text: string }> } };
    expect(mcpJson.result.content[0]?.text).toBe("Cloud reply #3");

    // 6. GET /trace exposes structured traces and lastReloadError
    const traceRes = await fetch(server.traceUrl);
    expect(traceRes.status).toBe(200);
    const traceJson = (await traceRes.json()) as {
      mode: string;
      reloadCount: number;
      lastReloadError: string | null;
      traces: Array<{ channel: string; toolsCalled: Array<{ name: string }> }>;
    };
    expect(traceJson.mode).toBe("cloud");
    expect(traceJson.reloadCount).toBe(1);
    expect(traceJson.lastReloadError).toBeTruthy();
    expect(traceJson.traces).toHaveLength(3);
    expect(traceJson.traces[0]?.toolsCalled[0]).toMatchObject({
      resultStatus: "redacted",
      resultJson: '{"items":"[redacted]"}',
    });
    assertNoInternalCostLeak(traceJson, "dev-trace");
  });

  it("relays --tunnel tool_callback turns to a real local HTTP API and resumes cloud turn", async () => {
    const http = await import("node:http");
    const root = makeTempDir();
    initCommand({ slug: "tunnel-demo", targetDir: root, template: "tool-api" });

    // Start local mock API server on an ephemeral port
    const localRequests: string[] = [];
    const localApi = http.createServer((req, res) => {
      localRequests.push(req.url ?? "/");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ items: [{ id: "local-1", title: "Fresh Local Row" }] }));
    });
    await new Promise<void>((resolveReady) => localApi.listen(0, "127.0.0.1", resolveReady));
    const localAddr = localApi.address();
    const localPort = typeof localAddr === "object" && localAddr ? localAddr.port : 0;

    let cloudStep = 0;
    const mockCloudFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (!url.includes("/v2/partners/dev-session/turn")) {
        return fetch(input, init);
      }
      cloudStep += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        tunneledTools?: string[];
        tunnelContinuation?: { toolResults: Array<{ body: string; ok: boolean }> };
      };
      if (cloudStep === 1) {
        expect(body.tunneledTools).toContain("search_items");
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              status: "tool_callback",
              roleId: "tunnel-demo",
              slug: "tunnel-demo",
              tokensUsed: 30,
              pendingCalls: [
                {
                  toolCallId: "tc_1",
                  name: "search_items",
                  displayName: "search_items",
                  transport: "http_get",
                  endpoint: "https://api.example.com/v1/items?q={query}",
                  arguments: { query: "coffee" },
                },
              ],
              continuationMessages: [{ role: "user", content: "find coffee" }],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      const resumedBody = body.tunnelContinuation?.toolResults[0]?.body ?? "";
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            status: "completed",
            roleId: "tunnel-demo",
            slug: "tunnel-demo",
            reply: `Local API returned: ${resumedBody}`,
            tokensUsed: 25,
            modelLabel: "mock-cloud",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const server = await startDevServer({
      dir: root,
      port: 0,
      cloud: true,
      watch: false,
      apiUrl: "https://api.example.test",
      apiKey: "aosk_test_key",
      tunnels: [`http://127.0.0.1:${localPort}`],
      fetchImpl: mockCloudFetch,
    });

    try {
      const healthRes = await fetch(server.healthUrl);
      const health = (await healthRes.json()) as { tunneledTools: string[] };
      expect(health.tunneledTools).toContain("search_items");

      const consoleHtml = await (await fetch(server.consoleUrl)).text();
      expect(consoleHtml).toContain("Tunnel (1)");

      const chatRes = await fetch(server.chatUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "find coffee" }),
      });
      expect(chatRes.status).toBe(200);
      const chat = (await chatRes.json()) as { reply: string; tokensUsed: number };
      expect(localRequests).toEqual(["/v1/items?q=coffee"]);
      expect(chat.reply).toContain("Fresh Local Row");
      expect(chat.tokensUsed).toBe(55);
    } finally {
      await server.close();
      await new Promise<void>((resolveClose) => localApi.close(() => resolveClose()));
    }
  });

  it("serializes bundled miniApp for cloud dev turns, exposes live /mini-app + hot-reload, and renders Mini-App tab with window.agenticosCanvas bridge", async () => {
    const workspace = makeTempDir();
    const specialistDir = join(workspace, "mini-dev-studio");
    initCommand({
      slug: "mini-dev-studio",
      targetDir: specialistDir,
      name: "Mini Dev Studio",
      template: "mini-app",
    });

    const seenCloudBodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v2/partners/dev-session/turn")) {
        seenCloudBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              status: "completed",
              roleId: "mini-dev-studio",
              slug: "mini-dev-studio",
              reply: "Mini-App cloud reply.",
              modelLabel: "test-cloud",
              tokensUsed: 42,
              latencyMs: 12,
              toolsCalled: [],
              surfacesRendered: [],
              surfacePayloads: [],
              artifact: null,
              canvasPublished: false,
              canvasSandboxWarnings: [],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const server = await startDevServer({
      dir: specialistDir,
      host: "127.0.0.1",
      port: 0,
      cloud: true,
      watch: false,
      apiUrl: "https://api.example.test",
      apiKey: "aosk_live_minidevk1234",
      fetchImpl: mockFetch,
    });
    handles.push(server);

    // 1. /health advertises Mini-App availability and endpoint
    const healthRes = await fetch(server.healthUrl);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as {
      hasMiniApp: boolean;
      miniAppEndpoint: string;
    };
    expect(healthJson.hasMiniApp).toBe(true);
    expect(healthJson.miniAppEndpoint).toBe("/mini-app");

    // 2. GET /mini-app returns the local app/index.html and updates on hot-reload
    const miniAppRes1 = await fetch(server.miniAppUrl);
    expect(miniAppRes1.status).toBe(200);
    const miniAppJson1 = (await miniAppRes1.json()) as {
      available: boolean;
      miniApp: { title: string; entry: string; autoOpen: boolean; html: string };
    };
    expect(miniAppJson1.available).toBe(true);
    expect(miniAppJson1.miniApp.entry).toBe("app/index.html");
    expect(miniAppJson1.miniApp.autoOpen).toBe(true);
    expect(miniAppJson1.miniApp.html).toContain("Calculate Estimate");

    const miniAppPath = join(specialistDir, "app/index.html");
    writeFileSync(
      miniAppPath,
      `${readFileSync(miniAppPath, "utf8")}\n<!-- MINIAPP_RELOAD_TOKEN -->\n`,
      "utf8",
    );
    expect(server.reload().ok).toBe(true);
    const miniAppJson2 = (await (await fetch(server.miniAppUrl)).json()) as {
      miniApp: { html: string };
    };
    expect(miniAppJson2.miniApp.html).toContain("MINIAPP_RELOAD_TOKEN");

    // 3. Dev Console renders the Mini-App tab, strict zero-CDN CSP/sandbox, Option A tokens, and full agenticosCanvas bridge
    const consoleHtml = await (await fetch(server.consoleUrl)).text();
    expect(consoleHtml).toContain('id="tabMiniApp"');
    expect(consoleHtml).toContain('id="miniAppFrame"');
    expect(consoleHtml).toContain('sandbox="allow-scripts allow-modals allow-downloads"');
    expect(consoleHtml).not.toContain("cdn.tailwindcss.com");
    expect(consoleHtml).not.toContain("unpkg.com");
    expect(consoleHtml).not.toContain("cdn.jsdelivr.net");
    expect(consoleHtml).toContain("script-src 'unsafe-inline' 'self' 'wasm-unsafe-eval' blob:");
    expect(consoleHtml).toContain("style-src 'unsafe-inline' 'self'");
    expect(consoleHtml).toContain("font-src data: 'self'");
    expect(consoleHtml).toContain("worker-src blob:");
    expect(consoleHtml).toContain("--color-paper:#fafafa");
    expect(consoleHtml).toContain("--color-ink:#18181b");
    expect(consoleHtml).toContain("--color-act:#f5b544");
    expect(consoleHtml).toContain("window.agenticosCanvas=");
    expect(consoleHtml).toContain("artifact:activeArtifact");
    expect(consoleHtml).toContain("reportResult:reportResult");
    expect(consoleHtml).toContain("renderMedia:renderMedia");
    expect(consoleHtml).toContain("agenticos:canvas-action");
    expect(consoleHtml).toContain("agenticos:canvas-storage");
    expect(consoleHtml).toContain("agenticos:canvas-call-function");
    expect(consoleHtml).toContain("agenticos:host-message");
    expect(consoleHtml).toContain("Send to Mini-App");

    // 4. Cloud dev turn serializes app/index.html inside files[]
    const chatRes = await fetch(server.chatUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Open the tool" }),
    });
    expect(chatRes.status).toBe(200);
    const sentFiles = seenCloudBodies[0]?.files as Array<{ path: string; content: string }>;
    const sentMiniApp = sentFiles.find((f) => f.path === "app/index.html");
    expect(sentMiniApp).toBeDefined();
    expect(sentMiniApp?.content).toContain("MINIAPP_RELOAD_TOKEN");
  });

  it("exposes SEP-2640 skills/list, skills/get, resources/list, resources/templates/list, resources/read, and prompts over local /mcp", async () => {
    const workspace = makeTempDir();
    const specialistDir = join(workspace, "skills-dev-bot");
    initCommand({
      slug: "skills-dev-bot",
      targetDir: specialistDir,
      name: "Skills Dev Bot",
      category: "operations",
    });

    const server = await startDevServer({ dir: specialistDir, host: "127.0.0.1", port: 0 });
    handles.push(server);

    const rpc = async (id: number, method: string, params: Record<string, unknown> = {}) => {
      const res = await fetch(server.mcpUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        result?: Record<string, unknown>;
        error?: { code: number; message: string };
      };
    };

    // 1. initialize advertises resources, prompts, and SEP-2640 skills capability
    const init = await rpc(1, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "vitest-skills", version: "1.0.0" },
    });
    const caps = init.result?.capabilities as Record<string, unknown>;
    expect(caps.resources).toBeDefined();
    expect(caps.prompts).toBeDefined();
    expect((caps.extensions as Record<string, unknown>)?.[SKILLS_EXTENSION_ID]).toBeDefined();

    // 2. skills/list exposes built-in dev skill + local bundled specialist skill
    const skillsList = await rpc(2, "skills/list");
    const skills = (skillsList.result?.skills ?? []) as Array<{
      uri: string;
      frontmatter: { name: string; description: string };
      resources: Array<{ uri: string; digest: string; size: number }>;
    }>;
    const uris = skills.map((s) => s.uri);
    expect(uris).toContain(DEV_SKILL_URI);
    expect(uris).toContain("skill://specialists/skills-dev-bot/checklist/SKILL.md");

    // 3. skills/get returns full skill entry + reference resources
    const devSkillGet = await rpc(3, "skills/get", { uri: DEV_SKILL_URI });
    const devSkill = devSkillGet.result?.skill as {
      uri: string;
      resources: Array<{ uri: string }>;
    };
    expect(devSkill.uri).toBe(DEV_SKILL_URI);
    expect(devSkill.resources.map((r) => r.uri)).toEqual(
      expect.arrayContaining([
        DEV_SKILL_URI,
        "skill://agenticos-specialist-dev/references/chat-surfaces.md",
        "skill://agenticos-specialist-dev/references/visual-standards.md",
        "skill://agenticos-specialist-dev/references/tool-architecture.md",
        "skill://agenticos-specialist-dev/references/platform-tools.md",
      ]),
    );

    const missingSkillGet = await rpc(4, "skills/get", {
      uri: "skill://specialists/skills-dev-bot/missing/SKILL.md",
    });
    expect(missingSkillGet.error?.code).toBe(-32602);

    // 4. resources/list, resources/templates/list, and resources/read
    const resTemplates = await rpc(5, "resources/templates/list");
    expect(resTemplates.result?.resourceTemplates).toEqual([
      expect.objectContaining({ uriTemplate: "skill://{+path}" }),
    ]);

    const resList = await rpc(6, "resources/list");
    const resUris = ((resList.result?.resources ?? []) as Array<{ uri: string }>).map((r) => r.uri);
    expect(resUris).toContain("skill://agenticos-specialist-dev/references/visual-standards.md");
    expect(resUris).toContain("skill://agenticos-specialist-dev/references/platform-tools.md");
    expect(resUris).toContain("skill://specialists/skills-dev-bot/checklist/SKILL.md");

    const refRead = await rpc(7, "resources/read", {
      uri: "skill://agenticos-specialist-dev/references/visual-standards.md",
    });
    const refContents = (refRead.result?.contents ?? []) as Array<{ uri: string; text: string }>;
    expect(refContents[0]?.text).toContain("#fafafa");
    expect(refContents[0]?.text).toContain("512x512");

    const platformToolsRef = await rpc(72, "resources/read", {
      uri: "skill://agenticos-specialist-dev/references/platform-tools.md",
    });
    const platformToolsText =
      ((platformToolsRef.result?.contents ?? []) as Array<{ text: string }>)[0]?.text ?? "";
    expect(platformToolsText).toBe(PLATFORM_TOOLS_REFERENCE_MD);
    expect(() => assertNoInternalCostLeak(platformToolsText)).not.toThrow();

    const toolArchRef = await rpc(73, "resources/read", {
      uri: "skill://agenticos-specialist-dev/references/tool-architecture.md",
    });
    const toolArchText =
      ((toolArchRef.result?.contents ?? []) as Array<{ text: string }>)[0]?.text ?? "";
    for (const expected of [
      "whatsappInbox",
      "qrScanner",
      "asyncMediaRender",
      "mcpBridge",
      "email",
      "googleDrive",
      "analytics",
      "references/platform-tools.md",
    ]) {
      expect(toolArchText).toContain(expected);
    }
    expect(toolArchText).not.toMatch(
      /SpecialistDataDO|kitesurf|perplexity|parallel\.ai|composio|brave|\bexa\b|openrouter/i,
    );
    expect(() => assertNoInternalCostLeak(toolArchText)).not.toThrow();

    // Hot-reload updates local bundled skill read live via resources/read
    writeFileSync(
      join(specialistDir, "skills/checklist.md"),
      "# Live Updated Checklist\n- Verify Option A tokens.\n",
      "utf8",
    );
    expect(server.reload().ok).toBe(true);
    const localSkillRead = await rpc(8, "resources/read", {
      uri: "skill://specialists/skills-dev-bot/checklist/SKILL.md",
    });
    const localContents = (localSkillRead.result?.contents ?? []) as Array<{ text: string }>;
    expect(localContents[0]?.text).toContain("name: checklist");
    expect(localContents[0]?.text).toContain("Verify Option A tokens.");

    const missingResRead = await rpc(9, "resources/read", {
      uri: "skill://agenticos-specialist-dev/references/does-not-exist.md",
    });
    expect(missingResRead.error?.code).toBe(-32002);

    // 5. prompts/list and prompts/get
    const promptsList = await rpc(10, "prompts/list");
    const promptNames = ((promptsList.result?.prompts ?? []) as Array<{ name: string }>).map(
      (p) => p.name,
    );
    expect(promptNames).toEqual(["design-specialist", "review-specialist-bundle"]);

    const designPrompt = await rpc(11, "prompts/get", {
      name: "design-specialist",
      arguments: { goal: "Build a bilingual HK tax estimator", locale: "zh-HK" },
    });
    const designMessages = (designPrompt.result?.messages ?? []) as Array<{
      role: string;
      content: { type: string; text: string };
    }>;
    expect(designMessages[0]?.role).toBe("user");
    expect(designMessages[0]?.content.text).toContain("Build a bilingual HK tax estimator");
    expect(designMessages[0]?.content.text).toContain("skill://agenticos-specialist-dev/SKILL.md");

    const reviewPrompt = await rpc(12, "prompts/get", {
      name: "review-specialist-bundle",
      arguments: { focus: "sandbox" },
    });
    const reviewMessages = (reviewPrompt.result?.messages ?? []) as Array<{
      content: { text: string };
    }>;
    expect(reviewMessages[0]?.content.text).toContain("skills-dev-bot");
    expect(reviewMessages[0]?.content.text).toContain("sandbox");
  });
});
