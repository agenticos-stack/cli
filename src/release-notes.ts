import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { CliError, EXIT_CODES } from "./errors.js";
import {
  formatZodError,
  readContainedRegularFile,
  specialistReleaseNotesSchema,
  type SpecialistManifest,
  type SpecialistReleaseLocaleNotes,
  type SpecialistReleaseNotes,
} from "./manifest.js";
import { scanTextForSecurityIssues } from "./security.js";

export const CHANGELOG_FILENAME = "CHANGELOG.md";

const RAW_URL_RE = /https?:\/\//i;
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
const EXTRA_SECRET_PATTERNS: readonly { pattern: RegExp; label: string }[] = [
  { pattern: /\bBearer\s+[A-Za-z0-9._-]{16,}\b/i, label: "Bearer token" },
  { pattern: /\bwhsec_[A-Za-z0-9]{8,}\b/, label: "webhook signing secret (whsec_...)" },
  { pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/, label: "JWT token" },
];

const SEMVER_IN_HEADING_RE = /\bv?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))\b/;
const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;

export type ReleaseNotesValidationResult = {
  errors: string[];
  warnings: string[];
};

function checkReleaseNoteString(value: string, fieldPath: string, errors: string[]): void {
  if (value.includes("<") || value.includes(">")) {
    errors.push(`${fieldPath} must not contain HTML tags or angle brackets ("<" or ">").`);
  }
  if (value.includes("](")) {
    errors.push(`${fieldPath} must not contain Markdown links ("](").`);
  }
  if (RAW_URL_RE.test(value)) {
    errors.push(`${fieldPath} must not contain raw http(s):// URLs.`);
  }
  if (hasControlChar(value)) {
    errors.push(`${fieldPath} must not contain control characters or line breaks.`);
  }
  const securityFindings = scanTextForSecurityIssues(fieldPath, value);
  for (const finding of securityFindings) {
    errors.push(`${fieldPath}: ${finding.message} (${finding.ruleId}).`);
  }
  for (const extra of EXTRA_SECRET_PATTERNS) {
    if (extra.pattern.test(value)) {
      errors.push(`${fieldPath} appears to contain a secret (${extra.label}).`);
    }
  }
}

/**
 * Validate release note text against public safety rules (no HTML tags, Markdown links,
 * raw URLs, control characters, secrets, or internal cost leaks) and emit bilingual warnings.
 */
export function validateReleaseNotesContent(
  releaseNotes: SpecialistReleaseNotes,
  label = "releaseNotes",
): ReleaseNotesValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  for (const localeKey of ["en", "zhHk"] as const) {
    const entry = releaseNotes[localeKey];
    if (!entry) continue;
    checkReleaseNoteString(entry.summary, `${label}.${localeKey}.summary`, errors);
    for (let i = 0; i < (entry.highlights ?? []).length; i += 1) {
      checkReleaseNoteString(
        entry.highlights![i]!,
        `${label}.${localeKey}.highlights[${i}]`,
        errors,
      );
    }
  }

  if (releaseNotes.en && !releaseNotes.zhHk) {
    warnings.push(
      `${label} provides English (en) notes without Traditional Chinese (zhHk); add zhHk notes so bilingual users see localized updates.`,
    );
  } else if (releaseNotes.zhHk && !releaseNotes.en) {
    warnings.push(
      `${label} provides Traditional Chinese (zhHk) notes without English (en); add en notes so bilingual users see localized updates.`,
    );
  }

  return { errors, warnings };
}

function parseLocaleBlock(lines: readonly string[]): SpecialistReleaseLocaleNotes | null {
  const proseLines: string[] = [];
  const bullets: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^#{3,6}\s+/.test(trimmed)) continue;
    const bulletMatch = /^[-*+]\s+(.+)$/.exec(trimmed);
    if (bulletMatch) {
      const item = bulletMatch[1]!.trim().replace(/\s+/g, " ");
      if (item) bullets.push(item);
      continue;
    }
    const cleanProse = trimmed.replace(/\s+/g, " ");
    if (cleanProse) proseLines.push(cleanProse);
  }

  let summary: string | undefined;
  let highlights: string[] = [];
  if (proseLines.length > 0) {
    summary = proseLines[0]!;
    highlights = bullets.slice(0, 6);
  } else if (bullets.length > 0) {
    summary = bullets[0]!;
    highlights = bullets.slice(1, 7);
  }

  if (!summary) return null;
  return highlights.length > 0 ? { summary, highlights } : { summary };
}

function isLikelyTraditionalChinese(text: string): boolean {
  const cjkMatches = text.match(CJK_CHAR_RE);
  if (!cjkMatches || cjkMatches.length === 0) return false;
  const nonSpace = text.replace(/\s+/g, "").length;
  return nonSpace > 0 && cjkMatches.length / nonSpace >= 0.25;
}

function classifyLocaleSubheading(headingText: string): "en" | "zhHk" | null {
  const normalized = headingText.trim().toLowerCase();
  if (normalized === "en" || normalized === "english") return "en";
  if (
    normalized === "zh-hk" ||
    normalized === "zhhk" ||
    normalized === "zh_hk" ||
    normalized === "繁體中文" ||
    normalized === "中文" ||
    normalized === "traditional chinese"
  ) {
    return "zhHk";
  }
  return null;
}

export type ParsedChangelogRelease = {
  version?: string | undefined;
  releaseNotes: SpecialistReleaseNotes;
};

/**
 * Extract the latest non-empty release section (`## ...`) from a specialist `CHANGELOG.md`.
 * Supports standard Keep a Changelog sections as well as bilingual `### EN` / `### zh-HK` blocks.
 */
export function parseChangelogLatestRelease(markdown: string): ParsedChangelogRelease | null {
  const lines = markdown.split(/\r?\n/);
  const sections: Array<{ heading: string; lines: string[] }> = [];
  let current: { heading: string; lines: string[] } | null = null;

  for (const line of lines) {
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    if (h2) {
      if (current) sections.push(current);
      current = { heading: h2[1]!, lines: [] };
      continue;
    }
    if (current) {
      current.lines.push(line);
    }
  }
  if (current) sections.push(current);

  for (const section of sections) {
    const versionMatch = SEMVER_IN_HEADING_RE.exec(section.heading);
    const version = versionMatch ? versionMatch[1] : undefined;

    const localeBuckets: { en: string[]; zhHk: string[] } = { en: [], zhHk: [] };
    let activeLocale: "en" | "zhHk" | null = null;
    let sawExplicitLocaleHeading = false;

    for (const line of section.lines) {
      const h3 = /^###\s+(.+?)\s*$/.exec(line.trim());
      if (h3) {
        const classified = classifyLocaleSubheading(h3[1]!);
        if (classified) {
          activeLocale = classified;
          sawExplicitLocaleHeading = true;
          continue;
        }
      }
      if (activeLocale) {
        localeBuckets[activeLocale].push(line);
      }
    }

    if (sawExplicitLocaleHeading) {
      const enBlock = parseLocaleBlock(localeBuckets.en);
      const zhBlock = parseLocaleBlock(localeBuckets.zhHk);
      if (!enBlock && !zhBlock) continue;
      const candidate: SpecialistReleaseNotes = {
        ...(enBlock ? { en: enBlock } : {}),
        ...(zhBlock ? { zhHk: zhBlock } : {}),
      };
      const parsed = specialistReleaseNotesSchema.safeParse(candidate);
      if (!parsed.success) {
        throw new CliError(
          EXIT_CODES.VALIDATION_ERROR,
          `Invalid latest section in ${CHANGELOG_FILENAME}: ${formatZodError(parsed.error).join("; ")}`,
        );
      }
      return { ...(version ? { version } : {}), releaseNotes: parsed.data };
    }

    const singleBlock = parseLocaleBlock(section.lines);
    if (!singleBlock) continue;
    const sampleText = [singleBlock.summary, ...(singleBlock.highlights ?? [])].join(" ");
    const candidate: SpecialistReleaseNotes = isLikelyTraditionalChinese(sampleText)
      ? { zhHk: singleBlock }
      : { en: singleBlock };
    const parsed = specialistReleaseNotesSchema.safeParse(candidate);
    if (!parsed.success) {
      throw new CliError(
        EXIT_CODES.VALIDATION_ERROR,
        `Invalid latest section in ${CHANGELOG_FILENAME}: ${formatZodError(parsed.error).join("; ")}`,
      );
    }
    return { ...(version ? { version } : {}), releaseNotes: parsed.data };
  }

  return null;
}

export type ResolvePublishReleaseNotesInput = {
  rootDir: string;
  manifest: SpecialistManifest;
  releaseNotes?: SpecialistReleaseNotes | undefined;
  notesEn?: string | undefined;
  notesZh?: string | undefined;
  highlightsEn?: readonly string[] | undefined;
  highlightsZh?: readonly string[] | undefined;
};

export type ResolvedPublishReleaseNotes = {
  releaseNotes?: SpecialistReleaseNotes | undefined;
  source?: "option" | "flags" | "manifest" | "changelog" | undefined;
  warnings: string[];
};

/**
 * Resolve release notes for `agenticos publish` with precedence:
 * 1. Explicit programmatic `releaseNotes` option
 * 2. CLI flags (`--notes-en`, `--notes-zh`, `--highlight-en`, `--highlight-zh`)
 * 3. `manifest.releaseNotes` in `agenticos.specialist.json`
 * 4. Latest non-empty section in `CHANGELOG.md` at specialist root (when present)
 */
export function resolvePublishReleaseNotes(
  input: ResolvePublishReleaseNotesInput,
): ResolvedPublishReleaseNotes {
  const highlightsEn = (input.highlightsEn ?? []).map((item) => item.trim()).filter(Boolean);
  const highlightsZh = (input.highlightsZh ?? []).map((item) => item.trim()).filter(Boolean);
  const notesEn = input.notesEn?.trim();
  const notesZh = input.notesZh?.trim();
  const hasFlagNotes = Boolean(
    notesEn || notesZh || highlightsEn.length > 0 || highlightsZh.length > 0,
  );

  let rawCandidate: SpecialistReleaseNotes | undefined;
  let source: ResolvedPublishReleaseNotes["source"];

  if (input.releaseNotes) {
    rawCandidate = input.releaseNotes;
    source = "option";
  } else if (hasFlagNotes) {
    const enSummary =
      notesEn ?? (highlightsEn.length > 0 ? input.manifest.releaseNotes?.en?.summary : undefined);
    const zhSummary =
      notesZh ?? (highlightsZh.length > 0 ? input.manifest.releaseNotes?.zhHk?.summary : undefined);
    if (highlightsEn.length > 0 && !enSummary) {
      throw new CliError(
        EXIT_CODES.USAGE_ERROR,
        "--highlight-en requires --notes-en <summary> (or manifest releaseNotes.en.summary).",
      );
    }
    if (highlightsZh.length > 0 && !zhSummary) {
      throw new CliError(
        EXIT_CODES.USAGE_ERROR,
        "--highlight-zh requires --notes-zh <summary> (or manifest releaseNotes.zhHk.summary).",
      );
    }
    rawCandidate = {
      ...(enSummary
        ? {
            en: {
              summary: enSummary,
              ...(highlightsEn.length > 0 ? { highlights: highlightsEn } : {}),
            },
          }
        : {}),
      ...(zhSummary
        ? {
            zhHk: {
              summary: zhSummary,
              ...(highlightsZh.length > 0 ? { highlights: highlightsZh } : {}),
            },
          }
        : {}),
    };
    source = "flags";
  } else if (input.manifest.releaseNotes) {
    rawCandidate = input.manifest.releaseNotes;
    source = "manifest";
  } else if (existsSync(resolve(input.rootDir, CHANGELOG_FILENAME))) {
    const changelogText = readContainedRegularFile(
      input.rootDir,
      CHANGELOG_FILENAME,
      CHANGELOG_FILENAME,
    );
    const parsedChangelog = parseChangelogLatestRelease(changelogText);
    if (parsedChangelog) {
      rawCandidate = parsedChangelog.releaseNotes;
      source = "changelog";
    }
  }

  if (!rawCandidate) {
    return { warnings: [] };
  }

  const parsed = specialistReleaseNotesSchema.safeParse(rawCandidate);
  if (!parsed.success) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Invalid releaseNotes (${source ?? "input"}):\n  - ${formatZodError(parsed.error).join("\n  - ")}`,
    );
  }

  const label =
    source === "changelog"
      ? CHANGELOG_FILENAME
      : source === "flags"
        ? "CLI release notes"
        : "releaseNotes";
  const contentCheck = validateReleaseNotesContent(parsed.data, label);
  if (contentCheck.errors.length > 0) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Invalid releaseNotes:\n  - ${contentCheck.errors.join("\n  - ")}`,
    );
  }

  return {
    releaseNotes: parsed.data,
    source,
    warnings: contentCheck.warnings,
  };
}
