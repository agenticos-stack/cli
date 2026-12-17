import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { DEFAULT_API_URL, readCredentials, type ConfigLocationOptions } from "../config.js";
import { CliError, EXIT_CODES } from "../errors.js";
import {
  MANIFEST_FILENAME,
  resolveManifestPath,
  safeRelativePathSchema,
  specialistManifestSchema,
  type SpecialistManifest,
} from "../manifest.js";
import { assertNoInternalCostLeak } from "../security.js";

const bundleExportResponseSchema = z.object({
  specialistId: z.string().min(1),
  slug: z.string().min(1),
  roleId: z.string().min(1),
  name: z.string().min(1),
  status: z.string().min(1),
  hasUnpublishedDraft: z.boolean().optional(),
  manifest: specialistManifestSchema,
  files: z.array(
    z.object({
      path: safeRelativePathSchema,
      content: z.string(),
    }),
  ),
});

/** Options for `agenticos pull <slug>`. */
export type PullCommandOptions = ConfigLocationOptions & {
  slug: string;
  dir?: string | undefined;
  force?: boolean | undefined;
  apiUrl?: string | undefined;
  apiKey?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
};

/** Result returned by `pullCommand`. */
export type PullCommandResult = {
  slug: string;
  roleId: string;
  specialistId: string;
  status: string;
  hasUnpublishedDraft: boolean;
  rootDir: string;
  manifest: SpecialistManifest;
  filesWritten: string[];
  apiUrl: string;
};

/** Download a specialist bundle (effective Draft if present) into a local directory. */
export async function pullCommand(options: PullCommandOptions): Promise<PullCommandResult> {
  const slug = options.slug.trim();
  if (!slug) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      "Usage: agenticos pull <slug> [--dir <path>] [--force]",
    );
  }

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

  const response = await fetchFn(
    `${apiUrl}/v2/partners/specialists/${encodeURIComponent(slug)}/bundle?includeCapabilities=1`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${authToken}`,
        Accept: "application/json",
      },
    },
  );
  if (response.status === 401 || response.status === 403) {
    throw new CliError(
      EXIT_CODES.AUTH_ERROR,
      `Authentication failed (HTTP ${response.status}). Run "agenticos login" to re-authenticate.`,
    );
  }
  if (!response.ok) {
    throw new CliError(
      EXIT_CODES.RUNTIME_ERROR,
      `Failed to pull specialist "${slug}" (HTTP ${response.status})`,
    );
  }

  const envelope = (await response.json()) as { data?: unknown };
  const payload = envelope?.data !== undefined ? envelope.data : envelope;
  assertNoInternalCostLeak(payload, "pull-bundle");
  const parsed = bundleExportResponseSchema.parse(payload);

  const rootDir = resolve(options.dir?.trim() || parsed.slug);
  const manifestPath = resolve(rootDir, MANIFEST_FILENAME);
  if (existsSync(manifestPath) && !options.force) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      `Manifest already exists at ${manifestPath}. Pass --force to overwrite.`,
    );
  }

  mkdirSync(rootDir, { recursive: true });
  writeFileSync(manifestPath, `${JSON.stringify(parsed.manifest, null, 2)}\n`, "utf8");
  const filesWritten = [MANIFEST_FILENAME];

  for (const file of parsed.files) {
    const absTarget = resolveManifestPath(rootDir, file.path);
    if (existsSync(absTarget) && !options.force) {
      throw new CliError(
        EXIT_CODES.USAGE_ERROR,
        `File already exists at ${absTarget}. Pass --force to overwrite.`,
      );
    }
    mkdirSync(dirname(absTarget), { recursive: true });
    writeFileSync(absTarget, file.content, "utf8");
    filesWritten.push(file.path);
  }

  return {
    slug: parsed.slug,
    roleId: parsed.roleId,
    specialistId: parsed.specialistId,
    status: parsed.status,
    hasUnpublishedDraft: Boolean(parsed.hasUnpublishedDraft),
    rootDir,
    manifest: parsed.manifest,
    filesWritten,
    apiUrl,
  };
}
