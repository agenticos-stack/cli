import { readApiErrorMessage, resolvePartnerAuth, unwrapApiEnvelope } from "./partner-api.js";
import type { ConfigLocationOptions } from "../config.js";
import { CliError, EXIT_CODES } from "../errors.js";
import { loadManifest } from "../manifest.js";
import { assertNoInternalCostLeak } from "../security.js";

export type LogsWindow = "24h" | "7d" | "30d";
export type LogsStatusFilter = "all" | "done" | "failed";

export type SpecialistLogEntry = {
  id: string;
  channel: "chat" | "mcp" | "guest";
  status: "queued" | "running" | "done" | "failed";
  latencyMs: number | null;
  weightedTokens: number;
  errorCategory: string | null;
  createdAt: number;
  completedAt: number | null;
};

export type SpecialistToolMetric = {
  toolName: string;
  toolKind: "function" | "tool";
  totalCalls: number;
  okCalls: number;
  failedCalls: number;
  successRate: number;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  topErrorCategory: string | null;
};

export type SpecialistLogsSummary = {
  window: LogsWindow;
  totalRuns: number;
  doneRuns: number;
  failedRuns: number;
  successRate: number;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  avgWeightedTokens: number;
  byChannel: { chat: number; mcp: number; guest: number };
  topErrors: Array<{ category: string; count: number }>;
  toolMetrics?: SpecialistToolMetric[] | undefined;
};

export type LogsCommandOptions = ConfigLocationOptions & {
  slug?: string | undefined;
  dir?: string | undefined;
  window?: string | undefined;
  status?: string | undefined;
  limit?: string | undefined;
  apiUrl?: string | undefined;
  apiKey?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
};

export type LogsCommandResult = {
  specialistId: string;
  slug: string;
  summary: SpecialistLogsSummary;
  runs: SpecialistLogEntry[];
};

function resolveTargetSlug(options: LogsCommandOptions): string {
  if (options.slug?.trim()) return options.slug.trim();
  const loaded = loadManifest(options.dir);
  return loaded.manifest.slug;
}

/**
 * Fetch anonymized run reliability, latency, and coarse failure categories
 * for a specialist from `GET /v2/partners/specialists/:slug/logs`.
 */
export async function logsCommand(options: LogsCommandOptions): Promise<LogsCommandResult> {
  const ctx = resolvePartnerAuth({
    apiUrl: options.apiUrl,
    apiKey: options.apiKey,
    configDir: options.configDir,
    env: options.env,
    profile: options.profile,
    fetchImpl: options.fetchImpl,
  });
  const slug = resolveTargetSlug(options);

  const windowKey = (options.window ?? "7d").trim();
  if (windowKey !== "24h" && windowKey !== "7d" && windowKey !== "30d") {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      `Invalid --window "${windowKey}". Use 24h, 7d, or 30d.`,
    );
  }
  const statusFilter = (options.status ?? "all").trim();
  if (statusFilter !== "all" && statusFilter !== "done" && statusFilter !== "failed") {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      `Invalid --status "${statusFilter}". Use all, done, or failed.`,
    );
  }
  let limit = 25;
  if (options.limit !== undefined && options.limit.trim() !== "") {
    const parsed = Number(options.limit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
      throw new CliError(
        EXIT_CODES.USAGE_ERROR,
        `Invalid --limit "${options.limit}". Provide an integer between 1 and 100.`,
      );
    }
    limit = parsed;
  }

  const query = new URLSearchParams({
    window: windowKey,
    status: statusFilter,
    limit: String(limit),
  });
  const url = `${ctx.apiUrl}/v2/partners/specialists/${encodeURIComponent(slug)}/logs?${query.toString()}`;
  const res = await ctx.fetchFn(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${ctx.authToken}`,
      Accept: "application/json",
    },
  });
  if (!res.ok) {
    throw new CliError(
      res.status === 401 || res.status === 403 ? EXIT_CODES.AUTH_ERROR : EXIT_CODES.RUNTIME_ERROR,
      await readApiErrorMessage(res, `Failed to load logs for "${slug}"`),
    );
  }
  const payload = unwrapApiEnvelope(await res.json()) as LogsCommandResult;
  assertNoInternalCostLeak(payload, "logs");
  return {
    specialistId: payload.specialistId ?? slug,
    slug: payload.slug ?? slug,
    summary: payload.summary,
    runs: Array.isArray(payload.runs) ? payload.runs : [],
  };
}

/** Format anonymized specialist telemetry logs for terminal display. */
export function formatLogsReport(result: LogsCommandResult): string {
  const { summary, runs } = result;
  const lines: string[] = [
    `Logs for "${result.slug}" (window=${summary.window})`,
    `Runs: ${summary.totalRuns} total  |  ${summary.doneRuns} done  |  ${summary.failedRuns} failed  |  success=${summary.successRate}%`,
    `Latency: p50=${summary.p50LatencyMs !== null ? `${summary.p50LatencyMs}ms` : "-"}  |  p95=${summary.p95LatencyMs !== null ? `${summary.p95LatencyMs}ms` : "-"}  |  avgTokens=${summary.avgWeightedTokens}`,
    `Channels: chat=${summary.byChannel.chat}  mcp=${summary.byChannel.mcp}  guest=${summary.byChannel.guest}`,
  ];
  if (summary.topErrors.length > 0) {
    lines.push(
      `Top errors: ${summary.topErrors.map((e) => `${e.category} (${e.count})`).join(", ")}`,
    );
  }
  if (summary.toolMetrics && summary.toolMetrics.length > 0) {
    lines.push("", "Tools & functions:");
    for (const metric of summary.toolMetrics) {
      const p50 = metric.p50LatencyMs !== null ? `${metric.p50LatencyMs}ms` : "-";
      const p95 = metric.p95LatencyMs !== null ? `${metric.p95LatencyMs}ms` : "-";
      const err = metric.topErrorCategory ? `  err=${metric.topErrorCategory}` : "";
      lines.push(
        `  ${metric.toolName} [${metric.toolKind}]  calls=${metric.totalCalls}  ok=${metric.successRate}%  p50=${p50}  p95=${p95}${err}`,
      );
    }
  }
  if (runs.length === 0) {
    lines.push("", "No runs matched in this window.");
  } else {
    lines.push("", "Recent runs (anonymized):");
    for (const run of runs) {
      const ts = new Date(run.createdAt).toISOString();
      const lat = run.latencyMs !== null ? `${run.latencyMs}ms` : "-";
      const err = run.errorCategory ? `  error=${run.errorCategory}` : "";
      lines.push(
        `  ${ts}  [${run.channel.padEnd(5)}]  ${run.status.padEnd(7)}  lat=${lat.padEnd(7)}  tok=${run.weightedTokens}  id=${run.id}${err}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}
