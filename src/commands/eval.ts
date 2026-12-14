import { z } from "zod";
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
  contains: z.array(z.string().min(1)).optional(),
  notContains: z.array(z.string().min(1)).optional(),
  regex: z.string().min(1).optional(),
  minLength: z.number().int().nonnegative().optional(),
  maxLength: z.number().int().positive().optional(),
});
export type EvalAssertion = z.infer<typeof evalAssertionSchema>;

/** Single specialist evaluation case. */
export const evalCaseSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1).optional(),
  input: z.string().min(1),
  skill: z.string().min(1).optional(),
  assert: evalAssertionSchema,
});
export type EvalCase = z.infer<typeof evalCaseSchema>;

/** Full eval suite JSON schema (`evals/smoke.json`). */
export const evalSuiteSchema = z.strictObject({
  passThreshold: z.number().min(0).max(1).default(0.9),
  cases: z.array(evalCaseSchema).min(1),
});
export type EvalSuite = z.infer<typeof evalSuiteSchema>;

/** Custom evaluator callback used by tests or external runners. */
export type EvalEvaluator = (
  evalCase: EvalCase,
  bundle: LoadedSpecialistBundle,
) => Promise<string> | string;

/** Result of evaluating a single test case. */
export type EvalCaseResult = {
  id: string;
  name?: string | undefined;
  passed: boolean;
  failures: string[];
  outputLength: number;
};

/** Aggregated result returned by `evalCommand`. */
export type EvalCommandResult = {
  passed: boolean;
  passRate: number;
  threshold: number;
  total: number;
  passedCount: number;
  failedCount: number;
  results: EvalCaseResult[];
};

/** Options for `agenticos eval`. */
export type EvalCommandOptions = {
  dir?: string | undefined;
  threshold?: number | undefined;
  endpoint?: string | undefined;
  evaluator?: EvalEvaluator | undefined;
  fetchImpl?: typeof fetch | undefined;
};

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
  const results: EvalCaseResult[] = [];

  for (const evalCase of suite.cases) {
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
    });
  }

  const total = results.length;
  const passedCount = results.filter((entry) => entry.passed).length;
  const failedCount = total - passedCount;
  const passRate = total === 0 ? 0 : passedCount / total;

  return {
    passed: passRate >= threshold,
    passRate,
    threshold,
    total,
    passedCount,
    failedCount,
    results,
  };
}
