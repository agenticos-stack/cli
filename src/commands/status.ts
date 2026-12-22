import { z } from "zod";
import { CliError, EXIT_CODES } from "../errors.js";
import { assertNoInternalCostLeak } from "../security.js";
import {
  readApiErrorMessage,
  resolveOwnedSpecialistId,
  resolvePartnerAuth,
  resolveTargetSlugOrId,
  unwrapApiEnvelope,
  type PartnerAuthOptions,
} from "./partner-api.js";

const specialistDetailSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  roleId: z.string().min(1),
  name: z.string().min(1),
  category: z.string().default("general"),
  summary: z.string().default(""),
  status: z.string().min(1),
  pricingMode: z.string().default("free_hire"),
  priceCents: z.number().int().nonnegative().default(0),
  currency: z.string().default("HKD"),
  bundleSha256: z.string().nullable().default(null),
  evalPassed: z.boolean().default(false),
  evalSummary: z.unknown().optional(),
  updatedAt: z.union([z.number(), z.string()]).optional(),
});

const statusResponseSchema = z.object({
  specialist: specialistDetailSchema,
});

export type SpecialistStatusDetail = z.infer<typeof specialistDetailSchema>;

/** Options for `agenticos status [slug]`. */
export type StatusCommandOptions = PartnerAuthOptions & {
  slug?: string | undefined;
  dir?: string | undefined;
};

/** Result returned by `statusCommand`. */
export type StatusCommandResult = {
  apiUrl: string;
  specialist: SpecialistStatusDetail;
  formatted: string;
};

/** Inspect remote status, SHA-256 digest, pricing, and eval summary for a specialist. */
export async function statusCommand(
  options: StatusCommandOptions = {},
): Promise<StatusCommandResult> {
  const auth = resolvePartnerAuth(options);
  const target = resolveTargetSlugOrId(options.slug, options.dir);
  const specialistId = target.startsWith("spec_")
    ? target
    : await resolveOwnedSpecialistId(auth, target);

  const response = await auth.fetchFn(
    `${auth.apiUrl}/v2/partners/specialists/${encodeURIComponent(specialistId)}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${auth.authToken}`,
        Accept: "application/json",
      },
    },
  );
  if (!response.ok) {
    const exitCode =
      response.status === 401 || response.status === 403
        ? EXIT_CODES.AUTH_ERROR
        : EXIT_CODES.RUNTIME_ERROR;
    const msg = await readApiErrorMessage(
      response,
      `Failed to fetch specialist status for "${target}" (HTTP ${response.status})`,
    );
    throw new CliError(exitCode, msg);
  }
  const raw: unknown = await response.json();
  assertNoInternalCostLeak(raw, "GET /v2/partners/specialists/:id");
  const parsed = statusResponseSchema.parse(unwrapApiEnvelope(raw));
  const spec = parsed.specialist;

  const evalRec =
    spec.evalSummary && typeof spec.evalSummary === "object"
      ? (spec.evalSummary as Record<string, unknown>)
      : null;
  const pricingLabel =
    spec.pricingMode === "free_hire" || spec.priceCents === 0
      ? "tokens_only"
      : `${spec.currency} ${(spec.priceCents / 100).toFixed(2)} (${spec.pricingMode})`;

  const lines = [
    `Specialist: ${spec.name} (${spec.slug})`,
    `  ID:            ${spec.id}`,
    `  Role ID:       ${spec.roleId}`,
    `  Status:        ${spec.status}`,
    `  Category:      ${spec.category}`,
    `  Pricing:       ${pricingLabel}`,
    `  Eval Passed:   ${spec.evalPassed ? "yes" : "no"}`,
    `  Bundle SHA256: ${spec.bundleSha256 ?? "(not yet submitted)"}`,
  ];

  if (evalRec) {
    const rejectionReason =
      typeof evalRec.rejectionReason === "string"
        ? evalRec.rejectionReason
        : typeof evalRec.reviewNote === "string"
          ? evalRec.reviewNote
          : undefined;
    if (rejectionReason) {
      lines.push(`  Review Note:   ${rejectionReason}`);
    }
    if (typeof evalRec.passedCases === "number" && typeof evalRec.totalCases === "number") {
      lines.push(`  Eval Cases:    ${evalRec.passedCases}/${evalRec.totalCases} passed`);
    }
  }

  const formatted = lines.join("\n");
  assertNoInternalCostLeak(formatted, "status-output");
  return {
    apiUrl: auth.apiUrl,
    specialist: spec,
    formatted,
  };
}
