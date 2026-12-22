import { DEFAULT_API_URL, readCredentials, type ConfigLocationOptions } from "../config.js";
import { CliError, EXIT_CODES } from "../errors.js";
import { loadManifest } from "../manifest.js";

/** Common options shared across authenticated Partner API CLI commands. */
export type PartnerAuthOptions = ConfigLocationOptions & {
  apiUrl?: string | undefined;
  apiKey?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
};

/** Resolved Partner API authentication context. */
export type ResolvedPartnerAuth = {
  apiUrl: string;
  authToken: string;
  fetchFn: typeof fetch;
  email?: string | undefined;
  partnerId?: string | undefined;
};

/** Resolve auth token, API origin, and fetch implementation for Partner API calls. */
export function resolvePartnerAuth(options: PartnerAuthOptions = {}): ResolvedPartnerAuth {
  const credentials = readCredentials(options);
  const env = options.env ?? process.env;
  const authToken =
    options.apiKey?.trim() ||
    env.AGENTICOS_API_KEY?.trim() ||
    credentials?.apiKey ||
    credentials?.sessionToken;
  if (!authToken) {
    throw new CliError(
      EXIT_CODES.AUTH_ERROR,
      'Authentication required: run "agenticos login" or pass --api-key <aosk_...>',
    );
  }
  const apiUrl = (
    options.apiUrl?.trim() ||
    env.AGENTICOS_API_URL?.trim() ||
    credentials?.apiUrl ||
    DEFAULT_API_URL
  ).replace(/\/+$/, "");

  return {
    apiUrl,
    authToken,
    fetchFn: options.fetchImpl ?? fetch,
    email: credentials?.email,
    partnerId: credentials?.partnerId,
  };
}

/** Unwrap `{ ok: true, data: ... }` API response envelopes cleanly. */
export function unwrapApiEnvelope(raw: unknown): unknown {
  if (
    raw &&
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    "ok" in raw &&
    (raw as { ok: unknown }).ok === true &&
    "data" in raw
  ) {
    return (raw as { data: unknown }).data;
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as { data?: unknown };
    if (rec.data !== undefined) return rec.data;
  }
  return raw;
}

/** Extract a human-readable error message from a failed Partner API response. */
export async function readApiErrorMessage(response: Response, fallback: string): Promise<string> {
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
    // Fall back cleanly.
  }
  return fallback;
}

/** Resolve a specialist slug or ID from explicit flag or local `agenticos.specialist.json`. */
export function resolveTargetSlugOrId(slugOrId?: string, dir?: string): string {
  const explicit = slugOrId?.trim();
  if (explicit) return explicit;
  try {
    return loadManifest(dir ?? process.cwd()).manifest.slug;
  } catch {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      "Could not determine specialist slug. Pass <slug> / --slug <slug> or run inside a specialist directory containing agenticos.specialist.json.",
    );
  }
}

/** Resolve an owned specialist's server ID (`spec_...`) from an ID, slug, or roleId. */
export async function resolveOwnedSpecialistId(
  auth: ResolvedPartnerAuth,
  target: string,
): Promise<string> {
  const res = await auth.fetchFn(`${auth.apiUrl}/v2/partners/specialists`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${auth.authToken}`,
      Accept: "application/json",
    },
  });
  if (res.status === 401 || res.status === 403) {
    throw new CliError(
      EXIT_CODES.AUTH_ERROR,
      `Authentication failed (HTTP ${res.status}). Run "agenticos login" to re-authenticate.`,
    );
  }
  if (!res.ok) {
    const msg = await readApiErrorMessage(
      res,
      `Failed to look up specialist "${target}" (HTTP ${res.status})`,
    );
    throw new CliError(EXIT_CODES.RUNTIME_ERROR, msg);
  }
  const payload = unwrapApiEnvelope(await res.json()) as {
    specialists?: Array<{ id?: string; slug?: string; roleId?: string }>;
  };
  const rows = Array.isArray(payload?.specialists) ? payload.specialists : [];
  const match = rows.find((r) => r.id === target || r.slug === target || r.roleId === target);
  if (!match?.id) {
    throw new CliError(
      EXIT_CODES.RUNTIME_ERROR,
      `Specialist "${target}" was not found in your partner account.`,
    );
  }
  return match.id;
}
