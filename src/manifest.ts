import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { CliError, EXIT_CODES } from "./errors.js";

/** Canonical specialist manifest filename expected in a specialist directory. */
export const MANIFEST_FILENAME = "agenticos.specialist.json";

/** Supported specialist hire pricing modes. */
export const PRICING_MODES = ["tokens_only", "per_task", "per_day", "per_month"] as const;
export type PricingMode = (typeof PRICING_MODES)[number];

/** Safe relative POSIX-style file path that cannot escape the specialist root. */
export const safeRelativePathSchema = z
  .string()
  .trim()
  .min(1, "Path must not be empty")
  .max(240, "Path is too long")
  .refine((value) => !value.includes("\0"), "Path must not contain NUL bytes")
  .refine((value) => !isAbsolute(value) && !/^[A-Za-z]:/.test(value), "Path must be relative")
  .refine(
    (value) => !value.startsWith("\\") && !value.includes("\\"),
    "Use forward slashes in paths",
  )
  .refine(
    (value) =>
      !value.split("/").some((segment) => segment === "" || segment === "." || segment === ".."),
    "Path must not contain empty, '.' or '..' segments",
  );

/** External or built-in tool declaration for a specialist manifest. */
export const specialistToolSchema = z.union([
  z.string().trim().min(1).max(64),
  z.strictObject({
    name: z.string().trim().min(1).max(64),
    description: z.string().trim().min(1).max(300),
    endpoint: z.string().url().optional(),
    transport: z.enum(["http_get", "mcp"]).optional(),
    method: z.enum(["GET", "POST", "PUT", "DELETE"]).optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
    requiresConfirmation: z.boolean().optional(),
  }),
]);
export type SpecialistTool = z.infer<typeof specialistToolSchema>;

/** 3-tier memory configuration matching ConsumerAgentDO capabilities. */
export const specialistMemorySchema = z.strictObject({
  thread: z.boolean(),
  longTerm: z.boolean(),
  bundle: z.boolean(),
});
export type SpecialistMemory = z.infer<typeof specialistMemorySchema>;

/** Built-in runtime capability toggles for a specialist manifest. */
export const specialistCapabilitiesSchema = z.strictObject({
  memory: z.boolean().optional(),
  webBrowsing: z.boolean().optional(),
  interactiveCanvas: z.boolean().optional(),
  actionCards: z.boolean().optional(),
  fileReading: z.boolean().optional(),
});
export type SpecialistCapabilities = z.infer<typeof specialistCapabilitiesSchema>;

/** Creator hire pricing plan configuration (kept separate from internal token metering). */
export const specialistPricingSchema = z
  .strictObject({
    mode: z.enum(PRICING_MODES),
    priceCents: z.number().int().nonnegative(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/, "Currency must be a 3-letter ISO code (e.g. HKD, USD)"),
  })
  .superRefine((pricing, ctx) => {
    if (pricing.mode === "tokens_only" && pricing.priceCents !== 0) {
      ctx.addIssue({
        code: "custom",
        path: ["priceCents"],
        message: "tokens_only pricing mode must set priceCents to 0",
      });
    }
    if (pricing.mode !== "tokens_only" && pricing.priceCents <= 0) {
      ctx.addIssue({
        code: "custom",
        path: ["priceCents"],
        message: `${pricing.mode} pricing mode requires priceCents > 0`,
      });
    }
  });
export type SpecialistPricing = z.infer<typeof specialistPricingSchema>;

/** Zod schema for `agenticos.specialist.json`. */
export const specialistManifestSchema = z.strictObject({
  slug: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "slug must be lowercase kebab-case"),
  roleId: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "roleId must be lowercase kebab-case"),
  name: z.string().trim().min(1).max(120),
  version: z
    .string()
    .regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, "version must be MAJOR.MINOR.PATCH")
    .optional(),
  category: z.string().trim().min(1).max(64),
  summary: z.string().trim().min(1).max(500),
  promptFile: safeRelativePathSchema,
  skills: z.array(safeRelativePathSchema),
  knowledge: z.array(safeRelativePathSchema).optional(),
  tools: z.array(specialistToolSchema),
  preferredModel: z.string().trim().min(1).max(160).optional(),
  modelMode: z.enum(["default", "pinned"]).optional(),
  delegateModels: z.array(z.string().trim().min(1).max(160)).max(6).optional(),
  memory: specialistMemorySchema,
  capabilities: specialistCapabilitiesSchema.optional(),
  pricing: specialistPricingSchema,
  evalsFile: safeRelativePathSchema,
});
export type SpecialistManifest = z.infer<typeof specialistManifestSchema>;

/** Loaded manifest alongside resolved filesystem locations. */
export type LoadedManifest = {
  manifestPath: string;
  rootDir: string;
  rawText: string;
  manifest: SpecialistManifest;
};

function assertInsideRoot(realRoot: string, realTarget: string, displayPath: string): void {
  const rel = relative(realRoot, realTarget);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Path "${displayPath}" escapes specialist root directory`,
    );
  }
}

/**
 * Resolve a manifest-relative path and enforce both lexical containment and
 * non-symlink / realpath containment within `rootDir`.
 */
export function resolveManifestPath(rootDir: string, relativePath: string): string {
  const parsed = safeRelativePathSchema.safeParse(relativePath);
  if (!parsed.success) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Invalid path "${relativePath}": ${formatZodError(parsed.error).join("; ")}`,
    );
  }
  const checked = parsed.data;
  const absRoot = resolve(rootDir);
  const absTarget = resolve(absRoot, checked);
  const rel = relative(absRoot, absTarget);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Path "${relativePath}" escapes specialist root directory`,
    );
  }

  let realRoot = absRoot;
  if (existsSync(absRoot)) {
    if (lstatSync(absRoot).isSymbolicLink()) {
      throw new CliError(
        EXIT_CODES.VALIDATION_ERROR,
        `Specialist root directory must not be a symlink: ${absRoot}`,
      );
    }
    realRoot = realpathSync(absRoot);
  }

  let cursor = absRoot;
  const segments = checked.split("/");
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    cursor = join(cursor, segment);
    if (!existsSync(cursor)) break;
    const stats = lstatSync(cursor);
    if (stats.isSymbolicLink()) {
      throw new CliError(
        EXIT_CODES.VALIDATION_ERROR,
        `Symlinks are not permitted in specialist bundle paths: ${relativePath}`,
      );
    }
  }

  if (existsSync(absTarget)) {
    const realTarget = realpathSync(absTarget);
    assertInsideRoot(realRoot, realTarget, relativePath);
    return realTarget;
  }

  return absTarget;
}

/**
 * Safely read a regular file inside `rootDir`, rejecting symlinks, directories,
 * missing files, and realpath escapes.
 */
export function readContainedRegularFile(
  rootDir: string,
  relativePath: string,
  label: string,
): string {
  const resolvedPath = resolveManifestPath(rootDir, relativePath);
  if (!existsSync(resolvedPath)) {
    throw new CliError(EXIT_CODES.VALIDATION_ERROR, `Missing ${label} file: ${relativePath}`);
  }
  const lstats = lstatSync(resolvedPath);
  if (lstats.isSymbolicLink()) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Referenced ${label} path must not be a symlink: ${relativePath}`,
    );
  }
  if (!lstats.isFile()) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Referenced ${label} path is not a regular file: ${relativePath}`,
    );
  }
  const realRoot = realpathSync(resolve(rootDir));
  const realTarget = realpathSync(resolvedPath);
  assertInsideRoot(realRoot, realTarget, relativePath);
  return readFileSync(realTarget, "utf8");
}

/** Format Zod validation issues into readable single-line strings. */
export function formatZodError(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

/** Resolve manifest file and directory path from either a directory or manifest file path. */
export function locateManifest(dirOrFilePath: string = process.cwd()): {
  manifestPath: string;
  rootDir: string;
} {
  const target = resolve(dirOrFilePath);
  try {
    const stats = statSync(target);
    if (stats.isDirectory()) {
      return {
        manifestPath: resolve(target, MANIFEST_FILENAME),
        rootDir: target,
      };
    }
    return {
      manifestPath: target,
      rootDir: resolve(target, ".."),
    };
  } catch {
    return {
      manifestPath: resolve(target, MANIFEST_FILENAME),
      rootDir: target,
    };
  }
}

/** Read, parse, and validate `agenticos.specialist.json` from a directory or file path. */
export function loadManifest(dirOrFilePath: string = process.cwd()): LoadedManifest {
  const { manifestPath, rootDir } = locateManifest(dirOrFilePath);
  if (existsSync(rootDir) && lstatSync(rootDir).isSymbolicLink()) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Specialist root directory must not be a symlink: ${rootDir}`,
    );
  }
  if (!existsSync(manifestPath)) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Unable to read manifest at ${manifestPath}: file does not exist`,
    );
  }
  const manifestLstat = lstatSync(manifestPath);
  if (manifestLstat.isSymbolicLink() || !manifestLstat.isFile()) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Manifest at ${manifestPath} must be a regular non-symlink file`,
    );
  }
  const realRoot = realpathSync(rootDir);
  const realManifest = realpathSync(manifestPath);
  assertInsideRoot(realRoot, realManifest, MANIFEST_FILENAME);

  let rawText: string;
  try {
    rawText = readFileSync(realManifest, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Unable to read manifest at ${manifestPath}: ${detail}`,
      undefined,
      error,
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Invalid JSON in ${manifestPath}: ${detail}`,
      undefined,
      error,
    );
  }

  const result = specialistManifestSchema.safeParse(parsedJson);
  if (!result.success) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Invalid specialist manifest in ${manifestPath}:\n  - ${formatZodError(result.error).join("\n  - ")}`,
    );
  }

  return {
    manifestPath: realManifest,
    rootDir: realRoot,
    rawText,
    manifest: result.data,
  };
}
