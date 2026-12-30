import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { DEFAULT_API_URL, readCredentials, type ConfigLocationOptions } from "../config.js";
import { CliError, EXIT_CODES } from "../errors.js";
import {
  MANIFEST_FILENAME,
  SPECIALIST_AVATAR_MAX_BYTES,
  SPECIALIST_MINI_APP_ASSET_MAX_BYTES,
  detectRasterAvatar,
  resolveManifestPath,
  safeRelativePathSchema,
  specialistManifestSchema,
  specialistReleaseNotesSchema,
  type SpecialistManifest,
} from "../manifest.js";
import { assertNoInternalCostLeak } from "../security.js";
import { readApiErrorMessage } from "./partner-api.js";

const bundleExportAvatarSchema = z.object({
  path: safeRelativePathSchema,
  url: z.string().min(1),
  publicUrl: z.string().min(1).nullable().optional(),
  contentType: z.string().min(1).optional(),
});

const bundleExportMiniAppAssetSchema = z.object({
  name: z.string().min(1),
  path: safeRelativePathSchema,
  url: z.string().min(1),
  publicUrl: z.string().min(1).optional(),
  contentType: z.string().min(1).optional(),
  bytes: z.number().int().positive().optional(),
  sha256: z.string().min(1).optional(),
});

const bundleExportResponseSchema = z.object({
  specialistId: z.string().min(1),
  slug: z.string().min(1),
  roleId: z.string().min(1),
  name: z.string().min(1),
  status: z.string().min(1),
  hasUnpublishedDraft: z.boolean().optional(),
  liveVersion: z.string().nullable().optional(),
  releaseNumber: z.number().int().positive().nullable().optional(),
  lastPublishedAt: z.number().int().positive().nullable().optional(),
  draftReleaseNotes: specialistReleaseNotesSchema.nullable().optional(),
  avatar: bundleExportAvatarSchema.nullable().optional(),
  miniAppAssets: z.array(bundleExportMiniAppAssetSchema).optional(),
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

function readExistingLocalPaths(manifestPath: string): {
  promptFile?: string | undefined;
  evalsFile?: string | undefined;
  avatar?: string | undefined;
} | null {
  if (!existsSync(manifestPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    const validRel = (val: unknown): string | undefined => {
      if (typeof val !== "string") return undefined;
      const check = safeRelativePathSchema.safeParse(val);
      return check.success ? check.data : undefined;
    };
    return {
      promptFile: validRel(parsed.promptFile),
      evalsFile: validRel(parsed.evalsFile),
      avatar: validRel(parsed.avatar),
    };
  } catch {
    return null;
  }
}

function resolveRemappedDefaultPath(
  rootDir: string,
  exportedPath: string,
  defaultExportPath: string,
  existingManifestPath: string | undefined,
  canonicalInitPath: string,
): string {
  if (exportedPath !== defaultExportPath) return exportedPath;
  const defaultAbs = resolveManifestPath(rootDir, defaultExportPath);
  if (existsSync(defaultAbs)) return exportedPath;
  if (existingManifestPath && existingManifestPath !== defaultExportPath) {
    const existingAbs = resolveManifestPath(rootDir, existingManifestPath);
    if (existsSync(existingAbs)) return existingManifestPath;
  }
  const initAbs = resolveManifestPath(rootDir, canonicalInitPath);
  if (existsSync(initAbs)) return canonicalInitPath;
  return exportedPath;
}

function avatarPathMatchesExt(relPath: string, ext: "png" | "jpg" | "webp"): boolean {
  const lower = relPath.toLowerCase();
  if (ext === "jpg") return lower.endsWith(".jpg") || lower.endsWith(".jpeg");
  return lower.endsWith(`.${ext}`);
}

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
    `${apiUrl}/v2/partners/specialists/${encodeURIComponent(slug)}/bundle?includeCapabilities=1&welcome=1`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${authToken}`,
        Accept: "application/json",
      },
    },
  );
  if (response.status === 401 || response.status === 403) {
    const fallback = `Authentication failed (HTTP ${response.status}). Run "agenticos login" to re-authenticate.`;
    const detail = await readApiErrorMessage(response, fallback);
    throw new CliError(
      EXIT_CODES.AUTH_ERROR,
      detail === fallback ? fallback : `${fallback} (${detail})`,
    );
  }
  if (!response.ok) {
    const fallback = `Failed to pull specialist "${slug}" (HTTP ${response.status})`;
    const detail = await readApiErrorMessage(response, fallback);
    throw new CliError(
      EXIT_CODES.RUNTIME_ERROR,
      detail === fallback ? fallback : `${fallback}: ${detail}`,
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

  const existingLocal = readExistingLocalPaths(manifestPath);
  const targetPromptFile = resolveRemappedDefaultPath(
    rootDir,
    parsed.manifest.promptFile,
    "prompt.md",
    existingLocal?.promptFile,
    "prompts/system.md",
  );
  const targetEvalsFile = resolveRemappedDefaultPath(
    rootDir,
    parsed.manifest.evalsFile,
    "evals.json",
    existingLocal?.evalsFile,
    "evals/smoke.json",
  );

  const pathRemap = new Map<string, string>();
  if (targetPromptFile !== parsed.manifest.promptFile) {
    pathRemap.set(parsed.manifest.promptFile, targetPromptFile);
  }
  if (targetEvalsFile !== parsed.manifest.evalsFile) {
    pathRemap.set(parsed.manifest.evalsFile, targetEvalsFile);
  }

  const liveVersionFallback =
    !parsed.manifest.version &&
    typeof parsed.liveVersion === "string" &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(parsed.liveVersion.trim())
      ? parsed.liveVersion.trim()
      : undefined;

  const manifestToWrite: SpecialistManifest = {
    ...parsed.manifest,
    ...(liveVersionFallback ? { version: liveVersionFallback } : {}),
    ...(!parsed.manifest.releaseNotes && parsed.draftReleaseNotes
      ? { releaseNotes: parsed.draftReleaseNotes }
      : {}),
    promptFile: targetPromptFile,
    evalsFile: targetEvalsFile,
  };
  const filesToWrite = parsed.files.map((file) => ({
    path: pathRemap.get(file.path) ?? file.path,
    content: file.content,
  }));

  let downloadedAvatar: { path: string; bytes: Uint8Array } | null = null;
  if (parsed.avatar) {
    const rawAvatarUrl = parsed.avatar.url.trim();
    const avatarFetchUrl = /^https?:\/\//i.test(rawAvatarUrl)
      ? rawAvatarUrl
      : `${apiUrl}${rawAvatarUrl.startsWith("/") ? rawAvatarUrl : `/${rawAvatarUrl}`}`;
    const sameOrigin = (() => {
      try {
        return new URL(avatarFetchUrl).origin === new URL(apiUrl).origin;
      } catch {
        return false;
      }
    })();
    const avatarRes = await fetchFn(avatarFetchUrl, {
      method: "GET",
      headers: sameOrigin ? { Authorization: `Bearer ${authToken}` } : {},
    });
    if (avatarRes.status === 401 || avatarRes.status === 403) {
      const fallback = `Authentication failed while downloading avatar (HTTP ${avatarRes.status}).`;
      const detail = await readApiErrorMessage(avatarRes, fallback);
      throw new CliError(
        EXIT_CODES.AUTH_ERROR,
        detail === fallback ? fallback : `${fallback} (${detail})`,
      );
    }
    if (avatarRes.ok) {
      const bytes = new Uint8Array(await avatarRes.arrayBuffer());
      const verified =
        bytes.byteLength > 0 && bytes.byteLength <= SPECIALIST_AVATAR_MAX_BYTES
          ? detectRasterAvatar(bytes)
          : null;
      if (verified) {
        const targetAvatarPath =
          existingLocal?.avatar && avatarPathMatchesExt(existingLocal.avatar, verified.ext)
            ? existingLocal.avatar
            : parsed.avatar.path;
        downloadedAvatar = { path: targetAvatarPath, bytes };
        manifestToWrite.avatar = targetAvatarPath;
      }
    }
  }

  if (manifestToWrite.avatar && !downloadedAvatar) {
    const avatarAbs = resolveManifestPath(rootDir, manifestToWrite.avatar);
    if (!existsSync(avatarAbs)) {
      delete manifestToWrite.avatar;
    }
  }

  const downloadedMiniAppAssets: Array<{ path: string; bytes: Uint8Array }> = [];
  for (const asset of parsed.miniAppAssets ?? []) {
    const rawAssetUrl = asset.url.trim();
    const assetFetchUrl = /^https?:\/\//i.test(rawAssetUrl)
      ? rawAssetUrl
      : `${apiUrl}${rawAssetUrl.startsWith("/") ? rawAssetUrl : `/${rawAssetUrl}`}`;
    const sameOrigin = (() => {
      try {
        return new URL(assetFetchUrl).origin === new URL(apiUrl).origin;
      } catch {
        return false;
      }
    })();
    const assetRes = await fetchFn(assetFetchUrl, {
      method: "GET",
      headers: sameOrigin ? { Authorization: `Bearer ${authToken}` } : {},
    });
    if (assetRes.status === 401 || assetRes.status === 403) {
      const fallback = `Authentication failed while downloading Mini-App asset "${asset.name}" (HTTP ${assetRes.status}).`;
      const detail = await readApiErrorMessage(assetRes, fallback);
      throw new CliError(
        EXIT_CODES.AUTH_ERROR,
        detail === fallback ? fallback : `${fallback} (${detail})`,
      );
    }
    if (assetRes.ok) {
      const bytes = new Uint8Array(await assetRes.arrayBuffer());
      if (bytes.byteLength > 0 && bytes.byteLength <= SPECIALIST_MINI_APP_ASSET_MAX_BYTES) {
        downloadedMiniAppAssets.push({ path: asset.path, bytes });
      }
    }
  }

  for (const file of filesToWrite) {
    const absTarget = resolveManifestPath(rootDir, file.path);
    if (existsSync(absTarget) && !options.force) {
      throw new CliError(
        EXIT_CODES.USAGE_ERROR,
        `File already exists at ${absTarget}. Pass --force to overwrite.`,
      );
    }
  }
  if (downloadedAvatar) {
    const absAvatar = resolveManifestPath(rootDir, downloadedAvatar.path);
    if (existsSync(absAvatar) && !options.force) {
      throw new CliError(
        EXIT_CODES.USAGE_ERROR,
        `File already exists at ${absAvatar}. Pass --force to overwrite.`,
      );
    }
  }
  for (const asset of downloadedMiniAppAssets) {
    const absAsset = resolveManifestPath(rootDir, asset.path);
    if (existsSync(absAsset) && !options.force) {
      throw new CliError(
        EXIT_CODES.USAGE_ERROR,
        `File already exists at ${absAsset}. Pass --force to overwrite.`,
      );
    }
  }

  mkdirSync(rootDir, { recursive: true });
  writeFileSync(manifestPath, `${JSON.stringify(manifestToWrite, null, 2)}\n`, "utf8");
  const filesWritten = [MANIFEST_FILENAME];

  for (const file of filesToWrite) {
    const absTarget = resolveManifestPath(rootDir, file.path);
    mkdirSync(dirname(absTarget), { recursive: true });
    writeFileSync(absTarget, file.content, "utf8");
    filesWritten.push(file.path);
  }

  if (downloadedAvatar) {
    const absAvatar = resolveManifestPath(rootDir, downloadedAvatar.path);
    mkdirSync(dirname(absAvatar), { recursive: true });
    writeFileSync(absAvatar, downloadedAvatar.bytes);
    filesWritten.push(downloadedAvatar.path);
  }

  for (const asset of downloadedMiniAppAssets) {
    const absAsset = resolveManifestPath(rootDir, asset.path);
    mkdirSync(dirname(absAsset), { recursive: true });
    writeFileSync(absAsset, asset.bytes);
    filesWritten.push(asset.path);
  }

  return {
    slug: parsed.slug,
    roleId: parsed.roleId,
    specialistId: parsed.specialistId,
    status: parsed.status,
    hasUnpublishedDraft: Boolean(parsed.hasUnpublishedDraft),
    rootDir,
    manifest: manifestToWrite,
    filesWritten,
    apiUrl,
  };
}
