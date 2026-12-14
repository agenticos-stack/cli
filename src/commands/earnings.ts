import { z } from "zod";
import { DEFAULT_API_URL, readCredentials, type ConfigLocationOptions } from "../config.js";
import { CliError, EXIT_CODES } from "../errors.js";
import { assertNoInternalCostLeak } from "../security.js";

/** Zod schema for `GET /v2/partners/payouts` (strips any unexpected keys). */
export const partnerPayoutsResponseSchema = z.object({
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .default("HKD"),
  revenueSharePartnerPct: z.number().min(0).max(100).default(80),
  revenueSharePlatformPct: z.number().min(0).max(100).default(20),
  summary: z.object({
    grossRevenueCents: z.number().int().nonnegative(),
    platformFeeCents: z.number().int().nonnegative(),
    netPayoutCents: z.number().int().nonnegative(),
    pendingHoldCents: z.number().int().nonnegative().default(0),
    availableCents: z.number().int().nonnegative().default(0),
    paidOutCents: z.number().int().nonnegative().default(0),
    totalHires: z.number().int().nonnegative().default(0),
  }),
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

/** Render a clean 80/20 partner earnings summary without internal cost-basis details. */
export function formatEarningsSummary(data: PartnerPayoutsResponse): string {
  const { currency, revenueSharePartnerPct, revenueSharePlatformPct, summary } = data;
  const lines = [
    `Partner Earnings Summary (${revenueSharePartnerPct}/${revenueSharePlatformPct} Revenue Split)`,
    `  Total Hires:      ${summary.totalHires}`,
    `  Gross Hire Rev:   ${formatCurrency(summary.grossRevenueCents, currency)}`,
    `  Platform Fee (${revenueSharePlatformPct}%): ${formatCurrency(summary.platformFeeCents, currency)}`,
    `  Net Share (${revenueSharePartnerPct}%):    ${formatCurrency(summary.netPayoutCents, currency)}`,
    `  Pending (14d):    ${formatCurrency(summary.pendingHoldCents, currency)}`,
    `  Available:        ${formatCurrency(summary.availableCents, currency)}`,
    `  Paid Out:         ${formatCurrency(summary.paidOutCents, currency)}`,
  ];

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

/** Query `GET /v2/partners/payouts` and return both validated data and formatted 80/20 summary. */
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

  const payouts = partnerPayoutsResponseSchema.parse(rawPayload);
  const formatted = formatEarningsSummary(payouts);

  return {
    apiUrl,
    payouts,
    formatted,
  };
}
