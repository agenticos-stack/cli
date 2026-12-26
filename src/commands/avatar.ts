import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { CliError, EXIT_CODES } from "../errors.js";
import { detectRasterAvatar, SPECIALIST_AVATAR_MAX_BYTES } from "../manifest.js";
import { assertNoInternalCostLeak } from "../security.js";
import {
  readApiErrorMessage,
  resolveOwnedSpecialistId,
  resolvePartnerAuth,
  resolveTargetSlugOrId,
  unwrapApiEnvelope,
  type PartnerAuthOptions,
} from "./partner-api.js";

export type AvatarAction = "set" | "delete";

/** Options for `agenticos avatar set <path>` / `agenticos avatar delete`. */
export type AvatarCommandOptions = PartnerAuthOptions & {
  action: AvatarAction;
  filePath?: string | undefined;
  slug?: string | undefined;
  dir?: string | undefined;
  draft?: boolean | undefined;
};

/** Result emitted by `avatarCommand`. */
export type AvatarCommandResult = {
  action: AvatarAction;
  slug: string;
  specialistId: string;
  avatarUrl: string | null;
  contentType?: string | undefined;
  bytes?: number | undefined;
  draft?: boolean | undefined;
  apiUrl: string;
};

/** Upload or delete a specialist's raster avatar (`PNG`, `JPEG`, or `WebP`, max 2 MiB). */
export async function avatarCommand(options: AvatarCommandOptions): Promise<AvatarCommandResult> {
  const auth = resolvePartnerAuth(options);
  const slug = resolveTargetSlugOrId(options.slug, options.dir);
  const specialistId = await resolveOwnedSpecialistId(auth, slug);

  if (options.action === "delete") {
    const res = await auth.fetchFn(
      `${auth.apiUrl}/v2/partners/specialists/${encodeURIComponent(specialistId)}/avatar`,
      {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${auth.authToken}`,
          Accept: "application/json",
        },
      },
    );
    if (res.status === 401 || res.status === 403) {
      throw new CliError(
        EXIT_CODES.AUTH_ERROR,
        await readApiErrorMessage(res, `Authentication failed (HTTP ${res.status}).`),
      );
    }
    if (!res.ok) {
      throw new CliError(
        EXIT_CODES.RUNTIME_ERROR,
        await readApiErrorMessage(res, `Failed to delete avatar (HTTP ${res.status})`),
      );
    }
    const payload = unwrapApiEnvelope(await res.json()) as { avatarUrl?: string | null };
    assertNoInternalCostLeak(payload, "avatar-delete");
    return {
      action: "delete",
      slug,
      specialistId,
      avatarUrl: payload?.avatarUrl ?? null,
      apiUrl: auth.apiUrl,
    };
  }

  const rawPath = options.filePath?.trim();
  if (!rawPath) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      "Usage: agenticos avatar set <path> [--slug <slug>] [--draft]",
    );
  }
  const absPath = resolve(rawPath);
  if (!existsSync(absPath)) {
    throw new CliError(EXIT_CODES.VALIDATION_ERROR, `Avatar file does not exist: ${rawPath}`);
  }
  const stats = lstatSync(absPath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Avatar path must be a regular non-symlink file: ${rawPath}`,
    );
  }
  const bytes = new Uint8Array(readFileSync(absPath));
  if (bytes.byteLength === 0 || bytes.byteLength > SPECIALIST_AVATAR_MAX_BYTES) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Avatar file must be between 1 byte and ${SPECIALIST_AVATAR_MAX_BYTES} bytes.`,
    );
  }
  const verified = detectRasterAvatar(bytes);
  if (!verified) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Avatar "${rawPath}" must be a verified PNG, JPEG, or WebP image (SVG is rejected).`,
    );
  }

  const form = new FormData();
  form.set(
    "file",
    new Blob([Uint8Array.from(bytes)], { type: verified.contentType }),
    basename(absPath) || `avatar.${verified.ext}`,
  );
  const endpoint = options.draft
    ? `${auth.apiUrl}/v2/partners/specialists/${encodeURIComponent(specialistId)}/avatar?draft=1`
    : `${auth.apiUrl}/v2/partners/specialists/${encodeURIComponent(specialistId)}/avatar`;
  const res = await auth.fetchFn(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${auth.authToken}`,
    },
    body: form,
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
      await readApiErrorMessage(res, `Failed to upload avatar (HTTP ${res.status})`),
    );
  }
  const payload = unwrapApiEnvelope(await res.json()) as { avatarUrl?: string | null };
  assertNoInternalCostLeak(payload, "avatar-set");
  return {
    action: "set",
    slug,
    specialistId,
    avatarUrl: typeof payload?.avatarUrl === "string" ? payload.avatarUrl : null,
    contentType: verified.contentType,
    bytes: bytes.byteLength,
    ...(options.draft ? { draft: true } : {}),
    apiUrl: auth.apiUrl,
  };
}
