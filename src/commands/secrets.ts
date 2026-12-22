import { readApiErrorMessage, resolvePartnerAuth, unwrapApiEnvelope } from "./partner-api.js";
import type { ConfigLocationOptions } from "../config.js";
import { CliError, EXIT_CODES } from "../errors.js";
import { loadManifest } from "../manifest.js";
import { assertNoInternalCostLeak } from "../security.js";

export type SecretsAction = "list" | "set" | "delete";

export type SecretMetadataItem = {
  id: string;
  name: string;
  pinnedHost: string;
  headerName: string;
  headerPrefix: string;
  last4: string;
  createdAt: number;
  updatedAt: number;
};

export type SecretsCommandOptions = ConfigLocationOptions & {
  action: SecretsAction;
  slug?: string | undefined;
  dir?: string | undefined;
  name?: string | undefined;
  value?: string | undefined;
  valueEnv?: string | undefined;
  host?: string | undefined;
  header?: string | undefined;
  prefix?: string | undefined;
  apiUrl?: string | undefined;
  apiKey?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
};

export type SecretsCommandResult =
  | {
      action: "list";
      specialistId: string;
      slug: string;
      secrets: SecretMetadataItem[];
    }
  | {
      action: "set";
      slug: string;
      created: boolean;
      secret: SecretMetadataItem;
    }
  | {
      action: "delete";
      slug: string;
      name: string;
      deleted: boolean;
    };

const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

function resolveTargetSlug(options: SecretsCommandOptions): string {
  if (options.slug?.trim()) return options.slug.trim();
  const loaded = loadManifest(options.dir);
  return loaded.manifest.slug;
}

/**
 * Manage encrypted, host-pinned outbound API secrets for a partner specialist.
 * Plaintext secret values are never echoed back or logged.
 */
export async function secretsCommand(
  options: SecretsCommandOptions,
): Promise<SecretsCommandResult> {
  const ctx = resolvePartnerAuth({
    apiUrl: options.apiUrl,
    apiKey: options.apiKey,
    configDir: options.configDir,
    env: options.env,
    profile: options.profile,
    fetchImpl: options.fetchImpl,
  });
  const slug = resolveTargetSlug(options);
  const baseUrl = `${ctx.apiUrl}/v2/partners/specialists/${encodeURIComponent(slug)}/secrets`;

  if (options.action === "list") {
    const res = await ctx.fetchFn(baseUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${ctx.authToken}`,
        Accept: "application/json",
      },
    });
    if (!res.ok) {
      throw new CliError(
        res.status === 401 || res.status === 403 ? EXIT_CODES.AUTH_ERROR : EXIT_CODES.RUNTIME_ERROR,
        await readApiErrorMessage(res, `Failed to list secrets for "${slug}"`),
      );
    }
    const payload = unwrapApiEnvelope(await res.json()) as {
      specialistId?: string;
      slug?: string;
      secrets?: SecretMetadataItem[];
    };
    assertNoInternalCostLeak(payload, "secrets:list");
    return {
      action: "list",
      specialistId: payload.specialistId ?? slug,
      slug: payload.slug ?? slug,
      secrets: Array.isArray(payload.secrets) ? payload.secrets : [],
    };
  }

  if (options.action === "set") {
    const name = options.name?.trim() ?? "";
    if (!SECRET_NAME_RE.test(name)) {
      throw new CliError(
        EXIT_CODES.USAGE_ERROR,
        `Secret name "${name}" must match /^[A-Z][A-Z0-9_]{0,63}$/ (e.g. MY_API_KEY).`,
      );
    }
    const host = options.host?.trim() ?? "";
    if (!host) {
      throw new CliError(
        EXIT_CODES.USAGE_ERROR,
        "Flag --host <hostname> is required when setting a specialist secret.",
      );
    }

    const envMap = options.env ?? process.env;
    const secretValue = options.valueEnv?.trim()
      ? (envMap[options.valueEnv.trim()] ?? "")
      : (options.value ?? "");
    if (!secretValue) {
      throw new CliError(
        EXIT_CODES.USAGE_ERROR,
        options.valueEnv?.trim()
          ? `Environment variable "${options.valueEnv.trim()}" is unset or empty.`
          : "Provide --value <secret> or --value-env <ENV_VAR>.",
      );
    }

    const body: Record<string, unknown> = {
      name,
      value: secretValue,
      pinnedHost: host,
      ...(options.header?.trim() ? { headerName: options.header.trim() } : {}),
      ...(options.prefix !== undefined ? { headerPrefix: options.prefix } : {}),
    };
    const res = await ctx.fetchFn(`${baseUrl}/${encodeURIComponent(name)}`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${ctx.authToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new CliError(
        res.status === 401 || res.status === 403 ? EXIT_CODES.AUTH_ERROR : EXIT_CODES.RUNTIME_ERROR,
        await readApiErrorMessage(res, `Failed to save secret "${name}" for "${slug}"`),
      );
    }
    const payload = unwrapApiEnvelope(await res.json()) as {
      secret?: SecretMetadataItem;
      created?: boolean;
    };
    assertNoInternalCostLeak(payload, "secrets:set");
    if (!payload.secret) {
      throw new CliError(EXIT_CODES.RUNTIME_ERROR, "API returned unexpected secret response.");
    }
    return {
      action: "set",
      slug,
      created: payload.created === true,
      secret: payload.secret,
    };
  }

  const name = options.name?.trim() ?? "";
  if (!SECRET_NAME_RE.test(name)) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      `Secret name "${name}" must match /^[A-Z][A-Z0-9_]{0,63}$/.`,
    );
  }
  const res = await ctx.fetchFn(`${baseUrl}/${encodeURIComponent(name)}`, {
    method: "DELETE",
    headers: {
      Authorization: `Bearer ${ctx.authToken}`,
      Accept: "application/json",
    },
  });
  if (!res.ok) {
    throw new CliError(
      res.status === 401 || res.status === 403 ? EXIT_CODES.AUTH_ERROR : EXIT_CODES.RUNTIME_ERROR,
      await readApiErrorMessage(res, `Failed to delete secret "${name}" for "${slug}"`),
    );
  }
  return {
    action: "delete",
    slug,
    name,
    deleted: true,
  };
}
