import { z } from "zod";
import { CliError, EXIT_CODES } from "../errors.js";
import { assertNoInternalCostLeak } from "../security.js";
import {
  readApiErrorMessage,
  resolvePartnerAuth,
  resolveTargetSlugOrId,
  unwrapApiEnvelope,
  type PartnerAuthOptions,
} from "./partner-api.js";

const probeResponseSchema = z.object({
  ok: z.boolean(),
  statusCode: z.number().int().optional(),
  latencyMs: z.number().nonnegative(),
  ssrfPassed: z.boolean(),
  resolvedUrl: z.string().optional(),
  previewBody: z.string().optional(),
  error: z.string().optional(),
});

export type ProbeResultData = z.infer<typeof probeResponseSchema>;

/** Options for `agenticos probe <endpointUrl>`. */
export type ProbeCommandOptions = PartnerAuthOptions & {
  endpointUrl: string;
  slug?: string | undefined;
  dir?: string | undefined;
  transport?: "http_get" | "mcp" | undefined;
  label?: string | undefined;
};

/** Result returned by `probeCommand`. */
export type ProbeCommandResult = {
  apiUrl: string;
  slug: string;
  probe: ProbeResultData;
  formatted: string;
};

/** Probe an external `http_get` or `mcp` tool endpoint through the server SSRF sandbox. */
export async function probeCommand(options: ProbeCommandOptions): Promise<ProbeCommandResult> {
  const endpointUrl = options.endpointUrl.trim();
  if (!endpointUrl) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      "Usage: agenticos probe <endpointUrl> [--slug <slug>] [--transport http_get|mcp] [--label <name>]",
    );
  }
  const auth = resolvePartnerAuth(options);
  const slug = resolveTargetSlugOrId(options.slug, options.dir);
  const transport = options.transport ?? "http_get";
  const response = await auth.fetchFn(
    `${auth.apiUrl}/v2/partners/studio/specialists/${encodeURIComponent(slug)}/tools/test`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth.authToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        endpointUrl,
        transport,
        ...(options.label?.trim() ? { label: options.label.trim() } : {}),
      }),
    },
  );
  if (!response.ok) {
    const exitCode =
      response.status === 401 || response.status === 403
        ? EXIT_CODES.AUTH_ERROR
        : EXIT_CODES.RUNTIME_ERROR;
    throw new CliError(
      exitCode,
      await readApiErrorMessage(response, `Tool probe failed (HTTP ${response.status})`),
    );
  }
  const raw: unknown = await response.json();
  assertNoInternalCostLeak(raw, "tools/test");
  const probe = probeResponseSchema.parse(unwrapApiEnvelope(raw));
  const lines = [
    `Tool Probe (${transport}): ${probe.ok ? "OK" : "FAILED"}`,
    `  SSRF Guard:  ${probe.ssrfPassed ? "passed" : "blocked"}`,
    `  Latency:     ${probe.latencyMs}ms`,
    ...(probe.statusCode !== undefined ? [`  HTTP Status: ${probe.statusCode}`] : []),
    ...(probe.resolvedUrl ? [`  URL:         ${probe.resolvedUrl}`] : []),
    ...(probe.error ? [`  Error:       ${probe.error}`] : []),
    ...(probe.previewBody ? [`  Preview:     ${probe.previewBody.slice(0, 200)}`] : []),
  ];
  return {
    apiUrl: auth.apiUrl,
    slug,
    probe,
    formatted: lines.join("\n"),
  };
}
