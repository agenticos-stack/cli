import { readFileSync } from "node:fs";
import { CliError, EXIT_CODES, type ExitCode } from "./errors.js";
import { loginCommand } from "./commands/login.js";
import { initCommand } from "./commands/init.js";
import { validateCommand } from "./commands/validate.js";
import { evalCommand } from "./commands/eval.js";
import { startDevServer } from "./commands/dev.js";
import { publishCommand } from "./commands/publish.js";
import { earningsCommand } from "./commands/earnings.js";
import { testCommand } from "./commands/test.js";
import { pullCommand } from "./commands/pull.js";
import { trainCommand } from "./commands/train.js";
import { parseExpiresHours, previewCommand, type PreviewAction } from "./commands/preview.js";

export { CliError, EXIT_CODES, type ExitCode };

/** Output streams injected for CLI execution and unit tests. */
export type CliIo = {
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
};

/** Parsed CLI invocation produced by `parseCliArgv`. */
export type ParsedCliInvocation = {
  command: string | null;
  positionals: string[];
  flags: Record<string, string | boolean>;
  json: boolean;
  help: boolean;
  version: boolean;
};

const VALUE_FLAGS = new Set([
  "api-key",
  "api-url",
  "category",
  "dir",
  "email",
  "endpoint",
  "expires",
  "host",
  "label",
  "max-testers",
  "mcp-url",
  "name",
  "otp",
  "port",
  "slug",
  "thread",
  "threshold",
]);

const BOOLEAN_FLAGS = new Set([
  "apply",
  "draft",
  "dry-run",
  "force",
  "help",
  "json",
  "judge",
  "live",
  "no-browser",
  "verify",
  "version",
  "web",
]);

function readCliVersion(): string {
  try {
    const pkgUrl = new URL("../package.json", import.meta.url);
    const pkg = JSON.parse(readFileSync(pkgUrl, "utf8")) as { version?: string };
    return pkg.version ?? "0.1.0";
  } catch {
    return "0.1.0";
  }
}

/** Parse CLI arguments into command, positionals, and typed flags. */
export function parseCliArgv(argv: readonly string[]): ParsedCliInvocation {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  let json = false;
  let help = false;
  let version = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (token === "-h" || token === "--help") {
      help = true;
      flags.help = true;
      continue;
    }
    if (token === "-v" || token === "--version") {
      version = true;
      flags.version = true;
      continue;
    }
    if (!token.startsWith("--")) {
      if (token.startsWith("-") && token.length > 1) {
        throw new CliError(EXIT_CODES.USAGE_ERROR, `Unknown flag: ${token}`);
      }
      positionals.push(token);
      continue;
    }

    const eqIndex = token.indexOf("=");
    const rawKey = eqIndex === -1 ? token.slice(2) : token.slice(2, eqIndex);
    const inlineValue = eqIndex === -1 ? undefined : token.slice(eqIndex + 1);

    if (BOOLEAN_FLAGS.has(rawKey)) {
      if (inlineValue !== undefined) {
        if (inlineValue !== "true" && inlineValue !== "false") {
          throw new CliError(
            EXIT_CODES.USAGE_ERROR,
            `Boolean flag --${rawKey} expects true or false`,
          );
        }
        flags[rawKey] = inlineValue === "true";
      } else {
        flags[rawKey] = true;
      }
      if (rawKey === "json") json = Boolean(flags[rawKey]);
      if (rawKey === "help") help = Boolean(flags[rawKey]);
      if (rawKey === "version") version = Boolean(flags[rawKey]);
      continue;
    }

    if (VALUE_FLAGS.has(rawKey)) {
      let value = inlineValue;
      if (value === undefined) {
        const next = argv[index + 1];
        if (!next || next.startsWith("-")) {
          throw new CliError(EXIT_CODES.USAGE_ERROR, `Flag --${rawKey} requires a value`);
        }
        value = next;
        index += 1;
      }
      flags[rawKey] = value;
      continue;
    }

    throw new CliError(EXIT_CODES.USAGE_ERROR, `Unknown option: --${rawKey}`);
  }

  const command = positionals[0] ?? null;
  return {
    command,
    positionals: positionals.slice(1),
    flags,
    json,
    help,
    version,
  };
}

/** Return formatted CLI usage documentation. */
export function cliHelpText(): string {
  return [
    "agenticos (@agenticos-stack/cli) — AgenticOS Partner Specialist Developer CLI",
    "",
    "Usage:",
    "  agenticos <command> [options]",
    "",
    "Commands:",
    "  login                  Authenticate via Browser OAuth (default), --api-key, or --email [--otp]",
    "  init <slug>            Scaffold a starter specialist directory",
    "  validate               Validate manifest, files, and opacity/secret security rules",
    "  eval                   Execute specialist eval suite and enforce pass threshold",
    "  dev                    Start local HTTP (/health, /chat) and Streamable HTTP MCP (/mcp) server",
    "  publish                Validate, eval, bundle with SHA-256, and publish (--draft / --dry-run)",
    "  pull <slug>            Download an existing specialist (Draft if present) into local files",
    '  train "<feedback>"     Send natural-language feedback to Specialist Trainer (--apply to write)',
    "  test <prompt>          Run a live pre-publish test turn via MCP (--draft for unpublished draft)",
    "  preview [create|list|revoke]  Create, list, or revoke draft preview links for testers",
    "  earnings               Query GET /v2/partners/payouts and display 80/20 payout summary",
    "",
    "Global Options:",
    "  --json                 Emit machine-readable JSON output",
    "  -h, --help             Show help",
    "  -v, --version          Show version",
  ].join("\n");
}

function stringFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key];
  return typeof val === "string" ? val : undefined;
}

function boolFlag(flags: Record<string, string | boolean>, key: string): boolean {
  return flags[key] === true;
}

function parseNumberFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const raw = stringFlag(flags, key);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new CliError(EXIT_CODES.USAGE_ERROR, `Flag --${key} must be a valid number`);
  }
  return parsed;
}

/** Runtime options passed to `runCli` (primarily for testing). */
export type RunCliOptions = {
  io?: CliIo | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  configDir?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
};

/** Execute a Partner CLI invocation and return a contextual exit code. */
export async function runCli(
  argv: readonly string[],
  options: RunCliOptions = {},
): Promise<number> {
  const io: CliIo = options.io ?? {
    stdout: (chunk) => process.stdout.write(chunk),
    stderr: (chunk) => process.stderr.write(chunk),
  };

  let parsed: ParsedCliInvocation;
  try {
    parsed = parseCliArgv(argv);
  } catch (error) {
    const cliErr =
      error instanceof CliError
        ? error
        : new CliError(
            EXIT_CODES.USAGE_ERROR,
            error instanceof Error ? error.message : String(error),
          );
    if (argv.includes("--json")) {
      io.stdout(
        `${JSON.stringify({ ok: false, command: null, exitCode: cliErr.exitCode, error: cliErr.message })}\n`,
      );
    } else {
      io.stderr(`Error: ${cliErr.message}\n`);
    }
    return cliErr.exitCode;
  }

  const writeJson = (payload: Record<string, unknown>) => {
    io.stdout(`${JSON.stringify(payload, null, 2)}\n`);
  };

  if (parsed.version) {
    const version = readCliVersion();
    if (parsed.json) writeJson({ ok: true, command: "version", version });
    else io.stdout(`${version}\n`);
    return EXIT_CODES.OK;
  }

  if (parsed.help || !parsed.command || parsed.command === "help") {
    const helpText = cliHelpText();
    if (parsed.json) writeJson({ ok: true, command: "help", help: helpText });
    else io.stdout(`${helpText}\n`);
    return parsed.command || parsed.help ? EXIT_CODES.OK : EXIT_CODES.USAGE_ERROR;
  }

  const command = parsed.command;
  const env = options.env ?? process.env;
  const configDir = options.configDir;
  const fetchImpl = options.fetchImpl;

  try {
    switch (command) {
      case "login": {
        const web = boolFlag(parsed.flags, "web");
        const noBrowser = boolFlag(parsed.flags, "no-browser");
        const email = stringFlag(parsed.flags, "email");
        const explicitApiKey = stringFlag(parsed.flags, "api-key");
        const apiKey = web
          ? undefined
          : (explicitApiKey ?? (email ? undefined : env.AGENTICOS_API_KEY));
        const promptSink = parsed.json ? io.stderr : io.stdout;
        const result = await loginCommand({
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey,
          email,
          otp: stringFlag(parsed.flags, "otp"),
          verify: boolFlag(parsed.flags, "verify"),
          web,
          noBrowser,
          onPrompt: (info) => {
            promptSink(
              [
                `One-time confirmation code: ${info.userCode}`,
                `Open this URL in your browser to authorize CLI login:`,
                `  ${info.verificationUriComplete}`,
                `Waiting for approval (expires in ${Math.round(info.expiresIn / 60)} min)...`,
                "",
              ].join("\n"),
            );
          },
          configDir,
          env,
          fetchImpl,
        });
        if (parsed.json) {
          writeJson({ ok: true, command, ...result });
        } else if (result.status === "otp_sent") {
          io.stdout(`OTP sent to ${result.email} via ${result.apiUrl}\n`);
        } else {
          io.stdout(
            `Authenticated (${result.method}) at ${result.apiUrl} [${result.maskedCredential}]\nSaved credentials to ${result.credentialsPath}\n`,
          );
        }
        return EXIT_CODES.OK;
      }

      case "init": {
        const slug = parsed.positionals[0];
        if (!slug) {
          throw new CliError(EXIT_CODES.USAGE_ERROR, "Usage: agenticos init <slug>");
        }
        const result = initCommand({
          slug,
          targetDir: stringFlag(parsed.flags, "dir"),
          name: stringFlag(parsed.flags, "name"),
          category: stringFlag(parsed.flags, "category"),
          force: boolFlag(parsed.flags, "force"),
        });
        if (parsed.json) {
          writeJson({ ok: true, command, ...result });
        } else {
          io.stdout(
            `Initialized specialist "${result.slug}" in ${result.rootDir}\nFiles:\n  - ${result.filesCreated.join("\n  - ")}\n`,
          );
        }
        return EXIT_CODES.OK;
      }

      case "validate": {
        const result = validateCommand({ dir: stringFlag(parsed.flags, "dir") });
        if (!result.valid) {
          throw new CliError(
            EXIT_CODES.VALIDATION_ERROR,
            `Validation failed with ${result.errors.length} error(s) and ${result.findings.length} security finding(s)`,
            { errors: result.errors, findings: result.findings },
          );
        }
        if (parsed.json) {
          writeJson({ ok: true, command, ...result });
        } else {
          io.stdout(
            `Valid specialist "${result.manifest?.slug}" (${result.filesChecked.length} files checked, 0 security findings)\n`,
          );
        }
        return EXIT_CODES.OK;
      }

      case "eval": {
        const result = await evalCommand({
          dir: stringFlag(parsed.flags, "dir"),
          threshold: parseNumberFlag(parsed.flags, "threshold"),
          endpoint: stringFlag(parsed.flags, "endpoint"),
          live: boolFlag(parsed.flags, "live"),
          judge: boolFlag(parsed.flags, "judge"),
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key"),
          configDir: options.configDir,
          env,
          fetchImpl,
        });
        if (!result.passed) {
          throw new CliError(
            EXIT_CODES.EVAL_FAILED,
            `Eval gate failed: ${result.passedCount}/${result.total} passed (threshold ${(result.threshold * 100).toFixed(0)}%)`,
            result,
          );
        }
        if (parsed.json) {
          writeJson({ ok: true, command, ...result });
        } else {
          const liveNote =
            result.mode === "live"
              ? ` [LIVE LLM${result.modelLabel ? ` · ${result.modelLabel}` : ""}${result.totalTokensUsed !== undefined ? ` · ${result.totalTokensUsed} tok` : ""}]`
              : "";
          io.stdout(
            `Eval passed${liveNote}: ${result.passedCount}/${result.total} (${(result.passRate * 100).toFixed(1)}% >= ${(result.threshold * 100).toFixed(1)}%)\n`,
          );
        }
        return EXIT_CODES.OK;
      }

      case "dev": {
        const handle = await startDevServer({
          dir: stringFlag(parsed.flags, "dir"),
          host: stringFlag(parsed.flags, "host"),
          port: parseNumberFlag(parsed.flags, "port"),
        });
        if (parsed.json) {
          writeJson({
            ok: true,
            command,
            url: handle.url,
            healthUrl: handle.healthUrl,
            chatUrl: handle.chatUrl,
            mcpUrl: handle.mcpUrl,
            slug: handle.slug,
            roleId: handle.roleId,
          });
        } else {
          io.stdout(
            [
              `AgenticOS local dev server running for "${handle.slug}" (${handle.roleId})`,
              `  Health: ${handle.healthUrl}`,
              `  Chat:   ${handle.chatUrl}`,
              `  MCP:    ${handle.mcpUrl}`,
            ].join("\n") + "\n",
          );
        }

        await new Promise<void>((resolveStop) => {
          const shutdown = () => {
            process.off("SIGINT", shutdown);
            process.off("SIGTERM", shutdown);
            void handle.close().finally(resolveStop);
          };
          process.once("SIGINT", shutdown);
          process.once("SIGTERM", shutdown);
        });
        return EXIT_CODES.OK;
      }

      case "publish": {
        const result = await publishCommand({
          dir: stringFlag(parsed.flags, "dir"),
          dryRun: boolFlag(parsed.flags, "dry-run"),
          draft: boolFlag(parsed.flags, "draft"),
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          threshold: parseNumberFlag(parsed.flags, "threshold"),
          configDir,
          env,
          fetchImpl,
        });
        if (parsed.json) {
          writeJson({ ok: true, command, ...result });
        } else if (result.dryRun) {
          io.stdout(
            `Dry-run bundle verified for "${result.slug}" (${result.fileCount} files, ${result.totalBytes} bytes)\nSHA-256: ${result.bundleSha256}\n`,
          );
        } else if (result.draft) {
          io.stdout(
            `Saved draft "${result.slug}" (id: ${result.specialistId}, status: ${result.status})\nPreview URL: ${result.previewUrl}\nSHA-256: ${result.bundleSha256}\n`,
          );
        } else {
          io.stdout(
            `Published "${result.slug}" (id: ${result.specialistId}, status: ${result.status})\nPreview URL: ${result.previewUrl}\nSHA-256: ${result.bundleSha256}\n`,
          );
        }
        return EXIT_CODES.OK;
      }

      case "pull": {
        const slug = parsed.positionals[0];
        if (!slug) {
          throw new CliError(
            EXIT_CODES.USAGE_ERROR,
            "Usage: agenticos pull <slug> [--dir <path>] [--force]",
          );
        }
        const result = await pullCommand({
          slug,
          dir: stringFlag(parsed.flags, "dir"),
          force: boolFlag(parsed.flags, "force"),
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          configDir,
          env,
          fetchImpl,
        });
        if (parsed.json) {
          writeJson({ ok: true, command, ...result });
        } else {
          io.stdout(
            `Pulled "${result.slug}" into ${result.rootDir}${result.hasUnpublishedDraft ? " (includes unpublished Draft)" : ""}\nFiles:\n  - ${result.filesWritten.join("\n  - ")}\n`,
          );
        }
        return EXIT_CODES.OK;
      }

      case "train": {
        const feedback = parsed.positionals.join(" ").trim();
        if (!feedback) {
          throw new CliError(
            EXIT_CODES.USAGE_ERROR,
            'Usage: agenticos train "<feedback>" [--dir <path>] [--apply]',
          );
        }
        const result = await trainCommand({
          feedback,
          dir: stringFlag(parsed.flags, "dir"),
          slug: stringFlag(parsed.flags, "slug"),
          apply: boolFlag(parsed.flags, "apply"),
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          configDir,
          env,
          fetchImpl,
        });
        if (parsed.json) {
          writeJson({ ok: true, command, ...result });
        } else {
          const patch = result.proposedPatch;
          const summaryLines: string[] = [];
          if (patch.instructions)
            summaryLines.push(`  - instructions: ${patch.instructions.summary}`);
          for (const s of patch.skills ?? [])
            summaryLines.push(`  - skill (${s.filename}): ${s.summary}`);
          for (const k of patch.knowledge ?? [])
            summaryLines.push(`  - knowledge (${k.filename}): ${k.summary}`);
          for (const t of patch.externalTools ?? [])
            summaryLines.push(`  - tool (${t.label}): ${t.summary}`);
          for (const ev of patch.evalCases ?? [])
            summaryLines.push(`  - eval (${ev.id}): ${ev.summary}`);
          io.stdout(
            [
              result.reply,
              ...(summaryLines.length > 0 ? ["", "Proposed changes:", ...summaryLines] : []),
              ...(result.applied
                ? [
                    "",
                    `Applied to local files: ${result.filesModified.join(", ")}`,
                    `Draft chat: ${result.previewUrl}`,
                  ]
                : ["", "Re-run with --apply to write these changes to local files."]),
              "",
            ].join("\n"),
          );
        }
        return EXIT_CODES.OK;
      }

      case "test": {
        const prompt = parsed.positionals.join(" ").trim();
        if (!prompt) {
          throw new CliError(
            EXIT_CODES.USAGE_ERROR,
            'Usage: agenticos test "<prompt>" [--dir <path>] [--slug <roleId>] [--draft]',
          );
        }
        const result = await testCommand({
          prompt,
          dir: stringFlag(parsed.flags, "dir"),
          slug: stringFlag(parsed.flags, "slug"),
          thread: stringFlag(parsed.flags, "thread"),
          draft: boolFlag(parsed.flags, "draft"),
          mcpUrl: stringFlag(parsed.flags, "mcp-url"),
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          configDir,
          env,
          fetchImpl,
        });
        if (parsed.json) {
          writeJson({ ok: true, command, ...result });
        } else {
          const metaParts: string[] = [
            `Specialist: ${result.roleId}`,
            `Status: ${result.status}`,
            ...(result.threadId ? [`Thread: ${result.threadId}`] : []),
            ...(result.weightedTokens !== undefined
              ? [`Tokens: ${result.weightedTokens.toLocaleString()}`]
              : []),
            `Preview URL: ${result.previewUrl}`,
          ];
          io.stdout(`${result.text}\n\n---\n${metaParts.join(" | ")}\n`);
        }
        return EXIT_CODES.OK;
      }

      case "preview": {
        const rawSub = parsed.positionals[0]?.trim().toLowerCase();
        let action: PreviewAction = "create";
        let linkId: string | undefined;
        if (rawSub === undefined || rawSub === "create") {
          action = "create";
        } else if (rawSub === "list") {
          action = "list";
        } else if (rawSub === "revoke") {
          action = "revoke";
          linkId = parsed.positionals[1];
        } else {
          throw new CliError(
            EXIT_CODES.USAGE_ERROR,
            `Unknown preview subcommand: ${rawSub}. Use create, list, or revoke.`,
          );
        }
        const expiresInHours = parseExpiresHours(stringFlag(parsed.flags, "expires"));
        const maxRedemptions = parseNumberFlag(parsed.flags, "max-testers");
        if (
          maxRedemptions !== undefined &&
          (!Number.isInteger(maxRedemptions) || maxRedemptions < 1 || maxRedemptions > 100)
        ) {
          throw new CliError(
            EXIT_CODES.USAGE_ERROR,
            "Flag --max-testers must be an integer between 1 and 100.",
          );
        }
        const result = await previewCommand({
          action,
          dir: stringFlag(parsed.flags, "dir"),
          slug: stringFlag(parsed.flags, "slug"),
          linkId,
          label: stringFlag(parsed.flags, "label"),
          expiresInHours,
          maxRedemptions,
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          configDir,
          env,
          fetchImpl,
        });
        if (parsed.json) {
          if (result.action === "create") {
            writeJson({
              ok: true,
              command,
              action: result.action,
              slug: result.slug,
              apiUrl: result.apiUrl,
              link: result.link,
              previewUrl: result.previewUrl,
              token: result.token,
            });
          } else if (result.action === "list") {
            writeJson({
              ok: true,
              command,
              action: result.action,
              slug: result.slug,
              apiUrl: result.apiUrl,
              links: result.links,
            });
          } else {
            writeJson({
              ok: true,
              command,
              action: result.action,
              slug: result.slug,
              apiUrl: result.apiUrl,
              revoked: result.revoked,
              linkId: result.linkId,
            });
          }
        } else {
          io.stdout(`${result.formatted}\n`);
        }
        return EXIT_CODES.OK;
      }

      case "earnings": {
        const result = await earningsCommand({
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          configDir,
          env,
          fetchImpl,
        });
        if (parsed.json) {
          writeJson({ ok: true, command, apiUrl: result.apiUrl, payouts: result.payouts });
        } else {
          io.stdout(`${result.formatted}\n`);
        }
        return EXIT_CODES.OK;
      }

      default:
        throw new CliError(EXIT_CODES.USAGE_ERROR, `Unknown command: ${command}`);
    }
  } catch (error) {
    const exitCode: ExitCode =
      error instanceof CliError ? error.exitCode : EXIT_CODES.RUNTIME_ERROR;
    const message = error instanceof Error ? error.message : String(error);
    const details = error instanceof CliError ? error.details : undefined;

    if (parsed.json) {
      writeJson({
        ok: false,
        command,
        exitCode,
        error: message,
        ...(details !== undefined ? { details } : {}),
      });
    } else {
      io.stderr(`Error: ${message}\n`);
    }
    return exitCode;
  }
}
