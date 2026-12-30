import { z } from "zod";
import { DEFAULT_API_URL, readCredentials, type ConfigLocationOptions } from "../config.js";
import { CliError, EXIT_CODES } from "../errors.js";
import { assertNoInternalCostLeak } from "../security.js";

const connectSummarySchema = z.object({
  stripeConnected: z.boolean().default(false),
  connectStatus: z.string().min(1).default("not_connected"),
  payoutsEnabled: z.boolean().default(false),
  chargesEnabled: z.boolean().default(false),
  detailsSubmitted: z.boolean().default(false),
  stripeAccountId: z.string().nullable().default(null),
});

/** Zod schema for normalized partner payouts response (supports live API and legacy shapes). */
export const partnerPayoutsResponseSchema = z.object({
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .default("HKD"),
  // Only older, single-rate responses declare a split. A ledger can span different policies.
  revenueSharePartnerPct: z.number().min(0).max(100).optional(),
  revenueSharePlatformPct: z.number().min(0).max(100).optional(),
  summary: z.object({
    grossRevenueCents: z.number().int().nonnegative(),
    platformFeeCents: z.number().int().nonnegative(),
    netPayoutCents: z.number().int().nonnegative(),
    pendingHoldCents: z.number().int().nonnegative().default(0),
    availableCents: z.number().int().nonnegative().default(0),
    paidOutCents: z.number().int().nonnegative().default(0),
    totalHires: z.number().int().nonnegative().default(0),
    totalTokensConsumed: z.number().int().nonnegative().default(0),
  }),
  connect: connectSummarySchema.optional(),
  specialists: z
    .array(
      z.object({
        slug: z.string().min(1),
        name: z.string().min(1).optional(),
        hires: z.number().int().nonnegative().default(0),
        grossRevenueCents: z.number().int().nonnegative(),
        netPayoutCents: z.number().int().nonnegative(),
      }),
    )
    .default([]),
  payouts: z
    .array(
      z.object({
        id: z.string().min(1),
        status: z.string().min(1),
        amountCents: z.number().int().nonnegative(),
        currency: z
          .string()
          .regex(/^[A-Z]{3}$/)
          .optional(),
        availableAt: z.string().min(1).optional(),
        paidAt: z.string().min(1).optional(),
      }),
    )
    .default([]),
});
export type PartnerPayoutsResponse = z.infer<typeof partnerPayoutsResponseSchema>;

const livePayoutEntrySchema = z.object({
  id: z.string().min(1),
  specialistId: z.string().min(1).optional(),
  status: z.string().min(1),
  grossCents: z.number().int().nonnegative().default(0),
  partnerShareCents: z.number().int().nonnegative().default(0),
  platformFeeCents: z.number().int().nonnegative().default(0),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  availableAt: z.union([z.string(), z.number()]).nullable().optional(),
  paidAt: z.union([z.string(), z.number()]).nullable().optional(),
  createdAt: z.union([z.string(), z.number()]).nullable().optional(),
});

const livePayoutsPayloadSchema = z.object({
  summary: z.object({
    totalGrossCents: z.number().int().nonnegative(),
    totalPartnerShareCents: z.number().int().nonnegative(),
    totalPlatformFeeCents: z.number().int().nonnegative(),
    pendingCents: z.number().int().nonnegative().default(0),
    availableCents: z.number().int().nonnegative().default(0),
    paidCents: z.number().int().nonnegative().default(0),
    totalTokensConsumed: z.number().int().nonnegative().default(0),
  }),
  connect: connectSummarySchema.optional(),
  entries: z.array(livePayoutEntrySchema).default([]),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
});

function formatTimestamp(value: string | number | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "number") {
    return Number.isFinite(value) ? new Date(value).toISOString().slice(0, 10) : undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function normalizePayoutsPayload(rawPayload: unknown): PartnerPayoutsResponse {
  const unwrapped =
    rawPayload &&
    typeof rawPayload === "object" &&
    !Array.isArray(rawPayload) &&
    "ok" in rawPayload &&
    (rawPayload as { ok: unknown }).ok === true &&
    "data" in rawPayload
      ? (rawPayload as { data: unknown }).data
      : rawPayload;

  const liveParsed = livePayoutsPayloadSchema.safeParse(unwrapped);
  if (liveParsed.success) {
    const live = liveParsed.data;
    const currency = live.currency ?? live.entries[0]?.currency ?? "HKD";
    const bySpec = new Map<
      string,
      { slug: string; hires: number; grossRevenueCents: number; netPayoutCents: number }
    >();
    const payouts: PartnerPayoutsResponse["payouts"] = [];
    for (const entry of live.entries) {
      if (entry.status !== "reversed" && entry.specialistId) {
        const current = bySpec.get(entry.specialistId) ?? {
          slug: entry.specialistId,
          hires: 0,
          grossRevenueCents: 0,
          netPayoutCents: 0,
        };
        current.hires += 1;
        current.grossRevenueCents += entry.grossCents;
        current.netPayoutCents += entry.partnerShareCents;
        bySpec.set(entry.specialistId, current);
      }
      const availableAt = formatTimestamp(entry.availableAt);
      const paidAt = formatTimestamp(entry.paidAt);
      payouts.push({
        id: entry.id,
        status: entry.status,
        amountCents: entry.partnerShareCents,
        ...(entry.currency ? { currency: entry.currency } : {}),
        ...(availableAt ? { availableAt } : {}),
        ...(paidAt ? { paidAt } : {}),
      });
    }
    const nonReversedCount = live.entries.filter((e) => e.status !== "reversed").length;
    return partnerPayoutsResponseSchema.parse({
      currency,
      summary: {
        grossRevenueCents: live.summary.totalGrossCents,
        platformFeeCents: live.summary.totalPlatformFeeCents,
        netPayoutCents: live.summary.totalPartnerShareCents,
        pendingHoldCents: live.summary.pendingCents,
        availableCents: live.summary.availableCents,
        paidOutCents: live.summary.paidCents,
        totalHires: nonReversedCount,
        totalTokensConsumed: live.summary.totalTokensConsumed,
      },
      ...(live.connect ? { connect: live.connect } : {}),
      specialists: [...bySpec.values()],
      payouts,
    });
  }

  return partnerPayoutsResponseSchema.parse(unwrapped);
}

/** Options for `agenticos earnings`. */
export type EarningsCommandOptions = ConfigLocationOptions & {
  apiUrl?: string | undefined;
  apiKey?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
};

/** Result returned by `earningsCommand`. */
export type EarningsCommandResult = {
  apiUrl: string;
  payouts: PartnerPayoutsResponse;
  formatted: string;
};

function formatCurrency(cents: number, currency: string): string {
  return `${currency} ${(cents / 100).toFixed(2)}`;
}

/** Report settled amounts without inferring a single rate from the current policy. */
export function formatEarningsSummary(data: PartnerPayoutsResponse): string {
  const { currency, revenueSharePartnerPct, revenueSharePlatformPct, summary } = data;
  const split =
    revenueSharePartnerPct !== undefined && revenueSharePlatformPct !== undefined
      ? ` (${revenueSharePartnerPct}/${revenueSharePlatformPct} Revenue Split)`
      : "";
  const lines = [
    `Partner Earnings Summary${split}`,
    `  Total Hires:      ${summary.totalHires}`,
    `  Gross Revenue:    ${formatCurrency(summary.grossRevenueCents, currency)}`,
    `  Platform Fee:     ${formatCurrency(summary.platformFeeCents, currency)}`,
    `  Net Share:        ${formatCurrency(summary.netPayoutCents, currency)}`,
    `  Pending (14d):    ${formatCurrency(summary.pendingHoldCents, currency)}`,
    `  Available:        ${formatCurrency(summary.availableCents, currency)}`,
    `  Paid Out:         ${formatCurrency(summary.paidOutCents, currency)}`,
  ];

  if (summary.totalTokensConsumed > 0) {
    lines.push(`  Tokens Consumed:  ${summary.totalTokensConsumed.toLocaleString()}`);
  }

  if (data.connect) {
    const connectLabel = data.connect.stripeConnected
      ? `${data.connect.connectStatus} (payouts ${data.connect.payoutsEnabled ? "enabled" : "disabled"})`
      : "not connected";
    lines.push(`  Stripe Connect:   ${connectLabel}`);
  }

  if (data.specialists.length > 0) {
    lines.push("", "By Specialist:");
    for (const item of data.specialists) {
      const label = item.name ? `${item.name} (${item.slug})` : item.slug;
      lines.push(
        `  - ${label}: ${item.hires} hires | Gross ${formatCurrency(item.grossRevenueCents, currency)} | Net ${formatCurrency(item.netPayoutCents, currency)}`,
      );
    }
  }

  if (data.payouts.length > 0) {
    lines.push("", "Recent Payouts:");
    for (const payout of data.payouts) {
      const payoutCurrency = payout.currency ?? currency;
      const dateLabel = payout.paidAt ?? payout.availableAt ?? "scheduled";
      lines.push(
        `  - ${payout.id}: ${formatCurrency(payout.amountCents, payoutCurrency)} [${payout.status}] (${dateLabel})`,
      );
    }
  }

  const formatted = lines.join("\n");
  assertNoInternalCostLeak(formatted, "earnings-summary");
  return formatted;
}

/** Query `GET /v2/partners/payouts` and return validated data and the formatted summary. */
export async function earningsCommand(
  options: EarningsCommandOptions = {},
): Promise<EarningsCommandResult> {
  const credentials = readCredentials(options);
  const authToken = options.apiKey?.trim() || credentials?.apiKey || credentials?.sessionToken;
  if (!authToken) {
    throw new CliError(
      EXIT_CODES.AUTH_ERROR,
      'Authentication required: run "agenticos login" or pass --api-key <aosk_...>',
    );
  }

  const apiUrl = (options.apiUrl?.trim() || credentials?.apiUrl || DEFAULT_API_URL).replace(
    /\/+$/,
    "",
  );
  const fetchFn = options.fetchImpl ?? fetch;

  const response = await fetchFn(`${apiUrl}/v2/partners/payouts`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${authToken}`,
      Accept: "application/json",
    },
  });
  if (!response.ok) {
    const exitCode =
      response.status === 401 || response.status === 403
        ? EXIT_CODES.AUTH_ERROR
        : EXIT_CODES.RUNTIME_ERROR;
    throw new CliError(exitCode, `Failed to fetch partner payouts (HTTP ${response.status})`);
  }

  const rawPayload: unknown = await response.json();
  assertNoInternalCostLeak(rawPayload, "GET /v2/partners/payouts");

  const payouts = normalizePayoutsPayload(rawPayload);
  const formatted = formatEarningsSummary(payouts);

  return {
    apiUrl,
    payouts,
    formatted,
  };
}
