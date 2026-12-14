import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

/** Default AgenticOS Partner API origin. */
export const DEFAULT_API_URL = "https://api-v2.agenticos.hk";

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
  env?: NodeJS.ProcessEnv | undefined;
};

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

/** Resolve the full path to `credentials.json`. */
export function resolveCredentialsPath(options: ConfigLocationOptions = {}): string {
  return join(resolveConfigDir(options), "credentials.json");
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
