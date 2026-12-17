import { DEFAULT_API_URL, readCredentials, type ConfigLocationOptions } from "../config.js";
import { CliError, EXIT_CODES } from "../errors.js";
import { loadManifest } from "../manifest.js";
import { assertNoInternalCostLeak } from "../security.js";

/** Default production AgenticOS MCP endpoint for specialist invocation. */
export const DEFAULT_MCP_URL = "https://mcp.agenticos.hk/specialists";

const MCP_PROTOCOL_VERSION = "2025-03-26";
const MAX_POLL_WAIT_MS = 60_000;

/** Options for `agenticos test`. */
export type TestCommandOptions = ConfigLocationOptions & {
  prompt: string;
  dir?: string | undefined;
  slug?: string | undefined;
  thread?: string | undefined;
  draft?: boolean | undefined;
  mcpUrl?: string | undefined;
  apiUrl?: string | undefined;
  apiKey?: string | undefined;
  model?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
  sleepImpl?: ((ms: number) => Promise<void>) | undefined;
};

/** Structured result returned by `testCommand`. */
export type TestCommandResult = {
  roleId: string;
  specialistId?: string | undefined;
  status: string;
  text: string;
  threadId?: string | undefined;
  runId?: string | undefined;
  weightedTokens?: number | undefined;
  canvasUrl?: string | undefined;
  previewUrl: string;
  mcpUrl: string;
  artifact?: unknown;
};

function defaultMcpUrlForApiUrl(apiUrl: string | undefined): string {
  if (!apiUrl || apiUrl === DEFAULT_API_URL) {
    return DEFAULT_MCP_URL;
  }
  return `${apiUrl.replace(/\/+$/, "")}/mcp/specialists`;
}

function parseJsonRpcEnvelope(
  rawText: string,
  contentType: string | null,
): Record<string, unknown> {
  const isSse = contentType?.toLowerCase().includes("text/event-stream") ?? false;
  if (!isSse) {
    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid JSON-RPC response.");
    }
    return parsed as Record<string, unknown>;
  }

  let lastRpc: Record<string, unknown> | null = null;
  const blocks = rawText.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart());
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed: unknown = JSON.parse(payload);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if ("result" in obj || "error" in obj) {
          lastRpc = obj;
        }
      }
    } catch {
      // Ignore non-JSON SSE keepalive frames.
    }
  }
  if (!lastRpc) {
    throw new Error("MCP stream ended without a JSON-RPC result payload.");
  }
  return lastRpc;
}

function extractMcpToolPayload(rpc: Record<string, unknown>): Record<string, unknown> {
  if (rpc.error && typeof rpc.error === "object") {
    const err = rpc.error as { message?: unknown; code?: unknown };
    throw new CliError(
      EXIT_CODES.RUNTIME_ERROR,
      typeof err.message === "string" ? err.message : `MCP JSON-RPC error (${String(err.code)})`,
      rpc.error,
    );
  }

  const result = rpc.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new CliError(EXIT_CODES.RUNTIME_ERROR, "Malformed MCP tool call response.");
  }
  const resObj = result as {
    isError?: unknown;
    structuredContent?: unknown;
    content?: Array<{ type?: unknown; text?: unknown }>;
  };

  let payload: Record<string, unknown> | null = null;
  if (
    resObj.structuredContent &&
    typeof resObj.structuredContent === "object" &&
    !Array.isArray(resObj.structuredContent)
  ) {
    payload = resObj.structuredContent as Record<string, unknown>;
  } else if (Array.isArray(resObj.content)) {
    for (const part of resObj.content) {
      if (part?.type === "text" && typeof part.text === "string") {
        try {
          const parsed: unknown = JSON.parse(part.text);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            payload = parsed as Record<string, unknown>;
            break;
          }
        } catch {
          payload = { status: "done", text: part.text };
          break;
        }
      }
    }
  }

  if (!payload) {
    throw new CliError(EXIT_CODES.RUNTIME_ERROR, "MCP tool returned no readable payload.");
  }

  if (resObj.isError === true || payload.ok === false) {
    const code = typeof payload.code === "string" ? payload.code : "mcp_error";
    const msg =
      typeof payload.message === "string" ? payload.message : `MCP tool failed (${code}).`;
    const exitCode =
      code === "unauthenticated" || code === "invalid_token" || code === "role_forbidden"
        ? EXIT_CODES.AUTH_ERROR
        : EXIT_CODES.RUNTIME_ERROR;
    throw new CliError(exitCode, msg, payload);
  }

  return payload;
}

async function callMcpTool(
  fetchFn: typeof fetch,
  mcpUrl: string,
  authToken: string,
  rpcId: number,
  toolName: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await fetchFn(mcpUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${authToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: rpcId,
      method: "tools/call",
      params: {
        name: toolName,
        arguments: args,
      },
    }),
  });

  if (response.status === 401 || response.status === 403) {
    throw new CliError(
      EXIT_CODES.AUTH_ERROR,
      `Authentication failed on MCP endpoint (HTTP ${response.status}). Run "agenticos login" to re-authenticate.`,
    );
  }
  const rawText = await response.text();
  if (!response.ok) {
    throw new CliError(
      EXIT_CODES.RUNTIME_ERROR,
      `MCP request failed (HTTP ${response.status}): ${rawText.slice(0, 240)}`,
    );
  }

  const rpc = parseJsonRpcEnvelope(rawText, response.headers.get("content-type"));
  return extractMcpToolPayload(rpc);
}

/**
 * Execute a live cloud test turn against a specialist (including unpublished `draft` and
 * `pending_review` specialists owned by the caller) over Streamable HTTP MCP.
 */
export async function testCommand(options: TestCommandOptions): Promise<TestCommandResult> {
  const prompt = options.prompt.trim();
  if (!prompt) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      'Usage: agenticos test "<prompt>" [--dir <path>] [--slug <roleId>]',
    );
  }

  const credentials = readCredentials(options);
  const authToken = options.apiKey?.trim() || credentials?.apiKey || credentials?.sessionToken;
  if (!authToken) {
    throw new CliError(
      EXIT_CODES.AUTH_ERROR,
      'Authentication required: run "agenticos login" or pass --api-key <aosk_...>',
    );
  }

  let roleId = options.slug?.trim();
  if (!roleId) {
    const loaded = loadManifest(options.dir);
    roleId = loaded.manifest.roleId;
  }

  const mcpUrl = (
    options.mcpUrl?.trim() || defaultMcpUrlForApiUrl(options.apiUrl?.trim() || credentials?.apiUrl)
  ).replace(/\/+$/, "");
  const previewUrl = `https://chat.agenticos.hk/r/${encodeURIComponent(roleId)}${options.draft ? "?draft=1" : ""}`;
  const fetchFn = options.fetchImpl ?? fetch;
  const sleep = options.sleepImpl ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  let payload = await callMcpTool(fetchFn, mcpUrl, authToken, 1, "call_specialist", {
    role_id: roleId,
    message: prompt,
    ...(options.thread?.trim() ? { thread_id: options.thread.trim() } : {}),
    ...(options.model?.trim() ? { model: options.model.trim() } : {}),
    ...(options.draft ? { draft: true } : {}),
    wait_seconds: 45,
  });

  const startedAt = Date.now();
  let rpcId = 2;
  while (
    payload.status === "running" &&
    typeof payload.run_id === "string" &&
    Date.now() - startedAt < MAX_POLL_WAIT_MS
  ) {
    const pollAfterMs =
      typeof payload.poll_after_ms === "number" && payload.poll_after_ms > 0
        ? Math.min(5_000, Math.max(500, payload.poll_after_ms))
        : 2_000;
    await sleep(pollAfterMs);
    payload = await callMcpTool(fetchFn, mcpUrl, authToken, rpcId, "get_run_status", {
      run_id: payload.run_id,
    });
    rpcId += 1;
  }

  if (payload.status === "failed") {
    const msg =
      typeof payload.error_message === "string"
        ? payload.error_message
        : typeof payload.message === "string"
          ? payload.message
          : "Specialist test run failed.";
    throw new CliError(EXIT_CODES.RUNTIME_ERROR, msg, payload);
  }

  const replyText =
    typeof payload.text === "string"
      ? payload.text
      : typeof payload.result_summary === "string"
        ? payload.result_summary
        : "";
  assertNoInternalCostLeak(replyText, "test-reply");

  return {
    roleId: typeof payload.role_id === "string" ? payload.role_id : roleId,
    ...(typeof payload.specialist_id === "string" ? { specialistId: payload.specialist_id } : {}),
    status: typeof payload.status === "string" ? payload.status : "done",
    text: replyText,
    ...(typeof payload.thread_id === "string" ? { threadId: payload.thread_id } : {}),
    ...(typeof payload.run_id === "string" ? { runId: payload.run_id } : {}),
    ...(typeof payload.weighted_tokens === "number"
      ? { weightedTokens: payload.weighted_tokens }
      : {}),
    ...(typeof payload.canvas_url === "string" ? { canvasUrl: payload.canvas_url } : {}),
    previewUrl,
    mcpUrl,
    ...(payload.artifact !== undefined && payload.artifact !== null
      ? { artifact: payload.artifact }
      : {}),
  };
}
