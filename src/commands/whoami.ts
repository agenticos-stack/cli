import { z } from "zod";
import { maskSecret, resolveCredentialsPath } from "../config.js";
import { CliError, EXIT_CODES } from "../errors.js";
import { assertNoInternalCostLeak } from "../security.js";
import {
  readApiErrorMessage,
  resolvePartnerAuth,
  unwrapApiEnvelope,
  type PartnerAuthOptions,
} from "./partner-api.js";

const whoamiResponseSchema = z.object({
  valid: z.boolean().optional(),
  partnerId: z.string().min(1),
  email: z.string().email(),
  name: z.string().nullable().optional(),
});

/** Options for `agenticos whoami`. */
export type WhoamiCommandOptions = PartnerAuthOptions;

/** Result returned by `whoamiCommand`. */
export type WhoamiCommandResult = {
  apiUrl: string;
  partnerId: string;
  email: string;
  name: string | null;
  maskedCredential: string;
  credentialsPath: string;
  formatted: string;
};

/** Verify stored credentials against `GET /v2/partners/auth/me` and print identity. */
export async function whoamiCommand(
  options: WhoamiCommandOptions = {},
): Promise<WhoamiCommandResult> {
  const auth = resolvePartnerAuth(options);
  const credentialsPath = resolveCredentialsPath(options);
  const response = await auth.fetchFn(`${auth.apiUrl}/v2/partners/auth/me`, {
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
      `Failed to verify partner identity (HTTP ${response.status})`,
    );
    throw new CliError(exitCode, msg);
  }
  const raw: unknown = await response.json();
  assertNoInternalCostLeak(raw, "GET /v2/partners/auth/me");
  const parsed = whoamiResponseSchema.parse(unwrapApiEnvelope(raw));
  if (parsed.valid === false) {
    throw new CliError(EXIT_CODES.AUTH_ERROR, "Stored credentials were rejected.");
  }

  const maskedCredential = maskSecret(auth.authToken);
  const lines = [
    `Partner Account`,
    `  Email:       ${parsed.email}`,
    `  Partner ID:  ${parsed.partnerId}`,
    ...(parsed.name ? [`  Name:        ${parsed.name}`] : []),
    `  API URL:     ${auth.apiUrl}`,
    `  Credential:  ${maskedCredential}`,
    `  Config File: ${credentialsPath}`,
  ];
  const formatted = lines.join("\n");
  return {
    apiUrl: auth.apiUrl,
    partnerId: parsed.partnerId,
    email: parsed.email,
    name: parsed.name ?? null,
    maskedCredential,
    credentialsPath,
    formatted,
  };
}
