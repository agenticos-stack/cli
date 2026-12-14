/** Contextual process exit codes returned by the AgenticOS Partner CLI. */
export const EXIT_CODES = {
  OK: 0,
  RUNTIME_ERROR: 1,
  USAGE_ERROR: 2,
  VALIDATION_ERROR: 3,
  EVAL_FAILED: 4,
  AUTH_ERROR: 5,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

/** Structured CLI error carrying a contextual exit code. */
export class CliError extends Error {
  readonly exitCode: ExitCode;
  readonly details?: unknown;

  constructor(exitCode: ExitCode, message: string, details?: unknown, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "CliError";
    this.exitCode = exitCode;
    this.details = details;
  }
}
