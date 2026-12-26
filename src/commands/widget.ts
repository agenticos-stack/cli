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

export type WidgetAction = "get" | "set" | "rotate-key";

export type PartnerWidgetView = {
  id: string;
  specialistId: string;
  roleId: string;
  widgetKey: string;
  enabled: boolean;
  allowedOrigins: string[];
  authMode: string;
  hasHmacSecret: boolean;
  hmacSecretPrefix: string | null;
  dailyTokenCap: number;
  rateLimitPerHour: number;
  label: string;
  greeting: string;
  position: string;
  accentColor: string;
  updatedAt?: string | undefined;
};

/** Options for `agenticos widget [get|set|rotate-key]`. */
export type WidgetCommandOptions = PartnerAuthOptions & {
  action: WidgetAction;
  slug?: string | undefined;
  dir?: string | undefined;
  enabled?: boolean | undefined;
  allowedOrigins?: string[] | undefined;
  authMode?: "turnstile" | "hmac" | undefined;
  dailyTokenCap?: number | undefined;
  rateLimitPerHour?: number | undefined;
  label?: string | undefined;
  greeting?: string | undefined;
  position?: "bottom-right" | "bottom-left" | undefined;
  accentColor?: string | undefined;
  rotatePublicKey?: boolean | undefined;
  rotateHmacSecret?: boolean | undefined;
};

/** Result returned by `widgetCommand`. */
export type WidgetCommandResult = {
  action: WidgetAction;
  slug: string;
  specialistId: string;
  widget: PartnerWidgetView;
  hmacSecret?: string | null | undefined;
  apiUrl: string;
};

/** Format widget config for readable terminal output. */
export function formatWidgetSummary(result: WidgetCommandResult): string {
  const w = result.widget;
  const lines = [
    `Widget for "${result.slug}" (${w.id})`,
    `  Enabled:         ${w.enabled ? "yes" : "no"}`,
    `  Public Key:      ${w.widgetKey}`,
    `  Auth Mode:       ${w.authMode}${w.hmacSecretPrefix ? ` (HMAC: ${w.hmacSecretPrefix})` : ""}`,
    `  Allowed Origins: ${w.allowedOrigins.length > 0 ? w.allowedOrigins.join(", ") : "(none)"}`,
    `  Daily Token Cap: ${w.dailyTokenCap.toLocaleString()} | Rate Limit: ${w.rateLimitPerHour}/hr`,
    `  Appearance:      ${w.position} | ${w.accentColor} | "${w.label}"`,
  ];
  if (result.hmacSecret) {
    lines.push(`  New HMAC Secret: ${result.hmacSecret} (shown once — store it securely now!)`);
  }
  return lines.join("\n");
}

/** Read, update, or rotate keys on a specialist's embeddable website widget. */
export async function widgetCommand(options: WidgetCommandOptions): Promise<WidgetCommandResult> {
  const auth = resolvePartnerAuth(options);
  const slug = resolveTargetSlugOrId(options.slug, options.dir);
  const specialistId = await resolveOwnedSpecialistId(auth, slug);
  const basePath = `${auth.apiUrl}/v2/partners/specialists/${encodeURIComponent(specialistId)}/widget`;

  if (options.action === "get") {
    const res = await auth.fetchFn(basePath, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${auth.authToken}`,
        Accept: "application/json",
      },
    });
    if (res.status === 401 || res.status === 403) {
      throw new CliError(
        EXIT_CODES.AUTH_ERROR,
        await readApiErrorMessage(res, `Authentication failed (HTTP ${res.status}).`),
      );
    }
    if (!res.ok) {
      throw new CliError(
        EXIT_CODES.RUNTIME_ERROR,
        await readApiErrorMessage(res, `Failed to read widget config (HTTP ${res.status})`),
      );
    }
    const payload = unwrapApiEnvelope(await res.json()) as { widget: PartnerWidgetView };
    assertNoInternalCostLeak(payload, "widget-get");
    return {
      action: "get",
      slug,
      specialistId,
      widget: payload.widget,
      apiUrl: auth.apiUrl,
    };
  }

  if (options.action === "rotate-key") {
    const rotatePublicKey =
      options.rotatePublicKey !== undefined ? options.rotatePublicKey : !options.rotateHmacSecret;
    const rotateHmacSecret = Boolean(options.rotateHmacSecret);
    const res = await auth.fetchFn(`${basePath}/rotate-key`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth.authToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ rotatePublicKey, rotateHmacSecret }),
    });
    if (res.status === 401 || res.status === 403) {
      throw new CliError(
        EXIT_CODES.AUTH_ERROR,
        await readApiErrorMessage(res, `Authentication failed (HTTP ${res.status}).`),
      );
    }
    if (!res.ok) {
      throw new CliError(
        EXIT_CODES.RUNTIME_ERROR,
        await readApiErrorMessage(res, `Failed to rotate widget key (HTTP ${res.status})`),
      );
    }
    const payload = unwrapApiEnvelope(await res.json()) as {
      widget: PartnerWidgetView;
      hmacSecret?: string | null;
    };
    assertNoInternalCostLeak(payload, "widget-rotate-key");
    return {
      action: "rotate-key",
      slug,
      specialistId,
      widget: payload.widget,
      hmacSecret: payload.hmacSecret ?? null,
      apiUrl: auth.apiUrl,
    };
  }

  const updateBody: Record<string, unknown> = {};
  if (options.enabled !== undefined) updateBody.enabled = options.enabled;
  if (options.allowedOrigins !== undefined) updateBody.allowedOrigins = options.allowedOrigins;
  if (options.authMode !== undefined) updateBody.authMode = options.authMode;
  if (options.dailyTokenCap !== undefined) updateBody.dailyTokenCap = options.dailyTokenCap;
  if (options.rateLimitPerHour !== undefined)
    updateBody.rateLimitPerHour = options.rateLimitPerHour;
  if (options.label !== undefined) updateBody.label = options.label;
  if (options.greeting !== undefined) updateBody.greeting = options.greeting;
  if (options.position !== undefined) updateBody.position = options.position;
  if (options.accentColor !== undefined) updateBody.accentColor = options.accentColor;

  if (Object.keys(updateBody).length === 0) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      "Provide at least one widget setting to update (e.g. --enabled, --origin, --auth-mode, --daily-token-cap, --rate-limit, --label, --greeting, --position, --accent-color).",
    );
  }

  const res = await auth.fetchFn(basePath, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${auth.authToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(updateBody),
  });
  if (res.status === 401 || res.status === 403) {
    throw new CliError(
      EXIT_CODES.AUTH_ERROR,
      await readApiErrorMessage(res, `Authentication failed (HTTP ${res.status}).`),
    );
  }
  if (!res.ok) {
    throw new CliError(
      EXIT_CODES.RUNTIME_ERROR,
      await readApiErrorMessage(res, `Failed to update widget config (HTTP ${res.status})`),
    );
  }
  const payload = unwrapApiEnvelope(await res.json()) as { widget: PartnerWidgetView };
  assertNoInternalCostLeak(payload, "widget-set");
  return {
    action: "set",
    slug,
    specialistId,
    widget: payload.widget,
    apiUrl: auth.apiUrl,
  };
}
