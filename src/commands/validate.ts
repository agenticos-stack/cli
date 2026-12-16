import {
  MANIFEST_FILENAME,
  formatZodError,
  loadManifest,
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
