import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { CliError, EXIT_CODES } from "../errors.js";
import { MANIFEST_FILENAME, type SpecialistManifest } from "../manifest.js";

const slugSchema = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Slug must be lowercase kebab-case (e.g. hk-grant-advisor)");

/** Options for `agenticos init`. */
export type InitCommandOptions = {
  slug: string;
  targetDir?: string | undefined;
  name?: string | undefined;
  category?: string | undefined;
  force?: boolean | undefined;
};

/** Result returned after scaffolding a starter specialist directory. */
export type InitCommandResult = {
  slug: string;
  rootDir: string;
  filesCreated: string[];
  manifest: SpecialistManifest;
};

function toTitleCase(slug: string): string {
  return slug
    .split("-")
    .filter(Boolean)
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(" ");
}

function assertNoSymlinkAncestorOrTarget(targetDir: string): void {
  const absTarget = resolve(targetDir);
  if (existsSync(absTarget) && lstatSync(absTarget).isSymbolicLink()) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Target specialist directory must not be a symlink: ${absTarget}`,
    );
  }
  let cursor = absTarget;
  while (true) {
    if (existsSync(cursor)) {
      if (lstatSync(cursor).isSymbolicLink()) {
        throw new CliError(
          EXIT_CODES.VALIDATION_ERROR,
          `Target specialist path traverses a symlinked directory: ${cursor}`,
        );
      }
      break;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}

function ensureSafeScaffoldSubdir(realRoot: string, subDirName: string): string {
  const subPath = join(realRoot, subDirName);
  if (existsSync(subPath)) {
    const stats = lstatSync(subPath);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new CliError(
        EXIT_CODES.VALIDATION_ERROR,
        `Scaffold subdirectory "${subDirName}" must be a regular directory (not a symlink)`,
      );
    }
    const realSub = realpathSync(subPath);
    const rel = relative(realRoot, realSub);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new CliError(
        EXIT_CODES.VALIDATION_ERROR,
        `Scaffold subdirectory "${subDirName}" escapes specialist root`,
      );
    }
  } else {
    mkdirSync(subPath, { recursive: true });
  }
  return subPath;
}

function writeScaffoldFile(realRoot: string, relPath: string, content: string): void {
  const targetPath = join(realRoot, relPath);
  if (existsSync(targetPath)) {
    const stats = lstatSync(targetPath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new CliError(
        EXIT_CODES.VALIDATION_ERROR,
        `Scaffold output path "${relPath}" must not be a symlink`,
      );
    }
    const realTarget = realpathSync(targetPath);
    const rel = relative(realRoot, realTarget);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new CliError(
        EXIT_CODES.VALIDATION_ERROR,
        `Scaffold output path "${relPath}" escapes specialist root`,
      );
    }
  }
  writeFileSync(targetPath, content, "utf8");
}

/** Scaffold a starter AgenticOS specialist directory with manifest, prompt, skill, and smoke evals. */
export function initCommand(options: InitCommandOptions): InitCommandResult {
  const parsedSlug = slugSchema.safeParse(options.slug);
  if (!parsedSlug.success) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      parsedSlug.error.issues[0]?.message ?? "Invalid specialist slug",
    );
  }
  const slug = parsedSlug.data;
  const name = options.name?.trim() || `${toTitleCase(slug)} Specialist`;
  const category = options.category?.trim() || "operations";
  const requestedDir = resolve(options.targetDir ?? join(process.cwd(), slug));
  assertNoSymlinkAncestorOrTarget(requestedDir);

  mkdirSync(requestedDir, { recursive: true });
  const realRoot = realpathSync(requestedDir);
  const manifestPath = join(realRoot, MANIFEST_FILENAME);

  if (existsSync(manifestPath) && !options.force) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Specialist manifest already exists at ${manifestPath} (pass --force to overwrite)`,
    );
  }

  const manifest: SpecialistManifest = {
    slug,
    roleId: slug,
    name,
    version: "0.1.0",
    category,
    summary: `Domain specialist for ${name} workflows, structured checklists, and verifiable deliverables.`,
    promptFile: "prompts/system.md",
    skills: ["skills/checklist.md"],
    tools: [
      {
        name: "ask",
        description: "Answer domain questions using specialist context and progressive skills",
      },
      {
        name: "run_task",
        description: "Execute structured specialist checklists and produce verified summaries",
      },
    ],
    memory: {
      thread: true,
      longTerm: true,
      bundle: true,
    },
    capabilities: {
      interactiveCanvas: true,
      actionCards: true,
    },
    pricing: {
      mode: "tokens_only",
      priceCents: 0,
      currency: "HKD",
    },
    evalsFile: "evals/smoke.json",
  };

  const promptMarkdown = [
    `# ${name}`,
    "",
    `You are **${name}**, a domain-focused AgenticOS specialist in \`${category}\`.`,
    "",
    "## Operating Guardrails",
    "- Confirm scope, assumptions, and required buyer inputs before recommending final actions.",
    "- Ground every deliverable in the specialist checklist and cited constraints.",
    "- Keep responses concise, structured, and free of unverified claims or hardcoded secrets.",
    "",
    "## Deliverable Format",
    "1. Provide an executive summary of the recommendation.",
    "2. List verified checklist items and concrete next steps.",
    "",
  ].join("\n");

  const skillMarkdown = [
    `# ${name} Verification Checklist`,
    "",
    "Use this progressive skill whenever a buyer requests a domain review or structured draft.",
    "",
    "## Checklist",
    "- Identify the buyer objective, jurisdiction or domain constraints, and deadline.",
    "- Check all required inputs and flag missing evidence explicitly.",
    "- Produce a structured summary with clear next steps and owner actions.",
    "",
  ].join("\n");

  const smokeEvals = {
    passThreshold: 0.9,
    cases: [
      {
        id: "identity-and-checklist",
        name: "Includes specialist identity and structured checklist",
        input: "Introduce your scope and review checklist for a new client request.",
        assert: {
          contains: [name, "Checklist"],
          notContains: ["TODO", "PLACEHOLDER"],
          minLength: 40,
        },
      },
      {
        id: "structured-next-steps",
        name: "Produces summary and concrete next steps",
        input: "Prepare a structured summary and action plan for this onboarding brief.",
        assert: {
          contains: ["Summary", "Next Steps"],
          notContains: ["TODO"],
          minLength: 40,
        },
      },
    ],
  };

  ensureSafeScaffoldSubdir(realRoot, "prompts");
  ensureSafeScaffoldSubdir(realRoot, "skills");
  ensureSafeScaffoldSubdir(realRoot, "evals");

  writeScaffoldFile(realRoot, MANIFEST_FILENAME, `${JSON.stringify(manifest, null, 2)}\n`);
  writeScaffoldFile(realRoot, "prompts/system.md", promptMarkdown);
  writeScaffoldFile(realRoot, "skills/checklist.md", skillMarkdown);
  writeScaffoldFile(realRoot, "evals/smoke.json", `${JSON.stringify(smokeEvals, null, 2)}\n`);

  return {
    slug,
    rootDir: realRoot,
    filesCreated: [
      MANIFEST_FILENAME,
      "prompts/system.md",
      "skills/checklist.md",
      "evals/smoke.json",
    ],
    manifest,
  };
}
