import { CliError, EXIT_CODES } from "./errors.js";
import {
  loadManifest,
  readContainedBinaryFile,
  readContainedRegularFile,
  skillEntryMcpVisibility,
  skillEntryPath,
  verifyMiniAppAssetFile,
  type SpecialistFunctionBilling,
  type SpecialistManifest,
  type SpecialistSkillMcpVisibility,
} from "./manifest.js";
import { bundlePartnerFunction } from "./function-bundler.js";
import { resolveSpecialistStorage, type LoadedStorageBundleFiles } from "./storage.js";
import { resolveCompiledFunctionEntry } from "./ts-function.js";

/** Loaded skill file attached to a specialist bundle. */
export type LoadedSkillFile = {
  path: string;
  title: string;
  content: string;
  mcpVisibility?: SpecialistSkillMcpVisibility | undefined;
};

/** Loaded sandboxed JS/MJS/TS function file attached to a specialist bundle (transpiled & bundled to ESM JS). */
export type LoadedFunctionFile = {
  name: string;
  description: string;
  entry: string;
  sourceEntry?: string | undefined;
  parameters?: Record<string, unknown> | undefined;
  allowedHosts?: string[] | undefined;
  readOnly?: boolean | undefined;
  threadState?: boolean | undefined;
  mcpExpose?: boolean | undefined;
  billing?: SpecialistFunctionBilling | undefined;
  content: string;
  transpiled?: boolean | undefined;
  bundled?: boolean | undefined;
  importedFiles?: string[] | undefined;
};

/** Loaded companion static/WASM asset declared on `manifest.miniApp.assets[]`. */
export type LoadedMiniAppAssetFile = {
  name: string;
  path: string;
  contentType: string;
  bytes: Uint8Array;
};

/** Rewrite `manifest.functions[].entry` from `.ts`/`.mts` to compiled `.js`/`.mjs` for bundles. */
export function withCompiledFunctionEntries(manifest: SpecialistManifest): SpecialistManifest {
  if (!manifest.functions || manifest.functions.length === 0) return manifest;
  return {
    ...manifest,
    functions: manifest.functions.map((fn) => ({
      ...fn,
      entry: resolveCompiledFunctionEntry(fn.entry),
    })),
  };
}

/** Loaded self-contained Mini-App HTML file attached to a specialist bundle. */
export type LoadedMiniAppFile = {
  title: string;
  titleZh?: string | undefined;
  entry: string;
  autoOpen?: boolean | undefined;
  content: string;
  assets?: LoadedMiniAppAssetFile[] | undefined;
};

/** Fully loaded specialist files from disk. */
export type LoadedSpecialistBundle = {
  manifestPath: string;
  rootDir: string;
  rawManifestText: string;
  manifest: SpecialistManifest;
  promptContent: string;
  skills: LoadedSkillFile[];
  knowledge: LoadedSkillFile[];
  templates: LoadedSkillFile[];
  functions: LoadedFunctionFile[];
  miniApp?: LoadedMiniAppFile | undefined;
  storage?: LoadedStorageBundleFiles | undefined;
  evalsContent: string;
};

/** Extract the first Markdown H1 heading or fall back to a file label. */
export function extractMarkdownTitle(content: string, fallback: string): string {
  const match = /^#\s+(.+)$/m.exec(content);
  return match?.[1]?.trim() || fallback;
}

/** Load the specialist manifest and all referenced prompt, skill, and eval files. */
export function loadSpecialistBundle(dir?: string): LoadedSpecialistBundle {
  const loaded = loadManifest(dir);
  const promptContent = readContainedRegularFile(
    loaded.rootDir,
    loaded.manifest.promptFile,
    "promptFile",
  );
  const skills = loaded.manifest.skills.map((skillEntry) => {
    const skillPath = skillEntryPath(skillEntry);
    const mcpVisibility = skillEntryMcpVisibility(skillEntry);
    const content = readContainedRegularFile(loaded.rootDir, skillPath, "skill");
    return {
      path: skillPath,
      title: extractMarkdownTitle(content, skillPath),
      content,
      ...(mcpVisibility === "private" ? { mcpVisibility } : {}),
    };
  });
  const knowledge = (loaded.manifest.knowledge ?? []).map((kbPath) => {
    const content = readContainedRegularFile(loaded.rootDir, kbPath, "knowledge");
    return {
      path: kbPath,
      title: extractMarkdownTitle(content, kbPath),
      content,
    };
  });
  const templates = (loaded.manifest.templates ?? []).map((tplPath) => {
    const content = readContainedRegularFile(loaded.rootDir, tplPath, "template");
    return {
      path: tplPath,
      title: extractMarkdownTitle(content, tplPath),
      content,
    };
  });
  const functions: LoadedFunctionFile[] = (loaded.manifest.functions ?? []).map((fn) => {
    const bundled = bundlePartnerFunction(loaded.rootDir, fn.entry);
    return {
      name: fn.name,
      description: fn.description,
      entry: bundled.compiledEntry,
      sourceEntry: bundled.sourceEntry,
      ...(fn.parameters ? { parameters: fn.parameters } : {}),
      ...(fn.allowedHosts && fn.allowedHosts.length > 0 ? { allowedHosts: fn.allowedHosts } : {}),
      ...(fn.readOnly !== undefined ? { readOnly: fn.readOnly } : {}),
      ...(fn.threadState !== undefined ? { threadState: fn.threadState } : {}),
      ...(fn.mcpExpose !== undefined ? { mcpExpose: fn.mcpExpose } : {}),
      ...(fn.billing ? { billing: fn.billing } : {}),
      content: bundled.code,
      transpiled: bundled.transpiled,
      bundled: bundled.bundled,
      ...(bundled.importedFiles.length > 0
        ? { importedFiles: bundled.importedFiles.map((f) => f.path) }
        : {}),
    };
  });
  const miniAppAssets: LoadedMiniAppAssetFile[] = [];
  if (loaded.manifest.miniApp?.assets) {
    for (const assetPath of loaded.manifest.miniApp.assets) {
      const assetName = assetPath.split("/").pop() ?? assetPath;
      const bytes = readContainedBinaryFile(loaded.rootDir, assetPath, "miniApp asset");
      const verified = verifyMiniAppAssetFile(assetName, bytes);
      if (verified.ok) {
        miniAppAssets.push({
          name: assetName,
          path: assetPath,
          contentType: verified.contentType,
          bytes,
        });
      }
    }
  }
  const miniApp: LoadedMiniAppFile | undefined = loaded.manifest.miniApp
    ? {
        title: loaded.manifest.miniApp.title,
        ...(loaded.manifest.miniApp.titleZh ? { titleZh: loaded.manifest.miniApp.titleZh } : {}),
        entry: loaded.manifest.miniApp.entry,
        ...(loaded.manifest.miniApp.autoOpen !== undefined
          ? { autoOpen: loaded.manifest.miniApp.autoOpen }
          : {}),
        content: readContainedRegularFile(loaded.rootDir, loaded.manifest.miniApp.entry, "miniApp"),
        ...(miniAppAssets.length > 0 ? { assets: miniAppAssets } : {}),
      }
    : undefined;
  let storage: LoadedStorageBundleFiles | undefined;
  if (loaded.manifest.storage) {
    const storageReadErrors: string[] = [];
    const resolved = resolveSpecialistStorage(loaded.manifest.storage, (relPath, label) => {
      try {
        return readContainedRegularFile(loaded.rootDir, relPath, label);
      } catch (error) {
        storageReadErrors.push(error instanceof Error ? error.message : String(error));
        return null;
      }
    });
    const allErrors = [...storageReadErrors, ...resolved.errors];
    if (allErrors.length > 0 || !resolved.bundle) {
      throw new CliError(
        EXIT_CODES.VALIDATION_ERROR,
        `Invalid specialist storage configuration:\n  - ${allErrors.join("\n  - ")}`,
      );
    }
    storage = { bundle: resolved.bundle, files: resolved.files };
  }

  const evalsContent = readContainedRegularFile(
    loaded.rootDir,
    loaded.manifest.evalsFile,
    "evalsFile",
  );

  return {
    manifestPath: loaded.manifestPath,
    rootDir: loaded.rootDir,
    rawManifestText: loaded.rawText,
    manifest: loaded.manifest,
    promptContent,
    skills,
    knowledge,
    templates,
    functions,
    ...(miniApp ? { miniApp } : {}),
    ...(storage ? { storage } : {}),
    evalsContent,
  };
}

/** Extract concise checklist lines from Markdown skill or prompt files. */
function extractChecklistLines(markdown: string, limit = 4): string[] {
  const lines = markdown
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:[-*]|\d+\.)\s+/.test(line))
    .map((line) => line.replace(/^(?:[-*]|\d+\.)\s+/, "").trim())
    .filter(Boolean);
  return lines.slice(0, limit);
}

/** Estimate user-visible token count deterministically without internal cost details. */
export function estimateVisibleTokens(input: string, output: string): number {
  return Math.max(48, Math.ceil((input.length + output.length) / 4));
}

/**
 * Deterministic local specialist responder used by `agenticos dev` and local `agenticos eval`.
 * Produces a structured, policy-safe reply grounded in the specialist's manifest, prompt, and skills.
 */
export function generateLocalSpecialistReply(
  bundle: LoadedSpecialistBundle,
  input: string,
  skillFilter?: string,
): { reply: string; skillsUsed: string[]; estimatedTokens: number } {
  const selectedSkills = skillFilter
    ? bundle.skills.filter(
        (skill) =>
          skill.path === skillFilter ||
          skill.title.toLowerCase().includes(skillFilter.toLowerCase()),
      )
    : bundle.skills;

  const activeSkills = selectedSkills.length > 0 ? selectedSkills : bundle.skills;
  const checklist = activeSkills.flatMap((skill) => extractChecklistLines(skill.content, 3));
  const knowledgeFacts = bundle.manifest.memory.bundle
    ? bundle.knowledge.flatMap((kb) => extractChecklistLines(kb.content, 2))
    : [];
  const promptRules = extractChecklistLines(bundle.promptContent, 3);
  const steps = checklist.length > 0 ? checklist : promptRules;

  const sections = [
    `# ${bundle.manifest.name} (${bundle.manifest.roleId})`,
    "",
    `## Summary`,
    `${bundle.manifest.summary}`,
    `Request received: ${input.trim()}`,
    "",
    `## Checklist`,
    ...(steps.length > 0
      ? steps.map((item, idx) => `${idx + 1}. ${item}`)
      : [`1. Verify scope and constraints for ${bundle.manifest.category} request.`]),
    ...(knowledgeFacts.length > 0
      ? ["", "## Reference Knowledge", ...knowledgeFacts.map((fact) => `- ${fact}`)]
      : []),
    "",
    `## Next Steps`,
    `- Review the checklist items above and confirm any domain inputs needed for final delivery.`,
  ];

  const reply = sections.join("\n");
  return {
    reply,
    skillsUsed: activeSkills.map((skill) => skill.path),
    estimatedTokens: estimateVisibleTokens(input, reply),
  };
}
