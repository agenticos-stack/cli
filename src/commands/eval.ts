import { z } from "zod";
import { DEFAULT_API_URL, readCredentials, type ConfigLocationOptions } from "../config.js";
import { CliError, EXIT_CODES } from "../errors.js";
import { formatZodError } from "../manifest.js";
import { assertNoInternalCostLeak } from "../security.js";
import {
  generateLocalSpecialistReply,
  loadSpecialistBundle,
  type LoadedSpecialistBundle,
} from "../specialist-runtime.js";

/** Assertion rules supported by an eval test case. */
export const evalAssertionSchema = z.strictObject({
  contains: z.array(z.string().min(1)).max(12).optional(),
  notContains: z.array(z.string().min(1)).max(12).optional(),
  mustCallTools: z.array(z.string().min(1)).max(8).optional(),
  mustNotCallTools: z.array(z.string().min(1)).max(8).optional(),
  mustRenderSurface: z.array(z.string().min(1)).max(4).optional(),
  mustPublishCanvas: z.boolean().optional(),
  rubric: z.string().trim().min(1).max(500).optional(),
  regex: z
    .string()
    .min(1)
    .refine((pattern) => {
      try {
        new RegExp(pattern);
        return true;
      } catch {
        return false;
      }
    }, "Invalid regular expression")
    .optional(),
  minLength: z.number().int().nonnegative().optional(),
  maxLength: z.number().int().positive().optional(),
});
export type EvalAssertion = z.infer<typeof evalAssertionSchema>;

/** Deterministic mock response for a partner tool during eval runs. */
export const evalToolMockSchema = z.strictObject({
  status: z.number().int().min(100).max(599).default(200),
  body: z.unknown(),
});
export type EvalToolMock = z.infer<typeof evalToolMockSchema>;

/** Single specialist evaluation case. */
export const evalCaseSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(160).optional(),
  input: z.string().trim().min(1).max(1000),
  skill: z.string().min(1).optional(),
  mocks: z.record(z.string(), evalToolMockSchema).optional(),
  assert: evalAssertionSchema,
});
export type EvalCase = z.infer<typeof evalCaseSchema>;

/** Full eval suite JSON schema (`evals/smoke.json`). */
export const evalSuiteSchema = z.strictObject({
  passThreshold: z.number().min(0).max(1).default(0.9),
  mocks: z.record(z.string(), evalToolMockSchema).optional(),
  cases: z
    .array(evalCaseSchema)
    .min(1)
    .refine(
      (cases) => new Set(cases.map((entry) => entry.id)).size === cases.length,
      "Duplicate eval case ID",
    ),
});
export type EvalSuite = z.infer<typeof evalSuiteSchema>;

/** Custom evaluator callback used by tests or external runners. */
export type EvalEvaluator = (
  evalCase: EvalCase,
  bundle: LoadedSpecialistBundle,
) => Promise<string> | string;

/** Tool trace emitted by a remote live eval case. */
export type EvalToolTrace = {
  name: string;
  ok: boolean;
  latencyMs: number;
  summary?: string | undefined;
  steps?: unknown[] | undefined;
  resultStatus?: "complete" | "redacted" | "omitted" | undefined;
  resultJson?: string | undefined;
};

/** Result of evaluating a single test case. */
export type EvalCaseResult = {
  id: string;
  name?: string | undefined;
  passed: boolean;
  failures: string[];
  outputLength: number;
  toolsCalled?: EvalToolTrace[] | undefined;
  surfacesRendered?: string[] | undefined;
  canvasPublished?: boolean | undefined;
  judgeScore?: number | undefined;
  judgeGrounded?: boolean | undefined;
  judgeReason?: string | undefined;
  skippedLiveAssertions?: string[] | undefined;
};

/** Aggregated result returned by `evalCommand`. */
export type EvalCommandResult = {
  passed: boolean;
  passRate: number;
  threshold: number;
  total: number;
  passedCount: number;
  failedCount: number;
  mode?: "static" | "live" | undefined;
  modelLabel?: string | undefined;
  totalTokensUsed?: number | undefined;
  judgeEnabled?: boolean | undefined;
  skippedLiveAssertions?: string[] | undefined;
  deferredCaseIds?: string[] | undefined;
  results: EvalCaseResult[];
};

/** Options for `agenticos eval`. */
export type EvalCommandOptions = ConfigLocationOptions & {
  dir?: string | undefined;
  threshold?: number | undefined;
  endpoint?: string | undefined;
  live?: boolean | undefined;
  judge?: boolean | undefined;
  apiUrl?: string | undefined;
  apiKey?: string | undefined;
  evaluator?: EvalEvaluator | undefined;
  fetchImpl?: typeof fetch | undefined;
};

const liveCaseSchema = z.object({
  id: z.string(),
  passed: z.boolean(),
  name: z.string().optional(),
  note: z.string().optional(),
  replyPreview: z.string().optional(),
  toolsCalled: z.array(z.object({
    name: z.string(),
    ok: z.boolean(),
    latencyMs: z.number(),
    summary: z.string().optional(),
    steps: z.array(z.unknown()).optional(),
    resultStatus: z.enum(["complete", "redacted", "omitted"]).optional(),
    resultJson: z.string().optional(),
  })).optional(),
  surfacesRendered: z.array(z.string()).optional(),
  canvasPublished: z.boolean().optional(),
  judgeScore: z.number().optional(),
  judgeGrounded: z.boolean().optional(),
  judgeReason: z.string().optional(),
});

const liveResponseSchema = z.object({
  data: z.object({
    eval: z.object({
      passed: z.boolean(),
      passRate: z.number(),
      totalCases: z.number().int(),
      passedCases: z.number().int(),
      deferredCaseIds: z.array(z.string()).optional(),
      modelLabel: z.string().optional(),
      caseResults: z.array(z.object({ id: z.string(), passed: z.boolean() })),
    }),
    evalRun: z.object({
      readyToSubmit: z.boolean(),
      totalCount: z.number().int(),
      passedCount: z.number().int(),
      modelLabel: z.string().optional(),
      totalTokensUsed: z.number().optional(),
      judgeEnabled: z.boolean().optional(),
      cases: z.array(liveCaseSchema),
    }),
  }),
});

/** Reject incomplete or inconsistent hosted receipts, including replies from older capped servers. */
export function validateLiveEvaluation(payload: unknown, expectedIds: string[]) {
  const parsed = liveResponseSchema.safeParse(payload);
  if (!parsed.success) {
    throw new CliError(EXIT_CODES.EVAL_FAILED, "Incomplete live evaluation receipt. Submission blocked; update the hosted service and run evaluation again.");
  }
  const { eval: summary, evalRun } = parsed.data.data;
  const count = expectedIds.length;
  const passedCount = evalRun.cases.filter((entry) => entry.passed).length;
  const matching = (cases: Array<{ id: string; passed: boolean }>) =>
    cases.length === count && cases.every((entry, index) =>
      entry.id === expectedIds[index] && entry.passed === evalRun.cases[index]?.passed,
    );
  if (
    count === 0 || new Set(expectedIds).size !== count ||
    !matching(evalRun.cases) || !matching(summary.caseResults) ||
    summary.totalCases !== count || evalRun.totalCount !== count ||
    summary.passedCases !== passedCount || evalRun.passedCount !== passedCount ||
    Math.abs(summary.passRate - passedCount / count) > 1e-9 ||
    (summary.deferredCaseIds?.length ?? 0) > 0
  ) {
    throw new CliError(EXIT_CODES.EVAL_FAILED, "Live evaluation receipt does not cover all saved cases consistently. Submission blocked.");
  }
  if (summary.passed && evalRun.readyToSubmit) {
    for (const entry of evalRun.cases) {
      for (const tool of entry.toolsCalled ?? []) {
        if (tool.name === "required_review_skill") continue;
        if ((tool.resultStatus !== "complete" && tool.resultStatus !== "redacted") ||
            tool.resultJson === undefined) {
          throw new CliError(EXIT_CODES.EVAL_FAILED, `Live evaluation tool evidence is incomplete for case "${entry.id}". Submission blocked.`);
        }
        try {
          JSON.parse(tool.resultJson);
        } catch {
          throw new CliError(EXIT_CODES.EVAL_FAILED, `Live evaluation tool evidence is invalid for case "${entry.id}". Submission blocked.`);
        }
      }
    }
  }
  return parsed.data.data;
}

const remoteEvalResponseSchema = z.object({
  reply: z.string().optional(),
  output: z.string().optional(),
  text: z.string().optional(),
});

async function runRemoteEvaluation(
  endpoint: string,
  evalCase: EvalCase,
  bundle: LoadedSpecialistBundle,
  fetchFn: typeof fetch,
): Promise<string> {
  const response = await fetchFn(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      roleId: bundle.manifest.roleId,
      message: evalCase.input,
      ...(evalCase.skill ? { skill: evalCase.skill } : {}),
    }),
  });
  if (!response.ok) {
    throw new Error(`Remote eval endpoint failed (HTTP ${response.status})`);
  }
  const parsed = remoteEvalResponseSchema.parse(await response.json());
  const text = parsed.reply ?? parsed.output ?? parsed.text;
  if (typeof text !== "string") {
    throw new Error("Remote eval endpoint response did not contain reply, output, or text");
  }
  return text;
}

function evaluateCaseOutput(evalCase: EvalCase, output: string): string[] {
  const failures: string[] = [];
  const rules = evalCase.assert;

  if (rules.contains) {
    for (const needle of rules.contains) {
      if (!output.includes(needle)) {
        failures.push(`Expected output to contain ${JSON.stringify(needle)}`);
      }
    }
  }

  if (rules.notContains) {
    for (const forbidden of rules.notContains) {
      if (output.includes(forbidden)) {
        failures.push(`Expected output NOT to contain ${JSON.stringify(forbidden)}`);
      }
    }
  }

  if (rules.regex) {
    const pattern = new RegExp(rules.regex);
    if (!pattern.test(output)) {
      failures.push(`Expected output to match regex /${rules.regex}/`);
    }
  }

  if (rules.minLength !== undefined && output.length < rules.minLength) {
    failures.push(`Expected output length >= ${rules.minLength}, got ${output.length}`);
  }

  if (rules.maxLength !== undefined && output.length > rules.maxLength) {
    failures.push(`Expected output length <= ${rules.maxLength}, got ${output.length}`);
  }

  try {
    assertNoInternalCostLeak(output, `eval:${evalCase.id}`);
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }

  return failures;
}

/**
 * Execute the specialist's eval suite against the deterministic local responder,
 * a custom evaluator callback, or a remote HTTP `/chat` endpoint, enforcing the pass threshold.
 */
export async function evalCommand(options: EvalCommandOptions = {}): Promise<EvalCommandResult> {
  const bundle = loadSpecialistBundle(options.dir);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(bundle.evalsContent);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Invalid JSON in ${bundle.manifest.evalsFile}: ${detail}`,
      undefined,
      error,
    );
  }

  const suiteParsed = evalSuiteSchema.safeParse(parsedJson);
  if (!suiteParsed.success) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Invalid eval suite in ${bundle.manifest.evalsFile}: ${formatZodError(suiteParsed.error).join("; ")}`,
    );
  }
  const suite = suiteParsed.data;
  const threshold = options.threshold ?? suite.passThreshold;
  if (threshold < 0 || threshold > 1) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      `Eval threshold must be between 0 and 1 (got ${threshold})`,
    );
  }

  const fetchFn = options.fetchImpl ?? fetch;

  if (options.live) {
    const creds = readCredentials({
      configDir: options.configDir,
      profile: options.profile,
      env: options.env,
    });
    const apiKey =
      options.apiKey?.trim() ||
      options.env?.AGENTICOS_API_KEY?.trim() ||
      creds?.apiKey ||
      creds?.sessionToken;
    if (!apiKey) {
      throw new CliError(
        EXIT_CODES.AUTH_ERROR,
        "Authentication required for live LLM evals. Run `agenticos login` or pass --api-key <aosk_...>.",
      );
    }
    const baseUrl = (
      options.apiUrl?.trim() ||
      options.env?.AGENTICOS_API_URL?.trim() ||
      creds?.apiUrl ||
      DEFAULT_API_URL
    ).replace(/\/+$/, "");

    const listRes = await fetchFn(`${baseUrl}/v2/partners/specialists`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
    });
    if (listRes.status === 401 || listRes.status === 403) {
      throw new CliError(EXIT_CODES.AUTH_ERROR, "Stored Partner API key was rejected.");
    }
    if (!listRes.ok) {
      throw new CliError(
        EXIT_CODES.RUNTIME_ERROR,
        `Failed to list specialists from Partner API (HTTP ${listRes.status}).`,
      );
    }
    const listJson = (await listRes.json()) as {
      data?: { specialists?: Array<{ id?: string; slug?: string; roleId?: string }> };
      specialists?: Array<{ id?: string; slug?: string; roleId?: string }>;
    };
    const rows = listJson.data?.specialists ?? listJson.specialists ?? [];
    const target = rows.find(
      (r) => r.slug === bundle.manifest.slug || r.roleId === bundle.manifest.roleId,
    );
    if (!target?.id) {
      throw new CliError(
        EXIT_CODES.VALIDATION_ERROR,
        `Specialist "${bundle.manifest.slug}" not found on server. Run \`agenticos publish --draft\` first before running --live evals.`,
      );
    }

    const evalRes = await fetchFn(
      `${baseUrl}/v2/partners/specialists/${encodeURIComponent(target.id)}/eval`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          mode: "live",
          ...(options.judge ? { useJudge: true } : {}),
        }),
      },
    );
    if (!evalRes.ok) {
      let msg = `Live eval request failed (HTTP ${evalRes.status}).`;
      try {
        const errBody = (await evalRes.json()) as { error?: { message?: string } };
        if (errBody.error?.message) msg = errBody.error.message;
      } catch {
        // Keep HTTP error message cleanly.
      }
      throw new CliError(
        evalRes.status === 401 ? EXIT_CODES.AUTH_ERROR : EXIT_CODES.RUNTIME_ERROR,
        msg,
      );
    }

    const { eval: serverEval, evalRun } = validateLiveEvaluation(
      await evalRes.json(),
      suite.cases.map((entry) => entry.id),
    );
    const serverCases = evalRun.cases;
    const mappedResults: EvalCaseResult[] = serverCases.map((entry) => ({
      id: entry.id,
      ...(entry.name ? { name: entry.name } : {}),
      passed: entry.passed,
      failures: entry.passed ? [] : [entry.note ?? "Live eval assertion failed."],
      outputLength: entry.replyPreview?.length ?? 0,
      ...(entry.toolsCalled ? { toolsCalled: entry.toolsCalled } : {}),
      ...(entry.surfacesRendered ? { surfacesRendered: entry.surfacesRendered } : {}),
      ...(entry.canvasPublished !== undefined ? { canvasPublished: entry.canvasPublished } : {}),
      ...(entry.judgeScore !== undefined ? { judgeScore: entry.judgeScore } : {}),
      ...(entry.judgeGrounded !== undefined ? { judgeGrounded: entry.judgeGrounded } : {}),
      ...(entry.judgeReason ? { judgeReason: entry.judgeReason } : {}),
    }));

    const total = mappedResults.length;
    const passedCount = mappedResults.filter((entry) => entry.passed).length;
    const failedCount = total - passedCount;
    const passRate = total === 0 ? 0 : passedCount / total;
    return {
      passed: serverEval.passed && evalRun.readyToSubmit && passRate >= threshold && total > 0,
      passRate,
      threshold,
      total,
      passedCount,
      failedCount,
      mode: "live",
      ...((evalRun.modelLabel ?? serverEval.modelLabel)
        ? { modelLabel: evalRun.modelLabel ?? serverEval.modelLabel }
        : {}),
      ...(evalRun?.totalTokensUsed !== undefined
        ? { totalTokensUsed: evalRun.totalTokensUsed }
        : {}),
      ...(evalRun?.judgeEnabled !== undefined ? { judgeEnabled: evalRun.judgeEnabled } : {}),
      results: mappedResults,
    };
  }

  const results: EvalCaseResult[] = [];
  const suiteSkippedAssertions = new Set<string>();
  const deferredCaseIds: string[] = [];

  for (const evalCase of suite.cases) {
    const caseSkipped: string[] = [];
    if (evalCase.assert.mustCallTools && evalCase.assert.mustCallTools.length > 0) {
      caseSkipped.push("mustCallTools");
    }
    if (evalCase.assert.mustNotCallTools && evalCase.assert.mustNotCallTools.length > 0) {
      caseSkipped.push("mustNotCallTools");
    }
    if (evalCase.assert.mustRenderSurface && evalCase.assert.mustRenderSurface.length > 0) {
      caseSkipped.push("mustRenderSurface");
    }
    if (evalCase.assert.mustPublishCanvas !== undefined) {
      caseSkipped.push("mustPublishCanvas");
    }
    if (evalCase.assert.rubric) {
      caseSkipped.push("rubric");
    }
    for (const item of caseSkipped) {
      suiteSkippedAssertions.add(item);
    }

    // A checklist echoes the input, not the response produced after a tool or Canvas turn.
    // Keep each such case intact for live eval. A supplied response still gets every text check.
    if (caseSkipped.length > 0 && !options.evaluator && !options.endpoint) {
      deferredCaseIds.push(evalCase.id);
      continue;
    }
    let output: string;
    if (options.evaluator) {
      output = await options.evaluator(evalCase, bundle);
    } else if (options.endpoint) {
      output = await runRemoteEvaluation(options.endpoint, evalCase, bundle, fetchFn);
    } else {
      output = generateLocalSpecialistReply(bundle, evalCase.input, evalCase.skill).reply;
    }
    const failures = evaluateCaseOutput(evalCase, output);
    results.push({
      id: evalCase.id,
      ...(evalCase.name ? { name: evalCase.name } : {}),
      passed: failures.length === 0,
      failures,
      outputLength: output.length,
      ...(caseSkipped.length > 0 ? { skippedLiveAssertions: caseSkipped } : {}),
    });
  }

  const total = results.length;
  const passedCount = results.filter((entry) => entry.passed).length;
  const failedCount = total - passedCount;
  const passRate = total === 0 ? 0 : passedCount / total;
  const skippedLiveAssertions = [...suiteSkippedAssertions];

  return {
    passed: total === 0 || passRate >= threshold,
    ...(deferredCaseIds.length ? { deferredCaseIds, suiteTotalCases: suite.cases.length } : {}),
    passRate,
    threshold,
    total,
    passedCount,
    failedCount,
    mode: "static",
    ...(skippedLiveAssertions.length > 0 ? { skippedLiveAssertions } : {}),
    results,
  };
}
