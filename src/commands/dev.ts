import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { DEFAULT_API_URL, readCredentials, type ConfigLocationOptions } from "../config.js";
import { runPartnerFunctionLocally } from "../function-bundler.js";
import { MINI_APP_ASSET_NAME_RE, skillEntryPath } from "../manifest.js";
import { assertNoInternalCostLeak } from "../security.js";
import {
  generateLocalSpecialistReply,
  loadSpecialistBundle,
  withCompiledFunctionEntries,
  type LoadedSpecialistBundle,
} from "../specialist-runtime.js";
import { APP_STORAGE_LIMITS, type SpecialistStorageBundle } from "../storage.js";
import {
  DEV_MCP_PROMPTS,
  DEV_MCP_RESOURCE_TEMPLATES,
  SKILLS_EXTENSION_ID,
  buildDevMcpSkillsCatalog,
  getDevMcpPrompt,
} from "../dev-mcp-skills.js";
import { buildDevConsoleHtml } from "./dev-console.js";

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_TRACES = 50;
const MAX_HISTORY_TURNS = 20;
const MAX_TUNNEL_HOPS = 4;
const MAX_TUNNEL_RESPONSE_BYTES = 32_768;
const TUNNEL_TIMEOUT_MS = 10_000;
const MCP_PROTOCOL_VERSION = "2025-03-26";
const PLACEHOLDER_RE = /\{([a-zA-Z0-9_.-]+)\}/g;

/** Parsed `--tunnel` configuration mapping tool names (or `*`) to local URLs. */
export type ParsedTunnelConfig = {
  defaultBaseUrl?: string | undefined;
  byTool: Record<string, string>;
};

export function parseTunnelSpecs(specs: readonly string[] | undefined): ParsedTunnelConfig {
  const byTool: Record<string, string> = {};
  let defaultBaseUrl: string | undefined;
  if (!specs || specs.length === 0) return { byTool };

  for (const raw of specs) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx > 0 && !trimmed.slice(0, eqIdx).includes("://")) {
      const toolName = trimmed.slice(0, eqIdx).trim();
      const targetUrl = trimmed.slice(eqIdx + 1).trim();
      const probe = targetUrl.replace(PLACEHOLDER_RE, "probe");
      let parsed: URL;
      try {
        parsed = new URL(probe);
      } catch {
        throw new Error(`Invalid --tunnel URL for "${toolName}": ${targetUrl}`);
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`--tunnel URL must use http:// or https://: ${targetUrl}`);
      }
      byTool[toolName] = targetUrl;
    } else {
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw new Error(`Invalid --tunnel base URL: ${trimmed}`);
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`--tunnel base URL must use http:// or https://: ${trimmed}`);
      }
      defaultBaseUrl = trimmed.replace(/\/+$/, "");
    }
  }

  return { defaultBaseUrl, byTool };
}

const chatRequestSchema = z.strictObject({
  message: z.string().trim().min(1),
  threadId: z.string().trim().min(1).optional(),
  skill: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).max(160).optional(),
  reset: z.boolean().optional(),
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
  model: z.string().trim().min(1).max(160).optional(),
});

const runTaskToolArgsSchema = z.object({
  task: z.string().trim().min(1),
  skill: z.string().trim().min(1).optional(),
  inputs: z.record(z.string(), z.unknown()).optional(),
  model: z.string().trim().min(1).max(160).optional(),
});

/** Single recorded turn trace exposed by `GET /trace` and the Dev Console Trace tab. */
export type DevTurnTrace = {
  id: string;
  timestamp: string;
  channel: "chat" | "mcp:ask" | "mcp:run_task";
  threadId: string;
  mode: "cloud" | "offline";
  prompt: string;
  modelLabel?: string | undefined;
  tokensUsed?: number | undefined;
  latencyMs: number;
  toolsCalled: Array<{
    name: string;
    ok: boolean;
    latencyMs: number;
    summary?: string | undefined;
    steps?: unknown[] | undefined;
    resultStatus?: "complete" | "redacted" | "omitted" | undefined;
    resultJson?: string | undefined;
  }>;
  surfacesRendered: string[];
  canvasPublished: boolean;
  canvasSandboxWarnings: string[];
  error?: string | undefined;
};

/** Options for `agenticos dev`. */
export type DevCommandOptions = ConfigLocationOptions & {
  dir?: string | undefined;
  host?: string | undefined;
  port?: number | undefined;
  cloud?: boolean | undefined;
  watch?: boolean | undefined;
  model?: string | undefined;
  tunnels?: readonly string[] | undefined;
  apiUrl?: string | undefined;
  apiKey?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
};

/** Running local dev + Dev Console + Streamable HTTP MCP server handle with graceful `close()`. */
export type DevServerHandle = {
  host: string;
  port: number;
  mode: "cloud" | "offline";
  tunnelsActive: number;
  url: string;
  consoleUrl: string;
  mcpUrl: string;
  chatUrl: string;
  healthUrl: string;
  traceUrl: string;
  eventsUrl: string;
  miniAppUrl: string;
  slug: string;
  roleId: string;
  reload: () => { ok: boolean; error?: string | undefined; reloadCount: number };
  close: () => Promise<void>;
};

type PendingTunnelCall = {
  toolCallId: string;
  name: string;
  displayName: string;
  transport: "http_get" | "mcp";
  endpoint: string;
  arguments: Record<string, unknown>;
};

type CloudTurnResponse = {
  status?: "completed" | "tool_callback" | undefined;
  roleId: string;
  slug: string;
  reply?: string | undefined;
  pendingCalls?: PendingTunnelCall[] | undefined;
  continuationMessages?: unknown[] | undefined;
  modelLabel?: string | undefined;
  tokensUsed?: number | undefined;
  latencyMs?: number | undefined;
  toolsCalled?: DevTurnTrace["toolsCalled"];
  surfacesRendered?: string[];
  surfacePayloads?: unknown[];
  artifact?: unknown;
  canvasPublished?: boolean;
  canvasSandboxWarnings?: string[];
  runtimeError?: string | undefined;
};

type DevState = {
  bundle: LoadedSpecialistBundle;
  mode: "cloud" | "offline";
  apiUrl: string | null;
  authToken: string | null;
  defaultModel: string | undefined;
  tunnelConfig: ParsedTunnelConfig;
  fetchFn: typeof fetch;
  reloadCount: number;
  lastReloadAt: string;
  lastReloadError: string | null;
  traces: DevTurnTrace[];
  histories: Map<string, Array<{ role: "user" | "assistant"; content: string }>>;
  sseClients: Set<ServerResponse>;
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

function recordTrace(state: DevState, trace: DevTurnTrace): void {
  state.traces.push(trace);
  if (state.traces.length > MAX_TRACES) {
    state.traces.splice(0, state.traces.length - MAX_TRACES);
  }
}

function serializeBundleForCloud(bundle: LoadedSpecialistBundle): {
  manifest: LoadedSpecialistBundle["manifest"];
  files: Array<{ path: string; content: string }>;
} {
  const files: Array<{ path: string; content: string }> = [
    { path: bundle.manifest.promptFile, content: bundle.promptContent },
    ...bundle.skills.map((s) => ({ path: s.path, content: s.content })),
    ...bundle.knowledge.map((k) => ({ path: k.path, content: k.content })),
    ...bundle.templates.map((t) => ({ path: t.path, content: t.content })),
    ...bundle.functions.map((f) => ({ path: f.entry, content: f.content })),
    ...(bundle.miniApp ? [{ path: bundle.miniApp.entry, content: bundle.miniApp.content }] : []),
    ...(bundle.storage?.files ?? []),
    { path: bundle.manifest.evalsFile, content: bundle.evalsContent },
  ];
  return { manifest: withCompiledFunctionEntries(bundle.manifest), files };
}

function buildDevStorageSchema(storage: SpecialistStorageBundle, roleId: string) {
  const tables = new Map<
    string,
    {
      name: string;
      columns: Array<{
        name: string;
        type: string;
        nullable: boolean;
        hasDefault: boolean;
        default?: unknown;
        maxLength: number | null;
        enum: unknown[] | null;
        format: string | null;
      }>;
      indexes: Array<{ name: string; columns: string[]; unique: boolean }>;
      recordBytes: number;
      appendOnly: boolean;
      searchColumns: string[] | null;
    }
  >();

  for (const migration of storage.migrations) {
    for (const op of migration.operations) {
      if (op.op === "create_table") {
        tables.set(op.table, {
          name: op.table,
          columns: op.columns.map((c) => ({
            name: c.name,
            type: c.type,
            nullable: c.nullable,
            hasDefault: Object.hasOwn(c, "default"),
            ...(Object.hasOwn(c, "default") ? { default: c.default } : {}),
            maxLength: c.max_length ?? null,
            enum: c.enum ?? null,
            format: c.format ?? null,
          })),
          indexes: [],
          recordBytes: op.record_bytes ?? APP_STORAGE_LIMITS.defaultRecordBytes,
          appendOnly: storage.descriptor.tables?.[op.table]?.append_only === true,
          searchColumns:
            op.table === storage.descriptor.default_table
              ? (storage.descriptor.record_search_columns ?? null)
              : (storage.descriptor.tables?.[op.table]?.search_columns ?? null),
        });
      } else if (op.op === "add_column") {
        const tbl = tables.get(op.table);
        if (tbl) {
          tbl.columns.push({
            name: op.column.name,
            type: op.column.type,
            nullable: op.column.nullable,
            hasDefault: Object.hasOwn(op.column, "default"),
            ...(Object.hasOwn(op.column, "default") ? { default: op.column.default } : {}),
            maxLength: op.column.max_length ?? null,
            enum: op.column.enum ?? null,
            format: op.column.format ?? null,
          });
        }
      } else if (op.op === "create_index") {
        const tbl = tables.get(op.table);
        if (tbl) {
          tbl.indexes.push({ name: op.name, columns: op.columns, unique: op.unique });
        }
      }
    }
  }

  return {
    roleId,
    schemaVersion: storage.descriptor.schema_version,
    defaultTable: storage.descriptor.default_table,
    revision: 1,
    tables: [...tables.values()],
  };
}

function getTunneledToolNames(state: DevState): string[] {
  const names = new Set<string>(Object.keys(state.tunnelConfig.byTool));
  if (state.tunnelConfig.defaultBaseUrl) {
    for (const tool of state.bundle.manifest.tools) {
      if (typeof tool !== "string" && tool.endpoint) {
        names.add(tool.name);
      }
    }
  }
  return [...names];
}

function resolveTunnelTargetUrl(state: DevState, call: PendingTunnelCall): string | null {
  const mapped =
    state.tunnelConfig.byTool[call.displayName] ?? state.tunnelConfig.byTool[call.name];
  if (mapped) return mapped;
  if (state.tunnelConfig.defaultBaseUrl && call.endpoint) {
    const probe = call.endpoint.replace(PLACEHOLDER_RE, "__PARAM__");
    try {
      const parsed = new URL(probe);
      const rewritten = `${state.tunnelConfig.defaultBaseUrl}${parsed.pathname}${parsed.search}`;
      return rewritten.replaceAll("__PARAM__", (m) => m);
    } catch {
      return state.tunnelConfig.defaultBaseUrl;
    }
  }
  if (state.tunnelConfig.defaultBaseUrl && call.endpoint) {
    return `${state.tunnelConfig.defaultBaseUrl}/`;
  }
  return null;
}

function expandLocalTemplateUrl(template: string, args: Record<string, unknown>): string {
  const consumed = new Set<string>();
  const interpolated = template.replace(PLACEHOLDER_RE, (_full, key: string) => {
    consumed.add(key);
    const val = args[key];
    return typeof val === "string" || typeof val === "number" || typeof val === "boolean"
      ? encodeURIComponent(String(val))
      : "";
  });
  const url = new URL(interpolated);
  for (const [k, v] of [...url.searchParams.entries()]) {
    if (v === "") url.searchParams.delete(k);
  }
  for (const [k, v] of Object.entries(args)) {
    if (consumed.has(k)) continue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}

async function executeLocalTunnelCall(
  state: DevState,
  call: PendingTunnelCall,
): Promise<{
  toolCallId: string;
  name: string;
  ok: boolean;
  statusCode?: number;
  body: string;
  latencyMs: number;
}> {
  const startedAt = Date.now();
  const explicitTarget =
    state.tunnelConfig.byTool[call.displayName] ?? state.tunnelConfig.byTool[call.name];
  let targetUrl: string | null = explicitTarget ?? null;
  if (!targetUrl && state.tunnelConfig.defaultBaseUrl && call.endpoint) {
    const rawOriginMatch = /^https?:\/\/[^/?#]+/i.exec(call.endpoint);
    if (rawOriginMatch) {
      targetUrl = `${state.tunnelConfig.defaultBaseUrl}${call.endpoint.slice(rawOriginMatch[0].length)}`;
    } else {
      targetUrl = resolveTunnelTargetUrl(state, call);
    }
  }
  if (!targetUrl) {
    return {
      toolCallId: call.toolCallId,
      name: call.name,
      ok: false,
      statusCode: 502,
      body: JSON.stringify({ error: `No --tunnel target configured for tool "${call.name}".` }),
      latencyMs: Math.max(1, Date.now() - startedAt),
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("tunnel_timeout")), TUNNEL_TIMEOUT_MS);
  try {
    let response: Response;
    if (call.transport === "mcp") {
      response = await fetch(targetUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: call.toolCallId,
          method: "tools/call",
          params: {
            name: call.displayName || call.name,
            arguments: call.arguments,
          },
        }),
        signal: controller.signal,
      });
    } else {
      const expandedUrl = expandLocalTemplateUrl(targetUrl, call.arguments);
      response = await fetch(expandedUrl, {
        method: "GET",
        headers: { Accept: "application/json, text/plain;q=0.8" },
        signal: controller.signal,
      });
    }
    const text = await response.text();
    const boundedBody =
      Buffer.byteLength(text, "utf8") > MAX_TUNNEL_RESPONSE_BYTES
        ? `${text.slice(0, MAX_TUNNEL_RESPONSE_BYTES)}\n[... truncated at ${MAX_TUNNEL_RESPONSE_BYTES} bytes]`
        : text;
    return {
      toolCallId: call.toolCallId,
      name: call.name,
      ok: response.ok,
      statusCode: response.status,
      body: boundedBody,
      latencyMs: Math.max(1, Date.now() - startedAt),
    };
  } catch (error) {
    return {
      toolCallId: call.toolCallId,
      name: call.name,
      ok: false,
      statusCode: 502,
      body: JSON.stringify({
        error: error instanceof Error ? error.message : "Local tunnel request failed.",
      }),
      latencyMs: Math.max(1, Date.now() - startedAt),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function executeTurn(
  state: DevState,
  input: {
    channel: DevTurnTrace["channel"];
    message: string;
    threadId: string;
    skill?: string | undefined;
    model?: string | undefined;
    reset?: boolean | undefined;
  },
): Promise<{
  roleId: string;
  threadId: string;
  mode: "cloud" | "offline";
  reply: string;
  skillsUsed: string[];
  estimatedTokens: number;
  modelLabel?: string | undefined;
  tokensUsed?: number | undefined;
  latencyMs: number;
  toolsCalled: DevTurnTrace["toolsCalled"];
  surfacesRendered: string[];
  surfacePayloads: unknown[];
  artifact: unknown;
  canvasPublished: boolean;
  canvasSandboxWarnings: string[];
}> {
  const startedAt = Date.now();
  if (input.reset) {
    state.histories.delete(input.threadId);
  }

  if (state.mode === "cloud" && state.apiUrl && state.authToken) {
    const history = state.histories.get(input.threadId) ?? [];
    const { manifest, files } = serializeBundleForCloud(state.bundle);
    const model = input.model?.trim() || state.defaultModel;
    const tunneledTools = getTunneledToolNames(state);

    let data: CloudTurnResponse | null = null;
    let totalTokens = 0;
    const accumulatedTools: DevTurnTrace["toolsCalled"] = [];
    let tunnelContinuation:
      | {
          messages: unknown[];
          toolResults: Array<Awaited<ReturnType<typeof executeLocalTunnelCall>>>;
        }
      | undefined;

    for (let hop = 0; hop <= MAX_TUNNEL_HOPS; hop += 1) {
      const response = await state.fetchFn(`${state.apiUrl}/v2/partners/dev-session/turn`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${state.authToken}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          message: input.message,
          history,
          ...(model ? { model } : {}),
          ...(tunneledTools.length > 0 ? { tunneledTools } : {}),
          ...(tunnelContinuation ? { tunnelContinuation } : {}),
          manifest,
          files,
        }),
      });

      if (!response.ok) {
        let detail = `Cloud dev turn failed (HTTP ${response.status})`;
        try {
          const errJson = (await response.json()) as { error?: { message?: string } | string };
          if (typeof errJson.error === "string" && errJson.error) detail = errJson.error;
          else if (errJson.error && typeof errJson.error === "object" && errJson.error.message) {
            detail = errJson.error.message;
          }
        } catch {
          // Keep HTTP error cleanly.
        }
        recordTrace(state, {
          id: randomUUID(),
          timestamp: new Date().toISOString(),
          channel: input.channel,
          threadId: input.threadId,
          mode: "cloud",
          prompt: input.message,
          latencyMs: Math.max(1, Date.now() - startedAt),
          toolsCalled: accumulatedTools,
          surfacesRendered: [],
          canvasPublished: false,
          canvasSandboxWarnings: [],
          error: detail,
        });
        throw new Error(detail);
      }

      const raw = (await response.json()) as { ok?: boolean; data?: CloudTurnResponse };
      const step = (
        raw && typeof raw === "object" && "data" in raw && raw.data ? raw.data : raw
      ) as CloudTurnResponse;
      assertNoInternalCostLeak(step, "dev:cloud-turn");
      totalTokens += step.tokensUsed ?? 0;

      if (
        step.status === "tool_callback" &&
        Array.isArray(step.pendingCalls) &&
        step.pendingCalls.length > 0 &&
        Array.isArray(step.continuationMessages) &&
        hop < MAX_TUNNEL_HOPS
      ) {
        const localResults: Array<Awaited<ReturnType<typeof executeLocalTunnelCall>>> = [];
        for (const call of step.pendingCalls) {
          const res = await executeLocalTunnelCall(state, call);
          localResults.push(res);
          accumulatedTools.push({
            name: `${call.name} (tunnel)`,
            ok: res.ok,
            latencyMs: res.latencyMs,
            summary: res.body.slice(0, 180),
          });
        }
        tunnelContinuation = {
          messages: step.continuationMessages,
          toolResults: localResults,
        };
        continue;
      }

      data = step;
      if (Array.isArray(step.toolsCalled)) {
        accumulatedTools.push(...step.toolsCalled);
      }
      break;
    }

    if (!data) {
      throw new Error("Exceeded maximum local tunnel callback hops.");
    }

    const replyText = data.reply || "";
    const nextHistory = [
      ...history,
      { role: "user" as const, content: input.message },
      { role: "assistant" as const, content: replyText },
    ].slice(-MAX_HISTORY_TURNS);
    state.histories.set(input.threadId, nextHistory);

    const latencyMs = Math.max(1, Date.now() - startedAt);
    const toolsCalled = accumulatedTools;
    const surfacesRendered = data.surfacesRendered ?? [];
    const canvasPublished = Boolean(data.canvasPublished);
    const canvasSandboxWarnings = data.canvasSandboxWarnings ?? [];
    const tokensUsed = totalTokens || (data.tokensUsed ?? 0);

    recordTrace(state, {
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      channel: input.channel,
      threadId: input.threadId,
      mode: "cloud",
      prompt: input.message,
      modelLabel: data.modelLabel,
      tokensUsed,
      latencyMs,
      toolsCalled,
      surfacesRendered,
      canvasPublished,
      canvasSandboxWarnings,
      ...(data.runtimeError ? { error: data.runtimeError } : {}),
    });

    return {
      roleId: data.roleId || state.bundle.manifest.roleId,
      threadId: input.threadId,
      mode: "cloud",
      reply: replyText,
      skillsUsed: state.bundle.skills.map((s) => s.path),
      estimatedTokens: tokensUsed,
      modelLabel: data.modelLabel,
      tokensUsed,
      latencyMs,
      toolsCalled,
      surfacesRendered,
      surfacePayloads: data.surfacePayloads ?? [],
      artifact: data.artifact ?? null,
      canvasPublished,
      canvasSandboxWarnings,
    };
  }

  const output = generateLocalSpecialistReply(state.bundle, input.message, input.skill);
  assertNoInternalCostLeak(output, "dev:chat");
  const latencyMs = Math.max(1, Date.now() - startedAt);
  recordTrace(state, {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    channel: input.channel,
    threadId: input.threadId,
    mode: "offline",
    prompt: input.message,
    modelLabel: "local-stub",
    tokensUsed: output.estimatedTokens,
    latencyMs,
    toolsCalled: [],
    surfacesRendered: [],
    canvasPublished: false,
    canvasSandboxWarnings: [],
  });
  return {
    roleId: state.bundle.manifest.roleId,
    threadId: input.threadId,
    mode: "offline",
    reply: output.reply,
    skillsUsed: output.skillsUsed,
    estimatedTokens: output.estimatedTokens,
    modelLabel: "local-stub",
    tokensUsed: output.estimatedTokens,
    latencyMs,
    toolsCalled: [],
    surfacesRendered: [],
    surfacePayloads: [],
    artifact: null,
    canvasPublished: false,
    canvasSandboxWarnings: [],
  };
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
          model: { type: "string", description: "Optional model override in cloud mode" },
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
          model: { type: "string", description: "Optional model override in cloud mode" },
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

async function handleMcpToolCall(
  state: DevState,
  id: string | number | null,
  params: Record<string, unknown> | undefined,
): Promise<Record<string, unknown>> {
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
    const result = await executeTurn(state, {
      channel: "mcp:ask",
      message: parsed.data.message,
      threadId,
      model: parsed.data.model,
    });
    assertNoInternalCostLeak(result, "mcp:ask");
    return {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: result.reply }],
        structuredContent: {
          roleId: result.roleId,
          threadId: result.threadId,
          mode: result.mode,
          skillsUsed: result.skillsUsed,
          estimatedTokens: result.estimatedTokens,
          ...(result.toolsCalled.length > 0 ? { toolsCalled: result.toolsCalled } : {}),
          ...(result.canvasPublished ? { canvasPublished: true, artifact: result.artifact } : {}),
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
    const result = await executeTurn(state, {
      channel: "mcp:run_task",
      message: taskPrompt,
      threadId: "default",
      skill: parsed.data.skill,
      model: parsed.data.model,
    });
    assertNoInternalCostLeak(result, "mcp:run_task");
    return {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: result.reply }],
        structuredContent: {
          status: "done",
          roleId: result.roleId,
          mode: result.mode,
          task: parsed.data.task,
          skillsApplied: result.skillsUsed,
          estimatedTokens: result.estimatedTokens,
          ...(result.toolsCalled.length > 0 ? { toolsCalled: result.toolsCalled } : {}),
        },
      },
    };
  }

  if (toolName === "list_skills") {
    const skills = state.bundle.skills.map((skill) => ({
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
          roleId: state.bundle.manifest.roleId,
          skills,
        },
      },
    };
  }

  return jsonRpcError(id, -32602, `Unknown tool: ${toolName}`);
}

async function handleRequest(
  state: DevState,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const method = req.method ?? "GET";
  const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;

  if (method === "GET" && (pathname === "/" || pathname === "/console")) {
    const tunnelCount = getTunneledToolNames(state).length;
    const html = buildDevConsoleHtml({
      slug: state.bundle.manifest.slug,
      roleId: state.bundle.manifest.roleId,
      name: state.bundle.manifest.name,
      mode: state.mode,
      tunnelCount,
      ...(state.bundle.miniApp
        ? {
            miniApp: {
              title: state.bundle.miniApp.title,
              ...(state.bundle.miniApp.titleZh ? { titleZh: state.bundle.miniApp.titleZh } : {}),
              entry: state.bundle.miniApp.entry,
              ...(state.bundle.miniApp.autoOpen !== undefined
                ? { autoOpen: state.bundle.miniApp.autoOpen }
                : {}),
            },
          }
        : {}),
    });
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(html);
    return;
  }

  if (method === "GET" && pathname === "/mini-app") {
    if (!state.bundle.miniApp) {
      sendJson(res, 200, { available: false, miniApp: null });
      return;
    }
    const assetsMap: Record<string, string> = {};
    for (const asset of state.bundle.miniApp.assets ?? []) {
      assetsMap[asset.name] = `/mini-app/assets/${encodeURIComponent(asset.name)}`;
    }
    sendJson(res, 200, {
      available: true,
      miniApp: {
        title: state.bundle.miniApp.title,
        ...(state.bundle.miniApp.titleZh ? { titleZh: state.bundle.miniApp.titleZh } : {}),
        entry: state.bundle.miniApp.entry,
        autoOpen: Boolean(state.bundle.miniApp.autoOpen),
        html: state.bundle.miniApp.content,
        ...(Object.keys(assetsMap).length > 0 ? { assets: assetsMap } : {}),
        ...(state.bundle.functions.length > 0
          ? { functions: state.bundle.functions.map((f) => f.name) }
          : {}),
        appStorage: Boolean(state.bundle.manifest.capabilities?.appStorage && state.bundle.storage),
        qrScanner: state.bundle.manifest.capabilities?.qrScanner === true,
        ...(state.bundle.manifest.mcpBridge ? { mcpBridge: state.bundle.manifest.mcpBridge } : {}),
        ...(state.bundle.storage
          ? {
              storageSchema: buildDevStorageSchema(
                state.bundle.storage.bundle,
                state.bundle.manifest.roleId,
              ),
            }
          : {}),
      },
    });
    return;
  }

  if (method === "GET" && pathname.startsWith("/mini-app/assets/")) {
    const assetName = decodeURIComponent(pathname.slice("/mini-app/assets/".length)).trim();
    if (!MINI_APP_ASSET_NAME_RE.test(assetName) || assetName.includes("..")) {
      sendJson(res, 400, { error: "Invalid asset name" });
      return;
    }
    const asset = state.bundle.miniApp?.assets?.find((a) => a.name === assetName);
    if (!asset) {
      sendJson(res, 404, { error: "Mini-App asset not found" });
      return;
    }
    res.writeHead(200, {
      "Content-Type": asset.contentType,
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "cross-origin",
      "Cache-Control": "no-store",
    });
    res.end(Buffer.from(asset.bytes));
    return;
  }

  if (method === "POST" && pathname.startsWith("/mini-app/functions/")) {
    const fnName = decodeURIComponent(pathname.slice("/mini-app/functions/".length)).trim();
    const fn = state.bundle.functions.find((item) => item.name === fnName);
    if (!fn) {
      sendJson(res, 404, {
        ok: false,
        error: `Function "${fnName}" is not declared on this specialist.`,
      });
      return;
    }
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      sendJson(res, 400, {
        ok: false,
        error: error instanceof Error ? error.message : "Invalid JSON body",
      });
      return;
    }
    const rawArgs =
      body && typeof body === "object" && !Array.isArray(body) && "args" in body
        ? (body as { args?: unknown }).args
        : {};
    if (
      rawArgs !== undefined &&
      (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs))
    ) {
      sendJson(res, 400, { ok: false, error: "Function args must be a JSON object." });
      return;
    }
    const result = await runPartnerFunctionLocally({
      name: fn.name,
      code: fn.content,
      args: (rawArgs as Record<string, unknown> | undefined) ?? {},
      allowedHosts: fn.allowedHosts,
      fetchImpl: state.fetchFn,
    });
    sendJson(res, 200, result);
    return;
  }

  if (method === "GET" && pathname === "/health") {
    const tunneledTools = getTunneledToolNames(state);
    sendJson(res, 200, {
      status: "ok",
      slug: state.bundle.manifest.slug,
      roleId: state.bundle.manifest.roleId,
      name: state.bundle.manifest.name,
      transport: "streamable-http",
      mode: state.mode,
      tunneledTools,
      hasMiniApp: Boolean(state.bundle.miniApp),
      reloadCount: state.reloadCount,
      lastReloadAt: state.lastReloadAt,
      lastReloadError: state.lastReloadError,
      consoleUrl: "/",
      mcpEndpoint: "/mcp",
      chatEndpoint: "/chat",
      traceEndpoint: "/trace",
      miniAppEndpoint: "/mini-app",
    });
    return;
  }

  if (method === "GET" && pathname === "/trace") {
    const payload = {
      slug: state.bundle.manifest.slug,
      roleId: state.bundle.manifest.roleId,
      mode: state.mode,
      reloadCount: state.reloadCount,
      lastReloadError: state.lastReloadError,
      traces: state.traces,
    };
    assertNoInternalCostLeak(payload, "dev:trace");
    sendJson(res, 200, payload);
    return;
  }

  if (method === "GET" && pathname === "/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    });
    res.write(": connected\n\n");
    state.sseClients.add(res);
    req.on("close", () => {
      state.sseClients.delete(res);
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
    try {
      const output = await executeTurn(state, {
        channel: "chat",
        message: parsed.data.message,
        threadId,
        skill: parsed.data.skill,
        model: parsed.data.model,
        reset: parsed.data.reset,
      });
      sendJson(res, 200, output);
    } catch (error) {
      sendJson(res, 502, {
        error: error instanceof Error ? error.message : "Dev chat execution failed",
      });
    }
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
              resources: { subscribe: false, listChanged: false },
              prompts: { listChanged: false },
              extensions: {
                [SKILLS_EXTENSION_ID]: {},
              },
              experimental: {
                [SKILLS_EXTENSION_ID]: {},
              },
            },
            serverInfo: {
              name: `agenticos-${state.bundle.manifest.slug}`,
              version: state.bundle.manifest.version ?? "0.1.0",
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
          tools: buildMcpTools(state.bundle),
        },
      });
      return;
    }

    if (rpcMethod === "tools/call") {
      try {
        const result = await handleMcpToolCall(state, responseId, params);
        sendJson(res, 200, result);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Internal tool execution error";
        sendJson(res, 200, jsonRpcError(responseId, -32603, message));
      }
      return;
    }

    if (rpcMethod === "skills/list") {
      const catalog = buildDevMcpSkillsCatalog(state.bundle);
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: responseId,
        result: {
          skills: catalog.skills,
        },
      });
      return;
    }

    if (rpcMethod === "skills/get") {
      const uri = typeof params?.uri === "string" ? params.uri.trim() : "";
      if (!uri) {
        sendJson(res, 200, jsonRpcError(responseId, -32602, "Invalid params: 'uri' is required"));
        return;
      }
      const catalog = buildDevMcpSkillsCatalog(state.bundle);
      const skill = catalog.skillByUri.get(uri);
      if (!skill) {
        sendJson(res, 200, jsonRpcError(responseId, -32602, `No skill is served at ${uri}`));
        return;
      }
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: responseId,
        result: { skill },
      });
      return;
    }

    if (rpcMethod === "resources/list") {
      const catalog = buildDevMcpSkillsCatalog(state.bundle);
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: responseId,
        result: {
          resources: catalog.resources,
        },
      });
      return;
    }

    if (rpcMethod === "resources/templates/list") {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: responseId,
        result: {
          resourceTemplates: DEV_MCP_RESOURCE_TEMPLATES,
        },
      });
      return;
    }

    if (rpcMethod === "resources/read") {
      const uri = typeof params?.uri === "string" ? params.uri.trim() : "";
      if (!uri) {
        sendJson(res, 200, jsonRpcError(responseId, -32602, "Invalid params: 'uri' is required"));
        return;
      }
      const catalog = buildDevMcpSkillsCatalog(state.bundle);
      const text = catalog.textByUri.get(uri);
      if (text === undefined) {
        sendJson(res, 200, jsonRpcError(responseId, -32002, `Resource not found: ${uri}`));
        return;
      }
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: responseId,
        result: {
          contents: [
            {
              uri,
              mimeType: "text/markdown",
              text,
            },
          ],
        },
      });
      return;
    }

    if (rpcMethod === "prompts/list") {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: responseId,
        result: {
          prompts: DEV_MCP_PROMPTS,
        },
      });
      return;
    }

    if (rpcMethod === "prompts/get") {
      const name = typeof params?.name === "string" ? params.name.trim() : "";
      if (!name) {
        sendJson(res, 200, jsonRpcError(responseId, -32602, "Invalid params: 'name' is required"));
        return;
      }
      const promptArgs =
        params?.arguments &&
        typeof params.arguments === "object" &&
        !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      const prompt = getDevMcpPrompt(state.bundle, name, promptArgs);
      if (!prompt) {
        sendJson(res, 200, jsonRpcError(responseId, -32602, `Unknown prompt: ${name}`));
        return;
      }
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: responseId,
        result: prompt,
      });
      return;
    }

    sendJson(res, 200, jsonRpcError(responseId, -32601, `Method not found: ${rpcMethod}`));
    return;
  }

  sendJson(res, 404, { error: "Not found" });
}

function broadcastReload(
  state: DevState,
  payload: { ok: boolean; reloadCount: number; error?: string | undefined },
): void {
  const frame = `event: reload\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of state.sseClients) {
    try {
      client.write(frame);
    } catch {
      state.sseClients.delete(client);
    }
  }
}

/**
 * Start a local specialist HTTP + Dev Console + Streamable HTTP MCP server.
 * Supports optional cloud-backed remote execution (`cloud: true`) against
 * `POST /v2/partners/dev-session/turn` and file-watching hot-reload.
 */
export async function startDevServer(options: DevCommandOptions = {}): Promise<DevServerHandle> {
  const initialBundle = loadSpecialistBundle(options.dir);
  const env = options.env ?? process.env;
  const creds = options.cloud
    ? readCredentials({ configDir: options.configDir, env, profile: options.profile })
    : null;
  const authToken = options.cloud
    ? options.apiKey?.trim() ||
      env.AGENTICOS_API_KEY?.trim() ||
      creds?.apiKey ||
      creds?.sessionToken ||
      null
    : null;
  const mode: "cloud" | "offline" = options.cloud && authToken ? "cloud" : "offline";
  const apiUrl =
    mode === "cloud"
      ? (
          options.apiUrl?.trim() ||
          env.AGENTICOS_API_URL?.trim() ||
          creds?.apiUrl ||
          DEFAULT_API_URL
        ).replace(/\/+$/, "")
      : null;

  const tunnelConfig = parseTunnelSpecs(options.tunnels);
  const state: DevState = {
    bundle: initialBundle,
    mode,
    apiUrl,
    authToken,
    defaultModel: options.model?.trim() || undefined,
    tunnelConfig,
    fetchFn: options.fetchImpl ?? fetch,
    reloadCount: 0,
    lastReloadAt: new Date().toISOString(),
    lastReloadError: null,
    traces: [],
    histories: new Map(),
    sseClients: new Set(),
  };

  const reload = (): { ok: boolean; error?: string | undefined; reloadCount: number } => {
    try {
      state.bundle = loadSpecialistBundle(options.dir);
      state.reloadCount += 1;
      state.lastReloadAt = new Date().toISOString();
      state.lastReloadError = null;
      broadcastReload(state, { ok: true, reloadCount: state.reloadCount });
      return { ok: true, reloadCount: state.reloadCount };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      state.lastReloadError = msg;
      broadcastReload(state, { ok: false, reloadCount: state.reloadCount, error: msg });
      return { ok: false, error: msg, reloadCount: state.reloadCount };
    }
  };

  const watchers: FSWatcher[] = [];
  let debounceTimer: NodeJS.Timeout | null = null;
  if (options.watch === true) {
    const scheduleReload = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        reload();
      }, 120);
    };
    const rootDir = initialBundle.rootDir;
    let recursiveAttached = false;
    try {
      watchers.push(watch(rootDir, { recursive: true }, scheduleReload));
      recursiveAttached = true;
    } catch {
      recursiveAttached = false;
    }
    if (!recursiveAttached) {
      const watchDirs = new Set<string>([rootDir]);
      for (const rel of [
        initialBundle.manifest.promptFile,
        initialBundle.manifest.evalsFile,
        ...initialBundle.manifest.skills.map(skillEntryPath),
        ...(initialBundle.manifest.knowledge ?? []),
        ...(initialBundle.manifest.templates ?? []),
        ...(initialBundle.manifest.functions ?? []).map((f) => f.entry),
        ...initialBundle.functions.flatMap((f) => f.importedFiles ?? []),
        ...(initialBundle.manifest.miniApp ? [initialBundle.manifest.miniApp.entry] : []),
        ...(initialBundle.manifest.miniApp?.assets ?? []),
        ...(initialBundle.storage?.files.map((f) => f.path) ?? []),
        ...(initialBundle.manifest.avatar ? [initialBundle.manifest.avatar] : []),
      ]) {
        watchDirs.add(dirname(resolve(rootDir, rel)));
      }
      for (const dirPath of watchDirs) {
        if (!existsSync(dirPath)) continue;
        try {
          watchers.push(watch(dirPath, scheduleReload));
        } catch {
          // Non-fatal if a subdirectory cannot be watched.
        }
      }
    }
  }

  const host = options.host?.trim() || "127.0.0.1";
  const requestedPort = options.port ?? 4310;

  const server: Server = createServer((req, res) => {
    void handleRequest(state, req, res).catch((error) => {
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
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      for (const watcher of watchers) {
        try {
          watcher.close();
        } catch {
          // Ignore close errors.
        }
      }
      watchers.length = 0;
      for (const client of state.sseClients) {
        try {
          client.end();
        } catch {
          // Ignore.
        }
      }
      state.sseClients.clear();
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
    mode,
    tunnelsActive: getTunneledToolNames(state).length,
    url: baseUrl,
    consoleUrl: `${baseUrl}/`,
    mcpUrl: `${baseUrl}/mcp`,
    chatUrl: `${baseUrl}/chat`,
    healthUrl: `${baseUrl}/health`,
    traceUrl: `${baseUrl}/trace`,
    eventsUrl: `${baseUrl}/events`,
    miniAppUrl: `${baseUrl}/mini-app`,
    slug: state.bundle.manifest.slug,
    roleId: state.bundle.manifest.roleId,
    reload,
    close,
  };
}

/** Alias matching other command modules for `agenticos dev`. */
export const devCommand = startDevServer;
