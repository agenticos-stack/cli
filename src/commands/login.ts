import { spawn } from "node:child_process";
import { hostname } from "node:os";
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
  apiKey: z.string().min(8).optional(),
  keyPrefix: z.string().min(1).optional(),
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

const deviceStartResponseSchema = z.object({
  deviceCode: z.string().min(16),
  userCode: z.string().min(4),
  verificationUri: z.string().url(),
  verificationUriComplete: z.string().url(),
  expiresIn: z.number().int().positive(),
  interval: z.number().int().positive(),
});

const devicePollResponseSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("authorization_pending"),
    interval: z.number().int().positive().optional(),
  }),
  z.object({
    status: z.literal("approved"),
    apiKey: z.string().min(8),
    keyPrefix: z.string().optional(),
    partnerId: z.string().min(1),
    email: z.string().email(),
  }),
  z.object({
    status: z.literal("access_denied"),
  }),
  z.object({
    status: z.literal("expired"),
  }),
]);

/** Browser device-code details emitted to the user before polling. */
export type BrowserDevicePromptInfo = {
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number;
};

/** Options for `agenticos login`. */
export type LoginCommandOptions = ConfigLocationOptions & {
  apiUrl?: string | undefined;
  apiKey?: string | undefined;
  email?: string | undefined;
  otp?: string | undefined;
  verify?: boolean | undefined;
  web?: boolean | undefined;
  noBrowser?: boolean | undefined;
  label?: string | undefined;
  onPrompt?: ((info: BrowserDevicePromptInfo) => void) | undefined;
  openBrowser?: ((url: string) => void) | undefined;
  sleepImpl?: ((ms: number) => Promise<void>) | undefined;
  fetchImpl?: typeof fetch | undefined;
};

/** Result emitted by `agenticos login`. */
export type LoginCommandResult =
  | {
      status: "authenticated";
      method: "api_key" | "otp" | "browser_oauth";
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

function unwrapApiEnvelope(payload: unknown): unknown {
  if (
    payload &&
    typeof payload === "object" &&
    "ok" in payload &&
    "data" in payload &&
    (payload as { ok: unknown }).ok === true
  ) {
    return (payload as { data: unknown }).data;
  }
  return payload;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultOpenBrowser(url: string): void {
  try {
    const platform = process.platform;
    let cmd: string | null = null;
    let args: string[] = [];
    if (platform === "darwin") {
      cmd = "open";
      args = [url];
    } else if (platform === "win32") {
      cmd = "cmd";
      args = ["/c", "start", "", url];
    } else if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
      cmd = "xdg-open";
      args = [url];
    }
    if (!cmd) return;
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Non-fatal on headless/SSH hosts where no desktop browser exists.
  }
}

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

  if (options.web && (apiKey || rawEmail)) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      "Pass --web alone for browser login, or pass --api-key / --email",
    );
  }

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
    const deviceLabel = options.label?.trim() || `CLI (${hostname()})`;
    const startResponse = await fetchFn(`${apiUrl}/v2/partners/auth/device/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ label: deviceLabel.slice(0, 64) }),
    });
    if (!startResponse.ok) {
      throw new CliError(
        EXIT_CODES.RUNTIME_ERROR,
        `Failed to start browser login session (HTTP ${startResponse.status})`,
      );
    }

    const startData = deviceStartResponseSchema.parse(
      unwrapApiEnvelope(await startResponse.json()),
    );
    options.onPrompt?.({
      userCode: startData.userCode,
      verificationUri: startData.verificationUri,
      verificationUriComplete: startData.verificationUriComplete,
      expiresIn: startData.expiresIn,
    });

    if (!options.noBrowser) {
      const opener = options.openBrowser ?? defaultOpenBrowser;
      opener(startData.verificationUriComplete);
    }

    const sleep = options.sleepImpl ?? defaultSleep;
    const deadlineMs = Date.now() + startData.expiresIn * 1000;
    let pollIntervalMs = Math.max(250, startData.interval * 1000);

    while (Date.now() < deadlineMs) {
      await sleep(pollIntervalMs);
      const pollResponse = await fetchFn(`${apiUrl}/v2/partners/auth/device/poll`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ deviceCode: startData.deviceCode }),
      });
      if (!pollResponse.ok) {
        if (pollResponse.status >= 500 || pollResponse.status === 429) {
          continue;
        }
        throw new CliError(
          EXIT_CODES.AUTH_ERROR,
          `Browser login poll failed (HTTP ${pollResponse.status})`,
        );
      }

      const pollData = devicePollResponseSchema.parse(unwrapApiEnvelope(await pollResponse.json()));
      if (pollData.status === "authorization_pending") {
        if (pollData.interval) {
          pollIntervalMs = Math.max(250, pollData.interval * 1000);
        }
        continue;
      }
      if (pollData.status === "access_denied") {
        throw new CliError(EXIT_CODES.AUTH_ERROR, "Browser login was denied.");
      }
      if (pollData.status === "expired") {
        throw new CliError(
          EXIT_CODES.AUTH_ERROR,
          'Browser login code expired. Run "agenticos login" again.',
        );
      }

      const saved = writeCredentials(
        {
          apiUrl,
          apiKey: pollData.apiKey,
          email: pollData.email,
          partnerId: pollData.partnerId,
        },
        options,
      );

      return {
        status: "authenticated",
        method: "browser_oauth",
        apiUrl,
        credentialsPath: saved.path,
        maskedCredential: maskSecret(pollData.apiKey),
        email: pollData.email,
        partnerId: pollData.partnerId,
      };
    }

    throw new CliError(
      EXIT_CODES.AUTH_ERROR,
      'Timed out waiting for browser authorization. Run "agenticos login" again.',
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

  const deviceLabel = (options.label?.trim() || `CLI (${hostname()})`).slice(0, 64);
  const verifyResponse = await fetchFn(`${apiUrl}/v2/partners/auth/otp/verify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      email: checkedEmail,
      code: otp,
      issueApiKey: true,
      label: deviceLabel,
    }),
  });
  if (!verifyResponse.ok) {
    const exitCode =
      verifyResponse.status === 401 || verifyResponse.status === 403
        ? EXIT_CODES.AUTH_ERROR
        : EXIT_CODES.RUNTIME_ERROR;
    throw new CliError(exitCode, `OTP verification failed (HTTP ${verifyResponse.status})`);
  }

  const rawVerifyJson: unknown = await verifyResponse.json();
  const payload = otpVerifyResponseSchema.parse(unwrapApiEnvelope(rawVerifyJson));
  const issuedApiKey = payload.apiKey;
  const sessionToken = payload.sessionToken ?? payload.token;
  if (!issuedApiKey && !sessionToken) {
    throw new CliError(
      EXIT_CODES.AUTH_ERROR,
      "OTP verification response did not include an apiKey or sessionToken",
    );
  }

  const secret = issuedApiKey ?? sessionToken!;
  const saved = writeCredentials(
    {
      apiUrl,
      ...(issuedApiKey ? { apiKey: issuedApiKey } : { sessionToken }),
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
    maskedCredential: maskSecret(secret),
    email: payload.email ?? checkedEmail,
    ...(payload.partnerId ? { partnerId: payload.partnerId } : {}),
  };
}
