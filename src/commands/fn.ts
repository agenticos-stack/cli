import { CliError, EXIT_CODES } from "../errors.js";
import { bundlePartnerFunction, runPartnerFunctionLocally } from "../function-bundler.js";
import { loadManifest, SPECIALIST_FUNCTION_MAX_BYTES } from "../manifest.js";
import { assertNoInternalCostLeak, scanTextForSecurityIssues } from "../security.js";
import {
  readApiErrorMessage,
  resolveOwnedSpecialistId,
  resolvePartnerAuth,
  resolveTargetSlugOrId,
  unwrapApiEnvelope,
  type PartnerAuthOptions,
} from "./partner-api.js";

/** Options for `agenticos fn test <name> [--args '<json>'] [--live]`. */
export type FnTestCommandOptions = PartnerAuthOptions & {
  name: string;
  argsJson?: string | undefined;
  args?: Record<string, unknown> | undefined;
  live?: boolean | undefined;
  dir?: string | undefined;
  slug?: string | undefined;
  timeoutMs?: number | undefined;
};

/** Result produced by `fnTestCommand`. */
export type FnTestCommandResult = {
  mode: "local" | "live";
  name: string;
  entry: string;
  ok: boolean;
  value?: unknown;
  error?: string | undefined;
  logs: string[];
  content?: string | undefined;
  latencyMs: number;
  bundled?: boolean | undefined;
  transpiled?: boolean | undefined;
  specialistId?: string | undefined;
};

function parseFunctionArgs(
  argsObj: Record<string, unknown> | undefined,
  argsJson: string | undefined,
): Record<string, unknown> {
  if (argsObj !== undefined) {
    if (!argsObj || typeof argsObj !== "object" || Array.isArray(argsObj)) {
      throw new CliError(EXIT_CODES.USAGE_ERROR, "Function arguments must be a JSON object.");
    }
    return argsObj;
  }
  const raw = argsJson?.trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      `Invalid --args JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      "Flag --args must be a JSON object (e.g. '{\"amount\": 100}').",
    );
  }
  return parsed as Record<string, unknown>;
}

/**
 * Execute a bundled Tier-2 specialist function either locally in an isolated Node VM
 * (matching `partner-functions.ts` harness semantics) or remotely (`--live`) via
 * `POST /v2/partners/studio/specialists/:id/functions/test`.
 */
export async function fnTestCommand(options: FnTestCommandOptions): Promise<FnTestCommandResult> {
  const fnName = options.name.trim();
  if (!fnName) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      "Usage: agenticos fn test <name> [--args '<json>'] [--live]",
    );
  }

  const loaded = loadManifest(options.dir);
  const declared = (loaded.manifest.functions ?? []).find((fn) => fn.name === fnName);
  if (!declared) {
    const available = (loaded.manifest.functions ?? []).map((fn) => fn.name);
    const hint =
      available.length > 0
        ? ` Declared functions: ${available.join(", ")}.`
        : " No functions[] declared in agenticos.specialist.json.";
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Function "${fnName}" not found in manifest.${hint}`,
    );
  }

  const args = parseFunctionArgs(options.args, options.argsJson);
  const bundled = bundlePartnerFunction(loaded.rootDir, declared.entry);
  const compiledBytes = Buffer.byteLength(bundled.code, "utf8");
  if (compiledBytes === 0 || compiledBytes > SPECIALIST_FUNCTION_MAX_BYTES) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Compiled function "${fnName}" must be between 1 and ${SPECIALIST_FUNCTION_MAX_BYTES} bytes (got ${compiledBytes}).`,
    );
  }

  const secFindings = scanTextForSecurityIssues(bundled.compiledEntry, bundled.code);
  if (secFindings.length > 0) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Security check failed for "${fnName}": ${secFindings[0]!.message}`,
    );
  }

  if (!options.live) {
    const localRes = await runPartnerFunctionLocally({
      name: declared.name,
      code: bundled.code,
      args,
      allowedHosts: declared.allowedHosts,
      timeoutMs: options.timeoutMs,
      fetchImpl: options.fetchImpl,
    });
    return {
      mode: "local",
      name: declared.name,
      entry: bundled.compiledEntry,
      ok: localRes.ok,
      ...(localRes.ok ? { value: localRes.value } : {}),
      ...(localRes.error ? { error: localRes.error } : {}),
      logs: localRes.logs,
      latencyMs: localRes.latencyMs,
      bundled: bundled.bundled,
      transpiled: bundled.transpiled,
    };
  }

  const auth = resolvePartnerAuth(options);
  const target = resolveTargetSlugOrId(options.slug ?? loaded.manifest.slug, options.dir);
  const specialistId = await resolveOwnedSpecialistId(auth, target);

  const response = await auth.fetchFn(
    `${auth.apiUrl}/v2/partners/studio/specialists/${encodeURIComponent(specialistId)}/functions/test`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth.authToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        name: declared.name,
        code: bundled.code,
        args,
        ...(declared.allowedHosts && declared.allowedHosts.length > 0
          ? { allowedHosts: declared.allowedHosts }
          : {}),
      }),
    },
  );
  if (response.status === 401 || response.status === 403) {
    const msg = await readApiErrorMessage(
      response,
      `Authentication failed (HTTP ${response.status}). Run "agenticos login" to re-authenticate.`,
    );
    throw new CliError(EXIT_CODES.AUTH_ERROR, msg);
  }
  if (!response.ok) {
    const msg = await readApiErrorMessage(
      response,
      `Remote function test failed (HTTP ${response.status})`,
    );
    throw new CliError(EXIT_CODES.RUNTIME_ERROR, msg);
  }

  const payload = unwrapApiEnvelope(await response.json()) as {
    ok?: boolean;
    value?: unknown;
    logs?: string[];
    content?: string;
    latencyMs?: number;
  };
  assertNoInternalCostLeak(payload, "fn-test");

  const ok = payload?.ok === true;
  const errorText =
    !ok && typeof payload?.content === "string"
      ? (payload.content.split("\nError:\n")[1]?.trim() ?? payload.content)
      : undefined;

  return {
    mode: "live",
    name: declared.name,
    entry: bundled.compiledEntry,
    ok,
    ...(payload?.value !== undefined ? { value: payload.value } : {}),
    ...(errorText ? { error: errorText } : {}),
    logs: Array.isArray(payload?.logs) ? payload.logs : [],
    ...(typeof payload?.content === "string" ? { content: payload.content } : {}),
    latencyMs: typeof payload?.latencyMs === "number" ? payload.latencyMs : 0,
    bundled: bundled.bundled,
    transpiled: bundled.transpiled,
    specialistId,
  };
}
