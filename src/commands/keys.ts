import { z } from "zod";
import { CliError, EXIT_CODES } from "../errors.js";
import { assertNoInternalCostLeak } from "../security.js";
import {
  readApiErrorMessage,
  resolvePartnerAuth,
  unwrapApiEnvelope,
  type PartnerAuthOptions,
} from "./partner-api.js";

const apiKeyRecordSchema = z.object({
  id: z.string().min(1),
  keyPrefix: z.string().min(1),
  label: z.string().min(1),
  scopes: z.array(z.string()).default([]),
  lastUsedAt: z.number().nullable().optional(),
  revokedAt: z.number().nullable().optional(),
  createdAt: z.number().optional(),
});

const keysListResponseSchema = z.object({
  keys: z.array(apiKeyRecordSchema).default([]),
});

const keyCreateResponseSchema = z.object({
  key: apiKeyRecordSchema,
  secret: z.string().min(1),
});

const keyRevokeResponseSchema = z.object({
  revoked: z.boolean(),
  id: z.string().min(1),
});

export type PartnerKeyItem = z.infer<typeof apiKeyRecordSchema>;
export type KeysAction = "list" | "create" | "revoke";

/** Options for `agenticos keys [list|create|revoke]`. */
export type KeysCommandOptions = PartnerAuthOptions & {
  action?: KeysAction | undefined;
  label?: string | undefined;
  keyId?: string | undefined;
};

/** Result returned by `keysCommand`. */
export type KeysCommandResult =
  | {
      action: "list";
      apiUrl: string;
      keys: PartnerKeyItem[];
      formatted: string;
    }
  | {
      action: "create";
      apiUrl: string;
      key: PartnerKeyItem;
      secret: string;
      formatted: string;
    }
  | {
      action: "revoke";
      apiUrl: string;
      revoked: boolean;
      keyId: string;
      formatted: string;
    };

/** List, create, or revoke scoped `aosk_` Partner API keys. */
export async function keysCommand(options: KeysCommandOptions = {}): Promise<KeysCommandResult> {
  const action: KeysAction = options.action ?? "list";
  const auth = resolvePartnerAuth(options);
  const basePath = `${auth.apiUrl}/v2/partners/keys`;

  if (action === "list") {
    const response = await auth.fetchFn(basePath, {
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
      throw new CliError(
        exitCode,
        await readApiErrorMessage(response, `Failed to list API keys (HTTP ${response.status})`),
      );
    }
    const raw: unknown = await response.json();
    assertNoInternalCostLeak(raw, "GET /v2/partners/keys");
    const parsed = keysListResponseSchema.parse(unwrapApiEnvelope(raw));
    const formatted =
      parsed.keys.length === 0
        ? "No API keys found."
        : [
            `API Keys (${parsed.keys.length}):`,
            ...parsed.keys.map((k) => {
              const status = k.revokedAt ? "revoked" : "active";
              const lastUsed = k.lastUsedAt
                ? new Date(k.lastUsedAt).toISOString().slice(0, 10)
                : "never";
              return `  - ${k.id} [${status}] ${k.keyPrefix}... | ${k.label} | last used ${lastUsed}`;
            }),
          ].join("\n");
    return { action: "list", apiUrl: auth.apiUrl, keys: parsed.keys, formatted };
  }

  if (action === "create") {
    const label = options.label?.trim();
    if (!label) {
      throw new CliError(EXIT_CODES.USAGE_ERROR, 'Usage: agenticos keys create --label "<name>"');
    }
    const response = await auth.fetchFn(basePath, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth.authToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ label: label.slice(0, 100) }),
    });
    if (!response.ok) {
      const exitCode =
        response.status === 401 || response.status === 403
          ? EXIT_CODES.AUTH_ERROR
          : EXIT_CODES.RUNTIME_ERROR;
      throw new CliError(
        exitCode,
        await readApiErrorMessage(response, `Failed to create API key (HTTP ${response.status})`),
      );
    }
    const raw: unknown = await response.json();
    assertNoInternalCostLeak(raw, "POST /v2/partners/keys");
    const parsed = keyCreateResponseSchema.parse(unwrapApiEnvelope(raw));
    const formatted = [
      `Created API key "${parsed.key.label}" (${parsed.key.id})`,
      `  Secret: ${parsed.secret}`,
      `  Prefix: ${parsed.key.keyPrefix}...`,
      "",
      "Store this secret securely — it will not be shown again.",
    ].join("\n");
    return {
      action: "create",
      apiUrl: auth.apiUrl,
      key: parsed.key,
      secret: parsed.secret,
      formatted,
    };
  }

  const keyId = options.keyId?.trim();
  if (!keyId) {
    throw new CliError(EXIT_CODES.USAGE_ERROR, "Usage: agenticos keys revoke <keyId>");
  }
  const response = await auth.fetchFn(`${basePath}/${encodeURIComponent(keyId)}`, {
    method: "DELETE",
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
    throw new CliError(
      exitCode,
      await readApiErrorMessage(response, `Failed to revoke API key (HTTP ${response.status})`),
    );
  }
  const parsed = keyRevokeResponseSchema.parse(unwrapApiEnvelope(await response.json()));
  return {
    action: "revoke",
    apiUrl: auth.apiUrl,
    revoked: parsed.revoked,
    keyId: parsed.id,
    formatted: `Revoked API key ${parsed.id}.`,
  };
}
