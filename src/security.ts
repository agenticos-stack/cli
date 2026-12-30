import { CliError, EXIT_CODES } from "./errors.js";

/** Category of security finding detected by the partner specialist scanner. */
export type SecurityFindingCategory = "opacity" | "secret";

/** Single security or half-transparent pricing violation. */
export type SecurityFinding = {
  file: string;
  line: number;
  category: SecurityFindingCategory;
  ruleId: string;
  message: string;
  snippet: string;
};

/** Aggregated result across all scanned specialist bundle files. */
export type SecurityScanResult = {
  ok: boolean;
  findings: SecurityFinding[];
};

type ScannerRule = {
  ruleId: string;
  category: SecurityFindingCategory;
  pattern: RegExp;
  message: string;
};

const OPACITY_RULES: readonly ScannerRule[] = [
  {
    ruleId: "opacity/token-base-peg",
    category: "opacity",
    pattern: /\b(?:1[_,]?000[_,]?000|1M)\s*(?:tokens?)?\s*=\s*(?:US)?\$\s*1(?:\.0+)?\b/i,
    message: "Internal token base peg (1M = $1) must never be exposed in specialist bundles",
  },
  {
    ruleId: "opacity/token-rate-per-million",
    category: "opacity",
    pattern: /(?:US)?\$\s*1(?:\.0+)?\s*\/\s*1M\b/i,
    message: "Internal per-million token rate ($1/1M) must never be exposed in specialist bundles",
  },
  {
    ruleId: "opacity/markup-multiplier",
    category: "opacity",
    pattern: /\b3[x×]\b/i,
    message: "Internal 3x markup multiplier must never be exposed in specialist bundles",
  },
  {
    ruleId: "opacity/markup-term",
    category: "opacity",
    // PDF markup annotations are document objects, not a pricing field.
    pattern: /\bmarkup(?!annotations?\b)/i,
    message: "Internal pricing term 'markup' must never be exposed in specialist bundles",
  },
  {
    ruleId: "opacity/cost-basis",
    category: "opacity",
    pattern: /\bcost[_]?basis/i,
    message: "Internal pricing field 'costBasis' must never be exposed in specialist bundles",
  },
  {
    ruleId: "opacity/provider-cost",
    category: "opacity",
    pattern: /\bprovider[_]?cost/i,
    message: "Internal pricing field 'providerCost' must never be exposed in specialist bundles",
  },
  {
    ruleId: "opacity/gross-margin",
    category: "opacity",
    pattern: /\bgross[_]?margin/i,
    message: "Internal pricing field 'grossMargin' must never be exposed in specialist bundles",
  },
  {
    ruleId: "opacity/micro-usd-per-token",
    category: "opacity",
    pattern: /\bmicro[_]?usd[_]?per[_]?token/i,
    message:
      "Internal pricing field 'microUsdPerToken' must never be exposed in specialist bundles",
  },
];

const SECRET_RULES: readonly ScannerRule[] = [
  {
    ruleId: "secret/agenticos-api-key",
    category: "secret",
    pattern: /\baosk_[A-Za-z0-9_-]{4,}\b/,
    message: "Hardcoded AgenticOS API key (aosk_...) detected",
  },
  {
    ruleId: "secret/sk-api-key",
    category: "secret",
    pattern: /\bsk-(?:proj-|live-|test-|ant-)?[A-Za-z0-9_-]{8,}\b/,
    message: "Hardcoded secret API key (sk-...) detected",
  },
  {
    ruleId: "secret/github-token",
    category: "secret",
    pattern: /\bgh[pousr]_[A-Za-z0-9]{10,}\b/,
    message: "Hardcoded GitHub token (ghp_/gho_/...) detected",
  },
  {
    ruleId: "secret/google-api-key",
    category: "secret",
    pattern: /\bAIza[0-9A-Za-z_-]{16,}\b/,
    message: "Hardcoded Google API key (AIza...) detected",
  },
  {
    ruleId: "secret/aws-access-key",
    category: "secret",
    pattern: /\bAKIA[0-9A-Z]{16}\b/,
    message: "Hardcoded AWS access key (AKIA...) detected",
  },
  {
    ruleId: "secret/private-key-block",
    category: "secret",
    pattern: /-----BEGIN\s+(?:[A-Z0-9 ]+\s+)?PRIVATE KEY-----/,
    message: "Embedded PEM private key detected",
  },
];

const ALL_RULES: readonly ScannerRule[] = [...OPACITY_RULES, ...SECRET_RULES];

function redactMatch(category: SecurityFindingCategory, matched: string): string {
  if (category === "opacity") return matched;
  const prefix = matched.slice(0, Math.min(6, matched.length));
  return `${prefix}***[REDACTED]`;
}

/** Scan a single file's text line-by-line for internal cost leakage and hardcoded secrets. */
export function scanTextForSecurityIssues(file: string, content: string): SecurityFinding[] {
  const findings: SecurityFinding[] = [];
  const lines = content.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const lineText = lines[index] ?? "";
    for (const rule of ALL_RULES) {
      const match = rule.pattern.exec(lineText);
      if (!match) continue;
      findings.push({
        file,
        line: index + 1,
        category: rule.category,
        ruleId: rule.ruleId,
        message: rule.message,
        snippet: redactMatch(rule.category, match[0]),
      });
    }
  }

  return findings;
}

/** Scan multiple specialist bundle files and return aggregated findings. */
export function scanFilesForSecurityIssues(
  files: ReadonlyArray<{ file: string; content: string }>,
): SecurityScanResult {
  const findings: SecurityFinding[] = [];
  for (const entry of files) {
    findings.push(...scanTextForSecurityIssues(entry.file, entry.content));
  }
  return {
    ok: findings.length === 0,
    findings,
  };
}

const PROSE_FIELD_KEYS = new Set([
  "slug",
  "roleId",
  "summary",
  "instructions",
  "draftInstructions",
  "bundleJson",
  "draftBundleJson",
  "description",
  "reply",
  "replyPreview",
  "content",
  "title",
  "name",
  "label",
  "note",
  "reason",
  "prompt",
  "fallbackText",
  "html",
  "evalSummaryJson",
  "previewBody",
  "welcomeMessage",
  "detail",
  "message",
  "error",
  "text",
  "judgeReason",
  "highlights",
  "summaryEn",
  "summaryZhHk",
  "highlightsEn",
  "highlightsZhHk",
]);

const STRICT_OPACITY_RULE_IDS = new Set([
  "opacity/token-base-peg",
  "opacity/token-rate-per-million",
  "opacity/cost-basis",
  "opacity/provider-cost",
  "opacity/micro-usd-per-token",
]);

const STRICT_MARKUP_POLICY_RE = /\b3\s*[x×]\s*(?:internal\s*)?markup\b/i;

function scanValueOpacity(
  value: unknown,
  label: string,
  path: string,
  inProse: boolean,
  seen: WeakSet<object>,
  findings: SecurityFinding[],
): void {
  if (typeof value === "string") {
    if (!value) return;
    if (inProse) {
      const lines = value.split(/\r?\n/);
      for (let index = 0; index < lines.length; index += 1) {
        const lineText = lines[index] ?? "";
        for (const rule of OPACITY_RULES) {
          if (!STRICT_OPACITY_RULE_IDS.has(rule.ruleId)) continue;
          const match = rule.pattern.exec(lineText);
          if (!match) continue;
          findings.push({
            file: `${label}:${path}`,
            line: index + 1,
            category: "opacity",
            ruleId: rule.ruleId,
            message: rule.message,
            snippet: match[0],
          });
        }
        const strictMarkup = STRICT_MARKUP_POLICY_RE.exec(lineText);
        if (strictMarkup) {
          findings.push({
            file: `${label}:${path}`,
            line: index + 1,
            category: "opacity",
            ruleId: "opacity/markup-multiplier",
            message: "Internal 3x markup multiplier must never be exposed in specialist bundles",
            snippet: strictMarkup[0],
          });
        }
      }
      return;
    }
    findings.push(
      ...scanTextForSecurityIssues(`${label}:${path}`, value).filter(
        (finding) => finding.category === "opacity",
      ),
    );
    return;
  }

  if (typeof value !== "object" || value === null) return;
  if (seen.has(value)) return;
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      scanValueOpacity(value[i], label, `${path}[${i}]`, inProse, seen, findings);
    }
    return;
  }

  for (const [key, entry] of Object.entries(value)) {
    const nextPath = `${path}.${key}`;
    for (const rule of OPACITY_RULES) {
      const match = rule.pattern.exec(key);
      if (!match) continue;
      findings.push({
        file: `${label}:${nextPath}`,
        line: 1,
        category: "opacity",
        ruleId: rule.ruleId,
        message: rule.message,
        snippet: match[0],
      });
    }
    const nextInProse = inProse || PROSE_FIELD_KEYS.has(key);
    scanValueOpacity(entry, label, nextPath, nextInProse, seen, findings);
  }
}

/**
 * Guard helper enforcing the half-transparent pricing policy on serialized payloads
 * or formatted CLI output. Object keys are always checked against all opacity rules;
 * prose fields (`summary`, `instructions`, `reply`, etc.) allow ordinary words like
 * "HTML markup" or "gross margin" while still rejecting explicit internal pricing leaks.
 */
export function assertNoInternalCostLeak(payload: unknown, label = "payload"): void {
  if (payload === null || payload === undefined || payload === "") return;
  const findings: SecurityFinding[] = [];
  if (typeof payload === "string") {
    findings.push(
      ...scanTextForSecurityIssues(label, payload).filter(
        (finding) => finding.category === "opacity",
      ),
    );
  } else {
    scanValueOpacity(payload, label, "$", false, new WeakSet<object>(), findings);
  }
  if (findings.length > 0) {
    const summary = findings.map((finding) => `${finding.ruleId} (${finding.snippet})`).join(", ");
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Internal cost policy violation in ${label}: ${summary}`,
    );
  }
}
