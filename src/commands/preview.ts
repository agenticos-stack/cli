import { z } from "zod";
import { DEFAULT_API_URL, readCredentials, type ConfigLocationOptions } from "../config.js";
import { CliError, EXIT_CODES } from "../errors.js";
import { loadManifest } from "../manifest.js";
import { assertNoInternalCostLeak } from "../security.js";

const previewLinkStatusSchema = z.enum(["active", "expired", "revoked"]);

const previewLinkTesterSchema = z.object({
  id: z.string().min(1),
  maskedEmail: z.string().min(1),
  redeemedAt: z.number().int().nonnegative(),
  lastUsedAt: z.number().int().nonnegative(),
});

const previewLinkSchema = z.object({
  id: z.string().min(1),
  specialistId: z.string().min(1),
  label: z.string().nullable(),
  tokenPrefix: z.string().min(1),
  expiresAt: z.number().int().positive(),
  maxRedemptions: z.number().int().positive().nullable(),
  redemptionCount: z.number().int().nonnegative(),
  revokedAt: z.number().int().positive().nullable(),
  createdAt: z.number().int().positive(),
  status: previewLinkStatusSchema,
  testers: z.array(previewLinkTesterSchema).optional(),
});

const previewLinkCreateResponseSchema = z.object({
  link: previewLinkSchema,
  previewUrl: z.string().url(),
  token: z.string().min(1),
});

const previewLinkListResponseSchema = z.object({
  links: z.array(previewLinkSchema),
});

const previewLinkRevokeResponseSchema = z.object({
  revoked: z.boolean(),
  linkId: z.string().min(1),
});

export type PreviewLinkItem = z.infer<typeof previewLinkSchema>;
export type PreviewAction = "create" | "list" | "revoke";

/** Options for `agenticos preview [create|list|revoke]`. */
export type PreviewCommandOptions = ConfigLocationOptions & {
  action?: PreviewAction | undefined;
  dir?: string | undefined;
  slug?: string | undefined;
  linkId?: string | undefined;
  label?: string | undefined;
  expiresInHours?: number | undefined;
  maxRedemptions?: number | undefined;
  apiUrl?: string | undefined;
  apiKey?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
};

/** Result returned by `previewCommand`. */
export type PreviewCommandResult =
  | {
      action: "create";
      slug: string;
      apiUrl: string;
      link: PreviewLinkItem;
      previewUrl: string;
      token: string;
      formatted: string;
    }
  | {
      action: "list";
      slug: string;
      apiUrl: string;
      links: PreviewLinkItem[];
      formatted: string;
    }
  | {
      action: "revoke";
      slug: string;
      apiUrl: string;
      revoked: boolean;
      linkId: string;
      formatted: string;
    };

/** Parse `--expires` values like `24h`, `7d`, `30d`, or integer hours (`1..720`). */
export function parseExpiresHours(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      "Flag --expires must be a positive duration like 24h, 7d, 30d, or integer hours (1-720).",
    );
  }
  const match = trimmed.match(/^(\d+)(h|d)?$/);
  if (!match) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      `Invalid --expires value "${raw}". Use e.g. 24h, 7d, 30d, or integer hours (1-720).`,
    );
  }
  const amount = Number(match[1]);
  const unit = match[2] ?? "h";
  const hours = unit === "d" ? amount * 24 : amount;
  if (!Number.isInteger(hours) || hours < 1 || hours > 720) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      `Flag --expires must resolve to between 1 and 720 hours (got ${hours}h).`,
    );
  }
  return hours;
}

function resolveTargetSlug(options: PreviewCommandOptions): string {
  const explicit = options.slug?.trim();
  if (explicit) return explicit;
  try {
    const loaded = loadManifest(options.dir ?? process.cwd());
    return loaded.manifest.slug;
  } catch {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      "Could not determine specialist slug. Pass --slug <slug> or run inside a specialist directory containing agenticos.specialist.json.",
    );
  }
}

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as {
      error?: { message?: unknown } | string;
      message?: unknown;
    };
    if (typeof body?.error === "string" && body.error.trim()) return body.error.trim();
    if (body?.error && typeof body.error === "object" && typeof body.error.message === "string") {
      return body.error.message.trim() || fallback;
    }
    if (typeof body?.message === "string" && body.message.trim()) return body.message.trim();
  } catch {
    // Fall back to default message.
  }
  return fallback;
}

function unwrapEnvelope(raw: unknown): unknown {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as { data?: unknown };
    if (rec.data !== undefined) return rec.data;
  }
  return raw;
}

function formatExpiry(ms: number): string {
  return new Date(ms).toISOString();
}

function formatCreateResult(slug: string, link: PreviewLinkItem, previewUrl: string): string {
  const limit = link.maxRedemptions === null ? "unlimited" : String(link.maxRedemptions);
  const lines = [
    `Draft preview link created for ${slug}`,
    `  URL:          ${previewUrl}`,
    `  Link ID:      ${link.id}`,
    `  Label:        ${link.label ?? "(none)"}`,
    `  Expires:      ${formatExpiry(link.expiresAt)}`,
    `  Max testers:  ${limit}`,
    "",
    "Note: This preview token is shown only once. Revoke anytime with:",
    `  agenticos preview revoke ${link.id} --slug ${slug}`,
  ];
  const formatted = lines.join("\n");
  assertNoInternalCostLeak(formatted, "preview-create");
  return formatted;
}

function formatListResult(slug: string, links: PreviewLinkItem[]): string {
  if (links.length === 0) {
    return `No preview links found for ${slug}.`;
  }
  const lines = [`Preview links for ${slug} (${links.length}):`];
  for (const link of links) {
    const limit = link.maxRedemptions === null ? "inf" : String(link.maxRedemptions);
    const label = link.label ? ` | ${link.label}` : "";
    lines.push(
      `  - ${link.id} [${link.status}] ${link.tokenPrefix}... | ${link.redemptionCount}/${limit} used | exp ${formatExpiry(link.expiresAt)}${label}`,
    );
    if (link.testers && link.testers.length > 0) {
      for (const tester of link.testers) {
        lines.push(
          `      • ${tester.maskedEmail} (last used ${formatExpiry(tester.lastUsedAt).slice(0, 10)})`,
        );
      }
    }
  }
  const formatted = lines.join("\n");
  assertNoInternalCostLeak(formatted, "preview-list");
  return formatted;
}

/** Create, list, or revoke revocable draft preview links for a partner specialist. */
export async function previewCommand(
  options: PreviewCommandOptions = {},
): Promise<PreviewCommandResult> {
  const action: PreviewAction = options.action ?? "create";
  const slug = resolveTargetSlug(options);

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
  const basePath = `${apiUrl}/v2/partners/specialists/${encodeURIComponent(slug)}/preview-links`;

  if (action === "list") {
    const response = await fetchFn(basePath, {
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
      const msg = await readErrorMessage(
        response,
        `Failed to list preview links for "${slug}" (HTTP ${response.status})`,
      );
      throw new CliError(exitCode, msg);
    }
    const raw: unknown = await response.json();
    const payload = unwrapEnvelope(raw);
    assertNoInternalCostLeak(payload, "preview-list-response");
    const parsed = previewLinkListResponseSchema.parse(payload);
    return {
      action: "list",
      slug,
      apiUrl,
      links: parsed.links,
      formatted: formatListResult(slug, parsed.links),
    };
  }

  if (action === "revoke") {
    const linkId = options.linkId?.trim();
    if (!linkId) {
      throw new CliError(
        EXIT_CODES.USAGE_ERROR,
        "Usage: agenticos preview revoke <linkId> [--slug <slug>] [--dir <path>]",
      );
    }
    const response = await fetchFn(`${basePath}/${encodeURIComponent(linkId)}`, {
      method: "DELETE",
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
      const msg = await readErrorMessage(
        response,
        `Failed to revoke preview link "${linkId}" (HTTP ${response.status})`,
      );
      throw new CliError(exitCode, msg);
    }
    const raw: unknown = await response.json();
    const payload = unwrapEnvelope(raw);
    const parsed = previewLinkRevokeResponseSchema.parse(payload);
    const formatted = `Revoked preview link ${parsed.linkId} for ${slug}.`;
    return {
      action: "revoke",
      slug,
      apiUrl,
      revoked: parsed.revoked,
      linkId: parsed.linkId,
      formatted,
    };
  }

  const body: Record<string, unknown> = {};
  if (options.label?.trim()) body.label = options.label.trim();
  if (options.expiresInHours !== undefined) body.expiresInHours = options.expiresInHours;
  if (options.maxRedemptions !== undefined) {
    if (
      !Number.isInteger(options.maxRedemptions) ||
      options.maxRedemptions < 1 ||
      options.maxRedemptions > 100
    ) {
      throw new CliError(
        EXIT_CODES.USAGE_ERROR,
        "Flag --max-testers must be an integer between 1 and 100.",
      );
    }
    body.maxRedemptions = options.maxRedemptions;
  }

  const response = await fetchFn(basePath, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${authToken}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const exitCode =
      response.status === 401 || response.status === 403
        ? EXIT_CODES.AUTH_ERROR
        : EXIT_CODES.RUNTIME_ERROR;
    const msg = await readErrorMessage(
      response,
      `Failed to create preview link for "${slug}" (HTTP ${response.status})`,
    );
    throw new CliError(exitCode, msg);
  }
  const raw: unknown = await response.json();
  const payload = unwrapEnvelope(raw);
  assertNoInternalCostLeak(payload, "preview-create-response");
  const parsed = previewLinkCreateResponseSchema.parse(payload);
  return {
    action: "create",
    slug,
    apiUrl,
    link: parsed.link,
    previewUrl: parsed.previewUrl,
    token: parsed.token,
    formatted: formatCreateResult(slug, parsed.link, parsed.previewUrl),
  };
}
