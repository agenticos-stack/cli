import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startDevServer, type DevServerHandle } from "./commands/dev.js";
import { initCommand } from "./commands/init.js";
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
});
