import {
  MANIFEST_FILENAME,
  SPECIALIST_AVATAR_MAX_BYTES,
  detectRasterAvatar,
  formatZodError,
  loadManifest,
  readContainedBinaryFile,
  readContainedRegularFile,
  type SpecialistManifest,
} from "../manifest.js";
import { scanFilesForSecurityIssues, type SecurityFinding } from "../security.js";
import { evalSuiteSchema } from "./eval.js";

/** Options for `agenticos validate`. */
export type ValidateCommandOptions = {
  dir?: string | undefined;
};

/** Result produced by `validateCommand`. */
export type ValidateCommandResult = {
  valid: boolean;
  rootDir: string;
  manifestPath: string;
  manifest?: SpecialistManifest | undefined;
  filesChecked: string[];
  errors: string[];
  findings: SecurityFinding[];
};

function tryReadContainedFile(
  rootDir: string,
  relPath: string,
  label: string,
  errors: string[],
): string | null {
  try {
    return readContainedRegularFile(rootDir, relPath, label);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    return null;
  }
}

/**
 * Validate `agenticos.specialist.json`, verify all referenced prompt/skill/eval files exist
 * as non-symlink regular files inside the root, validate `evalsFile` against `evalSuiteSchema`,
 * and run the half-transparent opacity and secret scanner across the bundle.
 */
export function validateCommand(options: ValidateCommandOptions = {}): ValidateCommandResult {
  const loaded = loadManifest(options.dir);
  const errors: string[] = [];
  const filesToScan: Array<{ file: string; content: string }> = [
    { file: MANIFEST_FILENAME, content: loaded.rawText },
  ];
  const filesChecked = [MANIFEST_FILENAME];

  const promptContent = tryReadContainedFile(
    loaded.rootDir,
    loaded.manifest.promptFile,
    "promptFile",
    errors,
  );
  if (promptContent !== null) {
    filesChecked.push(loaded.manifest.promptFile);
    filesToScan.push({ file: loaded.manifest.promptFile, content: promptContent });
  }

  for (const skillPath of loaded.manifest.skills) {
    const skillContent = tryReadContainedFile(loaded.rootDir, skillPath, "skill", errors);
    if (skillContent !== null) {
      if (
        (skillPath.split("/").pop() ?? "").replace(/\.md$/i, "") ===
          loaded.manifest.imageReview?.requiredSkill &&
        (!skillContent.trim() || skillContent.trim().length > 64_000)
      ) {
        errors.push(
          "The required image review skill must have content of at most 64000 characters.",
        );
      }
      filesChecked.push(skillPath);
      filesToScan.push({ file: skillPath, content: skillContent });
    }
  }

  for (const kbPath of loaded.manifest.knowledge ?? []) {
    const kbContent = tryReadContainedFile(loaded.rootDir, kbPath, "knowledge", errors);
    if (kbContent !== null) {
      filesChecked.push(kbPath);
      filesToScan.push({ file: kbPath, content: kbContent });
    }
  }

  for (const tplPath of loaded.manifest.templates ?? []) {
    const tplContent = tryReadContainedFile(loaded.rootDir, tplPath, "template", errors);
    if (tplContent !== null) {
      filesChecked.push(tplPath);
      filesToScan.push({ file: tplPath, content: tplContent });
    }
  }

  if (loaded.manifest.avatar) {
    try {
      const avatarBytes = readContainedBinaryFile(loaded.rootDir, loaded.manifest.avatar, "avatar");
      if (avatarBytes.byteLength === 0 || avatarBytes.byteLength > SPECIALIST_AVATAR_MAX_BYTES) {
        errors.push(
          `Avatar "${loaded.manifest.avatar}" must be between 1 byte and ${SPECIALIST_AVATAR_MAX_BYTES} bytes.`,
        );
      } else if (!detectRasterAvatar(avatarBytes)) {
        errors.push(
          `Avatar "${loaded.manifest.avatar}" must be a valid PNG, JPEG, or WebP image (SVG is rejected).`,
        );
      } else {
        filesChecked.push(loaded.manifest.avatar);
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }

  const evalsContent = tryReadContainedFile(
    loaded.rootDir,
    loaded.manifest.evalsFile,
    "evalsFile",
    errors,
  );
  if (evalsContent !== null) {
    filesChecked.push(loaded.manifest.evalsFile);
    filesToScan.push({ file: loaded.manifest.evalsFile, content: evalsContent });
    try {
      const parsedEvals: unknown = JSON.parse(evalsContent);
      const suiteCheck = evalSuiteSchema.safeParse(parsedEvals);
      if (!suiteCheck.success) {
        errors.push(
          `Invalid evalsFile ${loaded.manifest.evalsFile}: ${formatZodError(suiteCheck.error).join("; ")}`,
        );
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      errors.push(`Invalid JSON in evalsFile ${loaded.manifest.evalsFile}: ${detail}`);
    }
  }

  const scan = scanFilesForSecurityIssues(filesToScan);
  const valid = errors.length === 0 && scan.ok;

  return {
    valid,
    rootDir: loaded.rootDir,
    manifestPath: loaded.manifestPath,
    manifest: loaded.manifest,
    filesChecked,
    errors,
    findings: scan.findings,
  };
}
