import { z } from "zod";
import {
  DEFAULT_API_URL,
  maskSecret,
  readCredentials,
  writeCredentials,
  type ConfigLocationOptions,
} from "../config.js";
import { CliError, EXIT_CODES } from "../errors.js";

const API_KEY_PATTERN = /^aosk_[A-Za-z0-9_-]{8,}$/;

const otpVerifyResponseSchema = z.object({
  sessionToken: z.string().min(1).optional(),
  token: z.string().min(1).optional(),
  partnerId: z.string().min(1).optional(),
  email: z.string().email().optional(),
});

const apiKeyVerifyResponseSchema = z.object({
  valid: z.boolean().optional(),
  partnerId: z.string().min(1).optional(),
  email: z.string().email().optional(),
});

/** Options for `agenticos login`. */
export type LoginCommandOptions = ConfigLocationOptions & {
  apiUrl?: string | undefined;
  apiKey?: string | undefined;
  email?: string | undefined;
  otp?: string | undefined;
  verify?: boolean | undefined;
  fetchImpl?: typeof fetch | undefined;
};

/** Result emitted by `agenticos login`. */
export type LoginCommandResult =
  | {
      status: "authenticated";
      method: "api_key" | "otp";
      apiUrl: string;
      credentialsPath: string;
      maskedCredential: string;
      email?: string | undefined;
      partnerId?: string | undefined;
    }
  | {
      status: "otp_sent";
      method: "otp";
      apiUrl: string;
      email: string;
    };

function normalizeApiUrl(rawUrl?: string, existingUrl?: string): string {
  const candidate = rawUrl?.trim() || existingUrl || DEFAULT_API_URL;
  try {
    return new URL(candidate).toString().replace(/\/+$/, "");
  } catch (error) {
    throw new CliError(EXIT_CODES.USAGE_ERROR, `Invalid API URL "${candidate}"`, undefined, error);
  }
}

/**
 * Authenticate the Partner CLI using either a scoped partner API key (`aosk_...`)
 * or an Email OTP challenge against the Partner API.
 */
export async function loginCommand(options: LoginCommandOptions): Promise<LoginCommandResult> {
  const existing = readCredentials(options);
  const apiUrl = normalizeApiUrl(options.apiUrl, existing?.apiUrl);
  const fetchFn = options.fetchImpl ?? fetch;

  const apiKey = options.apiKey?.trim();
  const rawEmail = options.email?.trim();

  if (apiKey && rawEmail) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      "Pass either --api-key or --email, not both in the same login command",
    );
  }

  if (apiKey) {
    if (!API_KEY_PATTERN.test(apiKey)) {
      throw new CliError(
        EXIT_CODES.USAGE_ERROR,
        "Invalid API key format: expected 'aosk_...' with at least 8 key characters",
      );
    }

    let partnerId: string | undefined;
    let email: string | undefined;
    if (options.verify) {
      const response = await fetchFn(`${apiUrl}/v2/partners/auth/me`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json",
        },
      });
      if (!response.ok) {
        const exitCode =
          response.status === 401 || response.status === 403
            ? EXIT_CODES.AUTH_ERROR
            : EXIT_CODES.RUNTIME_ERROR;
        throw new CliError(exitCode, `API key verification failed (HTTP ${response.status})`);
      }
      const data = apiKeyVerifyResponseSchema.parse(await response.json());
      if (data.valid === false) {
        throw new CliError(EXIT_CODES.AUTH_ERROR, "API key was rejected by the Partner API");
      }
      partnerId = data.partnerId;
      email = data.email;
    }

    const saved = writeCredentials(
      {
        apiUrl,
        apiKey,
        ...(partnerId ? { partnerId } : {}),
        ...(email ? { email } : {}),
      },
      options,
    );

    return {
      status: "authenticated",
      method: "api_key",
      apiUrl,
      credentialsPath: saved.path,
      maskedCredential: maskSecret(apiKey),
      ...(email ? { email } : {}),
      ...(partnerId ? { partnerId } : {}),
    };
  }

  if (!rawEmail) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      "Provide --api-key <aosk_...> or --email <address> [--otp <code>]",
    );
  }
  const emailCheck = z.string().email().safeParse(rawEmail);
  if (!emailCheck.success) {
    throw new CliError(EXIT_CODES.USAGE_ERROR, `Invalid email address: ${rawEmail}`);
  }
  const checkedEmail = emailCheck.data;
  const otp = options.otp?.trim();

  if (!otp) {
    const response = await fetchFn(`${apiUrl}/v2/partners/auth/otp/send`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ email: checkedEmail }),
    });
    if (!response.ok) {
      throw new CliError(
        EXIT_CODES.RUNTIME_ERROR,
        `Failed to send OTP login code (HTTP ${response.status})`,
      );
    }
    return {
      status: "otp_sent",
      method: "otp",
      apiUrl,
      email: checkedEmail,
    };
  }

  if (!/^\d{6}$/.test(otp)) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      "Invalid OTP format: expected a 6-digit verification code",
    );
  }

  const verifyResponse = await fetchFn(`${apiUrl}/v2/partners/auth/otp/verify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ email: checkedEmail, code: otp }),
  });
  if (!verifyResponse.ok) {
    const exitCode =
      verifyResponse.status === 401 || verifyResponse.status === 403
        ? EXIT_CODES.AUTH_ERROR
        : EXIT_CODES.RUNTIME_ERROR;
    throw new CliError(exitCode, `OTP verification failed (HTTP ${verifyResponse.status})`);
  }

  const payload = otpVerifyResponseSchema.parse(await verifyResponse.json());
  const sessionToken = payload.sessionToken ?? payload.token;
  if (!sessionToken) {
    throw new CliError(
      EXIT_CODES.AUTH_ERROR,
      "OTP verification response did not include a sessionToken",
    );
  }

  const saved = writeCredentials(
    {
      apiUrl,
      sessionToken,
      email: payload.email ?? checkedEmail,
      ...(payload.partnerId ? { partnerId: payload.partnerId } : {}),
    },
    options,
  );

  return {
    status: "authenticated",
    method: "otp",
    apiUrl,
    credentialsPath: saved.path,
    maskedCredential: maskSecret(sessionToken),
    email: payload.email ?? checkedEmail,
    ...(payload.partnerId ? { partnerId: payload.partnerId } : {}),
  };
}
