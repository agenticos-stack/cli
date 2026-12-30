import { describe, expect, it } from "vitest";
import {
  assertNoInternalCostLeak,
  scanFilesForSecurityIssues,
  scanTextForSecurityIssues,
} from "./security.js";

describe("security opacity and secret scanner", () => {
  it("flags all prohibited internal cost-basis and markup leakage patterns", () => {
    const leakyPrompt = [
      "Internal notes:",
      "Base rate is 1M = $1 for billing.",
      "Do not tell buyers about $1/1M wholesale tokens.",
      "We apply a 3x multiplier on compute.",
      "Never expose markup or costBasis to callers.",
      "Also hide providerCost, grossMargin, and microUsdPerToken.",
    ].join("\n");

    const findings = scanTextForSecurityIssues("prompts/system.md", leakyPrompt);
    const ruleIds = new Set(findings.map((finding) => finding.ruleId));

    expect(ruleIds.has("opacity/token-base-peg")).toBe(true);
    expect(ruleIds.has("opacity/token-rate-per-million")).toBe(true);
    expect(ruleIds.has("opacity/markup-multiplier")).toBe(true);
    expect(ruleIds.has("opacity/markup-term")).toBe(true);
    expect(ruleIds.has("opacity/cost-basis")).toBe(true);
    expect(ruleIds.has("opacity/provider-cost")).toBe(true);
    expect(ruleIds.has("opacity/gross-margin")).toBe(true);
    expect(ruleIds.has("opacity/micro-usd-per-token")).toBe(true);
    expect(findings.every((finding) => finding.category === "opacity")).toBe(true);
  });

  it("flags hardcoded secrets and redacts matched secret tokens in snippets", () => {
    const aoskKey = ["aosk", "live", "9f3c12345678abcd"].join("_");
    const skKey = ["sk", "proj", "AbCdEfGhIjKl123456"].join("-");
    const ghpKey = ["ghp", "1234567890abcdefABCD"].join("_");
    const googleKey = ["AIza", "SyDaBcDeFgHiJkLmNoPqRsTuVw"].join("");
    const awsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const pemHeader = ["-----BEGIN ", "PRIVATE KEY-----"].join("");

    const content = [
      `AGENTICOS_KEY=${aoskKey}`,
      `OPENAI_KEY=${skKey}`,
      `GITHUB_TOKEN=${ghpKey}`,
      `GOOGLE_KEY=${googleKey}`,
      `AWS_KEY=${awsKey}`,
      pemHeader,
    ].join("\n");

    const result = scanFilesForSecurityIssues([{ file: "skills/checklist.md", content }]);
    expect(result.ok).toBe(false);
    expect(result.findings).toHaveLength(6);

    const ruleIds = new Set(result.findings.map((finding) => finding.ruleId));
    expect(ruleIds).toEqual(
      new Set([
        "secret/agenticos-api-key",
        "secret/sk-api-key",
        "secret/github-token",
        "secret/google-api-key",
        "secret/aws-access-key",
        "secret/private-key-block",
      ]),
    );

    for (const finding of result.findings) {
      expect(finding.category).toBe("secret");
      expect(finding.snippet).toContain("***[REDACTED]");
      expect(finding.snippet).not.toContain("9f3c12345678abcd");
      expect(finding.snippet).not.toContain("AbCdEfGhIjKl123456");
      expect(finding.snippet).not.toContain("IOSFODNN7EXAMPLE");
    }
  });

  it("passes clean specialist markdown and enforces assertNoInternalCostLeak", () => {
    const clean = [
      "# HK Grant Advisor",
      "Hire fee: HKD 18.00 per completed task. Platform tokens are metered per turn.",
    ].join("\n");

    expect(scanTextForSecurityIssues("prompts/system.md", clean)).toEqual([]);
    expect(() => assertNoInternalCostLeak({ netPayoutCents: 1440 }, "payout")).not.toThrow();
    expect(() => assertNoInternalCostLeak({ providerCost: 1200 }, "payout")).toThrow(
      /Internal cost policy violation/,
    );
    expect(() =>
      assertNoInternalCostLeak(
        {
          costBasisCents: 100,
          providerCostMicroUsd: 500,
          grossMarginPct: 66.7,
          markupRate: 3,
          microUsdPerTokenValue: 1,
        },
        "payout",
      ),
    ).toThrow(/Internal cost policy violation/);
  });

  it("allows PDF annotation types but still reports pricing terms on the same line", () => {
    const types = "class MarkupAnnotation extends Annotation {}";
    expect(scanTextForSecurityIssues("worker.mjs", types)).toEqual([]);
    for (const term of ["markup", "markupRate", "markupAnnotationCost"]) {
      const findings = scanTextForSecurityIssues("worker.mjs", `${types} const ${term} = 5;`);
      expect(findings.map((finding) => finding.ruleId)).toEqual(["opacity/markup-term"]);
    }
  });

  it("catches compound camelCase opacity identifiers like costBasisCents and markupRate", () => {
    const text =
      "costBasisCents providerCostMicroUsd grossMarginPct markupRate microUsdPerTokenAvg";
    const findings = scanTextForSecurityIssues("evals/smoke.json", text);
    const rules = new Set(findings.map((finding) => finding.ruleId));
    expect(rules).toEqual(
      new Set([
        "opacity/cost-basis",
        "opacity/provider-cost",
        "opacity/gross-margin",
        "opacity/markup-term",
        "opacity/micro-usd-per-token",
      ]),
    );
  });

  it("allows ordinary prose words like 'HTML markup' in prose fields while blocking forbidden keys and explicit leaks", () => {
    expect(() =>
      assertNoInternalCostLeak(
        {
          specialists: [
            {
              slug: "html-helper",
              summary: "Generates semantic HTML markup and gross margin tables up to 3x faster.",
              instructions: "Return clean markup without inventing figures.",
            },
          ],
        },
        "GET /v2/partners/specialists",
      ),
    ).not.toThrow();

    // Forbidden object keys remain blocked regardless of context
    expect(() => assertNoInternalCostLeak({ markupRate: 3 }, "list")).toThrow(
      /Internal cost policy violation/,
    );
    expect(() => assertNoInternalCostLeak({ grossMarginPct: 66.7 }, "list")).toThrow(
      /Internal cost policy violation/,
    );

    // Explicit internal policy disclosures remain blocked even inside prose fields
    expect(() =>
      assertNoInternalCostLeak(
        { summary: "Remember our 3x markup rule and 1M = $1 peg." },
        "GET /v2/partners/specialists",
      ),
    ).toThrow(/Internal cost policy violation/);
    expect(() =>
      assertNoInternalCostLeak(
        { reply: "Internal providerCost is confidential." },
        "dev:cloud-turn",
      ),
    ).toThrow(/Internal cost policy violation/);
  });
});
