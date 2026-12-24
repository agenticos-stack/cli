import { loadManifest, readContainedRegularFile, type SpecialistManifest } from "./manifest.js";
import { compilePartnerFunctionSource, resolveCompiledFunctionEntry } from "./ts-function.js";

/** Loaded skill file attached to a specialist bundle. */
export type LoadedSkillFile = {
  path: string;
  title: string;
  content: string;
};

/** Loaded sandboxed JS/MJS/TS function file attached to a specialist bundle (transpiled to JS). */
export type LoadedFunctionFile = {
  name: string;
  description: string;
  entry: string;
  sourceEntry?: string | undefined;
  parameters?: Record<string, unknown> | undefined;
  content: string;
  transpiled?: boolean | undefined;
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
  const skills = loaded.manifest.skills.map((skillPath) => {
    const content = readContainedRegularFile(loaded.rootDir, skillPath, "skill");
    return {
      path: skillPath,
      title: extractMarkdownTitle(content, skillPath),
      content,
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
    const rawContent = readContainedRegularFile(loaded.rootDir, fn.entry, "function");
    const compiled = compilePartnerFunctionSource(rawContent, fn.entry);
    return {
      name: fn.name,
      description: fn.description,
      entry: compiled.compiledEntry,
      sourceEntry: compiled.sourceEntry,
      ...(fn.parameters ? { parameters: fn.parameters } : {}),
      content: compiled.code,
      transpiled: compiled.transpiled,
    };
  });
  const miniApp: LoadedMiniAppFile | undefined = loaded.manifest.miniApp
    ? {
        title: loaded.manifest.miniApp.title,
        ...(loaded.manifest.miniApp.titleZh ? { titleZh: loaded.manifest.miniApp.titleZh } : {}),
        entry: loaded.manifest.miniApp.entry,
        ...(loaded.manifest.miniApp.autoOpen !== undefined
          ? { autoOpen: loaded.manifest.miniApp.autoOpen }
          : {}),
        content: readContainedRegularFile(loaded.rootDir, loaded.manifest.miniApp.entry, "miniApp"),
      }
    : undefined;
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
  const knowledgeFacts = bundle.knowledge.flatMap((kb) => extractChecklistLines(kb.content, 2));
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
