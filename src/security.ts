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
    pattern: /\bmarkup/i,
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

/**
 * Guard helper enforcing the half-transparent pricing policy on serialized payloads
 * or formatted CLI output. Throws if any internal cost-basis/markup indicator appears.
 */
export function assertNoInternalCostLeak(payload: unknown, label = "payload"): void {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  if (!text) return;
  const findings = scanTextForSecurityIssues(label, text).filter(
    (finding) => finding.category === "opacity",
  );
  if (findings.length > 0) {
    const summary = findings.map((finding) => `${finding.ruleId} (${finding.snippet})`).join(", ");
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Internal cost policy violation in ${label}: ${summary}`,
    );
  }
}
