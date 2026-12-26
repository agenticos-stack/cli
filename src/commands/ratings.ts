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

export type RatingsSummary = {
  avg: number | null;
  count: number;
  publicCount: number;
  distribution: Record<"1" | "2" | "3" | "4" | "5", number>;
};

export type RatingItem = {
  id: string;
  stars: number;
  tags: string[];
  comment: string | null;
  isPublic: boolean;
  specialistVersion: string | null;
  turnCount: number;
  tokensSpent: number;
  createdAt: number;
  updatedAt: number;
};

export type FeedbackReportItem = {
  id: string;
  category: string;
  comment: string;
  isDraftPreview: boolean;
  specialistVersion: string | null;
  status: string;
  sentiment?: "up" | "down" | null | undefined;
  createdAt: number;
};

/** Options for `agenticos ratings [slug]`. */
export type RatingsCommandOptions = PartnerAuthOptions & {
  slug?: string | undefined;
  dir?: string | undefined;
};

/** Result emitted by `ratingsCommand`. */
export type RatingsCommandResult = {
  slug: string;
  specialistId: string;
  summary: RatingsSummary;
  ratings: RatingItem[];
  feedbackReports: FeedbackReportItem[];
  responseFeedback?:
    | {
        up: number;
        down: number;
        helpfulRate: number | null;
      }
    | undefined;
  apiUrl: string;
};

/** Format owner ratings & anonymized feedback report for CLI output. */
export function formatRatingsReport(result: RatingsCommandResult): string {
  const s = result.summary;
  const avgLabel = s.avg !== null ? `${s.avg.toFixed(2)} / 5.0` : "no ratings yet";
  const lines = [
    `Ratings & Feedback for "${result.slug}" (${result.specialistId})`,
    `  Average: ${avgLabel} (${s.count} total, ${s.publicCount} public)`,
    `  Stars:   5★=${s.distribution["5"]}  4★=${s.distribution["4"]}  3★=${s.distribution["3"]}  2★=${s.distribution["2"]}  1★=${s.distribution["1"]}`,
  ];
  if (result.responseFeedback) {
    const rf = result.responseFeedback;
    const rate = rf.helpfulRate !== null ? ` (${(rf.helpfulRate * 100).toFixed(0)}% helpful)` : "";
    lines.push(`  Thumbs:  +${rf.up} / -${rf.down}${rate}`);
  }
  if (result.ratings.length > 0) {
    lines.push("", "Recent Ratings:");
    for (const r of result.ratings.slice(0, 10)) {
      const tags = r.tags.length > 0 ? ` [${r.tags.join(", ")}]` : "";
      const comment = r.comment ? ` — ${r.comment}` : "";
      lines.push(`  - ${r.stars}★${tags}${comment}`);
    }
  }
  if (result.feedbackReports.length > 0) {
    lines.push("", "Recent Feedback Reports:");
    for (const f of result.feedbackReports.slice(0, 10)) {
      lines.push(`  - [${f.category}] ${f.comment}`);
    }
  }
  return lines.join("\n");
}

/** Query `GET /v2/partners/studio/specialists/:id/ratings` for an owned specialist. */
export async function ratingsCommand(
  options: RatingsCommandOptions = {},
): Promise<RatingsCommandResult> {
  const auth = resolvePartnerAuth(options);
  const slug = resolveTargetSlugOrId(options.slug, options.dir);
  const specialistId = await resolveOwnedSpecialistId(auth, slug);

  const res = await auth.fetchFn(
    `${auth.apiUrl}/v2/partners/studio/specialists/${encodeURIComponent(specialistId)}/ratings`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${auth.authToken}`,
        Accept: "application/json",
      },
    },
  );
  if (res.status === 401 || res.status === 403) {
    throw new CliError(
      EXIT_CODES.AUTH_ERROR,
      await readApiErrorMessage(res, `Authentication failed (HTTP ${res.status}).`),
    );
  }
  if (!res.ok) {
    throw new CliError(
      EXIT_CODES.RUNTIME_ERROR,
      await readApiErrorMessage(res, `Failed to load specialist ratings (HTTP ${res.status})`),
    );
  }

  const payload = unwrapApiEnvelope(await res.json()) as {
    summary: RatingsSummary;
    ratings?: RatingItem[];
    feedbackReports?: FeedbackReportItem[];
    responseFeedback?: { up: number; down: number; helpfulRate: number | null };
  };
  assertNoInternalCostLeak(payload, "ratings");

  return {
    slug,
    specialistId,
    summary: payload.summary,
    ratings: Array.isArray(payload.ratings) ? payload.ratings : [],
    feedbackReports: Array.isArray(payload.feedbackReports) ? payload.feedbackReports : [],
    ...(payload.responseFeedback ? { responseFeedback: payload.responseFeedback } : {}),
    apiUrl: auth.apiUrl,
  };
}
