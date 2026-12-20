import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { isDirectCliEntry } from "./bin.js";
import { EXIT_CODES, runCli } from "./cli.js";
import { readCredentials, resolveCredentialsPath } from "./config.js";
import { earningsCommand } from "./commands/earnings.js";
import { evalCommand } from "./commands/eval.js";
import { initCommand } from "./commands/init.js";
import { loginCommand } from "./commands/login.js";
import { buildSpecialistBundle, publishCommand } from "./commands/publish.js";
import { pullCommand } from "./commands/pull.js";
import { parseExpiresHours, previewCommand } from "./commands/preview.js";
import { testCommand } from "./commands/test.js";
import { trainCommand } from "./commands/train.js";
import { validateCommand } from "./commands/validate.js";
import { MANIFEST_FILENAME, specialistManifestSchema } from "./manifest.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "aos-partner-cli-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("partner-cli commands & end-to-end workflows", () => {
  it("scaffolds a starter specialist with init and passes validate + eval round-trip", async () => {
    const workspace = makeTempDir();
    const specialistDir = join(workspace, "hk-grant-advisor");

    const initRes = initCommand({
      slug: "hk-grant-advisor",
      targetDir: specialistDir,
      name: "HK Grant Advisor",
      category: "finance",
    });

    expect(initRes.slug).toBe("hk-grant-advisor");
    expect(initRes.filesCreated).toEqual([
      "agenticos.specialist.json",
      "prompts/system.md",
      "skills/checklist.md",
      "evals/smoke.json",
    ]);

    const validation = validateCommand({ dir: specialistDir });
    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);
    expect(validation.findings).toEqual([]);
    expect(validation.filesChecked).toHaveLength(4);

    const evalRes = await evalCommand({ dir: specialistDir });
    expect(evalRes.passed).toBe(true);
    expect(evalRes.passRate).toBe(1);
    expect(evalRes.passedCount).toBe(evalRes.total);
  });

  it("validates the names, bounds and confirmation policy for website actions", () => {
    const dir = makeTempDir();
    initCommand({ slug: "shop-agent", targetDir: dir });
    const path = join(dir, "agenticos.specialist.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    const action = {
      name: "item.open",
      label: "View",
      description: "View item",
      requiresConfirmation: false,
      parameters: { id: { type: "integer", minimum: 1 } },
    };
    const accepts = (hostActions: unknown[]) => {
      writeFileSync(path, JSON.stringify({ ...manifest, hostActions }));
      return validateCommand({ dir }).valid;
    };
    expect(accepts([action])).toBe(true);
    for (const invalid of [
      [action, action],
      [{ ...action, name: "open()" }],
      [{ ...action, requiresConfirmation: undefined }],
      [{ ...action, parameters: { id: { type: "integer", minimum: 3, maximum: 2 } } }],
      [{ ...action, script: "alert(1)" }],
    ]) {
      expect(() => accepts(invalid)).toThrow(/hostActions/);
    }
  });

  it("rejects opacity leaks, hardcoded secrets, and missing files during validate", () => {
    const workspace = makeTempDir();
    const specialistDir = join(workspace, "leaky-bot");
    initCommand({ slug: "leaky-bot", targetDir: specialistDir });

    writeFileSync(
      join(specialistDir, "prompts/system.md"),
      "# Leaky Bot\nInternal note: 1M = $1 with 3x markup.\n",
      "utf8",
    );
    const leakedKey = ["aosk", "test", "secretvalue9999"].join("_");
    writeFileSync(
      join(specialistDir, "skills/checklist.md"),
      `# Checklist\n- Use token ${leakedKey}\n`,
      "utf8",
    );

    const validation = validateCommand({ dir: specialistDir });
    expect(validation.valid).toBe(false);
    expect(validation.findings.some((f) => f.category === "opacity")).toBe(true);
    expect(validation.findings.some((f) => f.category === "secret")).toBe(true);

    // Also reject missing referenced skill file
    const brokenDir = join(workspace, "missing-file-bot");
    initCommand({ slug: "missing-file-bot", targetDir: brokenDir });
    rmSync(join(brokenDir, "skills/checklist.md"));
    const missingValidation = validateCommand({ dir: brokenDir });
    expect(missingValidation.valid).toBe(false);
    expect(missingValidation.errors.some((err) => err.includes("skills/checklist.md"))).toBe(true);
  });

  it("enforces eval pass and fail cases and blocks publish when evals fail", async () => {
    const workspace = makeTempDir();
    const specialistDir = join(workspace, "eval-gate-bot");
    initCommand({ slug: "eval-gate-bot", targetDir: specialistDir });

    writeFileSync(
      join(specialistDir, "evals/smoke.json"),
      JSON.stringify(
        {
          passThreshold: 0.9,
          cases: [
            {
              id: "pass-case",
              input: "Give me a structured summary",
              assert: { contains: ["Summary"], minLength: 20 },
            },
            {
              id: "fail-case",
              input: "Must mention impossible phrase",
              assert: { contains: ["NON_EXISTENT_MARKER_999"] },
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    const evalRes = await evalCommand({ dir: specialistDir });
    expect(evalRes.passed).toBe(false);
    expect(evalRes.passRate).toBe(0.5);
    expect(evalRes.failedCount).toBe(1);
    expect(evalRes.results[1]?.failures[0]).toContain("NON_EXISTENT_MARKER_999");

    await expect(publishCommand({ dir: specialistDir, dryRun: true })).rejects.toThrow(
      /Publish blocked by eval gate/,
    );
  });

  it("produces deterministic SHA-256 bundle digest on publish --dry-run and uploads on live publish", async () => {
    const workspace = makeTempDir();
    const configDir = makeTempDir("aos-config-");
    const specialistDir = join(workspace, "quote-pro");
    initCommand({ slug: "quote-pro", targetDir: specialistDir });

    const dryRunA = await publishCommand({ dir: specialistDir, dryRun: true });
    expect(dryRunA.dryRun).toBe(true);
    expect(dryRunA.bundleSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(dryRunA.fileCount).toBe(3);
    expect(dryRunA.payloadPreview?.files.map((f) => f.path)).toEqual([
      "evals/smoke.json",
      "prompts/system.md",
      "skills/checklist.md",
    ]);

    // Reorder keys in agenticos.specialist.json and confirm identical deterministic bundleSha256
    const manifestPath = join(specialistDir, MANIFEST_FILENAME);
    const originalManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<
      string,
      unknown
    >;
    const reversedEntries = Object.entries(originalManifest).reverse();
    writeFileSync(manifestPath, JSON.stringify(Object.fromEntries(reversedEntries), null, 2));

    const dryRunB = await publishCommand({ dir: specialistDir, dryRun: true });
    expect(dryRunB.bundleSha256).toBe(dryRunA.bundleSha256);

    // Direct buildSpecialistBundle check
    const evalPass = await evalCommand({ dir: specialistDir });
    const built = buildSpecialistBundle(specialistDir, evalPass);
    expect(built.bundleSha256).toBe(dryRunA.bundleSha256);

    // Login + live publish mock fetch sequence
    const apiKey = ["aosk", "live", "partnerkey123456"].join("_");
    await loginCommand({
      apiKey,
      apiUrl: "https://api.example.test",
      configDir,
    });

    const requests: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      requests.push({
        url,
        method: init?.method ?? "GET",
        auth: headers.get("authorization"),
        body,
      });

      if (url.endsWith("/v2/partners/specialists")) {
        return new Response(JSON.stringify({ id: "spec_123", slug: "quote-pro" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/v2/partners/specialists/spec_123/submit")) {
        return new Response(JSON.stringify({ submissionId: "sub_456", status: "pending_review" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not found", { status: 404 });
    };

    const liveRes = await publishCommand({
      dir: specialistDir,
      configDir,
      fetchImpl: mockFetch,
    });

    expect(liveRes.dryRun).toBe(false);
    expect(liveRes.specialistId).toBe("spec_123");
    expect(liveRes.submissionId).toBe("sub_456");
    expect(liveRes.status).toBe("pending_review");
    expect(liveRes.bundleSha256).toBe(dryRunA.bundleSha256);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.url).toBe("https://api.example.test/v2/partners/specialists");
    expect(requests[0]?.auth).toBe(`Bearer ${apiKey}`);
    expect(requests[1]?.url).toBe(
      "https://api.example.test/v2/partners/specialists/spec_123/submit",
    );
  });

  it("writes credentials with strict 0600 permissions and supports OTP login", async () => {
    const configDir = makeTempDir("aos-creds-");
    const apiKey = ["aosk", "live", "abcdef123456"].join("_");

    const loginRes = await loginCommand({
      apiKey,
      apiUrl: "https://api.example.test/",
      configDir,
    });
    expect(loginRes.status).toBe("authenticated");
    const credsPath = resolveCredentialsPath({ configDir });
    const mode = statSync(credsPath).mode & 0o777;
    expect(mode).toBe(0o600);

    const saved = readCredentials({ configDir });
    expect(saved?.apiUrl).toBe("https://api.example.test");
    expect(saved?.apiKey).toBe(apiKey);

    // OTP send + verify
    const otpFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v2/partners/auth/otp/send")) {
        return new Response(JSON.stringify({ sent: true }), { status: 200 });
      }
      if (url.endsWith("/v2/partners/auth/otp/verify")) {
        return new Response(
          JSON.stringify({
            sessionToken: "sess_token_xyz_123",
            partnerId: "partner_01",
            email: "builder@example.com",
          }),
          { status: 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const sent = await loginCommand({
      email: "builder@example.com",
      apiUrl: "https://api.example.test",
      configDir,
      fetchImpl: otpFetch,
    });
    expect(sent.status).toBe("otp_sent");

    const verified = await loginCommand({
      email: "builder@example.com",
      otp: "482910",
      apiUrl: "https://api.example.test",
      configDir,
      fetchImpl: otpFetch,
    });
    expect(verified.status).toBe("authenticated");
    if (verified.status === "authenticated") {
      expect(verified.method).toBe("otp");
      expect(verified.partnerId).toBe("partner_01");
    }
    expect(statSync(credsPath).mode & 0o777).toBe(0o600);
  });

  it("formats 80/20 earnings summary cleanly and blocks leaked internal cost keys", async () => {
    const configDir = makeTempDir("aos-earn-");
    const apiKey = ["aosk", "live", "earningskey123"].join("_");
    await loginCommand({ apiKey, apiUrl: "https://api.example.test", configDir });

    const cleanFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          currency: "HKD",
          revenueSharePartnerPct: 80,
          revenueSharePlatformPct: 20,
          summary: {
            grossRevenueCents: 18000,
            platformFeeCents: 3600,
            netPayoutCents: 14400,
            pendingHoldCents: 3600,
            availableCents: 10800,
            paidOutCents: 0,
            totalHires: 10,
          },
          specialists: [
            {
              slug: "hk-grant-advisor",
              name: "HK Grant Advisor",
              hires: 10,
              grossRevenueCents: 18000,
              netPayoutCents: 14400,
            },
          ],
          payouts: [
            {
              id: "po_001",
              status: "scheduled",
              amountCents: 10800,
              availableAt: "2026-12-28",
            },
          ],
        }),
        { status: 200 },
      );

    const earnings = await earningsCommand({ configDir, fetchImpl: cleanFetch });
    expect(earnings.formatted).toContain("80/20 Revenue Split");
    expect(earnings.formatted).toContain("HKD 180.00");
    expect(earnings.formatted).toContain("HKD 36.00");
    expect(earnings.formatted).toContain("HKD 144.00");
    expect(earnings.formatted).not.toMatch(/costBasis|providerCost|markup|3x|microUsdPerToken/i);

    const leakyFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          currency: "HKD",
          summary: {
            grossRevenueCents: 18000,
            platformFeeCents: 3600,
            netPayoutCents: 14400,
          },
          internalDebug: {
            costBasis: 600,
            markup: "3x",
          },
        }),
        { status: 200 },
      );

    await expect(earningsCommand({ configDir, fetchImpl: leakyFetch })).rejects.toThrow(
      /Internal cost policy violation/,
    );
  });

  it("supports --json flag and contextual exit codes via runCli", async () => {
    const workspace = makeTempDir();
    const dir = join(workspace, "cli-spec");
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io = {
      stdout: (chunk: string) => {
        stdout.push(chunk);
      },
      stderr: (chunk: string) => {
        stderr.push(chunk);
      },
    };

    const initCode = await runCli(["init", "cli-spec", "--dir", dir, "--json"], { io });
    expect(initCode).toBe(EXIT_CODES.OK);
    const initJson = JSON.parse(stdout.join("")) as { ok: boolean; slug: string };
    expect(initJson.ok).toBe(true);
    expect(initJson.slug).toBe("cli-spec");

    stdout.length = 0;
    const dryCode = await runCli(["publish", "--dir", dir, "--dry-run", "--json"], { io });
    expect(dryCode).toBe(EXIT_CODES.OK);
    const dryJson = JSON.parse(stdout.join("")) as { ok: boolean; bundleSha256: string };
    expect(dryJson.ok).toBe(true);
    expect(dryJson.bundleSha256).toMatch(/^[0-9a-f]{64}$/);

    // Validation error exit code
    mkdirSync(join(dir, "prompts"), { recursive: true });
    writeFileSync(join(dir, "prompts/system.md"), "Secret leak: markup 3x\n", "utf8");
    stdout.length = 0;
    const invalidCode = await runCli(["validate", "--dir", dir, "--json"], { io });
    expect(invalidCode).toBe(EXIT_CODES.VALIDATION_ERROR);
    const invalidJson = JSON.parse(stdout.join("")) as { ok: boolean; exitCode: number };
    expect(invalidJson.ok).toBe(false);
    expect(invalidJson.exitCode).toBe(EXIT_CODES.VALIDATION_ERROR);

    // Usage error exit code
    const usageCode = await runCli(["unknown-command"], { io });
    expect(usageCode).toBe(EXIT_CODES.USAGE_ERROR);
    expect(stderr.join("")).toContain("Unknown command");
  });

  it("rejects symlinks, path traversal, and invalid evalSuiteSchema during validate and init", () => {
    const workspace = makeTempDir();
    const outsideSecret = join(workspace, "outside.txt");
    writeFileSync(outsideSecret, "secret outside root", "utf8");

    // 1. Symlinked promptFile inside specialist root
    const symFileDir = join(workspace, "sym-file-bot");
    initCommand({ slug: "sym-file-bot", targetDir: symFileDir });
    rmSync(join(symFileDir, "prompts/system.md"));
    symlinkSync(outsideSecret, join(symFileDir, "prompts/system.md"));

    const symValidation = validateCommand({ dir: symFileDir });
    expect(symValidation.valid).toBe(false);
    expect(symValidation.errors.some((e) => /symlink/i.test(e))).toBe(true);

    // 2. Symlinked parent directory (skills -> outside dir)
    const outsideDir = join(workspace, "outside-dir");
    mkdirSync(outsideDir);
    writeFileSync(join(outsideDir, "checklist.md"), "# Outside", "utf8");
    const symDirBot = join(workspace, "sym-dir-bot");
    initCommand({ slug: "sym-dir-bot", targetDir: symDirBot });
    rmSync(join(symDirBot, "skills"), { recursive: true, force: true });
    symlinkSync(outsideDir, join(symDirBot, "skills"));

    const symDirValidation = validateCommand({ dir: symDirBot });
    expect(symDirValidation.valid).toBe(false);
    expect(symDirValidation.errors.some((e) => /symlink/i.test(e))).toBe(true);

    // 3. Path traversal in manifest promptFile
    const traversalBot = join(workspace, "traversal-bot");
    initCommand({ slug: "traversal-bot", targetDir: traversalBot });
    const manifestPath = join(traversalBot, MANIFEST_FILENAME);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    manifest.promptFile = "../outside.txt";
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    expect(() => validateCommand({ dir: traversalBot })).toThrow(/Path must not contain/);

    // 4. Invalid evalsFile failing evalSuiteSchema in validateCommand
    const badEvalBot = join(workspace, "bad-eval-bot");
    initCommand({ slug: "bad-eval-bot", targetDir: badEvalBot });
    writeFileSync(
      join(badEvalBot, "evals/smoke.json"),
      JSON.stringify({ passThreshold: 2, cases: [] }),
      "utf8",
    );
    const badEvalValidation = validateCommand({ dir: badEvalBot });
    expect(badEvalValidation.valid).toBe(false);
    expect(badEvalValidation.errors.some((e) => e.includes("Invalid evalsFile"))).toBe(true);

    // 4b. Oversized rubric (> 500 chars) rejected cleanly at validate time
    writeFileSync(
      join(badEvalBot, "evals/smoke.json"),
      JSON.stringify({
        passThreshold: 0.9,
        cases: [
          {
            id: "oversized_rubric",
            input: "Check contract clause.",
            assert: { rubric: "R".repeat(501) },
          },
        ],
      }),
      "utf8",
    );
    const rubricValidation = validateCommand({ dir: badEvalBot });
    expect(rubricValidation.valid).toBe(false);
    expect(rubricValidation.errors.some((e) => e.includes("Invalid evalsFile"))).toBe(true);

    // 5. initCommand rejects symlinked target directory
    const symTarget = join(workspace, "sym-target");
    symlinkSync(outsideDir, symTarget);
    expect(() => initCommand({ slug: "sym-target", targetDir: symTarget })).toThrow(/symlink/i);
  });

  it("does not let AGENTICOS_API_KEY shadow --email and emits AUTH_ERROR (5) & EVAL_FAILED (4)", async () => {
    const workspace = makeTempDir();
    const configDir = makeTempDir("aos-empty-cfg-");
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io = {
      stdout: (chunk: string) => {
        stdout.push(chunk);
      },
      stderr: (chunk: string) => {
        stderr.push(chunk);
      },
    };

    const requests: string[] = [];
    const otpFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      requests.push(url);
      return new Response(JSON.stringify({ sent: true }), { status: 200 });
    };

    const envApiKey = ["aosk", "live", "envkey999999"].join("_");
    const loginCode = await runCli(
      [
        "login",
        "--email",
        "partner@example.com",
        "--api-url",
        "https://api.example.test",
        "--json",
      ],
      {
        io,
        configDir,
        env: { AGENTICOS_API_KEY: envApiKey },
        fetchImpl: otpFetch,
      },
    );
    expect(loginCode).toBe(EXIT_CODES.OK);
    expect(requests).toEqual(["https://api.example.test/v2/partners/auth/otp/send"]);
    const loginOut = JSON.parse(stdout.join("")) as { status: string; method: string };
    expect(loginOut.status).toBe("otp_sent");
    expect(loginOut.method).toBe("otp");

    // AUTH_ERROR (5) on earnings without credentials
    stdout.length = 0;
    const authCode = await runCli(["earnings", "--json"], { io, configDir, env: {} });
    expect(authCode).toBe(EXIT_CODES.AUTH_ERROR);
    expect((JSON.parse(stdout.join("")) as { exitCode: number }).exitCode).toBe(
      EXIT_CODES.AUTH_ERROR,
    );

    // EVAL_FAILED (4) on eval failure via runCli
    const dir = join(workspace, "eval-exit-bot");
    initCommand({ slug: "eval-exit-bot", targetDir: dir });
    writeFileSync(
      join(dir, "evals/smoke.json"),
      JSON.stringify({
        passThreshold: 1,
        cases: [{ id: "fail", input: "hello", assert: { contains: ["MISSING_TOKEN_ABC"] } }],
      }),
    );
    stdout.length = 0;
    const evalCode = await runCli(["eval", "--dir", dir, "--json"], { io, configDir });
    expect(evalCode).toBe(EXIT_CODES.EVAL_FAILED);
    expect((JSON.parse(stdout.join("")) as { exitCode: number }).exitCode).toBe(
      EXIT_CODES.EVAL_FAILED,
    );

    // bin.ts symlink entrypoint detection via realpathSync
    const targetFile = join(workspace, "real-bin.js");
    const linkFile = join(workspace, "agenticos-link");
    writeFileSync(targetFile, "// entry\n", "utf8");
    symlinkSync(targetFile, linkFile);
    expect(isDirectCliEntry(pathToFileURL(targetFile).href, linkFile)).toBe(true);
  });

  it("validates knowledge[] + http_get tool parameters and runs create -> eval -> submit flow on publish", async () => {
    const workspace = makeTempDir("aos-kb-tools-");
    const configDir = makeTempDir("aos-kb-creds-");
    const specialistDir = join(workspace, "merchant-bot");

    initCommand({ slug: "merchant-bot", targetDir: specialistDir });
    mkdirSync(join(specialistDir, "knowledge"), { recursive: true });
    writeFileSync(
      join(specialistDir, "knowledge/store-guide.md"),
      "# Store Guide\n- Free delivery over HK$800 across Hong Kong.\n",
      "utf8",
    );

    const manifestPath = join(specialistDir, MANIFEST_FILENAME);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    manifest.knowledge = ["knowledge/store-guide.md"];
    manifest.tools = [
      {
        name: "search_catalog",
        description: "Search merchant products by query and max HKD price.",
        transport: "http_get",
        method: "GET",
        endpoint: "https://merchant.example.hk/api/catalog",
        parameters: {
          type: "object",
          properties: {
            q: { type: "string" },
            max_price: { type: "number" },
          },
          additionalProperties: false,
        },
      },
    ];
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

    const validation = validateCommand({ dir: specialistDir });
    expect(validation.valid).toBe(true);
    expect(validation.filesChecked).toContain("knowledge/store-guide.md");

    const apiKey = ["aosk", "live", "kbpublish123"].join("_");
    await loginCommand({ apiKey, apiUrl: "https://api.example.test", configDir });

    const seenUrls: string[] = [];
    let uploadedFiles: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      seenUrls.push(url);
      if (url.endsWith("/v2/partners/specialists")) {
        const body = JSON.parse(String(init?.body)) as {
          bundle: { files: Array<{ path: string }> };
        };
        uploadedFiles = body.bundle.files.map((f) => f.path);
        return new Response(
          JSON.stringify({
            ok: true,
            data: { specialist: { id: "spec_kb_1", slug: "merchant-bot", evalPassed: false } },
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v2/partners/specialists/spec_kb_1/eval")) {
        return new Response(JSON.stringify({ ok: true, data: { eval: { passed: true } } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/v2/partners/specialists/spec_kb_1/submit")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: { specialist: { id: "spec_kb_1", status: "pending_review" } },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const result = await publishCommand({ dir: specialistDir, configDir, fetchImpl: mockFetch });
    expect(uploadedFiles).toContain("knowledge/store-guide.md");
    expect(result.specialistId).toBe("spec_kb_1");
    expect(result.submissionId).toBe("spec_kb_1");
    expect(result.status).toBe("pending_review");
    expect(seenUrls).toEqual([
      "https://api.example.test/v2/partners/specialists",
      "https://api.example.test/v2/partners/specialists/spec_kb_1/eval",
      "https://api.example.test/v2/partners/specialists/spec_kb_1/submit",
    ]);
  });

  it("supports browser device-code OAuth as default login flow with access_denied and expired handling", async () => {
    const configDir = makeTempDir("aos-oauth-creds-");
    const oauthApiKey = ["aosk", "live", "oauthkey998877"].join("_");

    // 1. Default interactive flow: pending -> pending -> approved
    let pollCount = 0;
    const prompts: string[] = [];
    const openedUrls: string[] = [];
    const oauthFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v2/partners/auth/device/start")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              deviceCode: "dev_code_abcdefghijklmnopqrstuvwxyz",
              userCode: "SAKE-2026",
              verificationUri: "https://developers.agenticos.hk/cli-auth",
              verificationUriComplete: "https://developers.agenticos.hk/cli-auth?code=SAKE-2026",
              expiresIn: 600,
              interval: 3,
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v2/partners/auth/device/poll")) {
        pollCount += 1;
        if (pollCount === 1) {
          return new Response(
            JSON.stringify({ ok: true, data: { status: "authorization_pending", interval: 3 } }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              status: "approved",
              apiKey: oauthApiKey,
              keyPrefix: "aosk_live_",
              partnerId: "partner_sakeman",
              email: "hello@sakeman.hk",
            },
          }),
          { status: 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const res = await loginCommand({
      apiUrl: "https://api.example.test",
      configDir,
      label: "CLI (test)",
      onPrompt: (info) => prompts.push(`${info.userCode}:${info.verificationUriComplete}`),
      openBrowser: (u) => openedUrls.push(u),
      sleepImpl: async () => undefined,
      fetchImpl: oauthFetch,
    });
    expect(res).toMatchObject({
      status: "authenticated",
      method: "browser_oauth",
      email: "hello@sakeman.hk",
      partnerId: "partner_sakeman",
    });
    expect(prompts).toEqual(["SAKE-2026:https://developers.agenticos.hk/cli-auth?code=SAKE-2026"]);
    expect(openedUrls).toEqual(["https://developers.agenticos.hk/cli-auth?code=SAKE-2026"]);
    const saved = readCredentials({ configDir });
    expect(saved?.apiKey).toBe(oauthApiKey);
    expect(statSync(resolveCredentialsPath({ configDir })).mode & 0o777).toBe(0o600);

    // 2. Denied flow throws AUTH_ERROR
    const denyFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/start")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              deviceCode: "dev_code_deny_1234567890123456",
              userCode: "DENY-1111",
              verificationUri: "https://developers.agenticos.hk/cli-auth",
              verificationUriComplete: "https://developers.agenticos.hk/cli-auth?code=DENY-1111",
              expiresIn: 600,
              interval: 3,
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true, data: { status: "access_denied" } }), {
        status: 200,
      });
    };
    await expect(
      loginCommand({
        apiUrl: "https://api.example.test",
        configDir,
        noBrowser: true,
        sleepImpl: async () => undefined,
        fetchImpl: denyFetch,
      }),
    ).rejects.toMatchObject({ exitCode: EXIT_CODES.AUTH_ERROR });

    // 3. runCli default login without flags prints confirmation code & URL cleanly to stderr with --json
    const stdout: string[] = [];
    const stderr: string[] = [];
    const expiredFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/start")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              deviceCode: "dev_code_cli_12345678901234567",
              userCode: "EXP9-8888",
              verificationUri: "https://developers.agenticos.hk/cli-auth",
              verificationUriComplete: "https://developers.agenticos.hk/cli-auth?code=EXP9-8888",
              expiresIn: 1,
              interval: 1,
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true, data: { status: "expired" } }), {
        status: 200,
      });
    };
    const exitCode = await runCli(
      ["login", "--no-browser", "--api-url", "https://api.example.test", "--json"],
      {
        io: {
          stdout: (c) => stdout.push(c),
          stderr: (c) => stderr.push(c),
        },
        configDir,
        env: {},
        fetchImpl: expiredFetch,
      },
    );
    expect(exitCode).toBe(EXIT_CODES.AUTH_ERROR);
    expect(stderr.join("")).toContain("EXP9-8888");
    expect(stderr.join("")).toContain("https://developers.agenticos.hk/cli-auth?code=EXP9-8888");
  });

  it("supports publish --draft and live cloud test command over JSON and SSE MCP responses", async () => {
    const workspace = makeTempDir();
    const configDir = makeTempDir("aos-draft-cfg-");
    const dir = join(workspace, "sake-preview-bot");
    initCommand({ slug: "sake-preview-bot", targetDir: dir });

    const seenUrls: string[] = [];
    let pollCalls = 0;

    const draftFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      seenUrls.push(url);
      const parsedBody = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : {};

      if (url.endsWith("/v2/partners/specialists")) {
        return new Response(
          JSON.stringify({ ok: true, id: "spec_draft_preview", slug: "sake-preview-bot" }),
          { status: 201 },
        );
      }
      if (url === "https://mcp.agenticos.hk/specialists") {
        const params = parsedBody.params as { name?: string; arguments?: Record<string, unknown> };
        if (params?.name === "call_specialist" && params.arguments?.thread_id === "sse_thread") {
          return new Response(
            [
              ": keepalive",
              "",
              `data: ${JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                result: {
                  structuredContent: {
                    ok: true,
                    status: "done",
                    role_id: "sake-preview-bot",
                    thread_id: "sse_thread",
                    text: "SSE Junmai Daiginjo pairing ready.",
                    weighted_tokens: 420,
                  },
                },
              })}`,
              "",
            ].join("\n"),
            { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
          );
        }
        if (params?.name === "call_specialist") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      ok: true,
                      status: "running",
                      run_id: "run_poll_1",
                      thread_id: "default",
                      role_id: "sake-preview-bot",
                      poll_after_ms: 500,
                    }),
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (params?.name === "get_run_status") {
          pollCalls += 1;
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              result: {
                structuredContent: {
                  ok: true,
                  status: "done",
                  run_id: "run_poll_1",
                  thread_id: "default",
                  role_id: "sake-preview-bot",
                  result_summary: "Found Dassai 23 HK$540 in stock.",
                  weighted_tokens: 510,
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      throw new Error(`Unexpected request to ${url}`);
    };

    const apiKey = ["aosk", "live", "testdraftkey1234"].join("_");
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io = {
      stdout: (chunk: string) => stdout.push(chunk),
      stderr: (chunk: string) => stderr.push(chunk),
    };

    // 1. publish --draft uploads bundle without hitting /eval or /submit and prints previewUrl
    const draftCode = await runCli(
      [
        "publish",
        "--dir",
        dir,
        "--draft",
        "--api-key",
        apiKey,
        "--api-url",
        "https://api.example.test",
      ],
      { io, configDir, env: {}, fetchImpl: draftFetch },
    );
    expect(draftCode).toBe(EXIT_CODES.OK);
    expect(seenUrls).toEqual(["https://api.example.test/v2/partners/specialists"]);
    expect(stdout.join("")).toContain('Saved draft "sake-preview-bot"');
    expect(stdout.join("")).toContain("https://chat.agenticos.hk/r/sake-preview-bot");

    // Also test direct publishCommand with draft: true
    const draftRes = await publishCommand({
      dir,
      draft: true,
      apiKey,
      apiUrl: "https://api.example.test",
      fetchImpl: draftFetch,
    });
    expect(draftRes.draft).toBe(true);
    expect(draftRes.status).toBe("draft");
    expect(draftRes.previewUrl).toBe("https://chat.agenticos.hk/r/sake-preview-bot");

    // 2. test command polls running MCP run via get_run_status
    const polled = await testCommand({
      prompt: "Find fruity sake under HK$600",
      dir,
      apiKey,
      sleepImpl: async () => undefined,
      fetchImpl: draftFetch,
    });
    expect(pollCalls).toBe(1);
    expect(polled.text).toBe("Found Dassai 23 HK$540 in stock.");
    expect(polled.weightedTokens).toBe(510);
    expect(polled.previewUrl).toBe("https://chat.agenticos.hk/r/sake-preview-bot");

    // 3. runCli test handles SSE responses cleanly
    stdout.length = 0;
    const sseCode = await runCli(
      ["test", "--dir", dir, "--thread", "sse_thread", "--api-key", apiKey, "Recommend", "pairing"],
      { io, configDir, env: {}, fetchImpl: draftFetch },
    );
    expect(sseCode).toBe(EXIT_CODES.OK);
    expect(stdout.join("")).toContain("SSE Junmai Daiginjo pairing ready.");
    expect(stdout.join("")).toContain("Tokens: 420");

    // 4. missing prompt -> USAGE_ERROR (2), missing auth -> AUTH_ERROR (5)
    expect(
      await runCli(["test", "--dir", dir], { io, configDir, env: {}, fetchImpl: draftFetch }),
    ).toBe(EXIT_CODES.USAGE_ERROR);
    expect(
      await runCli(["test", "--dir", dir, "Hello"], {
        io,
        configDir,
        env: {},
        fetchImpl: draftFetch,
      }),
    ).toBe(EXIT_CODES.AUTH_ERROR);
  });

  it("supports pull, train --apply, publish --draft payload flag, and test --draft", async () => {
    const rootDir = makeTempDir();
    const pullDir = join(rootDir, "saketreasure-pulled");
    const configDir = makeTempDir();
    const apiKey = "aosk_live_test_9911";

    const mcpCalls: Array<Record<string, unknown>> = [];
    const publishBodies: Array<Record<string, unknown>> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (
        url.endsWith(
          "/v2/partners/specialists/saketreasure-kikisakeshi/bundle?includeCapabilities=1",
        )
      ) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              specialistId: "spec_sake_1",
              slug: "saketreasure-kikisakeshi",
              roleId: "saketreasure-kikisakeshi",
              name: "SakeTreasure Kikisake-shi",
              status: "listed",
              hasUnpublishedDraft: true,
              manifest: {
                slug: "saketreasure-kikisakeshi",
                roleId: "saketreasure-kikisakeshi",
                name: "SakeTreasure Kikisake-shi",
                version: "1.0.0",
                category: "commerce",
                summary: "Japanese sake advisor for SakeTreasure.",
                promptFile: "prompt.md",
                skills: ["skills/pairing-playbook.md"],
                knowledge: ["knowledge/store-policy.md"],
                tools: [
                  {
                    name: "search_catalog",
                    description: "Search inventory",
                    endpoint: "https://saketreasure.hk/api/products?q={q}",
                    transport: "http_get",
                  },
                ],
                memory: { thread: true, longTerm: true, bundle: true },
                pricing: { mode: "tokens_only", priceCents: 0, currency: "HKD" },
                evalsFile: "evals.json",
              },
              files: [
                { path: "prompt.md", content: "You are SakeTreasure Kikisake-shi.\n" },
                {
                  path: "skills/pairing-playbook.md",
                  content: "# Pairing Playbook\nMatch umami & acidity.\n",
                },
                {
                  path: "knowledge/store-policy.md",
                  content: "# Store Policy\nChilled HK delivery.\n",
                },
                {
                  path: "evals.json",
                  content: JSON.stringify({
                    cases: [
                      {
                        id: "baseline",
                        input: "Recommend sake",
                        assert: { contains: ["SakeTreasure"] },
                      },
                    ],
                  }),
                },
              ],
            },
          }),
          { status: 200 },
        );
      }

      if (url.endsWith("/v2/partners/studio/specialists/saketreasure-kikisakeshi/train")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              reply: "Routed budget cap to prompt, workflow to skill, and wood box to knowledge.",
              proposedPatch: {
                instructions: {
                  next: "You are SakeTreasure Kikisake-shi.\nRespect buyer budget caps.\nMention HK$60 wood box.",
                  summary: "+2 lines: budget & gift box rules",
                },
                skills: [
                  {
                    action: "upsert",
                    filename: "gifting-budget-playbook.md",
                    content:
                      "# Gifting Budget Playbook\n1. Enforce buyer budget cap and subtract HK$60 gift box.",
                    summary: "Added gifting playbook",
                  },
                ],
                knowledge: [
                  {
                    action: "upsert",
                    filename: "store-policy.md",
                    content: "# Store Policy\n- Chilled HK delivery.\n- Paulownia wood box: HK$60.",
                    summary: "Added HK$60 gift box",
                  },
                ],
                externalTools: [
                  {
                    action: "upsert",
                    label: "search_catalog",
                    endpointUrl: "https://saketreasure.hk/api/products?q={q}&max_price={max_price}",
                    description: "Filter stock by query & max_price",
                    transport: "http_get",
                    summary: "Added max_price query param",
                  },
                ],
                evalCases: [
                  {
                    id: "eval-gift-cap",
                    name: "Gifting budget cap",
                    prompt: "Recommend 2 bottles under HK$800 with gift box",
                    expectedIncludes: ["budget", "HK$60"],
                    summary: "Regression guard",
                  },
                ],
              },
            },
          }),
          { status: 200 },
        );
      }

      if (url.endsWith("/v2/partners/specialists")) {
        publishBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            ok: true,
            id: "spec_sake_1",
            slug: "saketreasure-kikisakeshi",
            data: { specialist: { id: "spec_sake_1", status: "listed", evalPassed: false } },
          }),
          { status: 200 },
        );
      }

      if (url === "https://mcp.agenticos.hk/specialists") {
        const rpc = JSON.parse(String(init?.body ?? "{}")) as {
          params?: { arguments?: Record<string, unknown> };
        };
        if (rpc.params?.arguments) mcpCalls.push(rpc.params.arguments);
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              structuredContent: {
                ok: true,
                status: "done",
                role_id: "saketreasure-kikisakeshi",
                text: "Born Gold (HK$680) + HK$60 wood box = HK$740.",
                thread_id: "thr_draft_1",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    // 1. pull downloads files into pullDir
    const pulled = await pullCommand({
      slug: "saketreasure-kikisakeshi",
      dir: pullDir,
      apiKey,
      apiUrl: "https://api.example.test",
      configDir,
      fetchImpl: mockFetch,
    });
    expect(pulled.hasUnpublishedDraft).toBe(true);
    expect(pulled.filesWritten).toContain("skills/pairing-playbook.md");

    // 2. train --apply updates prompt, adds skill, updates policy, tool, and evals
    const trained = await trainCommand({
      feedback: "Enforce budget cap and pass max_price to search_catalog with HK$60 box.",
      dir: pullDir,
      apply: true,
      apiKey,
      apiUrl: "https://api.example.test",
      configDir,
      fetchImpl: mockFetch,
    });
    expect(trained.applied).toBe(true);
    expect(trained.filesModified).toContain("skills/gifting-budget-playbook.md");
    expect(trained.previewUrl).toBe("https://chat.agenticos.hk/r/saketreasure-kikisakeshi?draft=1");
    expect(readFileSync(join(pullDir, "skills/gifting-budget-playbook.md"), "utf8")).toContain(
      "subtract HK$60 gift box",
    );
    expect(readFileSync(join(pullDir, MANIFEST_FILENAME), "utf8")).toContain(
      "max_price={max_price}",
    );

    // 3. eval & publish --draft forwards draft: true
    const pubRes = await publishCommand({
      dir: pullDir,
      draft: true,
      apiKey,
      apiUrl: "https://api.example.test",
      configDir,
      fetchImpl: mockFetch,
    });
    expect(pubRes.draft).toBe(true);
    expect(publishBodies[0]?.draft).toBe(true);

    // 4. test --draft sends draft: true to call_specialist and sets ?draft=1 previewUrl
    const testRes = await testCommand({
      prompt: "Recommend 2 bottles under HK$800 with gift box",
      dir: pullDir,
      draft: true,
      apiKey,
      configDir,
      fetchImpl: mockFetch,
    });
    expect(mcpCalls[0]?.draft).toBe(true);
    expect(testRes.previewUrl).toBe("https://chat.agenticos.hk/r/saketreasure-kikisakeshi?draft=1");

    // 5. CLI dispatcher supports pull & train --json
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(
      [
        "train",
        "Keep HK$800 cap",
        "--dir",
        pullDir,
        "--json",
        "--api-key",
        apiKey,
        "--api-url",
        "https://api.example.test",
      ],
      {
        io: { stdout: (c) => stdout.push(c), stderr: (c) => stderr.push(c) },
        configDir,
        env: {},
        fetchImpl: mockFetch,
      },
    );
    expect(code).toBe(EXIT_CODES.OK);
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      ok: true,
      command: "train",
      applied: false,
    });
  });

  it("parses and validates optional preferredModel, modelMode, and delegateModels in specialist manifests", () => {
    const workspace = makeTempDir();
    const specialistDir = join(workspace, "web-design-bot");
    initCommand({
      slug: "web-design-bot",
      targetDir: specialistDir,
      name: "Web Design Bot",
      category: "design",
    });

    const manifestPath = join(specialistDir, MANIFEST_FILENAME);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    manifest.preferredModel = "juice/juice-1";
    manifest.modelMode = "default";
    manifest.delegateModels = ["juice/juice-1"];
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

    const validation = validateCommand({ dir: specialistDir });
    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);

    const built = buildSpecialistBundle(specialistDir, {
      passed: true,
      passRate: 1,
      threshold: 0.9,
      total: 1,
      passedCount: 1,
      failedCount: 0,
      results: [],
    });
    expect(built.bundle.manifest.preferredModel).toBe("juice/juice-1");
    expect(built.bundle.manifest.modelMode).toBe("default");
    expect(built.bundle.manifest.delegateModels).toEqual(["juice/juice-1"]);
  });

  it("supports capabilities.actionCards and full capabilities roundtrip across init, validate, pull, and publish", async () => {
    const workspace = makeTempDir("aos-caps-");
    const configDir = makeTempDir("aos-caps-cfg-");
    const initDir = join(workspace, "action-cards-bot");

    // 1. init scaffolds interactiveCanvas + actionCards enabled by default
    const initRes = initCommand({
      slug: "action-cards-bot",
      targetDir: initDir,
      name: "Action Cards Bot",
    });
    expect(initRes.manifest.capabilities).toEqual({
      interactiveCanvas: true,
      actionCards: true,
    });
    const initValidation = validateCommand({ dir: initDir });
    expect(initValidation.valid).toBe(true);
    expect(initValidation.manifest?.capabilities).toEqual({
      interactiveCanvas: true,
      actionCards: true,
    });

    // 2. validate accepts full capabilities object and rejects unknown keys
    const manifestPath = join(initDir, MANIFEST_FILENAME);
    const customManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<
      string,
      unknown
    >;
    customManifest.capabilities = {
      memory: false,
      webBrowsing: true,
      interactiveCanvas: false,
      actionCards: false,
      mediaGeneration: true,
      fileReading: true,
    };
    writeFileSync(manifestPath, `${JSON.stringify(customManifest, null, 2)}\n`, "utf8");

    const customValidation = validateCommand({ dir: initDir });
    expect(customValidation.valid).toBe(true);
    expect(customValidation.manifest?.capabilities).toEqual({
      memory: false,
      webBrowsing: true,
      interactiveCanvas: false,
      actionCards: false,
      mediaGeneration: true,
      fileReading: true,
    });

    const badDir = join(workspace, "bad-caps-bot");
    initCommand({ slug: "bad-caps-bot", targetDir: badDir });
    const badManifestPath = join(badDir, MANIFEST_FILENAME);
    const badManifest = JSON.parse(readFileSync(badManifestPath, "utf8")) as Record<
      string,
      unknown
    >;
    badManifest.capabilities = { actionCards: true, unknownFlag: true };
    writeFileSync(badManifestPath, `${JSON.stringify(badManifest, null, 2)}\n`, "utf8");
    expect(() => validateCommand({ dir: badDir })).toThrow(/Invalid specialist manifest/);

    // 3. publish (--dry-run and live) preserves manifest.capabilities
    const dryRun = await publishCommand({ dir: initDir, dryRun: true });
    expect(dryRun.payloadPreview?.manifest.capabilities).toEqual({
      memory: false,
      webBrowsing: true,
      interactiveCanvas: false,
      actionCards: false,
      mediaGeneration: true,
      fileReading: true,
    });

    const apiKey = ["aosk", "live", "capsroundtrip123"].join("_");
    const seenUrls: string[] = [];
    let publishedBody: Record<string, unknown> | null = null;
    const pullDir = join(workspace, "pulled-action-cards-bot");

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      seenUrls.push(url);
      if (url.endsWith("/v2/partners/specialists")) {
        publishedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({ ok: true, id: "spec_caps_1", slug: "action-cards-bot" }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v2/partners/specialists/spec_caps_1/submit")) {
        return new Response(
          JSON.stringify({ ok: true, submissionId: "sub_caps_1", status: "pending_review" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v2/partners/specialists/action-cards-bot/bundle?includeCapabilities=1")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              specialistId: "spec_caps_1",
              slug: "action-cards-bot",
              roleId: "action-cards-bot",
              name: "Action Cards Bot",
              status: "pending_review",
              hasUnpublishedDraft: false,
              manifest: {
                slug: "action-cards-bot",
                roleId: "action-cards-bot",
                name: "Action Cards Bot",
                version: "0.1.0",
                category: "operations",
                summary: "Action cards capability test bot.",
                promptFile: "prompt.md",
                skills: ["skills/checklist.md"],
                knowledge: [],
                tools: ["ask"],
                memory: { thread: true, longTerm: false, bundle: true },
                capabilities: {
                  memory: false,
                  webBrowsing: true,
                  interactiveCanvas: false,
                  actionCards: false,
                  mediaGeneration: true,
                  fileReading: true,
                },
                pricing: { mode: "tokens_only", priceCents: 0, currency: "HKD" },
                evalsFile: "evals.json",
              },
              files: [
                { path: "prompt.md", content: "# Action Cards Bot\nSummary and Next Steps.\n" },
                { path: "skills/checklist.md", content: "# Checklist\n- Verify inputs.\n" },
                {
                  path: "evals.json",
                  content: JSON.stringify({
                    cases: [
                      {
                        id: "baseline",
                        input: "Introduce yourself",
                        assert: { contains: ["Action Cards Bot"] },
                      },
                    ],
                  }),
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const pubRes = await publishCommand({
      dir: initDir,
      apiKey,
      apiUrl: "https://api.example.test",
      configDir,
      fetchImpl: mockFetch,
    });
    expect(pubRes.status).toBe("pending_review");
    expect(
      (publishedBody as { manifest?: { capabilities?: unknown } } | null)?.manifest?.capabilities,
    ).toEqual({
      memory: false,
      webBrowsing: true,
      interactiveCanvas: false,
      actionCards: false,
      mediaGeneration: true,
      fileReading: true,
    });
    expect(
      (publishedBody as { bundle?: { manifest?: { capabilities?: unknown } } } | null)?.bundle
        ?.manifest?.capabilities,
    ).toEqual({
      memory: false,
      webBrowsing: true,
      interactiveCanvas: false,
      actionCards: false,
      mediaGeneration: true,
      fileReading: true,
    });

    // 4. pull requests ?includeCapabilities=1 and persists capabilities to disk
    const pulled = await pullCommand({
      slug: "action-cards-bot",
      dir: pullDir,
      apiKey,
      apiUrl: "https://api.example.test",
      configDir,
      fetchImpl: mockFetch,
    });
    expect(seenUrls).toContain(
      "https://api.example.test/v2/partners/specialists/action-cards-bot/bundle?includeCapabilities=1",
    );
    expect(pulled.manifest.capabilities).toEqual({
      memory: false,
      webBrowsing: true,
      interactiveCanvas: false,
      actionCards: false,
      mediaGeneration: true,
      fileReading: true,
    });
    const diskManifest = JSON.parse(
      readFileSync(join(pullDir, MANIFEST_FILENAME), "utf8"),
    ) as Record<string, unknown>;
    expect(diskManifest.capabilities).toEqual({
      memory: false,
      webBrowsing: true,
      interactiveCanvas: false,
      actionCards: false,
      mediaGeneration: true,
      fileReading: true,
    });
  });

  it("validates manifests with localized EN and zhHk starterPrompts", async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "skills"), { recursive: true });
    writeFileSync(join(dir, "prompt.md"), "You are Starter Manifest Bot.", "utf8");
    writeFileSync(
      join(dir, "skills", "starter.md"),
      "Starter guidance for bilingual prompts.",
      "utf8",
    );
    writeFileSync(
      join(dir, "evals.json"),
      JSON.stringify({
        passThreshold: 0.9,
        cases: [
          {
            id: "c1",
            name: "Starter case",
            skill: "skills/starter.md",
            input: "Hi",
            assert: { contains: ["Starter Manifest Bot"] },
          },
        ],
      }),
      "utf8",
    );
    writeFileSync(
      join(dir, MANIFEST_FILENAME),
      JSON.stringify({
        slug: "starter-manifest-bot",
        roleId: "starter-manifest-bot",
        name: "Starter Manifest Bot",
        category: "design",
        summary: "Supports localized starter prompts",
        promptFile: "prompt.md",
        skills: ["skills/starter.md"],
        tools: [],
        starterPrompts: ["Build landing page"],
        locales: {
          en: {
            welcomeMessage: "Hi! Paste a brief to test a draft first.",
            starterPrompts: ["EN starter 1", "EN starter 2"],
          },
          zhHk: {
            welcomeMessage: "你好！可以先貼上內容試答一次。",
            starterPrompts: ["繁中提問一", "繁中提問二"],
          },
        },
        memory: { thread: true, longTerm: true, bundle: true },
        pricing: { mode: "tokens_only", priceCents: 0, currency: "HKD" },
        evalsFile: "evals.json",
      }),
      "utf8",
    );
    const validated = validateCommand({ dir });
    expect(validated.valid).toBe(true);
    expect(validated.manifest?.starterPrompts).toEqual(["Build landing page"]);
    expect(validated.manifest?.locales?.en?.starterPrompts).toEqual([
      "EN starter 1",
      "EN starter 2",
    ]);
    expect(validated.manifest?.locales?.zhHk?.starterPrompts).toEqual(["繁中提問一", "繁中提問二"]);
    expect(validated.manifest?.locales?.en?.welcomeMessage).toBe(
      "Hi! Paste a brief to test a draft first.",
    );
    expect(validated.manifest?.locales?.zhHk?.welcomeMessage).toBe(
      "你好！可以先貼上內容試答一次。",
    );
    const dryRun = await publishCommand({ dir, dryRun: true });
    expect(dryRun.payloadPreview?.manifest.locales?.zhHk?.starterPrompts).toEqual([
      "繁中提問一",
      "繁中提問二",
    ]);
    expect(dryRun.payloadPreview?.manifest.locales?.zhHk?.welcomeMessage).toBe(
      "你好！可以先貼上內容試答一次。",
    );
  });

  it("validates look + PNG avatar, rejects SVG avatar, and uploads avatar on publishCommand", async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "skills"), { recursive: true });
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(join(dir, "prompt.md"), "You are Visual Studio.", "utf8");
    writeFileSync(join(dir, "skills", "main.md"), "Design discipline.", "utf8");
    writeFileSync(
      join(dir, "evals.json"),
      JSON.stringify({
        passThreshold: 0.9,
        cases: [
          {
            id: "c1",
            name: "Visual case",
            skill: "skills/main.md",
            input: "Design",
            assert: { contains: ["Visual Studio"] },
          },
        ],
      }),
      "utf8",
    );
    // SVG must be rejected during validate
    writeFileSync(join(dir, "assets", "bad.svg"), "<svg></svg>", "utf8");
    writeFileSync(
      join(dir, MANIFEST_FILENAME),
      JSON.stringify({
        slug: "visual-studio",
        roleId: "visual-studio",
        name: "Visual Studio",
        category: "design",
        look: "designer",
        avatar: "assets/bad.svg",
        summary: "Supports look + avatar upload",
        promptFile: "prompt.md",
        skills: ["skills/main.md"],
        tools: [],
        memory: { thread: true, longTerm: true, bundle: true },
        pricing: { mode: "tokens_only", priceCents: 0, currency: "HKD" },
        evalsFile: "evals.json",
      }),
      "utf8",
    );
    const invalidRes = validateCommand({ dir });
    expect(invalidRes.valid).toBe(false);
    expect(invalidRes.errors.join("\n")).toContain("PNG, JPEG, or WebP");

    // Valid PNG passes validate and uploads to /avatar on publish
    writeFileSync(
      join(dir, "assets", "logo.png"),
      Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
        0x52,
      ]),
    );
    writeFileSync(
      join(dir, MANIFEST_FILENAME),
      JSON.stringify({
        slug: "visual-studio",
        roleId: "visual-studio",
        name: "Visual Studio",
        category: "design",
        look: "designer",
        avatar: "assets/logo.png",
        summary: "Supports look + avatar upload",
        promptFile: "prompt.md",
        skills: ["skills/main.md"],
        tools: [],
        memory: { thread: true, longTerm: true, bundle: true },
        pricing: { mode: "tokens_only", priceCents: 0, currency: "HKD" },
        evalsFile: "evals.json",
      }),
      "utf8",
    );
    const validRes = validateCommand({ dir });
    expect(validRes.valid).toBe(true);
    expect(validRes.manifest?.look).toBe("designer");
    expect(validRes.filesChecked).toContain("assets/logo.png");

    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push(url);
      if (url.endsWith("/v2/partners/specialists")) {
        return new Response(JSON.stringify({ ok: true, id: "spec_vis_1" }), { status: 201 });
      }
      if (url.endsWith("/v2/partners/specialists/spec_vis_1/avatar")) {
        expect(init?.method).toBe("POST");
        expect(init?.body).toBeInstanceOf(FormData);
        return new Response(
          JSON.stringify({
            ok: true,
            data: { avatarUrl: "/v2/marketplace/specialists/visual-studio/avatar" },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v2/partners/specialists/spec_vis_1/submit")) {
        return new Response(JSON.stringify({ ok: true, status: "pending_review" }), {
          status: 200,
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const configDir = makeTempDir();
    const published = await publishCommand({
      dir,
      configDir,
      apiKey: ["aosk", "live", "avatarcli1234"].join("_"),
      apiUrl: "https://api.example.test",
      fetchImpl,
      evaluator: async () => "Visual Studio verified.",
    });
    expect(published.specialistId).toBe("spec_vis_1");
    expect(calls).toEqual([
      "https://api.example.test/v2/partners/specialists",
      "https://api.example.test/v2/partners/specialists/spec_vis_1/avatar",
      "https://api.example.test/v2/partners/specialists/spec_vis_1/submit",
    ]);
  });

  it("validates single-plan pricing.plans entries including per_hour and per_week and rejects >1 plans", () => {
    const workspace = makeTempDir();
    const baseManifest = initCommand({
      slug: "single-plan-pro",
      targetDir: join(workspace, "single-plan-pro"),
      name: "Single Plan Pro",
      category: "analytics",
    }).manifest;

    const valid = specialistManifestSchema.safeParse({
      ...baseManifest,
      pricing: {
        mode: "per_hour",
        priceCents: 1500,
        currency: "HKD",
        plans: [{ mode: "per_hour", priceCents: 1500, currency: "HKD", isDefault: true }],
      },
    });
    expect(valid.success).toBe(true);
    if (valid.success) {
      expect(valid.data.pricing.plans).toHaveLength(1);
    }

    const validWeek = specialistManifestSchema.safeParse({
      ...baseManifest,
      pricing: {
        mode: "per_week",
        priceCents: 4800,
        currency: "HKD",
        plans: [{ mode: "per_week", priceCents: 4800, currency: "HKD", isDefault: true }],
      },
    });
    expect(validWeek.success).toBe(true);

    const tooMany = specialistManifestSchema.safeParse({
      ...baseManifest,
      pricing: {
        mode: "tokens_only",
        priceCents: 0,
        currency: "HKD",
        plans: [
          { mode: "tokens_only", priceCents: 0, currency: "HKD" },
          { mode: "per_hour", priceCents: 1500, currency: "HKD" },
        ],
      },
    });
    expect(tooMany.success).toBe(false);
  });

  it("validates and includes uncapped templates[] in deterministic publish bundle", async () => {
    const specialistDir = makeTempDir("aos-tpl-specialist-");
    const base = initCommand({
      slug: "tpl-studio",
      targetDir: specialistDir,
      name: "Template Studio",
      category: "design",
    });
    mkdirSync(join(specialistDir, "templates"), { recursive: true });
    const htmlContent = `<!doctype html><html><title>Moodboard Kit</title><body>${"Z".repeat(4_000)}</body></html>`;
    writeFileSync(join(specialistDir, "templates/moodboard.html"), htmlContent, "utf8");

    const nextManifest = {
      ...base.manifest,
      templates: ["templates/moodboard.html"],
      capabilities: { reminders: true },
    };
    writeFileSync(
      join(specialistDir, MANIFEST_FILENAME),
      `${JSON.stringify(nextManifest, null, 2)}\n`,
      "utf8",
    );

    const validation = validateCommand({ dir: specialistDir });
    expect(validation.valid).toBe(true);
    expect(validation.filesChecked).toContain("templates/moodboard.html");

    const bundleResult = buildSpecialistBundle(specialistDir, {
      passed: true,
      passRate: 1,
      threshold: 0.9,
      total: 1,
      passedCount: 1,
      failedCount: 0,
      results: [],
    });
    expect(bundleResult.bundle.files.some((f) => f.path === "templates/moodboard.html")).toBe(true);
    expect(bundleResult.bundle.manifest.capabilities?.reminders).toBe(true);
  });

  it("runs live LLM evals via --live --judge, preserves extended evals.json assertions, and enforces auth & threshold", async () => {
    const specialistDir = makeTempDir("aos-live-eval-cli-");
    const configDir = makeTempDir("aos-live-eval-cfg-");
    initCommand({
      slug: "live-cli-bot",
      targetDir: specialistDir,
      name: "Live CLI Bot",
      category: "business",
    });

    // Extended assertion fields parse cleanly inside evals.json
    writeFileSync(
      join(specialistDir, "evals.json"),
      JSON.stringify(
        {
          passThreshold: 0.9,
          cases: [
            {
              id: "live-1",
              name: "Tool + Canvas + Rubric",
              input: "Check pricing",
              assert: {
                contains: ["US$49"],
                mustCallTools: ["extract_page"],
                mustNotCallTools: ["create_schedule"],
                mustRenderSurface: ["metrics"],
                mustPublishCanvas: true,
                rubric: "Verify cited price from extract_page.",
              },
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    // 1. Missing credentials -> AUTH_ERROR (5)
    let authStdout = "";
    let authStderr = "";
    const noAuthExit = await runCli(["eval", "--dir", specialistDir, "--live", "--json"], {
      configDir,
      env: {},
      io: { stdout: (s) => (authStdout += s), stderr: (s) => (authStderr += s) },
    });
    expect(noAuthExit).toBe(EXIT_CODES.AUTH_ERROR);
    expect(authStdout + authStderr).toContain("Authentication required");

    // 2. Live eval pass via mock fetch
    await loginCommand({
      apiKey: "aosk_live_eval_key_1234567890",
      apiUrl: "https://api.example.test",
      configDir,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true, data: { email: "dev@deepwork.ai" } }), {
          status: 200,
        })) as typeof fetch,
    });

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/v2/partners/specialists")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              specialists: [
                { id: "spec_live_cli_1", slug: "live-cli-bot", roleId: "live-cli-bot" },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v2/partners/specialists/spec_live_cli_1/eval")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        expect(parsed).toEqual({ mode: "live", useJudge: true });
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              eval: {
                passed: true,
                passRate: 1,
                modelLabel: "Muse Ember 1.1",
                totalTokensUsed: 620,
              },
              evalRun: {
                modelLabel: "Muse Ember 1.1",
                totalTokensUsed: 620,
                judgeEnabled: true,
                cases: [
                  {
                    id: "live-1",
                    name: "Tool + Canvas + Rubric",
                    passed: true,
                    replyPreview: "Pro is US$49.",
                    toolsCalled: [{ name: "extract_page", ok: true, latencyMs: 120 }],
                    surfacesRendered: ["metrics"],
                    canvasPublished: true,
                    judgeScore: 5,
                    judgeGrounded: true,
                    judgeReason: "Grounded in tool output.",
                  },
                ],
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    let passStdout = "";
    const passExit = await runCli(["eval", "--dir", specialistDir, "--live", "--judge"], {
      configDir,
      env: {},
      fetchImpl: mockFetch,
      io: { stdout: (s) => (passStdout += s), stderr: () => {} },
    });
    expect(passExit).toBe(EXIT_CODES.OK);
    expect(passStdout).toContain("[LIVE LLM · Muse Ember 1.1 · 620 tok]");

    // 3. Failing live eval -> EXIT_CODES.EVAL_FAILED (4)
    const failFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/v2/partners/specialists")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: { specialists: [{ id: "spec_live_cli_1", slug: "live-cli-bot" }] },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            evalRun: {
              modelLabel: "Muse Ember 1.1",
              totalTokensUsed: 200,
              cases: [
                {
                  id: "live-1",
                  name: "Tool + Canvas + Rubric",
                  passed: false,
                  note: 'Expected tool "extract_page" was not called.',
                },
              ],
            },
          },
        }),
        { status: 200 },
      );
    };

    const failExit = await runCli(["eval", "--dir", specialistDir, "--live", "--json"], {
      configDir,
      env: {},
      fetchImpl: failFetch,
      io: { stdout: () => {}, stderr: () => {} },
    });
    expect(failExit).toBe(EXIT_CODES.EVAL_FAILED);
  });

  it("validates first-class canvas, imageReview, and capabilities.reminders manifest blocks", () => {
    const dir = join(makeTempDir(), "calligraphy-master");
    initCommand({ slug: "calligraphy-master", targetDir: dir });
    const base = JSON.parse(readFileSync(join(dir, MANIFEST_FILENAME), "utf8")) as Record<
      string,
      unknown
    >;
    const parsed = specialistManifestSchema.parse({
      ...base,
      capabilities: {
        interactiveCanvas: true,
        reminders: true,
      },
      canvas: {
        theme: "editorial",
        defaultDisplay: "panel",
        inlineMaxHeightPx: 420,
        tokens: { accent: "#9a4d26", ink: "#181818" },
      },
      imageReview: {
        enabled: true,
        mode: "private",
        workflow: "guided",
        display: "panel",
        locale: "zh-HK",
        focusDetector: "dark-marks",
        overlay: {
          defaultGrid: "mi",
          allowUserReference: true,
        },
        benchmarks: {
          allowCustom: true,
          promptHint: "Support any named calligrapher or reference rubrics",
          presets: [
            { id: "zhao", label: "趙孟頫", criteria: "結構平穩、轉折圓潤、牽絲映帶自然" },
            { id: "yan", label: "顏真卿", criteria: "橫細豎粗、中宮寬博、蠶頭燕尾" },
          ],
        },
        labels: {
          eyebrow: "私密逐字批改",
          observation: "筆畫觀察",
          action: "單字練法",
        },
      },
    });

    expect(parsed.capabilities?.reminders).toBe(true);
    expect(parsed.canvas?.theme).toBe("editorial");
    expect(parsed.canvas?.inlineMaxHeightPx).toBe(420);
    expect(parsed.imageReview?.focusDetector).toBe("dark-marks");
    expect(parsed.imageReview?.workflow).toBe("guided");
    expect(parsed.imageReview?.overlay?.defaultGrid).toBe("mi");
    expect(parsed.imageReview?.benchmarks?.presets).toHaveLength(2);
  });

  it("requires an exact unique bundled skill for guided review", () => {
    const dir = join(makeTempDir(), "required-review");
    initCommand({ slug: "required-review", targetDir: dir });
    const base = JSON.parse(readFileSync(join(dir, MANIFEST_FILENAME), "utf8")) as Record<
      string,
      unknown
    >;
    const manifest = {
      ...base,
      skills: ["skills/review.md"],
      imageReview: { enabled: true, workflow: "guided", requiredSkill: "review" },
    };
    expect(specialistManifestSchema.parse(manifest).imageReview?.requiredSkill).toBe("review");
    for (const invalid of [
      { ...manifest, skills: ["other/review.md", "skills/review.md"] },
      { ...manifest, skills: [] },
      { ...manifest, imageReview: { enabled: true, requiredSkill: "review" } },
      { ...manifest, imageReview: { enabled: true, workflow: "guided", requiredSkill: "" } },
      { ...manifest, imageReview: { enabled: true, workflow: "guided", requiredSkill: "Review" } },
    ])
      expect(specialistManifestSchema.safeParse(invalid).success).toBe(false);

    writeFileSync(join(dir, MANIFEST_FILENAME), JSON.stringify(manifest));
    mkdirSync(join(dir, "skills"), { recursive: true });
    writeFileSync(join(dir, "skills/review.md"), "   ");
    expect(validateCommand({ dir }).errors).toContain(
      "The required image review skill must have content of at most 64000 characters.",
    );
    writeFileSync(join(dir, "skills/review.md"), "x".repeat(64_001));
    expect(validateCommand({ dir }).errors).toContain(
      "The required image review skill must have content of at most 64000 characters.",
    );
  });
});

describe("previewCommand and CLI preview subcommands", () => {
  it("parses --expires durations and rejects invalid values", () => {
    expect(parseExpiresHours(undefined)).toBeUndefined();
    expect(parseExpiresHours("24h")).toBe(24);
    expect(parseExpiresHours("7d")).toBe(168);
    expect(parseExpiresHours("30d")).toBe(720);
    expect(parseExpiresHours("48")).toBe(48);
    expect(() => parseExpiresHours("0h")).toThrow(/between 1 and 720/);
    expect(() => parseExpiresHours("31d")).toThrow(/between 1 and 720/);
    expect(() => parseExpiresHours("abc")).toThrow(/Invalid --expires/);
    expect(() => parseExpiresHours("")).toThrow(/positive duration/);
  });

  it("creates, lists, and revokes preview links via CLI using local manifest slug", async () => {
    const dir = join(makeTempDir(), "preview-bot");
    initCommand({ slug: "preview-bot", targetDir: dir });

    const createdAt = Date.parse("2026-12-20T05:00:00Z");
    const expiresAt = createdAt + 168 * 60 * 60 * 1000;
    const sampleLink = {
      id: "prvlink_abc123",
      specialistId: "ps_preview_1",
      label: "Client UAT",
      tokenPrefix: "prv_secret",
      expiresAt,
      maxRedemptions: 5,
      redemptionCount: 1,
      revokedAt: null,
      createdAt,
      status: "active" as const,
      testers: [
        {
          id: "prvgrant_1",
          maskedEmail: "pr***@harbour.hk",
          redeemedAt: createdAt + 60_000,
          lastUsedAt: createdAt + 120_000,
        },
      ],
    };

    const requests: Array<{
      url: string;
      method: string;
      body?: unknown;
      auth?: string | undefined;
    }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, method, body, auth: headers.get("Authorization") ?? undefined });

      if (method === "POST") {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              link: sampleLink,
              previewUrl: "https://chat.agenticos.hk/r/preview-bot?preview=prv_secret_full_token",
              token: "prv_secret_full_token",
            },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "GET") {
        return new Response(JSON.stringify({ ok: true, data: { links: [sampleLink] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({ ok: true, data: { revoked: true, linkId: "prvlink_abc123" } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const createJsonOut: string[] = [];
    const createJsonCode = await runCli(
      [
        "preview",
        "create",
        "--dir",
        dir,
        "--label",
        "Client UAT",
        "--expires",
        "7d",
        "--max-testers",
        "5",
        "--api-key",
        "aosk_test_key",
        "--api-url",
        "https://api.example.test",
        "--json",
      ],
      {
        fetchImpl,
        io: { stdout: (c) => createJsonOut.push(c), stderr: () => {} },
        env: {},
      },
    );
    expect(createJsonCode).toBe(EXIT_CODES.OK);
    const createParsed = JSON.parse(createJsonOut.join("")) as {
      ok: boolean;
      action: string;
      slug: string;
      token: string;
      previewUrl: string;
    };
    expect(createParsed.ok).toBe(true);
    expect(createParsed.action).toBe("create");
    expect(createParsed.slug).toBe("preview-bot");
    expect(createParsed.token).toBe("prv_secret_full_token");
    expect(requests[0]).toMatchObject({
      url: "https://api.example.test/v2/partners/specialists/preview-bot/preview-links",
      method: "POST",
      auth: "Bearer aosk_test_key",
      body: { label: "Client UAT", expiresInHours: 168, maxRedemptions: 5 },
    });

    const createTextOut: string[] = [];
    const createTextCode = await runCli(
      [
        "preview",
        "--dir",
        dir,
        "--api-key",
        "aosk_test_key",
        "--api-url",
        "https://api.example.test",
      ],
      {
        fetchImpl,
        io: { stdout: (c) => createTextOut.push(c), stderr: () => {} },
        env: {},
      },
    );
    expect(createTextCode).toBe(EXIT_CODES.OK);
    expect(createTextOut.join("")).toContain("Draft preview link created for preview-bot");
    expect(createTextOut.join("")).toContain("shown only once");

    const listRes = await previewCommand({
      action: "list",
      slug: "preview-bot",
      apiKey: "aosk_test_key",
      apiUrl: "https://api.example.test",
      fetchImpl,
    });
    expect(listRes.action).toBe("list");
    expect(listRes.formatted).toContain("prvlink_abc123 [active] prv_secret...");
    expect(listRes.formatted).toContain("1/5 used");
    expect(listRes.formatted).toContain("pr***@harbour.hk");

    const revokeOut: string[] = [];
    const revokeCode = await runCli(
      [
        "preview",
        "revoke",
        "prvlink_abc123",
        "--slug",
        "preview-bot",
        "--api-key",
        "aosk_test_key",
        "--api-url",
        "https://api.example.test",
      ],
      {
        fetchImpl,
        io: { stdout: (c) => revokeOut.push(c), stderr: () => {} },
        env: {},
      },
    );
    expect(revokeCode).toBe(EXIT_CODES.OK);
    expect(revokeOut.join("")).toContain("Revoked preview link prvlink_abc123 for preview-bot.");
    expect(requests.at(-1)?.method).toBe("DELETE");
    expect(requests.at(-1)?.url).toBe(
      "https://api.example.test/v2/partners/specialists/preview-bot/preview-links/prvlink_abc123",
    );

    const badExpiresCode = await runCli(
      ["preview", "--slug", "preview-bot", "--expires", "99d", "--api-key", "aosk_test_key"],
      {
        fetchImpl,
        io: { stdout: () => {}, stderr: () => {} },
        env: {},
      },
    );
    expect(badExpiresCode).toBe(EXIT_CODES.USAGE_ERROR);
  });
});
