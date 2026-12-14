import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { assertNoInternalCostLeak } from "../security.js";
import {
  generateLocalSpecialistReply,
  loadSpecialistBundle,
  type LoadedSpecialistBundle,
} from "../specialist-runtime.js";

const MAX_BODY_BYTES = 1024 * 1024;
const MCP_PROTOCOL_VERSION = "2025-03-26";

const chatRequestSchema = z.strictObject({
  message: z.string().trim().min(1),
  threadId: z.string().trim().min(1).optional(),
  skill: z.string().trim().min(1).optional(),
});

const jsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
});

const askToolArgsSchema = z.object({
  message: z.string().trim().min(1),
  threadId: z.string().trim().min(1).optional(),
});

const runTaskToolArgsSchema = z.object({
  task: z.string().trim().min(1),
  skill: z.string().trim().min(1).optional(),
  inputs: z.record(z.string(), z.unknown()).optional(),
});

/** Options for `agenticos dev`. */
export type DevCommandOptions = {
  dir?: string | undefined;
  host?: string | undefined;
  port?: number | undefined;
};

/** Running local dev + Streamable HTTP MCP server handle with graceful `close()`. */
export type DevServerHandle = {
  host: string;
  port: number;
  url: string;
  mcpUrl: string;
  chatUrl: string;
  healthUrl: string;
  slug: string;
  roleId: string;
  close: () => Promise<void>;
};

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const json = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(json);
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message },
  };
}

function extractRpcId(rawBody: unknown): string | number | null {
  if (rawBody && typeof rawBody === "object" && !Array.isArray(rawBody) && "id" in rawBody) {
    const candidate = (rawBody as { id?: unknown }).id;
    if (typeof candidate === "string" || typeof candidate === "number" || candidate === null) {
      return candidate;
    }
  }
  return null;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    totalBytes += buffer.byteLength;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new Error("Request body exceeds 1 MiB limit");
    }
    chunks.push(buffer);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    throw new Error("Empty request body");
  }
  return JSON.parse(raw) as unknown;
}

function buildMcpTools(bundle: LoadedSpecialistBundle) {
  return [
    {
      name: "ask",
      description: `Ask ${bundle.manifest.name} (${bundle.manifest.roleId}) a domain question.`,
      inputSchema: {
        type: "object",
        properties: {
          message: { type: "string", description: "Question or prompt for the specialist" },
          threadId: { type: "string", description: "Optional conversation thread identifier" },
        },
        required: ["message"],
      },
    },
    {
      name: "run_task",
      description: `Execute a structured task using ${bundle.manifest.name}'s skills and checklists.`,
      inputSchema: {
        type: "object",
        properties: {
          task: { type: "string", description: "Structured task specification" },
          skill: { type: "string", description: "Optional skill path or title to prioritize" },
          inputs: { type: "object", description: "Optional structured task parameters" },
        },
        required: ["task"],
      },
    },
    {
      name: "list_skills",
      description: `List progressive skill playbooks bundled with ${bundle.manifest.name}.`,
      inputSchema: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  ];
}

function handleMcpToolCall(
  bundle: LoadedSpecialistBundle,
  id: string | number | null,
  params: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const toolName = typeof params?.name === "string" ? params.name : "";
  const rawArgs =
    params?.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
      ? (params.arguments as Record<string, unknown>)
      : {};

  if (toolName === "ask") {
    const parsed = askToolArgsSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return jsonRpcError(id, -32602, "Invalid arguments for 'ask': non-empty 'message' required");
    }
    const threadId = parsed.data.threadId ?? "default";
    const result = generateLocalSpecialistReply(bundle, parsed.data.message);
    assertNoInternalCostLeak(result, "mcp:ask");
    return {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: result.reply }],
        structuredContent: {
          roleId: bundle.manifest.roleId,
          threadId,
          skillsUsed: result.skillsUsed,
          estimatedTokens: result.estimatedTokens,
        },
      },
    };
  }

  if (toolName === "run_task") {
    const parsed = runTaskToolArgsSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return jsonRpcError(
        id,
        -32602,
        "Invalid arguments for 'run_task': non-empty 'task' required",
      );
    }
    const taskPrompt = parsed.data.inputs
      ? `${parsed.data.task}\nInputs: ${JSON.stringify(parsed.data.inputs)}`
      : parsed.data.task;
    const result = generateLocalSpecialistReply(bundle, taskPrompt, parsed.data.skill);
    assertNoInternalCostLeak(result, "mcp:run_task");
    return {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: result.reply }],
        structuredContent: {
          status: "done",
          roleId: bundle.manifest.roleId,
          task: parsed.data.task,
          skillsApplied: result.skillsUsed,
          estimatedTokens: result.estimatedTokens,
        },
      },
    };
  }

  if (toolName === "list_skills") {
    const skills = bundle.skills.map((skill) => ({
      path: skill.path,
      title: skill.title,
      bytes: Buffer.byteLength(skill.content, "utf8"),
    }));
    const text =
      skills.length > 0
        ? skills.map((skill) => `- ${skill.title} (${skill.path})`).join("\n")
        : "No skill playbooks configured.";
    return {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text }],
        structuredContent: {
          roleId: bundle.manifest.roleId,
          skills,
        },
      },
    };
  }

  return jsonRpcError(id, -32602, `Unknown tool: ${toolName}`);
}

async function handleRequest(
  bundle: LoadedSpecialistBundle,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const method = req.method ?? "GET";
  const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;

  if (method === "GET" && pathname === "/health") {
    sendJson(res, 200, {
      status: "ok",
      slug: bundle.manifest.slug,
      roleId: bundle.manifest.roleId,
      name: bundle.manifest.name,
      transport: "streamable-http",
      mcpEndpoint: "/mcp",
      chatEndpoint: "/chat",
    });
    return;
  }

  if (method === "POST" && pathname === "/chat") {
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : "Invalid JSON body" });
      return;
    }

    const parsed = chatRequestSchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, { error: "Request body must include non-empty 'message'" });
      return;
    }

    const threadId = parsed.data.threadId ?? "default";
    const output = generateLocalSpecialistReply(bundle, parsed.data.message, parsed.data.skill);
    assertNoInternalCostLeak(output, "dev:chat");
    sendJson(res, 200, {
      roleId: bundle.manifest.roleId,
      threadId,
      reply: output.reply,
      skillsUsed: output.skillsUsed,
      estimatedTokens: output.estimatedTokens,
    });
    return;
  }

  if (pathname === "/mcp") {
    if (method !== "POST") {
      sendJson(res, 405, { error: "Method not allowed; use POST /mcp for Streamable HTTP MCP" });
      return;
    }

    let rawBody: unknown;
    try {
      rawBody = await readJsonBody(req);
    } catch {
      sendJson(res, 400, jsonRpcError(null, -32700, "Parse error: invalid JSON payload"));
      return;
    }

    const rpc = jsonRpcRequestSchema.safeParse(rawBody);
    if (!rpc.success) {
      sendJson(
        res,
        400,
        jsonRpcError(extractRpcId(rawBody), -32600, "Invalid Request: expected JSON-RPC 2.0"),
      );
      return;
    }

    const { id, method: rpcMethod, params } = rpc.data;
    const isNotification = id === undefined;

    if (rpcMethod.startsWith("notifications/") && isNotification) {
      res.writeHead(202);
      res.end();
      return;
    }

    const responseId = id ?? null;
    if (rpcMethod === "initialize") {
      const sessionId = randomUUID();
      sendJson(
        res,
        200,
        {
          jsonrpc: "2.0",
          id: responseId,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: `agenticos-${bundle.manifest.slug}`,
              version: bundle.manifest.version ?? "0.1.0",
            },
          },
        },
        { "Mcp-Session-Id": sessionId },
      );
      return;
    }

    if (rpcMethod === "ping") {
      sendJson(res, 200, { jsonrpc: "2.0", id: responseId, result: {} });
      return;
    }

    if (rpcMethod === "tools/list") {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: responseId,
        result: {
          tools: buildMcpTools(bundle),
        },
      });
      return;
    }

    if (rpcMethod === "tools/call") {
      try {
        const result = handleMcpToolCall(bundle, responseId, params);
        sendJson(res, 200, result);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Internal tool execution error";
        sendJson(res, 200, jsonRpcError(responseId, -32603, message));
      }
      return;
    }

    sendJson(res, 200, jsonRpcError(responseId, -32601, `Method not found: ${rpcMethod}`));
    return;
  }

  sendJson(res, 404, { error: "Not found" });
}

/**
 * Start a local specialist HTTP + Streamable HTTP MCP development server.
 * Exposes `GET /health`, `POST /chat`, and `POST /mcp` with a clean `close()` handle.
 */
export async function startDevServer(options: DevCommandOptions = {}): Promise<DevServerHandle> {
  const bundle = loadSpecialistBundle(options.dir);
  const host = options.host?.trim() || "127.0.0.1";
  const requestedPort = options.port ?? 4310;

  const server: Server = createServer((req, res) => {
    void handleRequest(bundle, req, res).catch((error) => {
      const message = error instanceof Error ? error.message : "Internal server error";
      if (!res.headersSent) {
        sendJson(res, 500, { error: message });
      } else {
        res.end();
      }
    });
  });

  await new Promise<void>((resolveReady, rejectReady) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      rejectReady(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolveReady();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, host);
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Unable to resolve bound dev server address");
  }
  const boundPort = address.port;
  const baseUrl = `http://${host}:${boundPort}`;

  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = new Promise<void>((resolveClose, rejectClose) => {
      if (!server.listening) {
        resolveClose();
        return;
      }
      server.closeAllConnections?.();
      server.close((error) => {
        if (error) rejectClose(error);
        else resolveClose();
      });
    });
    return closePromise;
  };

  return {
    host,
    port: boundPort,
    url: baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    chatUrl: `${baseUrl}/chat`,
    healthUrl: `${baseUrl}/health`,
    slug: bundle.manifest.slug,
    roleId: bundle.manifest.roleId,
    close,
  };
}

/** Alias matching other command modules for `agenticos dev`. */
export const devCommand = startDevServer;
