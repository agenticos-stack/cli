import { z } from "zod";
import { CliError, EXIT_CODES } from "../errors.js";
import { assertNoInternalCostLeak } from "../security.js";
import {
  readApiErrorMessage,
  resolvePartnerAuth,
  unwrapApiEnvelope,
  type PartnerAuthOptions,
} from "./partner-api.js";

const specialistListItemSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  roleId: z.string().min(1),
  name: z.string().min(1),
  category: z.string().default("general"),
  status: z.string().min(1),
  pricingMode: z.string().default("free_hire"),
  priceCents: z.number().int().nonnegative().default(0),
  currency: z.string().default("HKD"),
  evalPassed: z.boolean().default(false),
  updatedAt: z.union([z.number(), z.string()]).optional(),
});

const listSpecialistsResponseSchema = z.object({
  specialists: z.array(specialistListItemSchema).default([]),
});

export type SpecialistListItem = z.infer<typeof specialistListItemSchema>;

/** Options for `agenticos list`. */
export type ListCommandOptions = PartnerAuthOptions;

/** Result returned by `listCommand`. */
export type ListCommandResult = {
  apiUrl: string;
  specialists: SpecialistListItem[];
  formatted: string;
};

function formatUpdatedAt(value: number | string | undefined): string {
  if (value === undefined) return "-";
  if (typeof value === "number") {
    return Number.isFinite(value) ? new Date(value).toISOString().slice(0, 10) : "-";
  }
  return value.slice(0, 10);
}

function formatPrice(item: SpecialistListItem): string {
  if (
    item.pricingMode === "free_hire" ||
    item.pricingMode === "tokens_only" ||
    item.priceCents === 0
  ) {
    return "tokens_only";
  }
  return `${item.currency} ${(item.priceCents / 100).toFixed(2)} (${item.pricingMode})`;
}

/** List all specialists owned by the authenticated partner account. */
export async function listCommand(options: ListCommandOptions = {}): Promise<ListCommandResult> {
  const auth = resolvePartnerAuth(options);
  const response = await auth.fetchFn(`${auth.apiUrl}/v2/partners/specialists`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${auth.authToken}`,
      Accept: "application/json",
    },
  });
  if (!response.ok) {
    const exitCode =
      response.status === 401 || response.status === 403
        ? EXIT_CODES.AUTH_ERROR
        : EXIT_CODES.RUNTIME_ERROR;
    const msg = await readApiErrorMessage(
      response,
      `Failed to list specialists (HTTP ${response.status})`,
    );
    throw new CliError(exitCode, msg);
  }
  const raw: unknown = await response.json();
  assertNoInternalCostLeak(raw, "GET /v2/partners/specialists");
  const parsed = listSpecialistsResponseSchema.parse(unwrapApiEnvelope(raw));

  let formatted: string;
  if (parsed.specialists.length === 0) {
    formatted = "No specialists found in your partner account.";
  } else {
    const lines = [`Specialists (${parsed.specialists.length}):`];
    for (const item of parsed.specialists) {
      lines.push(
        `  - ${item.slug} [${item.status}] eval=${item.evalPassed ? "pass" : "pending"} | ${formatPrice(item)} | updated ${formatUpdatedAt(item.updatedAt)} (${item.id})`,
      );
    }
    formatted = lines.join("\n");
  }
  assertNoInternalCostLeak(formatted, "list-output");
  return {
    apiUrl: auth.apiUrl,
    specialists: parsed.specialists,
    formatted,
  };
}
