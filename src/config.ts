import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { CliError, EXIT_CODES } from "./errors.js";

/** Default AgenticOS Partner API origin. */
export const DEFAULT_API_URL = "https://api-v2.agenticos.hk";

const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

/** Stored partner CLI credentials schema (`~/.agenticos/credentials.json`). */
export const credentialsSchema = z.strictObject({
  apiUrl: z.string().url(),
  apiKey: z.string().min(1).optional(),
  sessionToken: z.string().min(1).optional(),
  email: z.string().email().optional(),
  partnerId: z.string().min(1).optional(),
  updatedAt: z.string().min(1),
});
export type PartnerCredentials = z.infer<typeof credentialsSchema>;

/** Options controlling where credentials are read or written. */
export type ConfigLocationOptions = {
  configDir?: string | undefined;
  profile?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
};

/** Resolve and validate an optional credential profile name. */
export function resolveProfileName(options: ConfigLocationOptions = {}): string | undefined {
  const raw = options.profile?.trim() || (options.env ?? process.env).AGENTICOS_PROFILE?.trim();
  if (!raw || raw.toLowerCase() === "default") return undefined;
  if (!PROFILE_NAME_RE.test(raw)) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      `Invalid profile name "${raw}": use 1-32 alphanumeric characters, hyphens, or underscores.`,
    );
  }
  return raw.toLowerCase();
}

/** Resolve the CLI config directory (`AGENTICOS_CONFIG_DIR` or `~/.agenticos`). */
export function resolveConfigDir(options: ConfigLocationOptions = {}): string {
  if (options.configDir?.trim()) {
    return resolve(options.configDir.trim());
  }
  const envDir = (options.env ?? process.env).AGENTICOS_CONFIG_DIR?.trim();
  if (envDir) {
    return resolve(envDir);
  }
  return join(homedir(), ".agenticos");
}

/** Resolve the full path to `credentials.json` (or `credentials.<profile>.json`). */
export function resolveCredentialsPath(options: ConfigLocationOptions = {}): string {
  const profile = resolveProfileName(options);
  const filename = profile ? `credentials.${profile}.json` : "credentials.json";
  return join(resolveConfigDir(options), filename);
}

/** Persist partner credentials with strict `0600` file permissions. */
export function writeCredentials(
  input: Omit<PartnerCredentials, "updatedAt"> & { updatedAt?: string },
  options: ConfigLocationOptions = {},
): { path: string; credentials: PartnerCredentials } {
  const credentials = credentialsSchema.parse({
    ...input,
    updatedAt: input.updatedAt ?? new Date().toISOString(),
  });
  const filePath = resolveCredentialsPath(options);
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  writeFileSync(filePath, `${JSON.stringify(credentials, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  chmodSync(filePath, 0o600);
  return { path: filePath, credentials };
}

/** Read and validate stored credentials; returns `null` when absent. */
export function readCredentials(options: ConfigLocationOptions = {}): PartnerCredentials | null {
  const filePath = resolveCredentialsPath(options);
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }

  const parsedJson: unknown = JSON.parse(raw);
  return credentialsSchema.parse(parsedJson);
}

/** Remove stored credentials if present. */
export function clearCredentials(options: ConfigLocationOptions = {}): boolean {
  const filePath = resolveCredentialsPath(options);
  try {
    rmSync(filePath);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/** Mask an API key or session token for safe terminal display. */
export function maskSecret(value: string): string {
  if (value.length <= 8) return "***";
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}
