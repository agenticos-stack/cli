import { readFileSync } from "node:fs";
import { readCredentials } from "./config.js";
import { CliError, EXIT_CODES, type ExitCode } from "./errors.js";
import { loadManifest, SPECIALIST_RELEASE_BUMPS, type SpecialistReleaseBump } from "./manifest.js";
import { loginCommand } from "./commands/login.js";
import { INIT_TEMPLATES, initCommand, type InitTemplate } from "./commands/init.js";
import { validateCommand } from "./commands/validate.js";
import { evalCommand } from "./commands/eval.js";
import { startDevServer } from "./commands/dev.js";
import { publishCommand } from "./commands/publish.js";
import { earningsCommand } from "./commands/earnings.js";
import { testCommand } from "./commands/test.js";
import { pullCommand } from "./commands/pull.js";
import {
  applyTrainProposal,
  inspectTrainProposal,
  saveTrainProposal,
  trainCommand,
} from "./commands/train.js";
import { parseExpiresHours, previewCommand, type PreviewAction } from "./commands/preview.js";
import { whoamiCommand } from "./commands/whoami.js";
import { logoutCommand } from "./commands/logout.js";
import { listCommand } from "./commands/list.js";
import { statusCommand } from "./commands/status.js";
import { discardDraftCommand } from "./commands/discard-draft.js";
import { deleteCommand } from "./commands/delete.js";
import { keysCommand, type KeysAction } from "./commands/keys.js";
import { probeCommand } from "./commands/probe.js";
import { secretsCommand, type SecretsAction } from "./commands/secrets.js";
import { formatLogsReport, logsCommand } from "./commands/logs.js";
import { fnTestCommand } from "./commands/fn.js";
import { avatarCommand, type AvatarAction } from "./commands/avatar.js";
import { formatWidgetSummary, widgetCommand, type WidgetAction } from "./commands/widget.js";
import { formatRatingsReport, ratingsCommand } from "./commands/ratings.js";
import { formatToolsOutput, toolsCommand } from "./commands/tools.js";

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
  multiFlags?: Record<string, string[]> | undefined;
  json: boolean;
  help: boolean;
  version: boolean;
};

const REPEATABLE_VALUE_FLAGS = new Set(["tunnel", "origin", "highlight-en", "highlight-zh"]);

const VALUE_FLAGS = new Set([
  "accent-color",
  "apply-proposal",
  "api-key",
  "api-url",
  "args",
  "auth-mode",
  "bump",
  "capability",
  "category",
  "currency",
  "daily-token-cap",
  "dir",
  "email",
  "enabled",
  "endpoint",
  "expires",
  "greeting",
  "header",
  "highlight-en",
  "highlight-zh",
  "host",
  "inspect-proposal",
  "label",
  "limit",
  "locale",
  "max-testers",
  "max-messages",
  "mcp-url",
  "model",
  "name",
  "notes-en",
  "notes-zh",
  "origin",
  "otp",
  "port",
  "position",
  "prefix",
  "profile",
  "reviewed-sha256",
  "rate-limit",
  "save-proposal",
  "search",
  "slug",
  "status",
  "template",
  "thread",
  "threshold",
  "transport",
  "trial-tokens",
  "tunnel",
  "value",
  "value-env",
  "window",
]);

const BOOLEAN_FLAGS = new Set([
  "apply",
  "cloud",
  "draft",
  "dry-run",
  "force",
  "guest",
  "help",
  "hmac-secret",
  "json",
  "judge",
  "live",
  "metered",
  "no-browser",
  "no-watch",
  "offline",
  "public-key",
  "run-js",
  "trace",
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
  const multiFlags: Record<string, string[]> = {};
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
        if (next === undefined || (rawKey !== "prefix" && next.startsWith("-"))) {
          throw new CliError(EXIT_CODES.USAGE_ERROR, `Flag --${rawKey} requires a value`);
        }
        value = next;
        index += 1;
      }
      flags[rawKey] = value;
      if (REPEATABLE_VALUE_FLAGS.has(rawKey)) {
        (multiFlags[rawKey] ??= []).push(value);
      }
      continue;
    }

    throw new CliError(EXIT_CODES.USAGE_ERROR, `Unknown option: --${rawKey}`);
  }

  const command = positionals[0] ?? null;
  return {
    command,
    positionals: positionals.slice(1),
    flags,
    ...(Object.keys(multiFlags).length > 0 ? { multiFlags } : {}),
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
    "  whoami                 Verify stored credentials and display active partner identity",
    "  logout                 Remove stored local Partner CLI credentials",
    "  keys [list|create|revoke]  Manage scoped aosk_ Partner API keys",
    "  init <slug>            Scaffold a starter specialist (--template basic|tool-api|canvas-report|function-tool|mini-app|app-storage, --currency USD)",
    "                         canvas-report includes metered content review when used live.",
    "  validate               Validate manifest, files, functions, Mini-App assets, tool SSRF rules, bundle size, and security",
    "  fn test <name>         Run a bundled function locally in isolated VM or remotely (--args '<json>', --live)",
    "  eval                   Execute specialist eval suite (--live [--judge] [--trace])",
    "  tools [name|query]     Browse Tier 1 platform tools, params, and token charges offline (--metered, --run-js, --capability)",
    "  dev                    Start Dev Console UI (/), hot-reload, /trace, /chat & MCP (/mcp) (--cloud/--offline, --tunnel)",
    "  avatar [set|delete]    Upload a PNG/JPEG/WebP specialist avatar (--draft) or delete the current avatar",
    "  widget [get|set|rotate-key]  Inspect, configure, or rotate keys on a specialist's embeddable website widget",
    "  ratings [slug]         View owner ratings, star distribution, and anonymized buyer feedback",
    "  secrets [list|set|delete]  Manage encrypted host-pinned API secrets for a specialist",
    "  logs [slug]            View anonymized run reliability, latency, and error categories (--window, --status, --limit)",
    "  publish                Validate, eval, bundle with SHA-256, and publish (--draft / --dry-run / --live [--judge] / --bump patch|minor|major / --notes-en / --notes-zh)",
    "  pull <slug>            Download an existing specialist (Draft if present) into local files",
    '  train "<feedback>"     Send feedback to Specialist Trainer (--save-proposal <file> for review)',
    "  train --inspect-proposal <file>   Show complete before/after changes and review SHA-256",
    "  train --apply-proposal <file> --reviewed-sha256 <hash>   Apply the reviewed patch locally",
    "  test <prompt>          Run a live pre-publish test turn via MCP (--draft, --model)",
    "  probe <endpointUrl>    Probe an external http_get or mcp endpoint via the SSRF sandbox",
    "  preview welcome [--locale en|zhHk] [--dir <path>]  Inspect local welcome choices without sending",
    "  preview [create|list|revoke]  Create, list, or revoke draft preview links for testers",
    "    create --guest [--max-testers 1..100] [--max-messages 1..1000] [--trial-tokens 1..1000000]",
    "    Guest defaults: 5 testers, 100 messages, 100000 trial tokens, 7d expiry; no signup or paid wallet use.",
    "    The URL is a bearer secret. Draft changes invalidate it; external tools and credentials are unavailable.",
    "    Bundled knowledge and functions are available.",
    "  list                   List specialists owned by the authenticated partner account",
    "  status [slug]          Inspect remote status, SHA-256 digest, pricing, and eval summary",
    "  discard-draft [slug]   Discard unpublished draft changes for a specialist",
    "  delete <slug> --force  Permanently delete an owned specialist",
    "  earnings               Query GET /v2/partners/payouts and display payout totals by specialist",
    "",
    "Global Options:",
    "  --profile <name>       Select credential profile (~/.agenticos/credentials.<name>.json)",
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
  const profile = stringFlag(parsed.flags, "profile");
  const fetchImpl = options.fetchImpl;

  try {
    if (
      command !== "preview" &&
      ["guest", "max-messages", "trial-tokens"].some((flag) => flag in parsed.flags)
    ) {
      throw new CliError(
        EXIT_CODES.USAGE_ERROR,
        "--guest, --max-messages and --trial-tokens are only valid for preview create.",
      );
    }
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
          label: stringFlag(parsed.flags, "label"),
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
          profile,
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
        const rawTemplate = stringFlag(parsed.flags, "template")?.trim().toLowerCase();
        if (
          rawTemplate !== undefined &&
          !(INIT_TEMPLATES as readonly string[]).includes(rawTemplate)
        ) {
          throw new CliError(
            EXIT_CODES.USAGE_ERROR,
            `Invalid --template "${rawTemplate}". Use ${INIT_TEMPLATES.join(", ")}.`,
          );
        }
        const result = initCommand({
          slug,
          targetDir: stringFlag(parsed.flags, "dir"),
          name: stringFlag(parsed.flags, "name"),
          category: stringFlag(parsed.flags, "category"),
          currency: stringFlag(parsed.flags, "currency"),
          template: rawTemplate as InitTemplate | undefined,
          force: boolFlag(parsed.flags, "force"),
        });
        if (parsed.json) {
          writeJson({ ok: true, command, ...result });
        } else {
          const tip =
            rawTemplate === "tool-api"
              ? 'Tip: Protect paid/private tool endpoints with constant-time Bearer auth and register a host-pinned secret via "agenticos secrets set <NAME> --host <hostname> --value-env <ENV>".\n'
              : rawTemplate === "canvas-report"
                ? "Live reports use metered content review. Check skills/canvas-review.md before publishing.\n"
                : "";
          io.stdout(
            `Initialized specialist "${result.slug}" in ${result.rootDir}\nFiles:\n  - ${result.filesCreated.join("\n  - ")}\n${tip}`,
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
          const warningsBlock =
            result.warnings.length > 0 ? `Warnings:\n  - ${result.warnings.join("\n  - ")}\n` : "";
          io.stdout(
            `Valid specialist "${result.manifest?.slug}" (${result.filesChecked.length} files checked, 0 security findings)\n${warningsBlock}`,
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
          profile,
          env,
          fetchImpl,
        });
        if (!result.passed && !parsed.json && boolFlag(parsed.flags, "trace")) {
          for (const c of result.results) {
            io.stderr(`  [${c.passed ? "PASS" : "FAIL"}] ${c.id}\n`);
            for (const t of c.toolsCalled ?? []) {
              io.stderr(`      tool ${t.ok ? "ok" : "err"}: ${t.name} (${t.latencyMs}ms)${t.summary ? ` — ${t.summary}` : ""}\n`);
              if (t.steps) io.stderr(`        steps: ${JSON.stringify(t.steps)}\n`);
              if (t.resultStatus) io.stderr(`        result (${t.resultStatus})${t.resultJson !== undefined ? `: ${t.resultJson}` : ""}\n`);
            }
          }
        }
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
            result.total === 0
              ? "Eval suite validated; no replies scored.\n"
              : `Eval passed${liveNote}: ${result.passedCount}/${result.total} (${(result.passRate * 100).toFixed(1)}% >= ${(result.threshold * 100).toFixed(1)}%)\n`,
          );
          if (boolFlag(parsed.flags, "trace")) {
            for (const c of result.results) {
              const badge = c.passed ? "PASS" : "FAIL";
              const judge =
                c.judgeScore !== undefined
                  ? ` | judge=${c.judgeScore}${c.judgeGrounded !== undefined ? ` grounded=${c.judgeGrounded}` : ""}`
                  : "";
              io.stdout(`  [${badge}] ${c.id}${judge}\n`);
              for (const t of c.toolsCalled ?? []) {
                io.stdout(
                  `      tool ${t.ok ? "ok" : "err"}: ${t.name} (${t.latencyMs}ms)${t.summary ? ` — ${t.summary}` : ""}\n`,
                );
                if (t.steps) io.stdout(`        steps: ${JSON.stringify(t.steps)}\n`);
                if (t.resultStatus) io.stdout(`        result (${t.resultStatus})${t.resultJson !== undefined ? `: ${t.resultJson}` : ""}\n`);
              }
              if (c.surfacesRendered && c.surfacesRendered.length > 0) {
                io.stdout(`      surfaces: ${c.surfacesRendered.join(", ")}\n`);
              }
              if (c.canvasPublished !== undefined) {
                io.stdout(`      canvas: ${c.canvasPublished ? "published" : "none"}\n`);
              }
              if (c.judgeReason) {
                io.stdout(`      judge reason: ${c.judgeReason}\n`);
              }
            }
          }
          if (result.deferredCaseIds?.length) {
            io.stderr(`Deferred for live evaluation: ${result.deferredCaseIds.join(", ")}\n`);
          }
          if (result.skippedLiveAssertions && result.skippedLiveAssertions.length > 0) {
            io.stderr(
              `Warning: Local static eval skipped live-only assertion(s): ${result.skippedLiveAssertions.join(", ")}. Run "agenticos publish --draft && agenticos eval --live --judge" to verify them.\n`,
            );
          }
        }
        return EXIT_CODES.OK;
      }

      case "dev": {
        const offline = boolFlag(parsed.flags, "offline");
        const explicitCloud = boolFlag(parsed.flags, "cloud");
        const explicitKey = stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY;
        const hasCreds = Boolean(
          explicitKey?.trim() ||
          (() => {
            const c = readCredentials({ configDir, profile, env });
            return c?.apiKey || c?.sessionToken;
          })(),
        );
        const cloud = offline ? false : explicitCloud || hasCreds;
        const handle = await startDevServer({
          dir: stringFlag(parsed.flags, "dir"),
          host: stringFlag(parsed.flags, "host"),
          port: parseNumberFlag(parsed.flags, "port"),
          cloud,
          watch: !boolFlag(parsed.flags, "no-watch"),
          model: stringFlag(parsed.flags, "model"),
          tunnels: parsed.multiFlags?.tunnel,
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: explicitKey,
          configDir,
          profile,
          env,
          fetchImpl,
        });
        if (parsed.json) {
          writeJson({
            ok: true,
            command,
            mode: handle.mode,
            tunnelsActive: handle.tunnelsActive,
            url: handle.url,
            consoleUrl: handle.consoleUrl,
            healthUrl: handle.healthUrl,
            chatUrl: handle.chatUrl,
            mcpUrl: handle.mcpUrl,
            traceUrl: handle.traceUrl,
            eventsUrl: handle.eventsUrl,
            slug: handle.slug,
            roleId: handle.roleId,
          });
        } else {
          io.stdout(
            [
              `AgenticOS dev server running for "${handle.slug}" (${handle.roleId}) [${handle.mode === "cloud" ? "CLOUD LLM" : "OFFLINE STUB"}]`,
              `  Console: ${handle.consoleUrl}`,
              `  Chat:    ${handle.chatUrl}`,
              `  MCP:     ${handle.mcpUrl}`,
              `  Trace:   ${handle.traceUrl}`,
              `  Health:  ${handle.healthUrl}`,
              `  Tunnel:  ${handle.tunnelsActive > 0 ? `${handle.tunnelsActive} tool(s) tunneled locally` : "none"}`,
              `  Watch:   ${boolFlag(parsed.flags, "no-watch") ? "disabled" : "enabled (hot-reload)"}`,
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
        const rawBump = stringFlag(parsed.flags, "bump")?.trim().toLowerCase();
        if (
          rawBump !== undefined &&
          !(SPECIALIST_RELEASE_BUMPS as readonly string[]).includes(rawBump)
        ) {
          throw new CliError(
            EXIT_CODES.USAGE_ERROR,
            `Invalid --bump "${rawBump}". Expected ${SPECIALIST_RELEASE_BUMPS.join(", ")}.`,
          );
        }
        const result = await publishCommand({
          dir: stringFlag(parsed.flags, "dir"),
          dryRun: boolFlag(parsed.flags, "dry-run"),
          draft: boolFlag(parsed.flags, "draft"),
          live: boolFlag(parsed.flags, "live"),
          judge: boolFlag(parsed.flags, "judge"),
          bump: rawBump as SpecialistReleaseBump | undefined,
          notesEn: stringFlag(parsed.flags, "notes-en"),
          notesZh: stringFlag(parsed.flags, "notes-zh"),
          highlightsEn: parsed.multiFlags?.["highlight-en"],
          highlightsZh: parsed.multiFlags?.["highlight-zh"],
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          threshold: parseNumberFlag(parsed.flags, "threshold"),
          configDir,
          profile,
          env,
          fetchImpl,
        });
        const warningsBlock =
          result.warnings && result.warnings.length > 0
            ? `Warnings:\n  - ${result.warnings.join("\n  - ")}\n`
            : "";
        const versionTag = result.version
          ? ` v${result.version}${result.releaseNumber !== undefined ? ` (#${result.releaseNumber})` : ""}`
          : result.releaseNumber !== undefined
            ? ` (#${result.releaseNumber})`
            : "";
        if (parsed.json) {
          writeJson({ ok: true, command, ...result });
        } else if (result.dryRun) {
          io.stdout(
            `Dry-run bundle verified for "${result.slug}" (${result.fileCount} files, ${result.totalBytes} bytes)\nSHA-256: ${result.bundleSha256}\n${warningsBlock}`,
          );
        } else if (result.draft) {
          io.stdout(
            `Saved draft "${result.slug}" (id: ${result.specialistId}, status: ${result.status})\nPreview URL: ${result.previewUrl}\nSHA-256: ${result.bundleSha256}\n${warningsBlock}`,
          );
        } else {
          io.stdout(
            `Published "${result.slug}"${versionTag} (id: ${result.specialistId}, status: ${result.status})\nPreview URL: ${result.previewUrl}\nSHA-256: ${result.bundleSha256}\n${warningsBlock}`,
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
          profile,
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
        const saveProposal = stringFlag(parsed.flags, "save-proposal");
        const inspectProposal = stringFlag(parsed.flags, "inspect-proposal");
        const applyProposal = stringFlag(parsed.flags, "apply-proposal");
        const reviewedSha256 = stringFlag(parsed.flags, "reviewed-sha256");
        if (
          [saveProposal, inspectProposal, applyProposal].filter(Boolean).length > 1 ||
          ((inspectProposal || applyProposal) &&
            (feedback || boolFlag(parsed.flags, "apply") || stringFlag(parsed.flags, "slug"))) ||
          (saveProposal && boolFlag(parsed.flags, "apply")) ||
          (reviewedSha256 && !applyProposal)
        ) {
          throw new CliError(
            EXIT_CODES.USAGE_ERROR,
            "Use one proposal operation at a time; proposal review and application do not accept feedback or --apply.",
          );
        }
        if (inspectProposal) {
          const proposal = inspectTrainProposal(inspectProposal);
          if (parsed.json) writeJson({ ok: true, command, ...proposal });
          else io.stdout(`${JSON.stringify(proposal, null, 2)}\n`);
          return EXIT_CODES.OK;
        }
        if (applyProposal) {
          if (!reviewedSha256)
            throw new CliError(
              EXIT_CODES.USAGE_ERROR,
              "--apply-proposal requires --reviewed-sha256 from inspection.",
            );
          const result = applyTrainProposal({
            dir: stringFlag(parsed.flags, "dir"),
            proposalPath: applyProposal,
            reviewedSha256,
          });
          if (parsed.json) writeJson({ ok: true, command, ...result });
          else
            io.stdout(
              `Applied locally: ${result.filesModified.join(", ")}\nPublish and review separately to update the live specialist.\n`,
            );
          return EXIT_CODES.OK;
        }
        if (!feedback) {
          throw new CliError(
            EXIT_CODES.USAGE_ERROR,
            'Usage: agenticos train "<feedback>" [--dir <path>] [--apply]',
          );
        }
        if (saveProposal) {
          const result = await saveTrainProposal({
            feedback,
            dir: stringFlag(parsed.flags, "dir"),
            slug: stringFlag(parsed.flags, "slug"),
            proposalPath: saveProposal,
            apiUrl: stringFlag(parsed.flags, "api-url"),
            apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
            configDir,
            profile,
            env,
            fetchImpl,
          });
          if (parsed.json) writeJson({ ok: true, command, ...result });
          else
            io.stdout(
              `Saved proposal to ${result.proposalPath}. Inspect with agenticos train --inspect-proposal ${result.proposalPath}\n`,
            );
          return EXIT_CODES.OK;
        }
        const result = await trainCommand({
          feedback,
          dir: stringFlag(parsed.flags, "dir"),
          slug: stringFlag(parsed.flags, "slug"),
          apply: boolFlag(parsed.flags, "apply"),
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          configDir,
          profile,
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
                : [
                    "",
                    "Use --save-proposal to review and apply the exact knowledge/skill patch, or --apply to run training again and apply its new response.",
                  ]),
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
          model: stringFlag(parsed.flags, "model"),
          draft: boolFlag(parsed.flags, "draft"),
          mcpUrl: stringFlag(parsed.flags, "mcp-url"),
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          configDir,
          profile,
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
          if (boolFlag(parsed.flags, "trace")) {
            io.stdout(
              `Trace: runId=${result.runId ?? "-"} | mcpUrl=${result.mcpUrl} | canvas=${result.canvasUrl ?? "none"}\n`,
            );
          }
        }
        return EXIT_CODES.OK;
      }

      case "preview": {
        const rawSub = parsed.positionals[0]?.trim().toLowerCase();
        if (rawSub === "welcome") {
          if (
            parsed.positionals.length !== 1 ||
            Object.keys(parsed.flags).some((flag) => !["dir", "locale", "json"].includes(flag))
          ) {
            throw new CliError(
              EXIT_CODES.USAGE_ERROR,
              "Usage: agenticos preview welcome [--locale en|zhHk] [--dir <path>] [--json]",
            );
          }
          const locale = stringFlag(parsed.flags, "locale") ?? "en";
          if (locale !== "en" && locale !== "zhHk") {
            throw new CliError(EXIT_CODES.USAGE_ERROR, "Flag --locale must be en or zhHk.");
          }
          const manifest = loadManifest(stringFlag(parsed.flags, "dir")).manifest;
          const localized = manifest.locales?.[locale];
          const actions =
            localized?.starterActions ??
            (localized?.starterPrompts ?? manifest.starterPrompts ?? []).map((prompt) => ({
              label: prompt,
              prompt,
              icon: "message",
              action: "send",
            }));
          const welcome = {
            locale,
            title: localized?.title ?? manifest.name,
            welcomeMessage: localized?.welcomeMessage ?? null,
            welcomeHint: localized?.welcomeHint ?? null,
            actions,
          };
          if (parsed.json) {
            writeJson({ ok: true, command, ...welcome });
          } else {
            const lines = [
              `Local welcome preview (${locale}): ${welcome.title}`,
              welcome.welcomeMessage ?? "(No welcome message authored)",
              ...(welcome.welcomeHint ? [welcome.welcomeHint] : []),
              ...actions.map((item, index) => {
                const behavior =
                  item.action === "draft"
                    ? "insert editable message"
                    : item.action === "example"
                      ? "send as example"
                      : "send message";
                return `${index + 1}. ${item.label} [${item.icon}] — ${behavior}\n   ${item.prompt}`;
              }),
              ...(actions.length ? [] : ["(No starter choices authored)"]),
              "Preview only: nothing was sent. Runtime may supply defaults for unauthored content.",
            ];
            io.stdout(`${lines.join("\n")}\n`);
          }
          return EXIT_CODES.OK;
        }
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
            `Unknown preview subcommand: ${rawSub}. Use welcome, create, list, or revoke.`,
          );
        }
        if (parsed.positionals.length > (action === "revoke" ? 2 : rawSub ? 1 : 0)) {
          throw new CliError(EXIT_CODES.USAGE_ERROR, "Unexpected preview argument.");
        }
        if (action !== "create" && "guest" in parsed.flags) {
          throw new CliError(EXIT_CODES.USAGE_ERROR, "--guest is only valid for preview create.");
        }
        const expiresInHours = parseExpiresHours(stringFlag(parsed.flags, "expires"));
        for (const flag of ["max-testers", "max-messages", "trial-tokens"]) {
          const value = stringFlag(parsed.flags, flag);
          if (
            value !== undefined &&
            (flag !== "max-testers" || boolFlag(parsed.flags, "guest")) &&
            !/^\d+$/.test(value)
          ) {
            throw new CliError(EXIT_CODES.USAGE_ERROR, `Flag --${flag} must be a decimal integer.`);
          }
        }
        const maxRedemptions = parseNumberFlag(parsed.flags, "max-testers");
        const maxMessages = parseNumberFlag(parsed.flags, "max-messages");
        const trialTokens = parseNumberFlag(parsed.flags, "trial-tokens");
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
          guest: boolFlag(parsed.flags, "guest"),
          maxMessages,
          trialTokens,
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          configDir,
          profile,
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

      case "whoami": {
        const result = await whoamiCommand({
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          configDir,
          profile,
          env,
          fetchImpl,
        });
        if (parsed.json) {
          writeJson({ ok: true, command, ...result });
        } else {
          io.stdout(`${result.formatted}\n`);
        }
        return EXIT_CODES.OK;
      }

      case "logout": {
        const result = logoutCommand({ configDir, profile, env });
        if (parsed.json) {
          writeJson({ ok: true, command, ...result });
        } else {
          io.stdout(`${result.formatted}\n`);
        }
        return EXIT_CODES.OK;
      }

      case "list": {
        const result = await listCommand({
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          configDir,
          profile,
          env,
          fetchImpl,
        });
        if (parsed.json) {
          writeJson({ ok: true, command, apiUrl: result.apiUrl, specialists: result.specialists });
        } else {
          io.stdout(`${result.formatted}\n`);
        }
        return EXIT_CODES.OK;
      }

      case "status": {
        const result = await statusCommand({
          slug: parsed.positionals[0] ?? stringFlag(parsed.flags, "slug"),
          dir: stringFlag(parsed.flags, "dir"),
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          configDir,
          profile,
          env,
          fetchImpl,
        });
        if (parsed.json) {
          writeJson({ ok: true, command, apiUrl: result.apiUrl, specialist: result.specialist });
        } else {
          io.stdout(`${result.formatted}\n`);
        }
        return EXIT_CODES.OK;
      }

      case "discard-draft": {
        const result = await discardDraftCommand({
          slug: parsed.positionals[0] ?? stringFlag(parsed.flags, "slug"),
          dir: stringFlag(parsed.flags, "dir"),
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          configDir,
          profile,
          env,
          fetchImpl,
        });
        if (parsed.json) {
          writeJson({ ok: true, command, ...result });
        } else {
          io.stdout(`${result.formatted}\n`);
        }
        return EXIT_CODES.OK;
      }

      case "delete": {
        const slug = parsed.positionals[0] ?? stringFlag(parsed.flags, "slug");
        if (!slug) {
          throw new CliError(EXIT_CODES.USAGE_ERROR, "Usage: agenticos delete <slug> --force");
        }
        const result = await deleteCommand({
          slug,
          force: boolFlag(parsed.flags, "force"),
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          configDir,
          profile,
          env,
          fetchImpl,
        });
        if (parsed.json) {
          writeJson({ ok: true, command, ...result });
        } else {
          io.stdout(`${result.formatted}\n`);
        }
        return EXIT_CODES.OK;
      }

      case "keys": {
        const rawSub = parsed.positionals[0]?.trim().toLowerCase();
        let action: KeysAction = "list";
        let keyId: string | undefined;
        if (rawSub === undefined || rawSub === "list") {
          action = "list";
        } else if (rawSub === "create") {
          action = "create";
        } else if (rawSub === "revoke") {
          action = "revoke";
          keyId = parsed.positionals[1];
        } else {
          throw new CliError(
            EXIT_CODES.USAGE_ERROR,
            `Unknown keys subcommand: ${rawSub}. Use list, create, or revoke.`,
          );
        }
        const result = await keysCommand({
          action,
          label: stringFlag(parsed.flags, "label"),
          keyId,
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          configDir,
          profile,
          env,
          fetchImpl,
        });
        if (parsed.json) {
          writeJson({ ok: true, command, ...result });
        } else {
          io.stdout(`${result.formatted}\n`);
        }
        return EXIT_CODES.OK;
      }

      case "probe": {
        const endpointUrl = parsed.positionals[0];
        if (!endpointUrl) {
          throw new CliError(
            EXIT_CODES.USAGE_ERROR,
            "Usage: agenticos probe <endpointUrl> [--slug <slug>] [--transport http_get|mcp] [--label <name>]",
          );
        }
        const rawTransport = stringFlag(parsed.flags, "transport")?.trim().toLowerCase();
        if (rawTransport !== undefined && rawTransport !== "http_get" && rawTransport !== "mcp") {
          throw new CliError(
            EXIT_CODES.USAGE_ERROR,
            `Invalid --transport "${rawTransport}". Expected "http_get" or "mcp".`,
          );
        }
        const result = await probeCommand({
          endpointUrl,
          slug: stringFlag(parsed.flags, "slug"),
          dir: stringFlag(parsed.flags, "dir"),
          transport: rawTransport,
          label: stringFlag(parsed.flags, "label"),
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          configDir,
          profile,
          env,
          fetchImpl,
        });
        if (parsed.json) {
          writeJson({
            ok: true,
            command,
            apiUrl: result.apiUrl,
            slug: result.slug,
            probe: result.probe,
          });
        } else {
          io.stdout(`${result.formatted}\n`);
        }
        return EXIT_CODES.OK;
      }

      case "secrets": {
        const rawAction = (parsed.positionals[0] ?? "list").toLowerCase();
        const actionMap: Record<string, SecretsAction> = {
          list: "list",
          ls: "list",
          set: "set",
          delete: "delete",
          rm: "delete",
        };
        const action = actionMap[rawAction];
        if (!action) {
          throw new CliError(
            EXIT_CODES.USAGE_ERROR,
            `Unknown secrets subcommand "${rawAction}". Expected: list, set, or delete.`,
          );
        }
        const secretName = stringFlag(parsed.flags, "name") ?? parsed.positionals[1];
        const result = await secretsCommand({
          action,
          slug: stringFlag(parsed.flags, "slug"),
          dir: stringFlag(parsed.flags, "dir"),
          name: secretName,
          value: stringFlag(parsed.flags, "value"),
          valueEnv: stringFlag(parsed.flags, "value-env"),
          host: stringFlag(parsed.flags, "host"),
          header: stringFlag(parsed.flags, "header"),
          prefix: stringFlag(parsed.flags, "prefix"),
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          configDir,
          profile,
          env,
          fetchImpl,
        });
        if (parsed.json) {
          writeJson({ ok: true, command, ...result });
        } else if (result.action === "list") {
          if (result.secrets.length === 0) {
            io.stdout(`No secrets configured for "${result.slug}".\n`);
          } else {
            const lines = result.secrets.map(
              (s) =>
                `- ${s.name} (****${s.last4})  host=${s.pinnedHost}  header=${s.headerName}${s.headerPrefix ? ` [prefix="${s.headerPrefix}"]` : ""}`,
            );
            io.stdout(`Secrets for "${result.slug}":\n${lines.join("\n")}\n`);
          }
        } else if (result.action === "set") {
          io.stdout(
            `${result.created ? "Created" : "Updated"} secret "${result.secret.name}" (****${result.secret.last4}) pinned to ${result.secret.pinnedHost} via ${result.secret.headerName}\n`,
          );
        } else {
          io.stdout(`Deleted secret "${result.name}" from "${result.slug}".\n`);
        }
        return EXIT_CODES.OK;
      }

      case "logs": {
        const result = await logsCommand({
          slug: parsed.positionals[0] ?? stringFlag(parsed.flags, "slug"),
          dir: stringFlag(parsed.flags, "dir"),
          window: stringFlag(parsed.flags, "window"),
          status: stringFlag(parsed.flags, "status"),
          limit: stringFlag(parsed.flags, "limit"),
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          configDir,
          profile,
          env,
          fetchImpl,
        });
        if (parsed.json) {
          writeJson({ ok: true, command, ...result });
        } else {
          io.stdout(formatLogsReport(result));
        }
        return EXIT_CODES.OK;
      }

      case "fn": {
        const sub = parsed.positionals[0]?.trim().toLowerCase();
        if (sub !== "test") {
          throw new CliError(
            EXIT_CODES.USAGE_ERROR,
            "Usage: agenticos fn test <name> [--args '<json>'] [--live] [--dir <path>] [--slug <slug>]",
          );
        }
        const fnName = parsed.positionals[1];
        if (!fnName) {
          throw new CliError(
            EXIT_CODES.USAGE_ERROR,
            "Usage: agenticos fn test <name> [--args '<json>'] [--live]",
          );
        }
        const result = await fnTestCommand({
          name: fnName,
          argsJson: stringFlag(parsed.flags, "args"),
          live: boolFlag(parsed.flags, "live"),
          dir: stringFlag(parsed.flags, "dir"),
          slug: stringFlag(parsed.flags, "slug"),
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          configDir,
          profile,
          env,
          fetchImpl,
        });
        if (parsed.json) {
          writeJson({ command, ...result });
        } else {
          const modeLabel = result.mode === "live" ? "LIVE V8" : "LOCAL VM";
          io.stdout(
            `Function "${result.name}" [${modeLabel}] ${result.ok ? "OK" : "ERROR"} (${result.latencyMs}ms)\n`,
          );
          if (result.logs.length > 0) {
            io.stdout(`Logs:\n  ${result.logs.join("\n  ")}\n`);
          }
          if (result.ok) {
            io.stdout(`Output:\n${JSON.stringify(result.value ?? null, null, 2)}\n`);
          } else {
            io.stderr(`Error: ${result.error ?? "Function execution failed"}\n`);
          }
        }
        return result.ok ? EXIT_CODES.OK : EXIT_CODES.RUNTIME_ERROR;
      }

      case "avatar": {
        const rawAction = parsed.positionals[0]?.trim().toLowerCase();
        if (rawAction !== "set" && rawAction !== "delete") {
          throw new CliError(
            EXIT_CODES.USAGE_ERROR,
            "Usage: agenticos avatar set <path> [--slug <slug>] [--draft] | agenticos avatar delete [--slug <slug>]",
          );
        }
        const action: AvatarAction = rawAction;
        const result = await avatarCommand({
          action,
          filePath: action === "set" ? parsed.positionals[1] : undefined,
          slug: stringFlag(parsed.flags, "slug"),
          dir: stringFlag(parsed.flags, "dir"),
          draft: boolFlag(parsed.flags, "draft"),
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          configDir,
          profile,
          env,
          fetchImpl,
        });
        if (parsed.json) {
          writeJson({ ok: true, command, ...result });
        } else if (result.action === "delete") {
          io.stdout(`Deleted avatar for "${result.slug}" (${result.specialistId}).\n`);
        } else {
          io.stdout(
            `Uploaded avatar for "${result.slug}" (${result.bytes} bytes, ${result.contentType})${result.draft ? " [draft]" : ""}\n${result.avatarUrl ? `URL: ${result.avatarUrl}\n` : ""}`,
          );
        }
        return EXIT_CODES.OK;
      }

      case "widget": {
        const rawSub = (parsed.positionals[0] ?? "get").trim().toLowerCase();
        if (rawSub !== "get" && rawSub !== "set" && rawSub !== "rotate-key") {
          throw new CliError(
            EXIT_CODES.USAGE_ERROR,
            "Usage: agenticos widget [get|set|rotate-key] [--slug <slug>] [options]",
          );
        }
        const action: WidgetAction = rawSub;
        const rawEnabled = stringFlag(parsed.flags, "enabled")?.trim().toLowerCase();
        let enabledVal: boolean | undefined;
        if (rawEnabled !== undefined) {
          if (rawEnabled !== "true" && rawEnabled !== "false") {
            throw new CliError(EXIT_CODES.USAGE_ERROR, 'Flag --enabled must be "true" or "false".');
          }
          enabledVal = rawEnabled === "true";
        }
        const rawAuthMode = stringFlag(parsed.flags, "auth-mode")?.trim().toLowerCase();
        if (rawAuthMode !== undefined && rawAuthMode !== "turnstile" && rawAuthMode !== "hmac") {
          throw new CliError(
            EXIT_CODES.USAGE_ERROR,
            'Flag --auth-mode must be "turnstile" or "hmac".',
          );
        }
        const rawPosition = stringFlag(parsed.flags, "position")?.trim().toLowerCase();
        if (
          rawPosition !== undefined &&
          rawPosition !== "bottom-right" &&
          rawPosition !== "bottom-left"
        ) {
          throw new CliError(
            EXIT_CODES.USAGE_ERROR,
            'Flag --position must be "bottom-right" or "bottom-left".',
          );
        }
        const originList = parsed.multiFlags?.origin
          ?.flatMap((entry) => entry.split(","))
          .map((item) => item.trim())
          .filter(Boolean);
        const result = await widgetCommand({
          action,
          slug:
            stringFlag(parsed.flags, "slug") ??
            (action === "get" ? parsed.positionals[1] : undefined),
          dir: stringFlag(parsed.flags, "dir"),
          enabled: enabledVal,
          allowedOrigins: originList && originList.length > 0 ? originList : undefined,
          authMode: rawAuthMode as "turnstile" | "hmac" | undefined,
          dailyTokenCap: parseNumberFlag(parsed.flags, "daily-token-cap"),
          rateLimitPerHour: parseNumberFlag(parsed.flags, "rate-limit"),
          label: stringFlag(parsed.flags, "label"),
          greeting: stringFlag(parsed.flags, "greeting"),
          position: rawPosition as "bottom-right" | "bottom-left" | undefined,
          accentColor: stringFlag(parsed.flags, "accent-color"),
          rotatePublicKey: parsed.flags["public-key"] === true ? true : undefined,
          rotateHmacSecret: boolFlag(parsed.flags, "hmac-secret"),
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          configDir,
          profile,
          env,
          fetchImpl,
        });
        if (parsed.json) {
          writeJson({ ok: true, command, ...result });
        } else {
          io.stdout(`${formatWidgetSummary(result)}\n`);
        }
        return EXIT_CODES.OK;
      }

      case "ratings": {
        const result = await ratingsCommand({
          slug: parsed.positionals[0] ?? stringFlag(parsed.flags, "slug"),
          dir: stringFlag(parsed.flags, "dir"),
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          configDir,
          profile,
          env,
          fetchImpl,
        });
        if (parsed.json) {
          writeJson({ ok: true, command, ...result });
        } else {
          io.stdout(`${formatRatingsReport(result)}\n`);
        }
        return EXIT_CODES.OK;
      }

      case "tools": {
        const result = toolsCommand({
          query: parsed.positionals[0] ?? stringFlag(parsed.flags, "search"),
          metered: boolFlag(parsed.flags, "metered"),
          runJs: boolFlag(parsed.flags, "run-js"),
          capability: stringFlag(parsed.flags, "capability"),
        });
        if (parsed.json) {
          writeJson({ ok: true, command, ...result });
        } else {
          io.stdout(`${formatToolsOutput(result)}\n`);
        }
        return EXIT_CODES.OK;
      }

      case "earnings": {
        const result = await earningsCommand({
          apiUrl: stringFlag(parsed.flags, "api-url"),
          apiKey: stringFlag(parsed.flags, "api-key") ?? env.AGENTICOS_API_KEY,
          configDir,
          profile,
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
