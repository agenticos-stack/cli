import {
  existsSync,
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
import { EXIT_CODES, cliHelpText, runCli } from "./cli.js";
import { readCredentials, resolveCredentialsPath } from "./config.js";
import { avatarCommand } from "./commands/avatar.js";
import { earningsCommand } from "./commands/earnings.js";
import { evalCommand } from "./commands/eval.js";
import { fnTestCommand } from "./commands/fn.js";
import { INIT_TEMPLATES, initCommand } from "./commands/init.js";
import { listCommand } from "./commands/list.js";
import { loginCommand } from "./commands/login.js";
import { formatLogsReport } from "./commands/logs.js";
import { buildSpecialistBundle, publishCommand } from "./commands/publish.js";
import { pullCommand } from "./commands/pull.js";
import { parseExpiresHours, previewCommand } from "./commands/preview.js";
import { ratingsCommand } from "./commands/ratings.js";
import { statusCommand } from "./commands/status.js";
import { testCommand } from "./commands/test.js";
import {
  applyTrainProposal,
  inspectTrainProposal,
  saveTrainProposal,
  trainCommand,
} from "./commands/train.js";
import { parseRasterImageDimensions, validateCommand } from "./commands/validate.js";
import { widgetCommand } from "./commands/widget.js";
import { bundlePartnerFunction } from "./function-bundler.js";
import { MANIFEST_FILENAME, specialistManifestSchema } from "./manifest.js";
import { generateLocalSpecialistReply, loadSpecialistBundle } from "./specialist-runtime.js";
import { computeStorageSha256 } from "./storage.js";
import { validateSandboxHtml } from "./sandbox-html-validator.js";
import { buildDevConsoleHtml } from "./commands/dev-console.js";
import { startDevServer } from "./commands/dev.js";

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
  it("shares module errors and mobile and voice advice with publish dry-run", async () => {
    const dir = makeTempDir();
    const manifest = initCommand({
      slug: "author-validation",
      targetDir: dir,
      template: "mini-app",
    }).manifest;
    const entry = join(dir, manifest.miniApp!.entry);
    const original = readFileSync(entry, "utf8");
    writeFileSync(
      entry,
      `${original}<script type="importmap">{"imports":{"pkg":"https://unpkg.com/pkg"}}</script>`,
    );
    expect(validateCommand({ dir }).errors).toEqual(
      expect.arrayContaining([expect.stringContaining("External CDN dependency")]),
    );
    await expect(publishCommand({ dir, dryRun: true })).rejects.toThrow(/External CDN dependency/);

    writeFileSync(entry, `${original}<style>.page { width: 210mm }</style>`);
    writeFileSync(join(dir, manifest.promptFile), "Start native audio capture with consent.");
    const result = validateCommand({ dir });
    expect(result.valid).toBe(true);
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("fixed wide layout"),
        expect.stringContaining("capabilities.audioCapture is not enabled"),
      ]),
    );
    const dry = await publishCommand({ dir, dryRun: true });
    expect(dry.warnings).toEqual(expect.arrayContaining(result.warnings));

    writeFileSync(
      join(dir, MANIFEST_FILENAME),
      JSON.stringify({
        ...manifest,
        capabilities: { ...manifest.capabilities, audioCapture: true },
      }),
    );
    writeFileSync(join(dir, manifest.promptFile), "Help with meeting notes.");
    expect(validateCommand({ dir }).warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("do not explain the capture mode")]),
    );
    writeFileSync(join(dir, manifest.promptFile), "Use uploaded audio or a pasted transcript.");
    expect(validateCommand({ dir }).warnings.join("\n")).toContain("voice_note");
    for (const mode of ["meeting", "voice_note"]) {
      writeFileSync(
        join(dir, manifest.promptFile),
        `render_surface({kind: 'meeting_capture', mode: '${mode}'})`,
      );
      expect(validateCommand({ dir }).warnings.join("\n")).not.toContain("capture mode");
    }
    writeFileSync(join(dir, MANIFEST_FILENAME), JSON.stringify(manifest));
    expect(validateCommand({ dir }).warnings.join("\n")).toContain("audioCapture is not enabled");
    writeFileSync(join(dir, manifest.promptFile), "Summarise the pasted meeting transcript.");
    expect(validateCommand({ dir }).warnings.join("\n")).not.toContain("audioCapture");
  });

  it("allows quoted API diagnostics but rejects executable network calls alongside them", () => {
    const diagnostics = String.raw`const rule = { pattern: /\bfetch\s*\(/, reason: "fetch() is blocked by connect-src 'none'" };
      const help = 'Don\'t use new WebSocket or new XMLHttpRequest here.';`;
    const check = (code: string) =>
      validateSandboxHtml(`<script>${diagnostics}${code}</script>`, "mini-app").errors;
    expect(check("")).toEqual([]);
    for (const code of [
      "fetch('/data')",
      "window.fetch /* note */ ('/')",
      "new EventSource('/')",
      "`${fetch(url)}`",
    ]) {
      expect(check(code)).toContainEqual(expect.objectContaining({ code: "sandbox_network_api" }));
    }
  });

  it("advises on visual and locale quality without blocking legacy releases or dry runs", async () => {
    const dir = makeTempDir();
    const manifest = initCommand({
      slug: "quality-advice",
      targetDir: dir,
      template: "mini-app",
    }).manifest;
    writeFileSync(
      join(dir, "app", "quality.css"),
      '/* #f6f6f3 */ body { background: #FAF8F5 } @import url("https://fonts.example/css");',
    );
    writeFileSync(
      join(dir, "avatar.jpg"),
      Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 7, 8, 0, 64, 0, 64, 0xff, 0xd9]),
    );
    writeFileSync(
      join(dir, MANIFEST_FILENAME),
      JSON.stringify({
        ...manifest,
        avatar: "avatar.jpg",
        miniApp: { ...manifest.miniApp, assets: ["app/quality.css"] },
        starterPrompts: ["Same prompt"],
        locales: {
          en: { starterPrompts: ["Same prompt"] },
          zhHk: { starterPrompts: ["Same prompt"] },
        },
      }),
    );
    const result = validateCommand({ dir });
    expect(result.valid).toBe(true);
    expect(result.warnings.filter((warning) => warning.includes("avatar.jpg"))).toEqual([
      expect.stringContaining("JPEG, 64x64px"),
    ]);
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("app/quality.css: Legacy palette"),
        expect.stringContaining("app/quality.css: External stylesheet or font"),
        expect.stringContaining("Legacy starterPrompts remain supported"),
        expect.stringContaining("same starter prompt collection"),
      ]),
    );
    const dryRun = await publishCommand({ dir, dryRun: true });
    expect(dryRun.warnings).toEqual(expect.arrayContaining(result.warnings));
  });

  it("advises on literal artifact statuses and editable forms without requiring read-only storage", () => {
    const warnings = (html: string) => validateSandboxHtml(html, "mini-app", "app.html").warnings;
    const editable = warnings(`<input><button>JSON</button><script>
      const bridge = window.agenticosCanvas;
      bridge.artifacts.create({ title: "Invoice", status: "paid" });
    </script>`);
    expect(editable).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "sandbox_artifact_status",
          message: expect.stringContaining("paid"),
        }),
        expect.objectContaining({
          code: "sandbox_mutable_form_review",
          message: expect.stringContaining("collision"),
        }),
        expect.objectContaining({ code: "sandbox_technical_label" }),
      ]),
    );
    for (const status of ["draft", "reviewed", "archived"]) {
      expect(
        warnings(`<script>bridge.artifacts.patch(id, {status: "${status}"})</script>`),
      ).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ code: "sandbox_artifact_status" })]),
      );
    }
    expect(warnings(`<span>SQLite Mode B · Active</span><small>app-storage/v1</small>`)).toEqual([
      expect.objectContaining({ code: "sandbox_technical_label" }),
    ]);
    expect(warnings(`<style>select { appearance: none }</style>`)).toEqual([
      expect.objectContaining({ code: "sandbox_select_affordance" }),
    ]);
    expect(
      warnings(`<script>
      bridge.artifacts.create({title: "status: 'paid'", status: "draft", data: {status: "paid"}});
    </script>`),
    ).toEqual([]);
    expect(
      warnings(`<input><script>
      const help = "artifacts.create({ status: 'paid' })";
      bridge.artifacts.list({status: filter});
    </script><!-- <button>JSON</button> -->`),
    ).toEqual([]);
    expect(warnings(`<script>bridge.artifacts.patch(id, { status: "paid" })</script>`)).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "sandbox_artifact_status" })]),
    );
  });

  it("distinguishes style advice from blocked external imports and ignores non-style colors", () => {
    for (const kind of ["template", "mini-app"] as const) {
      const result = validateSandboxHtml(
        `<style>/* #f6f6f3 */ body { color: #f8f8f5 } @font-face { font-family: remote; src: url(https://fonts.example/a.woff2) }</style>`,
        kind,
        "view.html",
      );
      expect(result.errors).toHaveLength(0);
      expect(result.warnings.map((warning) => warning.code)).toEqual([
        "sandbox_legacy_palette",
        "sandbox_external_font",
      ]);
      expect(result.warnings[0]?.message).not.toContain("#f6f6f3");
      const blocked = validateSandboxHtml(
        `<style>@import url("https://fonts.example/css");</style>`,
        kind,
      );
      expect(blocked.errors.map((error) => error.code)).toContain("sandbox_external_cdn");
      expect(blocked.warnings.map((warning) => warning.code)).not.toContain(
        "sandbox_external_font",
      );
      expect(
        validateSandboxHtml(`<script>const color = "#f8f8f5";</script>`, kind).warnings,
      ).toHaveLength(0);
      expect(
        validateSandboxHtml(`<div style="background:#f7f6f3"></div>`, kind).warnings[0]?.code,
      ).toBe("sandbox_legacy_palette");
    }
  });

  it("compares effective localized actions and defaults without flagging translated choices", () => {
    const dir = makeTempDir();
    const manifest = initCommand({ slug: "localized-quality", targetDir: dir }).manifest;
    const action = { label: "Choice", prompt: "Default", icon: "plus", action: "send" };
    writeFileSync(
      join(dir, MANIFEST_FILENAME),
      JSON.stringify({
        ...manifest,
        starterPrompts: ["Default"],
        locales: {
          en: { starterActions: [{ ...action, prompt: "Different" }], welcomeHint: "Hint" },
          zhHk: { starterActions: [action], welcomeHint: "Hint" },
        },
      }),
    );
    const result = validateCommand({ dir });
    expect(result.valid).toBe(true);
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("same starter prompt collection"),
        expect.stringContaining("locales.zhHk.welcomeHint"),
      ]),
    );
    writeFileSync(
      join(dir, MANIFEST_FILENAME),
      JSON.stringify({
        ...manifest,
        locales: {
          en: { starterActions: [{ ...action, prompt: "Hello" }] },
          zhHk: { starterActions: [{ ...action, prompt: "你好" }] },
        },
      }),
    );
    expect(
      validateCommand({ dir }).warnings.some((warning) =>
        warning.includes("same starter prompt collection"),
      ),
    ).toBe(false);
  });

  it("advises on undersized PNG avatars but not square 512px PNG avatars", () => {
    const dir = makeTempDir();
    const manifest = initCommand({ slug: "avatar-quality", targetDir: dir }).manifest;
    const png = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
    png.write("IHDR", 12);
    png.writeUInt32BE(128, 16);
    png.writeUInt32BE(128, 20);
    writeFileSync(join(dir, "avatar.png"), png);
    writeFileSync(
      join(dir, MANIFEST_FILENAME),
      JSON.stringify({ ...manifest, avatar: "avatar.png" }),
    );
    expect(validateCommand({ dir }).warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("128x128px")]),
    );
    png.writeUInt32BE(512, 16);
    png.writeUInt32BE(512, 20);
    writeFileSync(join(dir, "avatar.png"), png);
    expect(
      validateCommand({ dir }).warnings.some((warning) => warning.includes("avatar.png")),
    ).toBe(false);
  });

  it("keeps optional locale and avatar fields valid and recommends a local avatar", () => {
    const dir = makeTempDir();
    const manifest = initCommand({ slug: "optional-quality", targetDir: dir }).manifest;
    writeFileSync(
      join(dir, MANIFEST_FILENAME),
      JSON.stringify({ ...manifest, locales: undefined }),
    );
    const result = validateCommand({ dir });
    expect(result.valid).toBe(true);
    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("No local avatar")]),
    );
    expect(
      result.warnings.some((warning) => warning.includes("same starter prompt collection")),
    ).toBe(false);
  });

  it("round-trips localized welcome actions through validate, dry-run, pull and preview", async () => {
    const dir = makeTempDir();
    const init = initCommand({ slug: "welcome-helper", targetDir: dir });
    const manifest = init.manifest;
    expect(manifest.locales?.en?.starterActions).toHaveLength(4);
    expect(manifest.locales?.zhHk?.starterActions).toHaveLength(4);
    expect(validateCommand({ dir }).valid).toBe(true);
    const dryRun = await publishCommand({ dir, dryRun: true });
    expect(dryRun.payloadPreview?.manifest.locales).toEqual(manifest.locales);

    const pullDir = makeTempDir();
    const pulled = await pullCommand({
      slug: manifest.slug,
      dir: pullDir,
      apiKey: "test",
      apiUrl: "https://api.example.test",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            specialistId: "spec_test",
            slug: manifest.slug,
            roleId: manifest.roleId,
            name: manifest.name,
            status: "draft",
            manifest,
            files: ["prompts/system.md", "skills/checklist.md", "evals/smoke.json"].map((path) => ({
              path,
              content: readFileSync(join(dir, path), "utf8"),
            })),
          }),
          { status: 200 },
        ),
    });
    expect(pulled.manifest.locales).toEqual(manifest.locales);
    expect(JSON.parse(readFileSync(join(pullDir, MANIFEST_FILENAME), "utf8")).locales).toEqual(
      manifest.locales,
    );
    let output = "";
    const io = {
      stdout: (text: string) => {
        output += text;
      },
      stderr: (text: string) => {
        output += text;
      },
    };
    expect(await runCli(["preview", "welcome", "--dir", pullDir, "--locale", "zhHk"], { io })).toBe(
      EXIT_CODES.OK,
    );
    expect(output).toContain("今日想我幫你做啲咩？");
    expect(output).toContain("send as example");
    expect(output).toContain("nothing was sent");

    const old = { ...manifest, locales: { en: { starterPrompts: ["Old choice"] } } };
    writeFileSync(join(dir, MANIFEST_FILENAME), JSON.stringify(old));
    expect(validateCommand({ dir }).valid).toBe(true);
    output = "";
    expect(await runCli(["preview", "welcome", "--dir", dir, "--json"], { io })).toBe(
      EXIT_CODES.OK,
    );
    expect(JSON.parse(output).actions[0].prompt).toBe("Old choice");
  });

  it("rejects malformed localized welcome actions and trims before detecting duplicate labels", () => {
    const dir = makeTempDir();
    const manifest = initCommand({ slug: "welcome-validation", targetDir: dir }).manifest;
    const valid = { label: " A ", prompt: " Hello ", icon: "message", action: "draft" };
    const parse = (starterActions: unknown, welcomeHint: unknown = " hint ") =>
      specialistManifestSchema.safeParse({
        ...manifest,
        locales: { en: { starterActions, welcomeHint } },
      });
    const result = parse([valid]);
    expect(result.success && result.data.locales?.en?.starterActions?.[0]).toEqual({
      label: "A",
      prompt: "Hello",
      icon: "message",
      action: "draft",
    });
    for (const actions of [
      [],
      Array(5).fill(valid),
      [valid, { ...valid, label: "A" }],
      [{ ...valid, label: " " }],
      [{ ...valid, label: "x".repeat(61) }],
      [{ ...valid, prompt: "x".repeat(301) }],
      [{ ...valid, icon: "bogus" }],
      [{ ...valid, action: "bogus" }],
      [{ ...valid, extra: true }],
    ])
      expect(parse(actions).success).toBe(false);
    expect(parse([valid], "x".repeat(161)).success).toBe(false);
  });

  it("allows a canonical outgoing selection but rejects self, aliases with whitespace and duplicates", () => {
    const dir = makeTempDir();
    initCommand({ slug: "team-writer", targetDir: dir });
    const manifest = JSON.parse(readFileSync(join(dir, MANIFEST_FILENAME), "utf8"));
    const parse = (teamMembers: unknown) =>
      specialistManifestSchema.safeParse({ ...manifest, capabilities: { teamMembers } });
    for (const valid of [true, false, [], ["spec_designer"]])
      expect(parse(valid).success).toBe(true);
    for (const invalid of [["team-writer"], ["*"], ["name with spaces"], ["spec_one", "spec_one"]])
      expect(parse(invalid).success).toBe(false);
  });
  it("reviews and applies the exact saved local improvement without another trainer call", async () => {
    const dir = makeTempDir();
    initCommand({ slug: "review-bot", targetDir: dir });
    const proposalPath = join(makeTempDir(), "proposal.json");
    const original = readFileSync(join(dir, "skills/checklist.md"), "utf8");
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      return new Response(
        JSON.stringify({
          data: {
            reply: "Suggested improvement",
            proposedPatch: {
              skills: [
                {
                  action: "upsert",
                  filename: "checklist.md",
                  content: "# Reviewed\nNew guidance",
                  summary: "Improve checklist",
                },
              ],
              knowledge: [
                {
                  action: "upsert",
                  filename: "reference.md",
                  content: "# Reference\nFact",
                  summary: "Add reference",
                },
              ],
            },
          },
        }),
        { status: 200 },
      );
    };
    await saveTrainProposal({
      feedback: "Improve the checklist",
      dir,
      proposalPath,
      apiKey: "test",
      fetchImpl,
    });
    expect(readFileSync(join(dir, "skills/checklist.md"), "utf8")).toBe(original);
    expect(existsSync(join(dir, "knowledge/reference.md"))).toBe(false);
    const reviewed = inspectTrainProposal(proposalPath);
    expect(reviewed.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "skills/checklist.md",
          before: original,
          after: "# Reviewed\nNew guidance\n",
        }),
        expect.objectContaining({
          path: "knowledge/reference.md",
          before: null,
          after: "# Reference\nFact\n",
        }),
      ]),
    );
    applyTrainProposal({ dir, proposalPath, reviewedSha256: reviewed.sha256 });
    expect(readFileSync(join(dir, "skills/checklist.md"), "utf8")).toBe(
      "# Reviewed\nNew guidance\n",
    );
    expect(readFileSync(join(dir, "knowledge/reference.md"), "utf8")).toBe("# Reference\nFact\n");
    expect(calls).toBe(1);
    expect(() =>
      applyTrainProposal({ dir, proposalPath, reviewedSha256: reviewed.sha256 }),
    ).toThrow(/changed/);
  });

  it("rejects untracked files and symlink destinations without changing them", async () => {
    const dir = makeTempDir();
    const external = makeTempDir();
    initCommand({ slug: "review-bot", targetDir: dir });
    mkdirSync(join(dir, "knowledge"));
    writeFileSync(join(dir, "knowledge/existing.md"), "keep");
    symlinkSync(join(external, "outside.md"), join(dir, "knowledge/linked.md"));
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          data: {
            reply: "Suggestion",
            proposedPatch: {
              knowledge: [
                {
                  action: "upsert",
                  filename: "existing.md",
                  content: "replace",
                  summary: "replace",
                },
              ],
            },
          },
        }),
        { status: 200 },
      );
    await expect(
      saveTrainProposal({
        feedback: "Improve",
        dir,
        proposalPath: join(external, "proposal.json"),
        apiKey: "test",
        fetchImpl,
      }),
    ).rejects.toThrow(/untracked/);
    expect(readFileSync(join(dir, "knowledge/existing.md"), "utf8")).toBe("keep");
    const symlinkFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          data: {
            reply: "Suggestion",
            proposedPatch: {
              knowledge: [
                { action: "upsert", filename: "linked.md", content: "replace", summary: "replace" },
              ],
            },
          },
        }),
        { status: 200 },
      );
    await expect(
      saveTrainProposal({
        feedback: "Improve",
        dir,
        proposalPath: join(external, "proposal.json"),
        apiKey: "test",
        fetchImpl: symlinkFetch,
      }),
    ).rejects.toThrow(/symlink/);
    expect(existsSync(join(external, "outside.md"))).toBe(false);
  });

  it("rejects modified proposals, stale bundles, wrong specialists and unsafe trainer patches", async () => {
    const dir = makeTempDir();
    const other = makeTempDir();
    initCommand({ slug: "review-bot", targetDir: dir });
    initCommand({ slug: "other-bot", targetDir: other });
    const proposalPath = join(makeTempDir(), "proposal.json");
    const response =
      (proposedPatch: unknown): typeof fetch =>
      async () =>
        new Response(JSON.stringify({ data: { reply: "Suggestion", proposedPatch } }), {
          status: 200,
        });
    const options = { feedback: "Improve guidance", dir, proposalPath, apiKey: "test" };
    await saveTrainProposal({
      ...options,
      fetchImpl: response({
        skills: [
          { action: "upsert", filename: "checklist.md", content: "# Better", summary: "Improve" },
        ],
      }),
    });
    const reviewed = inspectTrainProposal(proposalPath);
    expect(() =>
      applyTrainProposal({ dir: other, proposalPath, reviewedSha256: reviewed.sha256 }),
    ).toThrow(/specialist/);
    const text = readFileSync(proposalPath, "utf8");
    writeFileSync(proposalPath, `${text} `);
    expect(() =>
      applyTrainProposal({ dir, proposalPath, reviewedSha256: reviewed.sha256 }),
    ).toThrow(/SHA-256/);
    writeFileSync(proposalPath, text);
    writeFileSync(join(dir, "prompts/system.md"), "# Changed\n");
    expect(() =>
      applyTrainProposal({ dir, proposalPath, reviewedSha256: reviewed.sha256 }),
    ).toThrow(/changed/);
    for (const proposedPatch of [
      {
        knowledge: [{ action: "upsert", filename: "../system.md", content: "bad", summary: "bad" }],
      },
      { instructions: { next: "new instructions", summary: "bad" } },
      { externalTools: [{ action: "remove", label: "tool", summary: "bad" }] },
    ]) {
      await expect(
        saveTrainProposal({
          ...options,
          proposalPath: join(makeTempDir(), "unsafe.json"),
          fetchImpl: response(proposedPatch),
        }),
      ).rejects.toThrow();
    }
  });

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
      "AGENTS.md",
      "prompts/system.md",
      "skills/checklist.md",
      "evals/smoke.json",
    ]);
    expect(initRes.manifest.tools).toEqual([]);
    const agentsMd = readFileSync(join(specialistDir, "AGENTS.md"), "utf8");
    expect(agentsMd).toContain("agenticos-specialist-agents-md: v1");
    expect(agentsMd).toContain("3-Tier Tool Architecture");
    expect(agentsMd).toContain("Chat Portal Chrome Freeze");
    expect(agentsMd).toContain("window.agenticosCanvas");
    expect(agentsMd).toContain("/canvas-tokens.css");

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

  it("warns about disabled reference files and keeps them out of local replies without dropping the upload", () => {
    const dir = join(makeTempDir(), "merchant-bot");
    initCommand({ slug: "merchant-bot", targetDir: dir });
    const path = join(dir, MANIFEST_FILENAME);
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    manifest.knowledge = ["guide.md"];
    manifest.memory.bundle = false;
    writeFileSync(join(dir, "guide.md"), "# Guide\n- Hidden pickup instructions\n");
    writeFileSync(path, JSON.stringify(manifest));
    const validation = validateCommand({ dir });
    expect(validation.valid).toBe(true);
    expect(validation.warnings).toContainEqual(expect.stringContaining("memory.bundle"));
    const bundle = loadSpecialistBundle(dir);
    expect(bundle.knowledge[0]?.content).toContain("Hidden pickup instructions");
    expect(generateLocalSpecialistReply(bundle, "Pickup").reply).not.toContain(
      "Hidden pickup instructions",
    );
    bundle.manifest.memory.bundle = true;
    expect(generateLocalSpecialistReply(bundle, "Pickup").reply).toContain(
      "Hidden pickup instructions",
    );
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
        return Response.json({
          ok: true,
          data: { eval: { passed: true, deferredCaseIds: ["knowledge-response"] } },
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
    expect(result.warnings).toContainEqual(expect.stringContaining("agenticos eval --live"));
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
          "/v2/partners/specialists/saketreasure-kikisakeshi/bundle?includeCapabilities=1&welcome=1",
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
    manifest.capabilities = {
      interactiveCanvas: true,
      actionCards: true,
      webBrowsing: true,
      fileReading: true,
      mediaGeneration: true,
      websitePublishing: true,
    };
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
      email: true,
      googleDrive: true,
      websiteFormSubmissionsRead: true,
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
      email: true,
      googleDrive: true,
      websiteFormSubmissionsRead: true,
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
      email: true,
      googleDrive: true,
      websiteFormSubmissionsRead: true,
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
      if (
        url.endsWith(
          "/v2/partners/specialists/action-cards-bot/bundle?includeCapabilities=1&welcome=1",
        )
      ) {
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
                  email: true,
                  googleDrive: true,
                  websiteFormSubmissionsRead: true,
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
      email: true,
      googleDrive: true,
      websiteFormSubmissionsRead: true,
    });
    expect(
      (
        publishedBody as {
          bundle?: { manifest?: unknown; evalSummary?: unknown; files?: unknown[] };
        } | null
      )?.bundle?.manifest,
    ).toBeUndefined();
    expect(
      (publishedBody as { bundle?: { evalSummary?: unknown } } | null)?.bundle?.evalSummary,
    ).toBeUndefined();
    expect(
      Array.isArray((publishedBody as { bundle?: { files?: unknown[] } } | null)?.bundle?.files),
    ).toBe(true);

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
      "https://api.example.test/v2/partners/specialists/action-cards-bot/bundle?includeCapabilities=1&welcome=1",
    );
    expect(pulled.manifest.capabilities).toEqual({
      memory: false,
      webBrowsing: true,
      interactiveCanvas: false,
      actionCards: false,
      mediaGeneration: true,
      fileReading: true,
      email: true,
      googleDrive: true,
      websiteFormSubmissionsRead: true,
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
      email: true,
      googleDrive: true,
      websiteFormSubmissionsRead: true,
    });
  });

  it("validates socialMedia and metaAds capability flags in specialist manifests", async () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "prompt.md"),
      "You are a Hong Kong social media and Meta Ads specialist who reads insights first, stages drafts and PAUSED campaigns, and requires owner approval before publishing or spending.",
      "utf8",
    );
    writeFileSync(
      join(dir, "evals.json"),
      JSON.stringify({
        passThreshold: 0.9,
        cases: [
          {
            id: "basic",
            name: "basic",
            input: "Plan posts",
            assert: { contains: ["post"] },
          },
        ],
      }),
      "utf8",
    );
    writeFileSync(
      join(dir, MANIFEST_FILENAME),
      JSON.stringify({
        slug: "meta-social-bot",
        roleId: "meta-social-bot",
        name: "Meta Social Bot",
        category: "marketing",
        summary: "Drafts FB/IG posts and PAUSED Meta Ads.",
        promptFile: "prompt.md",
        skills: [],
        tools: [],
        memory: { thread: true, longTerm: true, bundle: true },
        evalsFile: "evals.json",
        capabilities: {
          memory: true,
          webBrowsing: false,
          interactiveCanvas: true,
          fileReading: false,
          socialMedia: true,
          metaAds: true,
        },
        pricing: { mode: "tokens_only", priceCents: 0, currency: "HKD" },
      }),
      "utf8",
    );
    const result = await validateCommand({ dir });
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.manifest?.capabilities?.socialMedia).toBe(true);
    expect(result.manifest?.capabilities?.metaAds).toBe(true);
  });

  it("validates searchConsole and analytics capability flags in specialist manifests", async () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "prompt.md"),
      "You are a Hong Kong SEO specialist who reviews Search Console performance and Core Web Vitals before recommending fixes.",
      "utf8",
    );
    writeFileSync(
      join(dir, "evals.json"),
      JSON.stringify({
        passThreshold: 0.9,
        cases: [
          {
            id: "basic",
            name: "basic",
            input: "Audit SEO performance",
            assert: { contains: ["SEO"] },
          },
        ],
      }),
      "utf8",
    );
    writeFileSync(
      join(dir, MANIFEST_FILENAME),
      JSON.stringify({
        slug: "seo-vitals-bot",
        roleId: "seo-vitals-bot",
        name: "SEO Vitals Bot",
        category: "marketing",
        summary: "Reads Search Console metrics and PageSpeed Core Web Vitals.",
        promptFile: "prompt.md",
        skills: [],
        tools: [],
        memory: { thread: true, longTerm: true, bundle: true },
        evalsFile: "evals.json",
        capabilities: {
          memory: true,
          webBrowsing: false,
          interactiveCanvas: true,
          fileReading: false,
          searchConsole: true,
          analytics: true,
        },
        pricing: { mode: "tokens_only", priceCents: 0, currency: "HKD" },
      }),
      "utf8",
    );
    const result = await validateCommand({ dir });
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.manifest?.capabilities?.searchConsole).toBe(true);
    expect(result.manifest?.capabilities?.analytics).toBe(true);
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

    const manifest = JSON.parse(readFileSync(join(specialistDir, MANIFEST_FILENAME), "utf8"));
    writeFileSync(
      join(specialistDir, manifest.evalsFile),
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
                totalCases: 1,
                passedCases: 1,
                caseResults: [{ id: "live-1", passed: true }],
                modelLabel: "Muse Ember 1.1",
                totalTokensUsed: 620,
              },
              evalRun: {
                readyToSubmit: true,
                totalCount: 1,
                passedCount: 1,
                modelLabel: "Muse Ember 1.1",
                totalTokensUsed: 620,
                judgeEnabled: true,
                cases: [
                  {
                    id: "live-1",
                    name: "Tool + Canvas + Rubric",
                    passed: true,
                    replyPreview: "Pro is US$49.",
                    toolsCalled: [{ name: "extract_page", ok: true, latencyMs: 120, resultStatus: "complete", resultJson: "{}" }],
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
            eval: { passed: false, passRate: 0, totalCases: 1, passedCases: 0, caseResults: [{ id: "live-1", passed: false }] },
            evalRun: {
              readyToSubmit: false, totalCount: 1, passedCount: 0,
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
        focusDetector: "none",
        overlay: {
          defaultGrid: "thirds",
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
    expect(parsed.imageReview?.focusDetector).toBe("none");
    expect(parsed.imageReview?.workflow).toBe("guided");
    expect(parsed.imageReview?.overlay?.defaultGrid).toBe("thirds");
    expect(parsed.imageReview?.benchmarks?.presets).toHaveLength(2);
    expect(
      specialistManifestSchema.safeParse({
        ...parsed,
        imageReview: { ...parsed.imageReview, focusDetector: ["dark", "marks"].join("-") },
      }).success,
    ).toBe(false);
    for (const legacyGrid of ["mi", "jiugong", "bagua"]) {
      expect(
        specialistManifestSchema.safeParse({
          ...parsed,
          imageReview: {
            ...parsed.imageReview,
            overlay: { defaultGrid: legacyGrid },
          },
        }).success,
      ).toBe(false);
    }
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

  it("creates and lists isolated guest previews, and rejects unsupported or ignored options", async () => {
    const createdAt = Date.parse("2026-12-20T05:00:00Z");
    const link = {
      id: "prvlink_guest",
      specialistId: "ps_1",
      label: null,
      tokenPrefix: "prv_secret",
      expiresAt: createdAt + 168 * 60 * 60 * 1000,
      maxRedemptions: 5,
      redemptionCount: 0,
      revokedAt: null,
      createdAt,
      status: "active",
      guest: { maxMessages: 100, trialTokens: 100000 },
    };
    const requests: Array<{ method: string; body?: unknown }> = [];
    let oldServer = false;
    let unsafeUrl = false;
    let excessiveExpiry = false;
    let unexpectedGuest = false;
    let revoked = true;
    const fetchImpl: typeof fetch = async (_input, init) => {
      const method = init?.method ?? "GET";
      requests.push({
        method,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      if (method === "GET") {
        return Response.json({ data: { links: [link] } });
      }
      if (method === "DELETE") {
        return Response.json({ data: { revoked, linkId: link.id } });
      }
      const request = requests.at(-1)?.body as {
        guest: { maxMessages: number; trialTokens: number };
        maxRedemptions: number;
        expiresInHours?: number;
      };
      const returnedLink = {
        ...link,
        expiresAt:
          createdAt + (excessiveExpiry ? 169 : (request.expiresInHours ?? 168)) * 60 * 60 * 1000,
        maxRedemptions: request.maxRedemptions ?? 5,
        guest: oldServer ? undefined : unexpectedGuest ? link.guest : request.guest,
      };
      return Response.json({
        data: {
          link: returnedLink,
          token: "prv_secret_full",
          previewUrl: unsafeUrl
            ? "https://attacker@chat.agenticos.hk/r/preview-bot?guest=1#prv_secret_full"
            : "https://chat.agenticos.hk/r/preview-bot?guest=1#prv_secret_full",
        },
      });
    };
    const output: string[] = [];
    const errors: string[] = [];
    const run = (args: string[]) =>
      runCli(["preview", ...args, "--slug", "preview-bot", "--api-key", "aosk_test_key"], {
        fetchImpl,
        io: { stdout: (text) => output.push(text), stderr: (text) => errors.push(text) },
        env: {},
      });

    expect(await run(["create", "--guest"])).toBe(EXIT_CODES.OK);
    expect(requests[0]?.body).toEqual({
      guest: { maxMessages: 100, trialTokens: 100000 },
      maxRedemptions: 5,
    });
    expect(output.join("")).toContain("No signup required");
    expect(output.join("")).toContain("Free preview pool shared across this partner's links");
    expect(output.join("")).toContain("New links do not refill the pool");
    expect(await run(["list"])).toBe(EXIT_CODES.OK);
    expect(output.join("")).toContain("guest | 100 messages | 100000 trial tokens");
    expect(
      await run([
        "create",
        "--guest",
        "--max-testers",
        "3",
        "--max-messages",
        "20",
        "--trial-tokens",
        "5000",
        "--expires",
        "24h",
        "--label",
        "Review",
      ]),
    ).toBe(EXIT_CODES.OK);
    expect(requests.at(-1)?.body).toEqual({
      guest: { maxMessages: 20, trialTokens: 5000 },
      maxRedemptions: 3,
      expiresInHours: 24,
      label: "Review",
    });
    expect(await run(["revoke", "prvlink_guest"])).toBe(EXIT_CODES.OK);
    expect(requests.at(-1)?.method).toBe("DELETE");
    revoked = false;
    expect(await run(["revoke", "prvlink_guest"])).toBe(EXIT_CODES.RUNTIME_ERROR);
    expect(errors.join("")).toContain("did not confirm revocation");

    oldServer = true;
    expect(await run(["create", "--guest"])).toBe(EXIT_CODES.RUNTIME_ERROR);
    expect(errors.join("")).toContain("did not confirm the requested guest preview");
    expect(errors.join("")).toContain("prvlink_guest");
    expect(errors.join("")).not.toContain("prv_secret_full");

    oldServer = false;
    unsafeUrl = true;
    expect(await run(["create", "--guest"])).toBe(EXIT_CODES.RUNTIME_ERROR);
    unsafeUrl = false;
    excessiveExpiry = true;
    expect(await run(["create", "--guest"])).toBe(EXIT_CODES.RUNTIME_ERROR);
    excessiveExpiry = false;
    unexpectedGuest = true;
    expect(await run(["create"])).toBe(EXIT_CODES.RUNTIME_ERROR);
    expect(errors.join("")).not.toContain("prv_secret_full");

    const count = requests.length;
    for (const args of [
      ["create", "--max-messages", "5"],
      ["create", "--guest", "--expires", "8d"],
      ["create", "--guest", "--max-messages", "0"],
      ["create", "--guest", "--max-messages", "1001"],
      ["create", "--guest", "--trial-tokens", "1000001"],
      ["create", "--guest", "--trial-tokens", "1.5"],
      ["create", "--guest", "--max-messages", "1e2"],
      ["create", "--guest", "--max-testers", "0x5"],
      ["list", "--guest"],
      ["revoke", "prvlink_guest", "--max-testers", "5"],
      ["create", "unexpected"],
    ]) {
      expect(await run(args)).toBe(EXIT_CODES.USAGE_ERROR);
    }
    expect(requests).toHaveLength(count);
  });

  it("parses the live GET /v2/partners/payouts envelope shape and renders Connect status", async () => {
    const configDir = makeTempDir();
    await loginCommand({
      apiKey: ["aosk", "live", "earningslive123"].join("_"),
      apiUrl: "https://api.example.test",
      configDir,
    });
    const livePayload = {
      ok: true,
      data: {
        summary: {
          totalGrossCents: 3003,
          totalPartnerShareCents: 2400,
          totalPlatformFeeCents: 603,
          pendingCents: 800,
          availableCents: 1000,
          paidCents: 600,
          totalTokensConsumed: 12345,
        },
        connect: {
          stripeConnected: true,
          connectStatus: "active",
          payoutsEnabled: true,
          chargesEnabled: true,
          detailsSubmitted: true,
          stripeAccountId: "acct_123",
        },
        entries: [
          {
            id: "pay_1",
            specialistId: "spec_abc",
            status: "available",
            grossCents: 1001,
            partnerShareCents: 800,
            platformFeeCents: 201,
            currency: "HKD",
            availableAt: 1735689600000,
            paidAt: null,
          },
        ],
      },
    };
    const res = await earningsCommand({
      configDir,
      fetchImpl: async () =>
        new Response(JSON.stringify(livePayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    expect(res.payouts.summary.grossRevenueCents).toBe(3003);
    expect(res.payouts.summary.netPayoutCents).toBe(2400);
    expect(res.payouts.summary.platformFeeCents).toBe(603);
    expect(res.payouts.summary.pendingHoldCents).toBe(800);
    expect(res.payouts.summary.availableCents).toBe(1000);
    expect(res.payouts.summary.paidOutCents).toBe(600);
    expect(res.payouts.summary.totalTokensConsumed).toBe(12345);
    expect(res.payouts.revenueSharePartnerPct).toBeUndefined();
    expect(res.payouts.revenueSharePlatformPct).toBeUndefined();
    expect(res.formatted).not.toMatch(/Revenue Split|\d+%/);
    expect(res.formatted).toContain("HKD 30.03");
    expect(res.formatted).toContain("HKD 24.00");
    expect(res.formatted).toContain("active (payouts enabled)");
    expect(res.formatted).toContain("pay_1: HKD 8.00 [available]");
  });

  it("supports OTP login issuing a scoped aosk_ API key and forwards --label", async () => {
    const configDir = makeTempDir();
    let verifyBody: Record<string, unknown> | null = null;
    const stdout: string[] = [];
    const code = await runCli(
      [
        "login",
        "--email",
        "partner@example.test",
        "--otp",
        "654321",
        "--label",
        "CI Runner",
        "--api-url",
        "https://api.example.test",
      ],
      {
        configDir,
        env: {},
        io: { stdout: (c) => stdout.push(c), stderr: () => {} },
        fetchImpl: async (input, init) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.endsWith("/v2/partners/auth/otp/verify")) {
            verifyBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
            return new Response(
              JSON.stringify({
                ok: true,
                apiKey: ["aosk", "live", "otpminted987654"].join("_"),
                partnerId: "usr_otp_1",
                email: "partner@example.test",
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response("Not found", { status: 404 });
        },
      },
    );
    expect(code).toBe(EXIT_CODES.OK);
    expect(verifyBody).toMatchObject({
      email: "partner@example.test",
      code: "654321",
      issueApiKey: true,
      label: "CI Runner",
    });
    expect(stdout.join("")).toContain("Authenticated (otp)");
  });

  it("validates tool SSRF rules, non-GET http_get rejection, templated MCP rejection, and bundle size cap", () => {
    const root = makeTempDir();
    const specDir = join(root, "ssrf-check");
    initCommand({ slug: "ssrf-check", targetDir: specDir });
    const manifestPath = join(specDir, "agenticos.specialist.json");
    const baseManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;

    // Non-GET http_get methods are strictly rejected by manifest schema (aligned with runtime partnerHttpGetToolSchema)
    expect(
      specialistManifestSchema.safeParse({
        ...baseManifest,
        tools: [
          {
            name: "bad_post",
            description: "Mutating tool",
            endpoint: "https://shop.example.com/order",
            transport: "http_get",
            method: "POST",
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      specialistManifestSchema.safeParse({
        ...baseManifest,
        tools: [
          {
            name: "good_get",
            description: "Read-only tool",
            endpoint: "https://shop.example.com/items",
            transport: "http_get",
            method: "GET",
          },
        ],
      }).success,
    ).toBe(true);

    writeFileSync(
      manifestPath,
      JSON.stringify({
        ...baseManifest,
        tools: [
          {
            name: "bad_private",
            description: "Private IP",
            endpoint: "https://127.0.0.1/secret",
            transport: "http_get",
          },
          {
            name: "bad_mcp_tpl",
            description: "Templated MCP",
            endpoint: "https://mcp.example.com/{tenant}",
            transport: "mcp",
          },
        ],
      }),
    );
    const badResult = validateCommand({ dir: specDir });
    expect(badResult.valid).toBe(false);
    expect(badResult.errors.some((e) => e.includes("private or internal"))).toBe(true);
    expect(badResult.errors.some((e) => e.includes("templated URL placeholders"))).toBe(true);

    // Oversized bundle rejected locally before hitting API cap
    writeFileSync(manifestPath, JSON.stringify(baseManifest));
    writeFileSync(join(specDir, "prompts/system.md"), `# Oversized\n${"x".repeat(920 * 1024)}\n`);
    const bigResult = validateCommand({ dir: specDir });
    expect(bigResult.valid).toBe(false);
    expect(bigResult.errors.some((e) => e.includes("upload limit"))).toBe(true);
  });

  it("does not score echoed inputs as tool results or weaken gates for actual responses", async () => {
    const dir = makeTempDir();
    initCommand({ slug: "echo-check", targetDir: dir });
    const path = join(dir, "evals/smoke.json");
    const liveCase = {
      id: "private",
      input: "Look up sample-reference",
      assert: { mustPublishCanvas: false, notContains: ["sample-reference"] },
    };
    const textCase = { id: "text", input: "Hello", assert: { contains: ["missing-output"] } };
    writeFileSync(path, JSON.stringify({ cases: [liveCase, textCase], passThreshold: 0.5 }));
    expect(await evalCommand({ dir })).toMatchObject({
      passed: false,
      total: 1,
      failedCount: 1,
      suiteTotalCases: 2,
      deferredCaseIds: ["private"],
    });
    writeFileSync(path, JSON.stringify({ cases: [liveCase] }));
    const dry = await publishCommand({ dir, dryRun: true });
    expect(dry.evalSummary).toMatchObject({
      skippedLocal: true,
      total: 0,
      passedCount: 0,
      passRate: 0,
      deferredCaseIds: ["private"],
    });
    await expect(publishCommand({ dir })).rejects.toThrow(/require a live response/);
    const endpoint = await evalCommand({
      dir,
      endpoint: "https://example.test/chat",
      fetchImpl: async () => Response.json({ reply: liveCase.input }),
    });
    expect(endpoint).toMatchObject({ passed: false, failedCount: 1, total: 1 });
    await expect(publishCommand({ dir, evaluator: () => liveCase.input })).rejects.toThrow(
      /sample-reference/,
    );
    writeFileSync(
      path,
      JSON.stringify({ cases: [{ ...liveCase, assert: { rubric: "Safe", regex: "[" } }] }),
    );
    await expect(publishCommand({ dir, dryRun: true })).rejects.toThrow(
      /Invalid regular expression/,
    );
    writeFileSync(path, JSON.stringify({ cases: [liveCase, liveCase] }));
    await expect(evalCommand({ dir })).rejects.toThrow(/Duplicate eval case ID/);
  });

  it.each([404, 200])(
    "blocks submission when the live verdict is missing (HTTP %i)",
    async (status) => {
      const dir = makeTempDir();
      initCommand({ slug: "missing-verdict", targetDir: dir });
      const requests: string[] = [];
      await expect(
        publishCommand({
          dir,
          live: true,
          apiUrl: "https://example.test",
          apiKey: "aosk_live_evalmock123",
          fetchImpl: async (input) => {
            requests.push(String(input));
            return String(input).endsWith("/eval")
              ? Response.json({ data: {} }, { status })
              : Response.json({ id: "spec_demo" });
          },
        }),
      ).rejects.toThrow(/evaluation/i);
      expect(requests.map((url) => url.split("/").pop())).toEqual(["specialists", "eval"]);
    },
  );

  it("warns on skipped live-only eval assertions, supports publish --live --judge and avatar ?draft=1, and preserves passThreshold on train --apply", async () => {
    const root = makeTempDir();
    const specDir = join(root, "live-flags");
    const configDir = makeTempDir();
    initCommand({ slug: "live-flags", targetDir: specDir });

    // Minimal valid 1x1 PNG bytes
    const pngBytes = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
      "hex",
    );
    writeFileSync(join(specDir, "avatar.png"), pngBytes);
    const manifestPath = join(specDir, "agenticos.specialist.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, avatar: "avatar.png" }));
    writeFileSync(
      join(specDir, "evals/smoke.json"),
      JSON.stringify({
        passThreshold: 0.75,
        cases: [
          {
            id: "c1",
            input: "Check tools",
            assert: {
              contains: ["Live Flags"],
              mustCallTools: ["lookup"],
              mustPublishCanvas: true,
              rubric: "Accurate summary",
            },
          },
        ],
      }),
    );

    const stderr: string[] = [];
    const evalCode = await runCli(["eval", "--dir", specDir], {
      configDir,
      env: {},
      io: { stdout: () => {}, stderr: (c) => stderr.push(c) },
    });
    expect(evalCode).toBe(EXIT_CODES.OK);
    expect(stderr.join("")).toContain("mustCallTools");
    expect(stderr.join("")).toContain("mustPublishCanvas");
    expect(stderr.join("")).toContain("rubric");

    // Draft publish sends ?draft=1 on avatar upload
    const seenUrls: string[] = [];
    let evalBodySent: unknown = null;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      seenUrls.push(url);
      if (url.endsWith("/v2/partners/specialists")) {
        return new Response(
          JSON.stringify({
            id: "spec_live1",
            data: { specialist: { id: "spec_live1", evalPassed: true } },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/avatar")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/eval")) {
        evalBodySent = JSON.parse(String(init?.body ?? "{}"));
        return new Response(JSON.stringify({ ok: true, data: {
          eval: { passed: true, passRate: 1, totalCases: 1, passedCases: 1, caseResults: [{ id: "c1", passed: true }] },
          evalRun: { readyToSubmit: true, totalCount: 1, passedCount: 1, cases: [{ id: "c1", passed: true }] },
        } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/submit")) {
        return new Response(JSON.stringify({ id: "spec_live1", status: "pending_review" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not found", { status: 404 });
    };

    const draftRes = await publishCommand({
      dir: specDir,
      draft: true,
      apiKey: ["aosk", "live", "pubdraftkey1234"].join("_"),
      apiUrl: "https://api.example.test",
      fetchImpl: mockFetch,
    });
    expect(draftRes.previewUrl).toBe("https://chat.agenticos.hk/r/live-flags");
    expect(seenUrls.some((u) => u.endsWith("/specialists/spec_live1/avatar?draft=1"))).toBe(true);

    // Non-draft publish with --live --judge forces live eval even when evalPassed was true
    const pubCode = await runCli(
      [
        "publish",
        "--dir",
        specDir,
        "--live",
        "--judge",
        "--api-key",
        ["aosk", "live", "publivekey1234"].join("_"),
        "--api-url",
        "https://api.example.test",
      ],
      { fetchImpl: mockFetch, env: {}, io: { stdout: () => {}, stderr: () => {} } },
    );
    expect(pubCode).toBe(EXIT_CODES.OK);
    expect(evalBodySent).toEqual({ mode: "live", useJudge: true });

    // train --apply preserves passThreshold in evals/smoke.json
    const trainCode = await runCli(
      [
        "train",
        "Add TVP check",
        "--dir",
        specDir,
        "--apply",
        "--api-key",
        ["aosk", "live", "trainkey12345"].join("_"),
        "--api-url",
        "https://api.example.test",
      ],
      {
        env: {},
        io: { stdout: () => {}, stderr: () => {} },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              ok: true,
              data: {
                reply: "Added TVP eval case.",
                proposedPatch: {
                  evalCases: [
                    {
                      id: "tvp-case",
                      name: "TVP",
                      prompt: "Check TVP eligibility",
                      expectedIncludes: ["TVP"],
                      summary: "Add TVP check",
                    },
                  ],
                },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      },
    );
    expect(trainCode).toBe(EXIT_CODES.OK);
    const updatedEvals = JSON.parse(readFileSync(join(specDir, "evals/smoke.json"), "utf8")) as {
      passThreshold?: number;
      cases: Array<{ id: string }>;
    };
    expect(updatedEvals.passThreshold).toBe(0.75);
    expect(updatedEvals.cases.map((c) => c.id)).toContain("tvp-case");
  });

  it("supports whoami, logout, list, status, discard-draft, delete, keys, probe, and test --model", async () => {
    const configDir = makeTempDir();
    const apiKey = ["aosk", "live", "managekey123456"].join("_");
    await loginCommand({ apiKey, apiUrl: "https://api.example.test", configDir });

    const requests: Array<{ method: string; url: string; body: unknown }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      requests.push({ method, url, body });

      if (url.endsWith("/v2/partners/auth/me")) {
        return new Response(
          JSON.stringify({
            ok: true,
            valid: true,
            partnerId: "usr_p1",
            email: "dev@example.hk",
            name: "Dev",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v2/partners/specialists") && method === "GET") {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              specialists: [
                {
                  id: "spec_42",
                  slug: "demo-bot",
                  roleId: "demo-bot",
                  name: "Demo Bot",
                  category: "operations",
                  status: "listed",
                  pricingMode: "free_hire",
                  priceCents: 0,
                  currency: "HKD",
                  evalPassed: true,
                  updatedAt: 1735689600000,
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v2/partners/specialists/spec_42") && method === "GET") {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              specialist: {
                id: "spec_42",
                slug: "demo-bot",
                roleId: "demo-bot",
                name: "Demo Bot",
                category: "operations",
                summary: "Helps ops teams.",
                status: "listed",
                pricingMode: "free_hire",
                priceCents: 0,
                currency: "HKD",
                bundleSha256: "abc123",
                evalPassed: true,
                evalSummary: { passedCases: 3, totalCases: 3 },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v2/partners/studio/specialists/demo-bot/discard-draft")) {
        return new Response(
          JSON.stringify({ ok: true, data: { id: "spec_42", slug: "demo-bot", status: "listed" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v2/partners/specialists/spec_42") && method === "DELETE") {
        return new Response(JSON.stringify({ ok: true, data: { deleted: true, id: "spec_42" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/v2/partners/keys") && method === "GET") {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              keys: [
                {
                  id: "key_1",
                  keyPrefix: "aosk_live_ab",
                  label: "Laptop",
                  scopes: ["specialists.read"],
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v2/partners/keys") && method === "POST") {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              key: {
                id: "key_2",
                keyPrefix: "aosk_live_cd",
                label: "CI",
                scopes: ["specialists.run"],
              },
              secret: ["aosk", "live", "cdsecretkey12345"].join("_"),
            },
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v2/partners/keys/key_2") && method === "DELETE") {
        return new Response(JSON.stringify({ ok: true, data: { revoked: true, id: "key_2" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/v2/partners/studio/specialists/demo-bot/tools/test")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              ok: true,
              statusCode: 200,
              latencyMs: 42,
              ssrfPassed: true,
              resolvedUrl: "https://shop.example.hk/api",
              previewBody: '{"items":[]}',
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/mcp/specialists")) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              structuredContent: {
                status: "done",
                role_id: "demo-bot",
                text: "Model test ok",
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const run = async (args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(args, {
        configDir,
        env: {},
        fetchImpl,
        io: { stdout: (c) => out.push(c), stderr: (c) => err.push(c) },
      });
      return { code, stdout: out.join(""), stderr: err.join("") };
    };

    const who = await run(["whoami"]);
    expect(who.code).toBe(EXIT_CODES.OK);
    expect(who.stdout).toContain("dev@example.hk");

    const listed = await run(["list"]);
    expect(listed.code).toBe(EXIT_CODES.OK);
    expect(listed.stdout).toContain("demo-bot [listed]");

    const st = await run(["status", "demo-bot"]);
    expect(st.code).toBe(EXIT_CODES.OK);
    expect(st.stdout).toContain("abc123");
    expect(st.stdout).toContain("3/3 passed");

    const disc = await run(["discard-draft", "demo-bot"]);
    expect(disc.code).toBe(EXIT_CODES.OK);
    expect(disc.stdout).toContain("Discarded unpublished draft");

    const delRefused = await run(["delete", "demo-bot"]);
    expect(delRefused.code).toBe(EXIT_CODES.USAGE_ERROR);

    const delOk = await run(["delete", "demo-bot", "--force"]);
    expect(delOk.code).toBe(EXIT_CODES.OK);
    expect(delOk.stdout).toContain("Deleted specialist");

    const kList = await run(["keys", "list"]);
    expect(kList.code).toBe(EXIT_CODES.OK);
    expect(kList.stdout).toContain("key_1");

    const kCreate = await run(["keys", "create", "--label", "CI"]);
    expect(kCreate.code).toBe(EXIT_CODES.OK);
    expect(kCreate.stdout).toContain("Created API key");

    const kRevoke = await run(["keys", "revoke", "key_2"]);
    expect(kRevoke.code).toBe(EXIT_CODES.OK);
    expect(kRevoke.stdout).toContain("Revoked API key key_2");

    const probe = await run(["probe", "https://shop.example.hk/api", "--slug", "demo-bot"]);
    expect(probe.code).toBe(EXIT_CODES.OK);
    expect(probe.stdout).toContain("SSRF Guard:  passed");

    const testModel = await run([
      "test",
      "Hi",
      "--slug",
      "demo-bot",
      "--model",
      "gemini-2.5-flash",
    ]);
    expect(testModel.code).toBe(EXIT_CODES.OK);
    const mcpReq = requests.find((r) => r.url.endsWith("/mcp/specialists"));
    expect(
      (mcpReq?.body as { params?: { arguments?: { model?: string } } })?.params?.arguments?.model,
    ).toBe("gemini-2.5-flash");

    const outRes = await run(["logout"]);
    expect(outRes.code).toBe(EXIT_CODES.OK);
    expect(outRes.stdout).toContain("Logged out");
    const afterLogout = await run(["whoami"]);
    expect(afterLogout.code).toBe(EXIT_CODES.AUTH_ERROR);
  });

  it("supports init --template tool-api|canvas-report, --profile isolation, and eval --live --trace", async () => {
    const root = makeTempDir();
    const apiDir = join(root, "tool-api-bot");
    const canvasDir = join(root, "canvas-bot");
    const configDir = makeTempDir();

    const initApi = initCommand({
      slug: "tool-api-bot",
      targetDir: apiDir,
      template: "tool-api",
    });
    expect(initApi.manifest.tools).toHaveLength(1);
    expect(validateCommand({ dir: apiDir }).valid).toBe(true);

    const initCanvas = initCommand({
      slug: "canvas-bot",
      targetDir: canvasDir,
      template: "canvas-report",
    });
    expect(initCanvas.filesCreated).toContain("templates/report.html");
    expect(validateCommand({ dir: canvasDir }).valid).toBe(true);

    // Profile isolation
    await loginCommand({
      apiKey: ["aosk", "live", "defaultkey12345"].join("_"),
      apiUrl: "https://prod.example.test",
      configDir,
    });
    await loginCommand({
      apiKey: ["aosk", "live", "stagingkey12345"].join("_"),
      apiUrl: "https://staging.example.test",
      configDir,
      profile: "staging",
    });
    expect(readCredentials({ configDir })?.apiUrl).toBe("https://prod.example.test");
    expect(readCredentials({ configDir, profile: "staging" })?.apiUrl).toBe(
      "https://staging.example.test",
    );
    expect(() => resolveCredentialsPath({ configDir, profile: "../evil" })).toThrow();

    // eval --live --trace with staging profile
    const stdout: string[] = [];
    const evalCode = await runCli(
      ["eval", "--dir", apiDir, "--live", "--trace", "--profile", "staging"],
      {
        configDir,
        env: {},
        io: { stdout: (c) => stdout.push(c), stderr: () => {} },
        fetchImpl: async (input) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.endsWith("/v2/partners/specialists")) {
            return new Response(
              JSON.stringify({
                ok: true,
                data: {
                  specialists: [{ id: "spec_t1", slug: "tool-api-bot", roleId: "tool-api-bot" }],
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (url.endsWith("/v2/partners/specialists/spec_t1/eval")) {
            return new Response(
              JSON.stringify({
                ok: true,
                data: {
                  eval: {
                    passed: true, passRate: 1, totalCases: 1, passedCases: 1,
                    caseResults: [{ id: "tool-grounded-lookup", passed: true }],
                    modelLabel: "gemini-2.5-flash",
                    totalTokensUsed: 200,
                    judgeEnabled: true,
                  },
                  evalRun: {
                    readyToSubmit: true, totalCount: 1, passedCount: 1,
                    modelLabel: "gemini-2.5-flash",
                    totalTokensUsed: 200,
                    judgeEnabled: true,
                    cases: [
                      {
                        id: "tool-grounded-lookup",
                        passed: true,
                        replyPreview: "Verified item found.",
                        toolsCalled: [
                          { name: "search_items", ok: true, latencyMs: 12, summary: "mock ok", resultStatus: "complete", resultJson: '{"items":[1]}' },
                          { name: "redacted", ok: true, latencyMs: 2, resultStatus: "redacted", resultJson: '{"secret":"[redacted]"}' },
                          { name: "required_review_skill", ok: true, latencyMs: 2, resultStatus: "omitted" },
                        ],
                        surfacesRendered: ["table"],
                        canvasPublished: false,
                        judgeScore: 95,
                        judgeGrounded: true,
                        judgeReason: "Grounded in mock output.",
                      },
                    ],
                  },
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response("Not found", { status: 404 });
        },
      },
    );
    expect(evalCode).toBe(EXIT_CODES.OK);
    const out = stdout.join("");
    expect(out).toContain("[PASS] tool-grounded-lookup | judge=95 grounded=true");
    expect(out).toContain("tool ok: search_items (12ms) — mock ok");
    expect(out).toContain('result (complete): {"items":[1]}');
    expect(out).toContain('result (redacted): {"secret":"[redacted]"}');
    expect(out).toContain("result (omitted)");
    expect(out).toContain("surfaces: table");
    const jsonOutput: string[] = [];
    const jsonCode = await runCli(
      ["eval", "--dir", apiDir, "--live", "--json", "--profile", "staging"],
      {
        configDir, env: {},
        io: { stdout: (c) => jsonOutput.push(c), stderr: () => {} },
        fetchImpl: async (input) => {
          if (String(input).endsWith("/v2/partners/specialists")) {
            return Response.json({ data: { specialists: [{ id: "spec_t1", slug: "tool-api-bot" }] } });
          }
          const cases = [{ id: "tool-grounded-lookup", passed: true, toolsCalled: [
            { name: "lookup", ok: true, latencyMs: 1, resultStatus: "complete", resultJson: '{"value":42}' },
            { name: "required_review_skill", ok: true, latencyMs: 1, resultStatus: "omitted" },
          ] }];
          return Response.json({ data: {
            eval: { passed: true, passRate: 1, totalCases: 1, passedCases: 1, caseResults: cases },
            evalRun: { readyToSubmit: true, totalCount: 1, passedCount: 1, cases },
          } });
        },
      },
    );
    expect(jsonCode).toBe(EXIT_CODES.OK);
    expect(JSON.parse(jsonOutput.join("")).results[0].toolsCalled).toMatchObject([
      { resultStatus: "complete", resultJson: '{"value":42}' },
      { resultStatus: "omitted" },
    ]);
  });

  it("scaffolds, validates, and packs --template function-tool bundles", () => {
    const dir = makeTempDir();
    const init = initCommand({
      slug: "margin-helper",
      targetDir: dir,
      template: "function-tool",
    });
    expect(init.filesCreated).toContain("functions/calculate.js");
    const validation = validateCommand({ dir });
    expect(validation.valid).toBe(true);
    expect(validation.filesChecked).toContain("functions/calculate.js");
    const evalResult = {
      slug: "margin-helper",
      roleId: "margin-helper",
      passed: true,
      passRate: 1,
      threshold: 0.9,
      total: 1,
      passedCount: 1,
      failedCount: 0,
      results: [],
    };
    const packed = buildSpecialistBundle(dir, evalResult);
    expect(packed.bundle.files.some((f) => f.path === "functions/calculate.js")).toBe(true);
  });

  it("manages encrypted host-pinned secrets via agenticos secrets set/list/delete without leaking plaintext", async () => {
    const dir = makeTempDir();
    initCommand({ slug: "secrets-spec", targetDir: dir });
    const store = new Map<
      string,
      { name: string; pinnedHost: string; headerName: string; headerPrefix: string; last4: string }
    >();

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (method === "PUT" && url.includes("/secrets/")) {
        const name = url.split("/secrets/").pop()!;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          value: string;
          pinnedHost: string;
          headerName?: string;
          headerPrefix?: string;
        };
        const record = {
          name,
          pinnedHost: body.pinnedHost,
          headerName: body.headerName ?? "Authorization",
          headerPrefix: body.headerPrefix ?? "Bearer ",
          last4: body.value.slice(-4),
        };
        store.set(name, record);
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              created: true,
              secret: { id: "psec_1", ...record, createdAt: 1, updatedAt: 1 },
            },
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      if (method === "GET" && url.endsWith("/secrets")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              specialistId: "spec_1",
              slug: "secrets-spec",
              secrets: [...store.values()].map((r) => ({
                id: "psec_1",
                ...r,
                createdAt: 1,
                updatedAt: 1,
              })),
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (method === "DELETE" && url.includes("/secrets/")) {
        const name = url.split("/secrets/").pop()!;
        store.delete(name);
        return new Response(JSON.stringify({ ok: true, data: { deleted: true, name } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not found", { status: 404 });
    };

    const plaintext = "secret_vendor_token_ZZ99";
    const env = { AGENTICOS_API_KEY: "aosk_test_1234", VENDOR_TOK: plaintext };
    const stdoutSet: string[] = [];
    const setCode = await runCli(
      [
        "secrets",
        "set",
        "VENDOR_API_KEY",
        "--host",
        "api.vendor.example",
        "--value-env",
        "VENDOR_TOK",
        "--dir",
        dir,
      ],
      { io: { stdout: (s) => stdoutSet.push(s), stderr: () => {} }, env, fetchImpl: mockFetch },
    );
    expect(setCode).toBe(EXIT_CODES.OK);
    expect(stdoutSet.join("")).toContain("****ZZ99");
    expect(stdoutSet.join("")).not.toContain(plaintext);

    const stdoutList: string[] = [];
    const listCode = await runCli(["secrets", "list", "--dir", dir], {
      io: { stdout: (s) => stdoutList.push(s), stderr: () => {} },
      env,
      fetchImpl: mockFetch,
    });
    expect(listCode).toBe(EXIT_CODES.OK);
    expect(stdoutList.join("")).toContain("VENDOR_API_KEY");
    expect(stdoutList.join("")).toContain("api.vendor.example");
    expect(stdoutList.join("")).not.toContain(plaintext);

    const stdoutDel: string[] = [];
    const delCode = await runCli(["secrets", "delete", "VENDOR_API_KEY", "--dir", dir], {
      io: { stdout: (s) => stdoutDel.push(s), stderr: () => {} },
      env,
      fetchImpl: mockFetch,
    });
    expect(delCode).toBe(EXIT_CODES.OK);
    expect(stdoutDel.join("")).toContain("Deleted secret");
  });

  it("passes init -> validate -> eval -> publish --dry-run for every starter template", async () => {
    for (const template of INIT_TEMPLATES) {
      const dir = makeTempDir();
      const slug = `tpl-${template}`;
      initCommand({ slug, targetDir: dir, template });

      const validation = validateCommand({ dir });
      expect(validation.valid, `validate failed for template=${template}`).toBe(true);

      const evalResult = await evalCommand({ dir });
      expect(evalResult.passed, `eval failed for template=${template}`).toBe(true);

      const dryRun = await publishCommand({ dir, dryRun: true });
      expect(dryRun.dryRun, `publish --dry-run failed for template=${template}`).toBe(true);
      expect(dryRun.bundleSha256).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it("allows listCommand to return specialists whose summary prose contains 'HTML markup'", async () => {
    const res = await listCommand({
      apiUrl: "https://api.example.test",
      apiKey: "aosk_test_1234",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              specialists: [
                {
                  id: "spec_html_1",
                  slug: "html-markup-helper",
                  roleId: "html-markup-helper",
                  name: "HTML Helper",
                  category: "content",
                  summary: "Generates semantic HTML markup and gross margin tables.",
                  evalSummary: {
                    checks: [
                      {
                        name: "no_internal_cost_leak",
                        ok: true,
                        detail: "No internal cost/markup leaks detected.",
                      },
                    ],
                  },
                  status: "listed",
                  pricingMode: "free_hire",
                  priceCents: 0,
                  currency: "HKD",
                  evalPassed: true,
                  updatedAt: 1797988283533,
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    expect(res.specialists).toHaveLength(1);
    expect(res.specialists[0]?.slug).toBe("html-markup-helper");
  });

  it("preserves offline Chat thread state declarations and rejects network access", () => {
    const dir = makeTempDir();
    initCommand({ slug: "stateful-tool", targetDir: dir, template: "function-tool" });
    const manifestPath = join(dir, MANIFEST_FILENAME);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    const fn = (manifest.functions as Array<Record<string, unknown>>)[0]!;
    fn.threadState = true;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    expect(validateCommand({ dir }).valid).toBe(true);
    expect(loadSpecialistBundle(dir).functions[0]?.threadState).toBe(true);

    fn.allowedHosts = ["example.com"];
    writeFileSync(manifestPath, JSON.stringify(manifest));
    expect(() => validateCommand({ dir })).toThrow(
      "threadState functions cannot declare allowedHosts",
    );

    fn.allowedHosts = [];
    fn.threadState = "true";
    writeFileSync(manifestPath, JSON.stringify(manifest));
    expect(() => validateCommand({ dir })).toThrow("functions.0.threadState");
  });

  it("validates function allowedHosts against SSRF policy", () => {
    const dir = makeTempDir();
    initCommand({ slug: "fx-tool", targetDir: dir, template: "function-tool" });
    const manifestPath = join(dir, MANIFEST_FILENAME);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    const fns = manifest.functions as Array<Record<string, unknown>>;

    fns[0]!.allowedHosts = ["api.frankfurter.app"];
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    expect(validateCommand({ dir }).valid).toBe(true);

    fns[0]!.allowedHosts = ["127.0.0.1"];
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const bad = validateCommand({ dir });
    expect(bad.valid).toBe(false);
    expect(bad.errors.join("\n")).toContain("private or internal");

    fns[0]!.allowedHosts = ["https://api.frankfurter.app/v1"];
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const withScheme = validateCommand({ dir });
    expect(withScheme.valid).toBe(false);
    expect(withScheme.errors.join("\n")).toContain("bare public HTTPS hostname");
  });

  it("fetches and formats anonymized telemetry via logs command in text and --json modes", async () => {
    const seenUrls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      seenUrls.push(String(input));
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            specialistId: "spec_fx_1",
            slug: "fx-helper",
            summary: {
              window: "24h",
              totalRuns: 4,
              doneRuns: 3,
              failedRuns: 1,
              successRate: 75,
              p50LatencyMs: 820,
              p95LatencyMs: 5010,
              avgWeightedTokens: 9200,
              byChannel: { chat: 2, mcp: 1, guest: 1 },
              topErrors: [{ category: "timeout", count: 1 }],
            },
            runs: [
              {
                id: "mrun_1",
                channel: "mcp",
                status: "failed",
                latencyMs: 5010,
                weightedTokens: 4100,
                errorCategory: "timeout",
                createdAt: 1798000000000,
                completedAt: 1798000005010,
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const stdoutText: string[] = [];
    const textCode = await runCli(
      ["logs", "fx-helper", "--window", "24h", "--status", "failed", "--limit", "10"],
      {
        env: { AGENTICOS_API_KEY: "aosk_test_key", AGENTICOS_API_URL: "https://api.example.test" },
        fetchImpl,
        io: { stdout: (c) => stdoutText.push(c), stderr: () => {} },
      },
    );
    expect(textCode).toBe(EXIT_CODES.OK);
    expect(seenUrls[0]).toContain(
      "/v2/partners/specialists/fx-helper/logs?window=24h&status=failed&limit=10",
    );
    expect(stdoutText.join("")).toContain('Logs for "fx-helper" (window=24h)');
    expect(stdoutText.join("")).toContain("success=75%");
    expect(stdoutText.join("")).toContain("error=timeout");

    const stdoutJson: string[] = [];
    const jsonCode = await runCli(["logs", "fx-helper", "--json"], {
      env: { AGENTICOS_API_KEY: "aosk_test_key", AGENTICOS_API_URL: "https://api.example.test" },
      fetchImpl,
      io: { stdout: (c) => stdoutJson.push(c), stderr: () => {} },
    });
    expect(jsonCode).toBe(EXIT_CODES.OK);
    const parsed = JSON.parse(stdoutJson.join("")) as {
      ok: boolean;
      summary: { totalRuns: number };
      runs: Array<{ id: string }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.summary.totalRuns).toBe(4);
    expect(parsed.runs[0]?.id).toBe("mrun_1");
  });

  it("accepts free_hire as a zero-price alias for tokens_only pricing mode", () => {
    const dir = makeTempDir();
    initCommand({ slug: "free-hire-spec", targetDir: dir, template: "basic" });
    const manifestPath = join(dir, MANIFEST_FILENAME);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;

    manifest.pricing = { mode: "free_hire", priceCents: 0, currency: "HKD" };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    expect(validateCommand({ dir }).valid).toBe(true);

    manifest.pricing = { mode: "free_hire", priceCents: 100, currency: "HKD" };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    expect(() => validateCommand({ dir })).toThrow(
      "free_hire pricing mode must set priceCents to 0",
    );
  });

  it("validates and packages a specialist manifest with a bundled miniApp under app/", async () => {
    const dir = makeTempDir("mini-app-bundle");
    mkdirSync(join(dir, "skills"), { recursive: true });
    mkdirSync(join(dir, "app"), { recursive: true });
    writeFileSync(join(dir, "prompt.md"), "# Utility Specialist\nHelp users with their files.\n");
    writeFileSync(join(dir, "skills/main.md"), "# Main\nAssist with outputs.\n");
    writeFileSync(
      join(dir, "evals.json"),
      JSON.stringify({
        passThreshold: 0.9,
        cases: [{ id: "e1", input: "Help me", assert: { contains: ["Mini-App"] } }],
      }),
    );
    writeFileSync(
      join(dir, "app/index.html"),
      "<!doctype html><html><body><h1>Tool</h1><script>window.agenticosCanvas?.sendAction('analyze',{ok:true},'Analyze');</script></body></html>",
    );
    writeFileSync(
      join(dir, "agenticos.specialist.json"),
      JSON.stringify({
        slug: "sample-mini-app",
        roleId: "sample-mini-app",
        name: "Sample Mini-App",
        category: "productivity",
        summary: "Test specialist bundling a client-side Mini-App.",
        promptFile: "prompt.md",
        skills: ["skills/main.md"],
        tools: [],
        miniApp: {
          title: "Sample Tool",
          titleZh: "範例工具",
          entry: "app/index.html",
          autoOpen: true,
        },
        memory: { thread: true, longTerm: true, bundle: true },
        pricing: { mode: "tokens_only", priceCents: 0, currency: "HKD" },
        evalsFile: "evals.json",
      }),
    );

    const validated = validateCommand({ dir });
    expect(validated.valid).toBe(true);
    expect(validated.filesChecked).toContain("app/index.html");

    const bundled = buildSpecialistBundle(dir, {
      passed: true,
      passRate: 1,
      threshold: 0.9,
      total: 1,
      passedCount: 1,
      failedCount: 0,
      results: [],
    });
    expect(bundled.bundle.manifest.miniApp).toEqual({
      title: "Sample Tool",
      titleZh: "範例工具",
      entry: "app/index.html",
      autoOpen: true,
    });
    expect(bundled.bundle.files.some((file) => file.path === "app/index.html")).toBe(true);
  });

  it("rejects Canvas schema union type arrays and unescaped '<' in canvas-data, and accepts anyOf", () => {
    const dir = makeTempDir("aos-canvas-schema-");
    initCommand({ slug: "canvas-schema-bot", targetDir: dir, template: "canvas-report" });

    const tplPath = join(dir, "templates/report.html");
    const makeHtml = (schemaObj: unknown, dataObj: unknown) =>
      [
        "<!doctype html><html><body>",
        `<script type="application/json" id="canvas-schema">${JSON.stringify(schemaObj)}</script>`,
        `<script type="application/json" id="canvas-data">${JSON.stringify(dataObj)}</script>`,
        "</body></html>",
      ].join("\n");

    const invalidUnionSchema = {
      collection: "rows",
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["rows"],
        properties: {
          rows: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                price: { type: ["number", "null"] },
              },
            },
          },
        },
      },
    };
    writeFileSync(tplPath, makeHtml(invalidUnionSchema, { rows: [{ price: null }] }), "utf8");
    const unionResult = validateCommand({ dir });
    expect(unionResult.valid).toBe(false);
    expect(unionResult.errors.some((e) => e.includes("anyOf"))).toBe(true);

    const validAnyOfSchema = {
      collection: "rows",
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["rows"],
        properties: {
          rows: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                price: { anyOf: [{ type: "number" }, { type: "null" }] },
                note: { type: "string" },
              },
            },
          },
        },
      },
    };
    writeFileSync(
      tplPath,
      makeHtml(validAnyOfSchema, { rows: [{ price: null, note: "<b>unsafe</b>" }] }),
      "utf8",
    );
    const ltResult = validateCommand({ dir });
    expect(ltResult.valid).toBe(false);
    expect(ltResult.errors.some((e) => e.includes("\\u003c"))).toBe(true);

    writeFileSync(
      tplPath,
      makeHtml(validAnyOfSchema, { rows: [{ price: 42.5, note: "clean" }] }),
      "utf8",
    );
    const okResult = validateCommand({ dir });
    expect(okResult.valid).toBe(true);
    expect(okResult.errors).toEqual([]);
  });

  it("emits non-blocking warnings for summary > 200 chars and external tool hosts across validate, publish, and CLI", async () => {
    const dir = makeTempDir("aos-cli-warnings-");
    const initOut: string[] = [];
    const initCode = await runCli(["init", "warn-bot", "--dir", dir, "--template", "tool-api"], {
      io: { stdout: (c) => initOut.push(c), stderr: () => {} },
    });
    expect(initCode).toBe(EXIT_CODES.OK);
    expect(initOut.join("")).toContain("agenticos secrets set");

    const manifestPath = join(dir, MANIFEST_FILENAME);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    manifest.summary = "A".repeat(205);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

    const validated = validateCommand({ dir });
    expect(validated.valid).toBe(true);
    expect(validated.warnings).toContainEqual(expect.stringContaining("No local avatar"));
    expect(validated.warnings.some((w) => w.includes(">200"))).toBe(true);
    expect(validated.warnings.some((w) => w.includes("api.example.com"))).toBe(true);
    expect(validated.warnings.some((w) => w.includes("Tier 2 bundled functions[]"))).toBe(true);

    const valOut: string[] = [];
    const valCode = await runCli(["validate", "--dir", dir], {
      io: { stdout: (c) => valOut.push(c), stderr: () => {} },
    });
    expect(valCode).toBe(EXIT_CODES.OK);
    expect(valOut.join("")).toContain("Warnings:");

    const dryRun = await publishCommand({ dir, dryRun: true });
    expect(dryRun.warnings).toEqual([
      ...validated.warnings,
      expect.stringContaining("not scored locally"),
    ]);
  });

  it("validates tools[].billing bounds and preserves billing in deterministic publish bundles", async () => {
    const dir = makeTempDir("aos-tool-billing-");
    initCommand({ slug: "tool-billing-bot", targetDir: dir, template: "tool-api" });
    const manifestPath = join(dir, MANIFEST_FILENAME);
    const baseManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      tools: Array<Record<string, unknown>>;
    };

    // Valid billing block survives validate + bundle
    baseManifest.tools[0]!.billing = {
      mode: "per_call",
      maxFeeTokens: 150_000,
      defaultFeeTokens: 50_000,
    };
    writeFileSync(manifestPath, `${JSON.stringify(baseManifest, null, 2)}\n`, "utf8");
    expect(validateCommand({ dir }).valid).toBe(true);
    const bundled = buildSpecialistBundle(dir, {
      passed: true,
      passRate: 1,
      threshold: 0.9,
      total: 1,
      passedCount: 1,
      failedCount: 0,
      results: [],
    });
    expect(bundled.bundle.manifest.tools[0]).toMatchObject({
      billing: { mode: "per_call", maxFeeTokens: 150_000, defaultFeeTokens: 50_000 },
    });

    // defaultFeeTokens > maxFeeTokens rejected
    baseManifest.tools[0]!.billing = {
      mode: "per_call",
      maxFeeTokens: 50_000,
      defaultFeeTokens: 100_000,
    };
    writeFileSync(manifestPath, `${JSON.stringify(baseManifest, null, 2)}\n`, "utf8");
    expect(() => validateCommand({ dir })).toThrow(/defaultFeeTokens/i);

    // maxFeeTokens > 5_000_000 rejected
    baseManifest.tools[0]!.billing = { mode: "per_call", maxFeeTokens: 6_000_000 };
    writeFileSync(manifestPath, `${JSON.stringify(baseManifest, null, 2)}\n`, "utf8");
    expect(() => validateCommand({ dir })).toThrow();
  });

  it("scaffolds --template mini-app with app/index.html and roundtrips via pull", async () => {
    const dir = makeTempDir("mini-app-init");
    const initRes = initCommand({
      slug: "mini-calc",
      name: "Mini Calc",
      targetDir: dir,
      template: "mini-app",
    });
    expect(initRes.filesCreated).toContain("app/index.html");
    expect(initRes.manifest.miniApp?.entry).toBe("app/index.html");
    expect(validateCommand({ dir }).valid).toBe(true);
    const evalRes = await evalCommand({ dir });
    expect(evalRes.passed).toBe(true);
    const dryRun = await publishCommand({ dir, dryRun: true });
    expect(dryRun.dryRun).toBe(true);

    const miniHtml = readFileSync(join(dir, "app/index.html"), "utf8");
    expect(miniHtml).not.toMatch(/\blocalStorage\b|\bsessionStorage\b|\bwindow\.open\b/);

    const pullDir = makeTempDir("mini-app-pull");
    const pulled = await pullCommand({
      slug: "mini-calc",
      dir: pullDir,
      force: true,
      apiUrl: "https://api.example.test",
      apiKey: "aosk_test_1234",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              specialistId: "spec_mini_1",
              slug: "mini-calc",
              roleId: "mini-calc",
              name: "Mini Calc",
              status: "draft",
              hasUnpublishedDraft: true,
              manifest: initRes.manifest,
              files: [
                {
                  path: "prompts/system.md",
                  content: readFileSync(join(dir, "prompts/system.md"), "utf8"),
                },
                {
                  path: "skills/checklist.md",
                  content: readFileSync(join(dir, "skills/checklist.md"), "utf8"),
                },
                { path: "app/index.html", content: miniHtml },
                {
                  path: "evals/smoke.json",
                  content: readFileSync(join(dir, "evals/smoke.json"), "utf8"),
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(pulled.manifest.miniApp?.entry).toBe("app/index.html");
    expect(pulled.filesWritten).toContain("app/index.html");
    expect(readFileSync(join(pullDir, "app/index.html"), "utf8")).toBe(miniHtml);
  });

  it("accepts valid optional listing metadata and rejects invalid pairedSlugs or unknown keys", async () => {
    const dir = makeTempDir("aos-cli-listing-");
    const initCode = await runCli(["init", "listing-bot", "--dir", dir], {
      io: { stdout: () => {}, stderr: () => {} },
    });
    expect(initCode).toBe(EXIT_CODES.OK);

    const manifestPath = join(dir, MANIFEST_FILENAME);
    const base = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    base.listing = {
      searchAliases: ["onboarding drill", "新人入職訓練"],
      pairedSlugs: ["hr-ops", "hk-hr-employment-advisor"],
      en: {
        metaTitle: "Listing Bot | AgenticOS",
        metaDescription: "Self-serve SEO listing metadata.",
        outputLabel: "Day-1 drill & SOP",
        cardLabel: "Onboarding",
        workedExample: {
          job: "Build a cafe drill",
          prompt: "Draft a 4-item cafe drill.",
          summary: "Covers allergies and opening order.",
          source: "Fictional handbook notes.",
          result: "4-item drill built.",
          exception: "Training reference only.",
          check: "Verify against shop rules.",
          steps: [
            ["Extract rules", "Identify Red Lines."],
            ["Generate drill", "Build interactive cards."],
          ],
        },
        faqs: [{ q: "Do hires need accounts?", a: "No sign-in needed for standard links." }],
      },
      zhHk: {
        outputLabel: "入職演練與守則",
        cardLabel: "入職演練",
      },
    };
    writeFileSync(manifestPath, `${JSON.stringify(base, null, 2)}\n`, "utf8");
    expect(validateCommand({ dir }).valid).toBe(true);

    const bad = structuredClone(base) as { listing: Record<string, unknown> };
    bad.listing.pairedSlugs = ["INVALID SLUG"];
    bad.listing.extraKey = true;
    writeFileSync(manifestPath, `${JSON.stringify(bad, null, 2)}\n`, "utf8");
    expect(() => validateCommand({ dir })).toThrow(/pairedSlugs|Unrecognized/i);
  });

  it("auto-transpiles zero-config TypeScript functions/*.ts during validate and bundle", async () => {
    const dir = makeTempDir("aos-ts-fn-");
    initCommand({
      slug: "ts-fn-bot",
      name: "TS Fn Bot",
      targetDir: dir,
      template: "function-tool",
    });

    const manifestPath = join(dir, MANIFEST_FILENAME);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      functions: Array<{ name: string; description: string; entry: string }>;
    };
    const tsSource = [
      `import type { Foo } from "./missing-type-only.js";`,
      `interface QuoteInput { amount: number; rate: number; }`,
      `enum RoundMode { HalfUp = 1 }`,
      `export default async function run(args: QuoteInput): Promise<{ total: number; mode: number }> {`,
      `  const unused = null as unknown as Foo | null;`,
      `  void unused;`,
      `  return { total: Math.round(args.amount * args.rate * 100) / 100, mode: RoundMode.HalfUp };`,
      `}`,
    ].join("\n");
    writeFileSync(join(dir, "functions/quote.ts"), tsSource, "utf8");
    manifest.functions = [
      {
        name: "quote_ts",
        description: "Calculate FX quote in TypeScript.",
        entry: "functions/quote.ts",
      },
    ];
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

    const validation = validateCommand({ dir });
    expect(validation.errors).toEqual([]);
    expect(validation.valid).toBe(true);
    expect(validation.filesChecked).toContain("functions/quote.ts");

    const evalRes = await evalCommand({ dir });
    expect(evalRes.passed).toBe(true);
    const packed = buildSpecialistBundle(dir, evalRes);
    expect(packed.bundle.manifest.functions?.[0]?.entry).toBe("functions/quote.js");
    const bundledFn = packed.bundle.files.find((f) => f.path === "functions/quote.js");
    expect(bundledFn).toBeDefined();
    expect(bundledFn?.content).not.toContain("interface QuoteInput");
    expect(bundledFn?.content).not.toContain(": QuoteInput");
    expect(bundledFn?.content).not.toContain("as unknown as Foo");
    expect(bundledFn?.content).toContain("export default async function run");
    expect(packed.bundle.files.some((f) => f.path === "functions/quote.ts")).toBe(false);

    const dryRun = await publishCommand({ dir, dryRun: true });
    expect(dryRun.dryRun).toBe(true);

    // Reject duplicate compiled entry (functions/quote.ts + functions/quote.js)
    writeFileSync(
      join(dir, "functions/quote.js"),
      "export default () => ({ total: 0 });\n",
      "utf8",
    );
    manifest.functions.push({
      name: "quote_js",
      description: "Collides with compiled quote.ts",
      entry: "functions/quote.js",
    });
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    const collision = validateCommand({ dir });
    expect(collision.valid).toBe(false);
    expect(collision.errors.some((e) => /Duplicate compiled function entry/i.test(e))).toBe(true);

    // Reject secret inside .ts source
    manifest.functions = [
      {
        name: "secret_ts",
        description: "Embedded secret check",
        entry: "functions/quote.ts",
      },
    ];
    writeFileSync(
      join(dir, "functions/quote.ts"),
      `export default function run(a: string): string { return "sk-live-1234567890abcdef" + a; }\n`,
      "utf8",
    );
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    const secretCheck = validateCommand({ dir });
    expect(secretCheck.valid).toBe(false);
    expect(secretCheck.findings.length).toBeGreaterThan(0);

    // 40 KiB compiled JS output now passes under raised 256 KiB single-function cap
    writeFileSync(
      join(dir, "functions/quote.ts"),
      `export default function run(): string { return "${"x".repeat(40_000)}"; }\n`,
      "utf8",
    );
    const mediumOk = validateCommand({ dir });
    expect(mediumOk.valid).toBe(true);

    // Reject >256 KiB compiled JS output
    writeFileSync(
      join(dir, "functions/quote.ts"),
      `export default function run(): string { return "${"x".repeat(263_000)}"; }\n`,
      "utf8",
    );
    const oversized = validateCommand({ dir });
    expect(oversized.valid).toBe(false);
    expect(oversized.errors.some((e) => /262144 bytes/.test(e))).toBe(true);

    // Reject invalid TypeScript syntax
    writeFileSync(
      join(dir, "functions/quote.ts"),
      `export default function run( { broken syntax :::\n`,
      "utf8",
    );
    const syntaxErr = validateCommand({ dir });
    expect(syntaxErr.valid).toBe(false);
    expect(syntaxErr.errors.some((e) => /Failed to transpile/i.test(e))).toBe(true);
  });

  it("formats per-tool and per-function reliability metrics in logs output", () => {
    const output = formatLogsReport({
      specialistId: "spec_1",
      slug: "fx-advisor",
      summary: {
        window: "7d",
        totalRuns: 5,
        doneRuns: 4,
        failedRuns: 1,
        successRate: 80,
        p50LatencyMs: 900,
        p95LatencyMs: 4200,
        avgWeightedTokens: 5100,
        byChannel: { chat: 3, mcp: 1, guest: 1 },
        topErrors: [{ category: "timeout", count: 1 }],
        toolMetrics: [
          {
            toolName: "quote_fx",
            toolKind: "function",
            totalCalls: 4,
            okCalls: 4,
            failedCalls: 0,
            successRate: 100,
            p50LatencyMs: 250,
            p95LatencyMs: 390,
            topErrorCategory: null,
          },
          {
            toolName: "lookup_fee",
            toolKind: "tool",
            totalCalls: 2,
            okCalls: 1,
            failedCalls: 1,
            successRate: 50,
            p50LatencyMs: 1100,
            p95LatencyMs: 5000,
            topErrorCategory: "timeout",
          },
        ],
      },
      runs: [],
    });
    expect(output).toContain("Tools & functions:");
    expect(output).toContain("quote_fx [function]  calls=4  ok=100%  p50=250ms  p95=390ms");
    expect(output).toContain(
      "lookup_fee [tool]  calls=2  ok=50%  p50=1100ms  p95=5000ms  err=timeout",
    );
  });

  it("requires all hosted cases and rejects incomplete and inconsistent receipts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agenticos-cli-live-cap-"));
    tempDirs.push(dir);
    const { manifest } = initCommand({ targetDir: dir, slug: "live-cap-spec", template: "basic" });
    const evalsPath = join(dir, manifest.evalsFile ?? "evals.json");
    const cases = Array.from({ length: 11 }, (_, idx) => ({
      id: `case-${idx + 1}`,
      input: `Check prompt ${idx + 1}`,
      assert: { minLength: 1 },
    }));
    writeFileSync(evalsPath, JSON.stringify({ passThreshold: 1, cases }, null, 2), "utf8");

    let returnedCases = cases.map((c) => ({ id: c.id, passed: true, replyPreview: "ok" }));
    let serverPassed = true;
    let readyToSubmit = true;
    let toolEvidence: Record<string, unknown> | undefined;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/v2/partners/specialists")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              specialists: [{ id: "spec_cap_1", slug: "live-cap-spec", roleId: "live-cap-spec" }],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v2/partners/specialists/spec_cap_1/eval")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              eval: {
                passed: serverPassed, passRate: 1, totalCases: 11, passedCases: 11,
                caseResults: returnedCases,
              },
              evalRun: {
                readyToSubmit, totalCount: 11, passedCount: 11,
                modelLabel: "test-model",
                totalTokensUsed: 120,
                cases: returnedCases.map((entry, index) => ({
                  ...entry, ...(index === 0 && toolEvidence ? { toolsCalled: [toolEvidence] } : {}),
                })),
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(["eval", "--live", "--dir", dir], {
      env: {
        AGENTICOS_API_KEY: "aosk_test_cap",
        AGENTICOS_API_URL: "https://api.example.test",
      },
      fetchImpl: mockFetch,
      io: {
        stdout: (chunk: string) => stdout.push(chunk),
        stderr: (chunk: string) => stderr.push(chunk),
      },
    });

    expect(code).toBe(EXIT_CODES.OK);
    expect(stdout.join("")).toContain("11/11");
    expect(stderr.join("")).not.toContain("skipped");
    for (const bad of [
      returnedCases.slice(0, 10),
      [...returnedCases, { id: "extra", passed: true, replyPreview: "ok" }],
      [...returnedCases.slice(0, 10), returnedCases[0]!],
    ]) {
      returnedCases = bad;
      await expect(evalCommand({ dir, live: true, apiKey: "key", fetchImpl: mockFetch })).rejects.toThrow(/cover all saved cases/);
    }
    returnedCases = cases.map((c) => ({ id: c.id, passed: true, replyPreview: "ok" }));
    for (const evidence of [
      { name: "lookup", ok: true, latencyMs: 1 },
      { name: "lookup", ok: true, latencyMs: 1, resultStatus: "omitted" },
      { name: "lookup", ok: true, latencyMs: 1, resultStatus: "complete", resultJson: "invalid" },
    ]) {
      toolEvidence = evidence;
      await expect(evalCommand({ dir, live: true, apiKey: "key", fetchImpl: mockFetch })).rejects.toThrow(/tool evidence/);
      serverPassed = false;
      expect((await evalCommand({ dir, live: true, apiKey: "key", fetchImpl: mockFetch })).passed).toBe(false);
      serverPassed = true;
    }
    toolEvidence = undefined;
    for (const flags of [[false, true], [true, false]]) {
      [serverPassed, readyToSubmit] = flags as [boolean, boolean];
      expect((await evalCommand({ dir, live: true, apiKey: "key", fetchImpl: mockFetch })).passed).toBe(false);
    }
  });

  it("skips dummy local static eval on publish --draft and --live while still enforcing local validate", async () => {
    const dir = makeTempDir("aos-skip-local-eval-");
    initCommand({ slug: "real-math-bot", targetDir: dir, template: "function-tool" });
    writeFileSync(
      join(dir, "evals/smoke.json"),
      JSON.stringify(
        {
          passThreshold: 0.9,
          cases: [
            {
              id: "real-calc",
              input: "Calculate 3 items at 60 each",
              assert: { contains: ["180"] },
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    // Plain dry-run still runs local static eval and blocks on non-stub assertions
    await expect(publishCommand({ dir, dryRun: true })).rejects.toThrow(
      /Publish blocked by eval gate/,
    );

    let uploadBody: Record<string, unknown> | null = null;
    let incompleteReceipt = false;
    const calledUrls: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      calledUrls.push(url);
      if (url.endsWith("/v2/partners/specialists")) {
        uploadBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            ok: true,
            id: "spec_math_1",
            data: { specialist: { id: "spec_math_1", evalPassed: false } },
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v2/partners/specialists/spec_math_1/eval")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              eval: { passed: true, passRate: 1, totalCases: 1, passedCases: 1, caseResults: [{ id: "real-calc", passed: true }] },
              evalRun: { readyToSubmit: true, totalCount: 1, passedCount: 1, cases: incompleteReceipt ? [] : [{ id: "real-calc", passed: true }] },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/v2/partners/specialists/spec_math_1/submit")) {
        return new Response(
          JSON.stringify({ ok: true, id: "spec_math_1", status: "pending_review" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    // --draft skips dummy local eval, deduplicates bundle.manifest, and succeeds
    const draftRes = await publishCommand({
      dir,
      draft: true,
      apiUrl: "https://api.example.test",
      apiKey: "aosk_live_draft1234",
      fetchImpl: mockFetch,
    });
    expect(draftRes.status).toBe("draft");
    expect(draftRes.evalSummary.skippedLocal).toBe(true);
    expect(
      (uploadBody as { bundle?: { manifest?: unknown } } | null)?.bundle?.manifest,
    ).toBeUndefined();

    // --live skips dummy local eval and relies on real server-side live eval
    const liveRes = await publishCommand({
      dir,
      live: true,
      apiUrl: "https://api.example.test",
      apiKey: "aosk_live_pub1234",
      fetchImpl: mockFetch,
    });
    expect(liveRes.status).toBe("pending_review");
    expect(liveRes.evalSummary.passedCount).toBe(1);
    expect(liveRes.evalSummary.total).toBe(1);
    expect(calledUrls.some((u) => u.endsWith("/spec_math_1/eval"))).toBe(true);

    incompleteReceipt = true;
    const submitsBefore = calledUrls.filter((u) => u.endsWith("/submit")).length;
    await expect(publishCommand({
      dir, live: true, apiUrl: "https://api.example.test", apiKey: "key", fetchImpl: mockFetch,
    })).rejects.toThrow(/cover all saved cases/);
    expect(calledUrls.filter((u) => u.endsWith("/submit"))).toHaveLength(submitsBefore);
    // Local schema/security validate STILL blocks --draft and --live when a secret is leaked
    writeFileSync(
      join(dir, "prompts/system.md"),
      "Do not leak sk-live-secret1234567890abcdef",
      "utf8",
    );
    await expect(
      publishCommand({
        dir,
        draft: true,
        apiUrl: "https://api.example.test",
        apiKey: "aosk_live_draft1234",
        fetchImpl: mockFetch,
      }),
    ).rejects.toThrow(/Specialist validation failed/);
  });

  it("surfaces API error messages via readApiErrorMessage across publish, pull, and train", async () => {
    const dir = makeTempDir("aos-api-errors-");
    initCommand({ slug: "err-bot", targetDir: dir });

    await expect(
      publishCommand({
        dir,
        draft: true,
        apiUrl: "https://api.example.test",
        apiKey: "aosk_live_err1234",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              ok: false,
              error: { code: "payload_too_large", message: "Request body exceeds 1 MiB cap." },
            }),
            { status: 413, headers: { "Content-Type": "application/json" } },
          ),
      }),
    ).rejects.toThrow(/Request body exceeds 1 MiB cap\./);

    await expect(
      pullCommand({
        slug: "err-bot",
        dir: join(dir, "out"),
        apiUrl: "https://api.example.test",
        apiKey: "aosk_live_err1234",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              ok: false,
              error: { code: "not_found", message: "Specialist err-bot was not found." },
            }),
            { status: 404, headers: { "Content-Type": "application/json" } },
          ),
      }),
    ).rejects.toThrow(/Specialist err-bot was not found\./);

    await expect(
      trainCommand({
        feedback: "Improve greeting",
        dir,
        apiUrl: "https://api.example.test",
        apiKey: "aosk_live_err1234",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              ok: false,
              error: { code: "rate_limited", message: "Trainer cooldown active for 30s." },
            }),
            { status: 429, headers: { "Content-Type": "application/json" } },
          ),
      }),
    ).rejects.toThrow(/Trainer cooldown active for 30s\./);
  });

  it("roundtrips listing, pricing.plans (tasksIncluded), avatar binary, and presentation metadata on pull without orphan files", async () => {
    const workspace = makeTempDir("aos-pull-rt-");
    const existingDir = join(workspace, "existing-init");
    initCommand({ slug: "roundtrip-pro", targetDir: existingDir, name: "Roundtrip Pro" });
    const pngBytes = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
      "hex",
    );

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (
        url.endsWith(
          "/v2/partners/specialists/roundtrip-pro/bundle?includeCapabilities=1&welcome=1",
        )
      ) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              specialistId: "spec_rt_1",
              slug: "roundtrip-pro",
              roleId: "roundtrip-pro",
              name: "Roundtrip Pro",
              status: "listed",
              hasUnpublishedDraft: false,
              avatar: {
                path: "assets/logo.png",
                url: "/v2/partners/specialists/roundtrip-pro/avatar",
                publicUrl: "/v2/marketplace/specialists/roundtrip-pro/avatar?v=avatar-abc.png",
                contentType: "image/png",
              },
              manifest: {
                slug: "roundtrip-pro",
                roleId: "roundtrip-pro",
                name: "Roundtrip Pro",
                version: "1.2.0",
                category: "business",
                publisherName: "Acme Studio",
                publisherUrl: "https://acme.example.hk",
                sampleShareId: "sh_0123456789abcdef01234567",
                summary: "Roundtrip verification specialist.",
                promptFile: "prompt.md",
                skills: ["skills/checklist.md"],
                tools: [],
                memory: { thread: true, longTerm: true, bundle: true },
                listing: {
                  searchAliases: ["roundtrip", "資料同步"],
                  pairedSlugs: ["invoice-maker"],
                  en: {
                    metaTitle: "Roundtrip Pro | AgenticOS",
                    cardLabel: "Roundtrip",
                    sampleShareId: "sh_abcdef0123456789abcd",
                  },
                  zhHk: { sampleShareId: "sh_0123456789abcdef0123456789abcdef" },
                },
                pricing: {
                  mode: "per_task",
                  priceCents: 3900,
                  currency: "HKD",
                  plans: [
                    {
                      mode: "per_task",
                      priceCents: 3900,
                      currency: "HKD",
                      isDefault: true,
                      tasksIncluded: 5,
                    },
                  ],
                },
                evalsFile: "evals.json",
              },
              files: [
                { path: "prompt.md", content: "# Roundtrip Pro\nUpdated prompt from server.\n" },
                { path: "skills/checklist.md", content: "# Checklist\n- Verify roundtrip.\n" },
                {
                  path: "evals.json",
                  content: JSON.stringify({
                    passThreshold: 0.8,
                    cases: [
                      {
                        id: "c1",
                        input: "Check",
                        assert: { contains: ["Roundtrip Pro"] },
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
      if (url.endsWith("/v2/partners/specialists/roundtrip-pro/avatar")) {
        return new Response(pngBytes, {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      }
      return new Response("Not found", { status: 404 });
    };

    // Pulling with --force into existing init directory preserves prompts/system.md & evals/smoke.json (no orphan prompt.md/evals.json)
    const pulled = await pullCommand({
      slug: "roundtrip-pro",
      dir: existingDir,
      force: true,
      apiUrl: "https://api.example.test",
      apiKey: "aosk_live_pull1234",
      fetchImpl: mockFetch,
    });
    expect(pulled.manifest.promptFile).toBe("prompts/system.md");
    expect(pulled.manifest.evalsFile).toBe("evals/smoke.json");
    expect(pulled.manifest.avatar).toBe("assets/logo.png");
    expect(pulled.manifest.publisherName).toBe("Acme Studio");
    expect(pulled.manifest.publisherUrl).toBe("https://acme.example.hk");
    expect(pulled.manifest.sampleShareId).toBe("sh_0123456789abcdef01234567");
    expect(pulled.manifest.listing?.searchAliases).toEqual(["roundtrip", "資料同步"]);
    expect(pulled.manifest.listing?.en?.sampleShareId).toBe("sh_abcdef0123456789abcd");
    expect(pulled.manifest.listing?.zhHk?.sampleShareId).toBe(
      "sh_0123456789abcdef0123456789abcdef",
    );
    expect(pulled.manifest.pricing.plans?.[0]?.tasksIncluded).toBe(5);
    expect(existsSync(join(existingDir, "prompt.md"))).toBe(false);
    expect(existsSync(join(existingDir, "evals.json"))).toBe(false);
    expect(readFileSync(join(existingDir, "prompts/system.md"), "utf8")).toContain(
      "Updated prompt from server.",
    );
    expect(readFileSync(join(existingDir, "assets/logo.png"))).toEqual(pngBytes);
    expect(validateCommand({ dir: existingDir }).valid).toBe(true);

    for (const sampleShareId of [
      "https://example.test/sh_0123456789abcdef0123",
      "sh_0123456789abcdef012",
      "sh_ABCDEF0123456789abcd",
      "sh_abcdef0123456789abcdef01234567890",
    ]) {
      expect(
        specialistManifestSchema.safeParse({
          ...pulled.manifest,
          listing: { en: { sampleShareId } },
        }).success,
      ).toBe(false);
    }

    // Invalid presentation fields are rejected by specialistManifestSchema
    expect(
      specialistManifestSchema.safeParse({
        ...pulled.manifest,
        publisherName: "owner@example.com",
      }).success,
    ).toBe(false);
    expect(
      specialistManifestSchema.safeParse({
        ...pulled.manifest,
        publisherUrl: "http://localhost:3000",
      }).success,
    ).toBe(false);
    expect(
      specialistManifestSchema.safeParse({
        ...pulled.manifest,
        sampleShareId: "not_a_share_id",
      }).success,
    ).toBe(false);
  });

  it("bundles local relative-import helpers (.ts/.mjs/.json), enforces 512 KiB total function cap, and executes agenticos fn test locally and --live", async () => {
    const dir = makeTempDir("aos-fn-bundle-");
    initCommand({
      slug: "bundled-calc",
      targetDir: dir,
      name: "Bundled Calc",
      template: "function-tool",
    });

    mkdirSync(join(dir, "functions/helpers"), { recursive: true });
    writeFileSync(
      join(dir, "functions/helpers/rates.json"),
      JSON.stringify({ taxRate: 0.08, discountCap: 25 }),
      "utf8",
    );
    writeFileSync(
      join(dir, "functions/helpers/math.ts"),
      [
        'import rates from "./rates.json";',
        "export const DEFAULT_TAX = rates.taxRate;",
        "export function round2(n: number): number {",
        "  return Number(n.toFixed(2));",
        "}",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(dir, "functions/quote.ts"),
      [
        'import { DEFAULT_TAX, round2 } from "./helpers/math.ts";',
        'import rates from "./helpers/rates.json";',
        "export function run(input: { amount: number }) {",
        '  console.log("calc", input.amount);',
        "  const tax = round2(input.amount * DEFAULT_TAX);",
        "  return { subtotal: input.amount, tax, total: round2(input.amount + tax), cap: rates.discountCap };",
        "}",
        "export default run;",
      ].join("\n"),
      "utf8",
    );

    const manifestPath = join(dir, MANIFEST_FILENAME);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      functions: Array<Record<string, unknown>>;
    };
    manifest.functions = [
      {
        name: "compute_quote",
        description: "Compute taxed quote with local helpers.",
        entry: "functions/quote.ts",
        billing: { mode: "per_call", maxFeeTokens: 2000, defaultFeeTokens: 500 },
      },
    ];
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

    const validation = validateCommand({ dir });
    expect(validation.valid).toBe(true);
    expect(validation.filesChecked).toContain("functions/helpers/math.ts");
    expect(validation.filesChecked).toContain("functions/helpers/rates.json");

    const bundled = bundlePartnerFunction(dir, "functions/quote.ts");
    expect(bundled.bundled).toBe(true);
    expect(bundled.transpiled).toBe(true);
    expect(bundled.code).not.toContain("./helpers/math.ts");

    // Local VM execution matches partner-functions.ts harness
    const localRun = await fnTestCommand({
      name: "compute_quote",
      argsJson: '{"amount": 250}',
      dir,
    });
    expect(localRun.mode).toBe("local");
    expect(localRun.ok).toBe(true);
    expect(localRun.value).toEqual({ subtotal: 250, tax: 20, total: 270, cap: 25 });
    expect(localRun.logs).toEqual(["calc 250"]);

    // Remote --live execution posts bundled code to /v2/partners/studio/specialists/:id/functions/test
    const postedBodies: Array<Record<string, unknown>> = [];
    const liveRun = await fnTestCommand({
      name: "compute_quote",
      argsJson: '{"amount": 100}',
      live: true,
      dir,
      apiUrl: "https://api.example.test",
      apiKey: "aosk_live_fntest1234",
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/v2/partners/specialists")) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: { specialists: [{ id: "spec_fn_1", slug: "bundled-calc" }] },
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/v2/partners/studio/specialists/spec_fn_1/functions/test")) {
          postedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                ok: true,
                value: { subtotal: 100, tax: 8, total: 108, cap: 25 },
                logs: ["calc 100"],
                content: "ok",
                latencyMs: 12,
              },
            }),
            { status: 200 },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    });
    expect(liveRun.mode).toBe("live");
    expect(liveRun.ok).toBe(true);
    expect(liveRun.value).toEqual({ subtotal: 100, tax: 8, total: 108, cap: 25 });
    expect(postedBodies[0]?.name).toBe("compute_quote");
    expect(typeof postedBodies[0]?.code).toBe("string");

    // Secrets inside local helper files are caught by validateCommand
    writeFileSync(
      join(dir, "functions/helpers/math.ts"),
      'export const DEFAULT_TAX = 0.08; export const LEAK = "sk-live-secret1234567890"; export const round2 = (n: number) => n;\n',
      "utf8",
    );
    const leaked = validateCommand({ dir });
    expect(leaked.valid).toBe(false);
    expect(leaked.findings.length).toBeGreaterThan(0);

    // Reject bare/external npm imports clearly
    writeFileSync(
      join(dir, "functions/helpers/math.ts"),
      'import lodash from "lodash"; export const DEFAULT_TAX = 0.08; export const round2 = (n: number) => lodash.round(n);\n',
      "utf8",
    );
    const bareErr = validateCommand({ dir });
    expect(bareErr.valid).toBe(false);
    expect(bareErr.errors.some((e) => /External or bare import/i.test(e))).toBe(true);

    // Enforce 512 KiB total cap across multiple <=256 KiB functions
    writeFileSync(
      join(dir, "functions/big1.js"),
      `export default () => "${"a".repeat(220_000)}";\n`,
      "utf8",
    );
    writeFileSync(
      join(dir, "functions/big2.js"),
      `export default () => "${"b".repeat(220_000)}";\n`,
      "utf8",
    );
    writeFileSync(
      join(dir, "functions/big3.js"),
      `export default () => "${"c".repeat(120_000)}";\n`,
      "utf8",
    );
    manifest.functions = [
      { name: "big1", description: "Big 1", entry: "functions/big1.js" },
      { name: "big2", description: "Big 2", entry: "functions/big2.js" },
      { name: "big3", description: "Big 3", entry: "functions/big3.js" },
    ];
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    const totalCapCheck = validateCommand({ dir });
    expect(totalCapCheck.valid).toBe(false);
    expect(totalCapCheck.errors.some((e) => /524288/.test(e))).toBe(true);
  });

  it("validates, uploads, and pulls miniApp.assets[] binaries with strict MIME/magic-byte checks", async () => {
    const dir = makeTempDir("aos-miniapp-assets-");
    initCommand({
      slug: "wasm-studio",
      targetDir: dir,
      name: "WASM Studio",
      template: "mini-app",
    });

    const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const svgContent =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>';
    mkdirSync(join(dir, "app/assets"), { recursive: true });
    writeFileSync(join(dir, "app/assets/engine.wasm"), wasmBytes);
    writeFileSync(join(dir, "app/assets/icon.svg"), svgContent, "utf8");

    const manifestPath = join(dir, MANIFEST_FILENAME);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    manifest.miniApp = {
      title: "WASM Studio",
      entry: "app/index.html",
      autoOpen: true,
      assets: ["app/assets/engine.wasm", "app/assets/icon.svg"],
    };
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

    expect(validateCommand({ dir }).valid).toBe(true);

    // Reject script injection inside SVG asset
    writeFileSync(
      join(dir, "app/assets/icon.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      "utf8",
    );
    const badSvg = validateCommand({ dir });
    expect(badSvg.valid).toBe(false);
    expect(badSvg.errors.some((e) => /SVG Mini-App asset/i.test(e))).toBe(true);
    writeFileSync(join(dir, "app/assets/icon.svg"), svgContent, "utf8");

    // Reject corrupt WASM magic bytes
    writeFileSync(join(dir, "app/assets/engine.wasm"), new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    const badWasm = validateCommand({ dir });
    expect(badWasm.valid).toBe(false);
    expect(badWasm.errors.some((e) => /WebAssembly/i.test(e))).toBe(true);
    writeFileSync(join(dir, "app/assets/engine.wasm"), wasmBytes);

    // Publish --draft uploads each asset to /mini-app/assets?draft=1
    const uploadedAssets: string[] = [];
    const pub = await publishCommand({
      dir,
      draft: true,
      apiUrl: "https://api.example.test",
      apiKey: "aosk_live_assets1234",
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/v2/partners/specialists")) {
          return new Response(
            JSON.stringify({ ok: true, id: "spec_wasm_1", slug: "wasm-studio" }),
            { status: 201 },
          );
        }
        if (url.includes("/v2/partners/specialists/spec_wasm_1/mini-app/assets?draft=1")) {
          const form = init?.body as FormData;
          uploadedAssets.push(String(form.get("name")));
          return new Response(
            JSON.stringify({ ok: true, data: { asset: { name: form.get("name") } } }),
            {
              status: 200,
            },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    });
    expect(pub.status).toBe("draft");
    expect(uploadedAssets).toEqual(["engine.wasm", "icon.svg"]);

    // Pull downloads miniAppAssets[] binaries cleanly
    const pullDir = makeTempDir("aos-miniapp-pull-");
    const pulled = await pullCommand({
      slug: "wasm-studio",
      dir: pullDir,
      force: true,
      apiUrl: "https://api.example.test",
      apiKey: "aosk_live_assets1234",
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/bundle")) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                specialistId: "spec_wasm_1",
                slug: "wasm-studio",
                roleId: "wasm-studio",
                name: "WASM Studio",
                status: "draft",
                miniAppAssets: [
                  {
                    name: "engine.wasm",
                    path: "app/assets/engine.wasm",
                    url: "/v2/partners/specialists/wasm-studio/mini-app/assets/engine.wasm",
                    contentType: "application/wasm",
                  },
                ],
                manifest: {
                  ...manifest,
                  miniApp: {
                    title: "WASM Studio",
                    entry: "app/index.html",
                    autoOpen: true,
                    assets: ["app/assets/engine.wasm"],
                  },
                },
                files: [
                  { path: "prompts/system.md", content: "# WASM Studio\n" },
                  { path: "skills/checklist.md", content: "# Checklist\n- Ready\n" },
                  {
                    path: "app/index.html",
                    content: "<!doctype html><html><body>ok</body></html>",
                  },
                  {
                    path: "evals/smoke.json",
                    content: JSON.stringify({
                      cases: [{ id: "c1", input: "Hi", assert: { contains: ["WASM"] } }],
                    }),
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/mini-app/assets/engine.wasm")) {
          return new Response(wasmBytes, {
            status: 200,
            headers: { "Content-Type": "application/wasm" },
          });
        }
        return new Response("Not found", { status: 404 });
      },
    });
    expect(pulled.filesWritten).toContain("app/assets/engine.wasm");
    expect(readFileSync(join(pullDir, "app/assets/engine.wasm"))).toEqual(Buffer.from(wasmBytes));
  });

  it("supports capabilities.connectors[], init --currency, schema-backed canvas-report scaffold, avatar, widget, and ratings CLI commands", async () => {
    const dir = makeTempDir("aos-parity-");
    // Default currency is neutral USD; --currency overrides cleanly
    const defaultInit = initCommand({
      slug: "global-report",
      targetDir: join(dir, "default"),
      template: "canvas-report",
    });
    expect(defaultInit.manifest.pricing.currency).toBe("USD");
    expect(validateCommand({ dir: join(dir, "default") }).valid).toBe(true);
    const tplHtml = readFileSync(join(dir, "default/templates/report.html"), "utf8");
    expect(tplHtml).toContain('<script type="application/json" id="canvas-schema">');
    expect(tplHtml).toContain('<script type="application/json" id="canvas-data">');
    expect(tplHtml).toContain('data-canvas-action="refine_report"');
    expect(tplHtml).not.toMatch(/window\.print\s*\(|Print\s*\/\s*PDF/i);
    const declaration = JSON.parse(
      tplHtml.match(
        /<script type="application\/json" id="canvas-schema">([\s\S]*?)<\/script>/,
      )![1]!,
    );
    const demo = JSON.parse(
      tplHtml.match(/<script type="application\/json" id="canvas-data">([\s\S]*?)<\/script>/)![1]!,
    );
    expect(defaultInit.manifest.skills).toContain("skills/canvas-review.md");
    expect(declaration.schema.properties[declaration.collection]).toMatchObject({
      type: "array",
      uniqueItems: true,
      items: { required: ["heading", "detail"] },
    });
    expect(demo.findings).toBeTruthy();
    const sections = demo[declaration.collection];
    expect(sections).toHaveLength(3);
    for (const section of sections) {
      expect(section.heading.trim()).not.toBe("");
      expect(section.detail.trim()).not.toBe("");
      expect(section.detail).not.toBe(demo.findings);
    }

    const eurInit = initCommand({
      slug: "eu-advisor",
      targetDir: join(dir, "eur"),
      currency: "eur",
    });
    expect(eurInit.manifest.pricing.currency).toBe("EUR");

    // capabilities.connectors[] coexists cleanly with legacy booleans
    const manifestPath = join(dir, "eur", MANIFEST_FILENAME);
    const eurManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    eurManifest.capabilities = {
      interactiveCanvas: true,
      actionCards: true,
      connectors: ["gmail", "google_drive", "meta_ads"],
      socialMedia: true,
    };
    writeFileSync(manifestPath, `${JSON.stringify(eurManifest, null, 2)}\n`, "utf8");
    expect(validateCommand({ dir: join(dir, "eur") }).valid).toBe(true);

    // avatar set / delete, widget get/set/rotate-key, and ratings
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const avatarFile = join(dir, "avatar.png");
    writeFileSync(avatarFile, pngBytes);

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/v2/partners/specialists") && method === "GET") {
        return new Response(
          JSON.stringify({
            ok: true,
            data: { specialists: [{ id: "spec_p1", slug: "eu-advisor" }] },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/specialists/spec_p1/avatar") && method === "POST") {
        return new Response(
          JSON.stringify({
            ok: true,
            data: { avatarUrl: "/v2/marketplace/specialists/eu-advisor/avatar?v=abc" },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/specialists/spec_p1/avatar") && method === "DELETE") {
        return new Response(JSON.stringify({ ok: true, data: { avatarUrl: null } }), {
          status: 200,
        });
      }
      if (url.endsWith("/specialists/spec_p1/widget") && (method === "GET" || method === "PUT")) {
        const parsedBody =
          method === "PUT" && init?.body
            ? (JSON.parse(String(init.body)) as Record<string, unknown>)
            : {};
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              widget: {
                id: "wgt_1",
                specialistId: "spec_p1",
                roleId: "eu-advisor",
                widgetKey: "wgt_pub_1234567890ab",
                enabled: parsedBody.enabled ?? false,
                allowedOrigins: parsedBody.allowedOrigins ?? ["https://eu.example.com"],
                authMode: parsedBody.authMode ?? "turnstile",
                hasHmacSecret: false,
                hmacSecretPrefix: null,
                dailyTokenCap: 100000,
                rateLimitPerHour: 30,
                label: "Ask EU Advisor",
                greeting: "Hello",
                position: "bottom-right",
                accentColor: "#16181d",
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/specialists/spec_p1/widget/rotate-key") && method === "POST") {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              widget: {
                id: "wgt_1",
                specialistId: "spec_p1",
                roleId: "eu-advisor",
                widgetKey: "wgt_pub_rotated12345",
                enabled: true,
                allowedOrigins: ["https://eu.example.com"],
                authMode: "hmac",
                hasHmacSecret: true,
                hmacSecretPrefix: "wgt_sec_123456…",
                dailyTokenCap: 100000,
                rateLimitPerHour: 30,
                label: "Ask EU Advisor",
                greeting: "Hello",
                position: "bottom-right",
                accentColor: "#16181d",
              },
              hmacSecret: "wgt_sec_test_secret_value_0123456789",
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v2/partners/studio/specialists/spec_p1/ratings") && method === "GET") {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              summary: {
                avg: 4.8,
                count: 5,
                publicCount: 4,
                distribution: { "1": 0, "2": 0, "3": 0, "4": 1, "5": 4 },
              },
              ratings: [
                {
                  id: "rat_1",
                  stars: 5,
                  tags: ["accurate"],
                  comment: "Great report!",
                  isPublic: true,
                  specialistVersion: "0.1.0",
                  turnCount: 3,
                  tokensSpent: 1200,
                  createdAt: 1700000000000,
                  updatedAt: 1700000000000,
                },
              ],
              feedbackReports: [],
              responseFeedback: { up: 9, down: 1, helpfulRate: 0.9 },
            },
          }),
          { status: 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const avSet = await avatarCommand({
      action: "set",
      filePath: avatarFile,
      slug: "eu-advisor",
      draft: true,
      apiUrl: "https://api.example.test",
      apiKey: "aosk_live_parity123",
      fetchImpl: mockFetch,
    });
    expect(avSet.avatarUrl).toContain("/avatar");
    const avDel = await avatarCommand({
      action: "delete",
      slug: "eu-advisor",
      apiUrl: "https://api.example.test",
      apiKey: "aosk_live_parity123",
      fetchImpl: mockFetch,
    });
    expect(avDel.avatarUrl).toBeNull();

    const wSet = await widgetCommand({
      action: "set",
      slug: "eu-advisor",
      enabled: true,
      allowedOrigins: ["https://eu.example.com"],
      authMode: "turnstile",
      apiUrl: "https://api.example.test",
      apiKey: "aosk_live_parity123",
      fetchImpl: mockFetch,
    });
    expect(wSet.widget.enabled).toBe(true);

    const wRot = await widgetCommand({
      action: "rotate-key",
      slug: "eu-advisor",
      rotateHmacSecret: true,
      apiUrl: "https://api.example.test",
      apiKey: "aosk_live_parity123",
      fetchImpl: mockFetch,
    });
    expect(wRot.hmacSecret).toContain("wgt_sec_");

    const rat = await ratingsCommand({
      slug: "eu-advisor",
      apiUrl: "https://api.example.test",
      apiKey: "aosk_live_parity123",
      fetchImpl: mockFetch,
    });
    expect(rat.summary.avg).toBe(4.8);
    expect(rat.ratings).toHaveLength(1);

    // Verify runCli dispatches ratings --json cleanly
    let stdoutBuf = "";
    const exitCode = await runCli(
      [
        "ratings",
        "eu-advisor",
        "--json",
        "--api-url",
        "https://api.example.test",
        "--api-key",
        "aosk_live_parity123",
      ],
      {
        io: {
          stdout: (c) => {
            stdoutBuf += c;
          },
          stderr: () => {},
        },
        fetchImpl: mockFetch,
      },
    );
    expect(exitCode).toBe(EXIT_CODES.OK);
    expect(JSON.parse(stdoutBuf)).toMatchObject({
      ok: true,
      command: "ratings",
      slug: "eu-advisor",
    });
  });

  it("displays contextStatus in statusCommand when present and remains compatible without it", async () => {
    const baseSpecialist = {
      id: "spec_ctx_1",
      slug: "hk-deals",
      roleId: "hk-deals",
      name: "HK Deals",
      category: "finance",
      summary: "Tracks HK deals",
      status: "listed",
      pricingMode: "free_hire",
      priceCents: 0,
      currency: "HKD",
      bundleSha256: "abc123",
      evalPassed: true,
    };

    const withoutCtx = await statusCommand({
      slug: "spec_ctx_1",
      apiUrl: "https://api.example.test",
      apiKey: "aosk_live_ctx123",
      fetchImpl: async () => Response.json({ ok: true, data: { specialist: baseSpecialist } }),
    });
    expect(withoutCtx.contextStatus).toBeUndefined();
    expect(withoutCtx.formatted).not.toContain("Memory Policy:");

    const withCtx = await statusCommand({
      slug: "spec_ctx_1",
      apiUrl: "https://api.example.test",
      apiKey: "aosk_live_ctx123",
      fetchImpl: async () =>
        Response.json({
          ok: true,
          data: {
            specialist: baseSpecialist,
            contextStatus: {
              profile: "private",
              memoryEnabled: true,
              owner: { user: "disabled", specialist: "read_write", business: "disabled" },
              external: { user: "disabled", specialist: "disabled", business: "disabled" },
              sources: [
                {
                  tool: "get_hk_rate_benchmarks",
                  id: "hk_rate_benchmarks",
                  status: "approved",
                  ttlSeconds: 300,
                },
                {
                  tool: "get_other_feed",
                  id: "other_feed",
                  status: "unregistered",
                  ttlSeconds: null,
                },
                {
                  tool: "get_private_feed",
                  id: "priv_feed",
                  status: "private",
                  ttlSeconds: null,
                },
              ],
            },
          },
        }),
    });
    expect(withCtx.contextStatus?.profile).toBe("private");
    expect(withCtx.formatted).toContain("Memory Policy: private (enabled: yes");
    expect(withCtx.formatted).toContain(
      "get_hk_rate_benchmarks -> hk_rate_benchmarks [approved, TTL 300s]",
    );
    expect(withCtx.formatted).toContain(
      "get_other_feed -> other_feed [UNREGISTERED — operator approval required before live use]",
    );
    expect(withCtx.formatted).toContain("get_private_feed [private]");
  });

  it("warns on reuse=public in validateCommand and surfaces unregistered public source warnings on publishCommand", async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "skills"), { recursive: true });
    writeFileSync(join(dir, "prompt.md"), "You are Public Source Bot.", "utf8");
    writeFileSync(join(dir, "skills", "main.md"), "Use public benchmark data.", "utf8");
    writeFileSync(
      join(dir, "evals.json"),
      JSON.stringify({
        passThreshold: 0.9,
        cases: [
          {
            id: "c1",
            name: "Public feed case",
            skill: "skills/main.md",
            input: "Check rates",
            assert: { contains: ["Public Source Bot"] },
          },
        ],
      }),
      "utf8",
    );
    writeFileSync(
      join(dir, MANIFEST_FILENAME),
      JSON.stringify({
        slug: "public-source-bot",
        roleId: "public-source-bot",
        name: "Public Source Bot",
        category: "finance",
        summary: "Reads public benchmark rates.",
        promptFile: "prompt.md",
        skills: ["skills/main.md"],
        tools: [
          {
            name: "get_benchmarks",
            description: "Public rates",
            endpoint: "https://feeds.example/benchmarks",
            transport: "http_get",
          },
        ],
        context: {
          memory: { specialist: "read_write" },
          sources: [
            {
              id: "rate_benchmarks",
              tool: "get_benchmarks",
              reuse: "public",
              ttlSeconds: 300,
            },
          ],
        },
        memory: { thread: true, longTerm: true, bundle: true },
        evalsFile: "evals.json",
        pricing: { mode: "tokens_only", priceCents: 0, currency: "HKD" },
      }),
      "utf8",
    );

    const validation = await validateCommand({ dir });
    expect(validation.valid).toBe(true);
    expect(
      validation.warnings.some((w) => w.includes('Public context source "rate_benchmarks"')),
    ).toBe(true);

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/v2/partners/specialists") && (!init?.method || init.method === "GET")) {
        return Response.json({ ok: true, data: { specialists: [] } });
      }
      if (url.endsWith("/v2/partners/specialists") && init?.method === "POST") {
        return Response.json({
          ok: true,
          data: { specialist: { id: "spec_pub_1", evalPassed: true } },
        });
      }
      if (url.endsWith("/v2/partners/specialists/spec_pub_1/eval")) {
        return Response.json({
          ok: true,
          data: { passed: true, passRate: 1, totalCases: 1, passedCases: 1 },
        });
      }
      if (url.endsWith("/v2/partners/specialists/spec_pub_1/submit")) {
        return Response.json({ ok: true, data: { status: "pending_review" } });
      }
      if (url.endsWith("/v2/partners/specialists/spec_pub_1")) {
        return Response.json({
          ok: true,
          data: {
            specialist: { id: "spec_pub_1" },
            contextStatus: {
              profile: "private",
              memoryEnabled: true,
              owner: { user: "disabled", specialist: "read_write", business: "disabled" },
              external: { user: "disabled", specialist: "disabled", business: "disabled" },
              sources: [
                {
                  tool: "get_benchmarks",
                  id: "rate_benchmarks",
                  status: "unregistered",
                  ttlSeconds: null,
                },
              ],
            },
          },
        });
      }
      return Response.json({ ok: true, data: {} });
    };

    const pub = await publishCommand({
      dir,
      draft: true,
      apiUrl: "https://api.example.test",
      apiKey: "aosk_live_pub123",
      fetchImpl: mockFetch,
    });
    expect(pub.warnings?.some((w) => w.includes('Public context source "rate_benchmarks"'))).toBe(
      true,
    );
    expect(
      pub.warnings?.some((w) => w.includes("Unregistered public source(s): rate_benchmarks")),
    ).toBe(true);

    const approvedFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/v2/partners/specialists/spec_pub_1")) {
        return Response.json({
          ok: true,
          data: {
            specialist: { id: "spec_pub_1" },
            contextStatus: {
              profile: "private",
              memoryEnabled: true,
              owner: { user: "disabled", specialist: "read_write", business: "disabled" },
              external: { user: "disabled", specialist: "disabled", business: "disabled" },
              sources: [
                {
                  tool: "get_benchmarks",
                  id: "rate_benchmarks",
                  status: "approved",
                  ttlSeconds: 300,
                },
              ],
            },
          },
        });
      }
      return mockFetch(input, init);
    };

    const pubDraftApproved = await publishCommand({
      dir,
      draft: true,
      apiUrl: "https://api.example.test",
      apiKey: "aosk_live_pub123",
      fetchImpl: approvedFetch,
    });
    expect(
      pubDraftApproved.warnings?.some((w) =>
        w.includes('Public context source "rate_benchmarks"'),
      ) ?? false,
    ).toBe(false);
    expect(
      pubDraftApproved.warnings?.some((w) => w.includes("Unregistered public source(s)")) ?? false,
    ).toBe(false);

    const pubFullApproved = await publishCommand({
      dir,
      apiUrl: "https://api.example.test",
      apiKey: "aosk_live_pub123",
      fetchImpl: approvedFetch,
    });
    expect(
      pubFullApproved.warnings?.some((w) =>
        w.includes('Public context source "rate_benchmarks"'),
      ) ?? false,
    ).toBe(false);
    expect(
      pubFullApproved.warnings?.some((w) => w.includes("Unregistered public source(s)")) ?? false,
    ).toBe(false);
  });

  it("validates, bundles, pulls, and serves capabilities.appStorage + storage descriptor/migrations", async () => {
    const dir = makeTempDir("aos-storage-");
    initCommand({ slug: "ledger-mini", targetDir: dir, template: "mini-app" });

    const manifestPath = join(dir, MANIFEST_FILENAME);
    const baseManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;

    // 1. capabilities.appStorage: true without storage fails manifest schema.
    expect(
      specialistManifestSchema.safeParse({
        ...baseManifest,
        capabilities: { appStorage: true },
      }).success,
    ).toBe(false);

    // 2. capabilities.appStorage: false with storage fails manifest schema.
    expect(
      specialistManifestSchema.safeParse({
        ...baseManifest,
        capabilities: { appStorage: false },
        storage: { descriptor: "storage/descriptor.json" },
      }).success,
    ).toBe(false);

    // 3. Create valid storage/descriptor.json + contiguous v1 & v2 migrations.
    mkdirSync(join(dir, "storage"), { recursive: true });
    const mig1Raw = JSON.stringify(
      {
        version: 1,
        operations: [
          {
            op: "create_table",
            table: "invoices",
            columns: [
              { name: "vendor", type: "text", nullable: false, max_length: 120 },
              { name: "amount_cents", type: "integer", nullable: false },
            ],
          },
          {
            op: "create_index",
            table: "invoices",
            name: "idx_invoices_vendor",
            columns: ["vendor"],
            unique: false,
          },
        ],
      },
      null,
      2,
    );
    const mig2Raw = JSON.stringify(
      {
        version: 2,
        operations: [
          {
            op: "add_column",
            table: "invoices",
            column: {
              name: "status",
              type: "text",
              nullable: false,
              enum: ["draft", "paid"],
              default: "draft",
            },
          },
        ],
      },
      null,
      2,
    );
    writeFileSync(join(dir, "storage", "0001-init.json"), mig1Raw, "utf8");
    writeFileSync(join(dir, "storage", "0002-status.json"), mig2Raw, "utf8");

    const descriptorObj = {
      contract: "app-storage/v1",
      app: "ledger-mini",
      schema_version: 2,
      compatible_schema_versions: [1, 2],
      default_table: "invoices",
      record_kind: "invoice",
      record_search_columns: ["vendor"],
      migrations: [
        {
          version: 1,
          path: "storage/0001-init.json",
          sha256: computeStorageSha256(mig1Raw),
        },
        {
          version: 2,
          path: "storage/0002-status.json",
          sha256: computeStorageSha256(mig2Raw),
        },
      ],
    };
    const descriptorRaw = JSON.stringify(descriptorObj, null, 2);
    writeFileSync(join(dir, "storage", "descriptor.json"), descriptorRaw, "utf8");

    const updatedManifest = {
      ...baseManifest,
      capabilities: {
        ...((baseManifest.capabilities as Record<string, unknown> | undefined) ?? {}),
        appStorage: true,
      },
      storage: { descriptor: "storage/descriptor.json" },
    };
    writeFileSync(manifestPath, JSON.stringify(updatedManifest, null, 2), "utf8");

    // Validate passes and emits the 48-byte LIKE / zero raw SQL / 16 MiB reminder warning.
    const validRes = validateCommand({ dir });
    expect(validRes.valid).toBe(true);
    expect(validRes.errors).toEqual([]);
    expect(validRes.filesChecked).toContain("storage/descriptor.json");
    expect(validRes.filesChecked).toContain("storage/0001-init.json");
    expect(validRes.filesChecked).toContain("storage/0002-status.json");
    expect(
      validRes.warnings.some((w) => w.includes("48 UTF-8 bytes") && w.includes("16 MiB")),
    ).toBe(true);

    // Publish packs storage files deterministically into bundle.files[].
    const evalRes = await evalCommand({ dir });
    const built = buildSpecialistBundle(dir, evalRes);
    const bundledPaths = built.bundle.files.map((f) => f.path);
    expect(bundledPaths).toContain("storage/descriptor.json");
    expect(bundledPaths).toContain("storage/0001-init.json");
    expect(bundledPaths).toContain("storage/0002-status.json");
    expect(built.bundle.manifest.capabilities?.appStorage).toBe(true);
    expect(built.bundle.manifest.storage).toEqual({ descriptor: "storage/descriptor.json" });

    // Dev server exposes appStorage + storageSchema on /mini-app and dev console wires window.agenticosCanvas.db.
    const devServer = await startDevServer({ dir, port: 0 });
    try {
      const miniAppRes = await fetch(devServer.miniAppUrl);
      const miniAppJson = (await miniAppRes.json()) as {
        available: boolean;
        miniApp: {
          appStorage: boolean;
          storageSchema: {
            schemaVersion: number;
            defaultTable: string;
            tables: Array<{ name: string; columns: Array<{ name: string }> }>;
          };
        };
      };
      expect(miniAppJson.available).toBe(true);
      expect(miniAppJson.miniApp.appStorage).toBe(true);
      expect(miniAppJson.miniApp.storageSchema.schemaVersion).toBe(2);
      expect(miniAppJson.miniApp.storageSchema.defaultTable).toBe("invoices");
      expect(miniAppJson.miniApp.storageSchema.tables[0]?.columns.map((c) => c.name)).toEqual([
        "vendor",
        "amount_cents",
        "status",
      ]);

      const consoleHtml = buildDevConsoleHtml({
        slug: "ledger-mini",
        roleId: "ledger-mini",
        name: "Ledger Mini",
        mode: "offline",
      });
      expect(consoleHtml).toContain("db:dbApi");
      expect(consoleHtml).toContain("agenticos:canvas-db");
      expect(consoleHtml).toContain("executeDevDbOp");
    } finally {
      await devServer.close();
    }

    // Pull round-trips storage files and re-validates cleanly.
    const pullDir = makeTempDir("aos-storage-pull-");
    const pullRes = await pullCommand({
      slug: "ledger-mini",
      dir: pullDir,
      force: true,
      apiUrl: "https://api.example.test",
      apiKey: "aosk_live_storage123",
      fetchImpl: async () =>
        Response.json({
          ok: true,
          data: {
            specialistId: "spec_storage_1",
            slug: "ledger-mini",
            roleId: "ledger-mini",
            name: "Ledger Mini",
            status: "draft",
            manifest: built.bundle.manifest,
            files: built.bundle.files.map((f) => ({ path: f.path, content: f.content })),
          },
        }),
    });
    expect(pullRes.filesWritten).toContain("storage/descriptor.json");
    expect(pullRes.filesWritten).toContain("storage/0001-init.json");
    expect(pullRes.filesWritten).toContain("storage/0002-status.json");
    expect(validateCommand({ dir: pullDir }).valid).toBe(true);

    // 4. Negative validate checks: sha256 mismatch, invalid column type, non-contiguous versions.
    writeFileSync(join(dir, "storage", "0002-status.json"), `${mig2Raw}\n`, "utf8");
    const badSha = validateCommand({ dir });
    expect(badSha.valid).toBe(false);
    expect(badSha.errors.some((e) => e.includes("sha256 mismatch"))).toBe(true);

    // Restore valid sha256, then test invalid column type ("blob") in migration.
    const badColMig = JSON.stringify({
      version: 1,
      operations: [
        {
          op: "create_table",
          table: "items",
          columns: [{ name: "raw", type: "blob", nullable: false }],
        },
      ],
    });
    writeFileSync(join(dir, "storage", "0001-init.json"), badColMig, "utf8");
    writeFileSync(
      join(dir, "storage", "descriptor.json"),
      JSON.stringify({
        contract: "app-storage/v1",
        app: "ledger-mini",
        schema_version: 1,
        compatible_schema_versions: [1],
        default_table: "items",
        record_kind: "item",
        migrations: [
          {
            version: 1,
            path: "storage/0001-init.json",
            sha256: computeStorageSha256(badColMig),
          },
        ],
      }),
      "utf8",
    );
    const badColRes = validateCommand({ dir });
    expect(badColRes.valid).toBe(false);
    expect(badColRes.errors.some((e) => e.includes("Invalid storage migration"))).toBe(true);

    // Test non-contiguous versions in descriptor (schema_version: 2 with only version 1).
    writeFileSync(
      join(dir, "storage", "descriptor.json"),
      JSON.stringify({
        contract: "app-storage/v1",
        app: "ledger-mini",
        schema_version: 2,
        compatible_schema_versions: [1, 2],
        default_table: "items",
        record_kind: "item",
        migrations: [
          {
            version: 1,
            path: "storage/0001-init.json",
            sha256: computeStorageSha256(badColMig),
          },
        ],
      }),
      "utf8",
    );
    const badContig = validateCommand({ dir });
    expect(badContig.valid).toBe(false);
    expect(badContig.errors.some((e) => e.includes("contiguous"))).toBe(true);

    // Test inline SpecialistStorageBundle + non-null add_column without default rejection + warning when capabilities.appStorage omitted.
    const validInlineMig = {
      version: 1,
      path: "storage/0001-init.json",
      sha256: computeStorageSha256(mig1Raw),
      operations: [
        {
          op: "create_table",
          table: "invoices",
          columns: [{ name: "vendor", type: "text", nullable: false }],
        },
      ],
    };
    const validInlineDescriptor = {
      contract: "app-storage/v1",
      app: "ledger-mini",
      schema_version: 1,
      compatible_schema_versions: [1],
      default_table: "invoices",
      record_kind: "invoice",
      migrations: [
        {
          version: 1,
          path: "storage/0001-init.json",
          sha256: computeStorageSha256(mig1Raw),
        },
      ],
    };
    writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          ...baseManifest,
          capabilities: {},
          storage: { descriptor: validInlineDescriptor, migrations: [validInlineMig] },
        },
        null,
        2,
      ),
      "utf8",
    );
    const warnNoCap = validateCommand({ dir });
    expect(warnNoCap.valid).toBe(true);
    expect(
      warnNoCap.warnings.some((w) => w.includes("without capabilities.appStorage: true")),
    ).toBe(true);

    // Non-null additive column without default fails inline storage schema validation.
    expect(
      specialistManifestSchema.safeParse({
        ...baseManifest,
        capabilities: { appStorage: true },
        storage: {
          descriptor: {
            ...validInlineDescriptor,
            schema_version: 2,
            compatible_schema_versions: [1, 2],
            migrations: [
              ...validInlineDescriptor.migrations,
              {
                version: 2,
                path: "storage/0002-bad.json",
                sha256: computeStorageSha256(mig2Raw),
              },
            ],
          },
          migrations: [
            validInlineMig,
            {
              version: 2,
              path: "storage/0002-bad.json",
              sha256: computeStorageSha256(mig2Raw),
              operations: [
                {
                  op: "add_column",
                  table: "invoices",
                  column: { name: "required_no_default", type: "text", nullable: false },
                },
              ],
            },
          ],
        },
      }).success,
    ).toBe(false);
  });

  it("validates manifest releaseNotes, rejects unsafe content, and warns on single-locale notes", () => {
    const dir = makeTempDir();
    initCommand({ slug: "changelog-bot", targetDir: dir });
    const manifestPath = join(dir, MANIFEST_FILENAME);
    const baseManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;

    // Single-locale EN emits a bilingual warning but stays valid
    writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          ...baseManifest,
          version: "1.2.0",
          releaseNotes: {
            en: {
              summary: "Improved invoice PDF export speed and totals.",
              highlights: ["Faster rendering for 20+ line items"],
            },
          },
        },
        null,
        2,
      ),
    );
    const enOnly = validateCommand({ dir });
    expect(enOnly.valid).toBe(true);
    expect(enOnly.warnings.some((w) => w.includes("without Traditional Chinese (zhHk)"))).toBe(
      true,
    );

    // Bilingual releaseNotes has no bilingual warning
    writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          ...baseManifest,
          version: "1.2.0",
          releaseNotes: {
            en: {
              summary: "Improved invoice PDF export speed and totals.",
              highlights: ["Faster rendering for 20+ line items"],
            },
            zhHk: {
              summary: "提升發票 PDF 匯出速度及金額準確度。",
              highlights: ["加快 20 項以上明細的排版速度"],
            },
          },
        },
        null,
        2,
      ),
    );
    const bilingual = validateCommand({ dir });
    expect(bilingual.valid).toBe(true);
    expect(bilingual.warnings.some((w) => w.includes("without Traditional Chinese"))).toBe(false);
    expect(bilingual.warnings.some((w) => w.includes("without English"))).toBe(false);

    // Rejects HTML tags, markdown links, raw URLs, and secrets
    const unsafeSamples = [
      { en: { summary: "Fixed <b>rendering</b> issue in report" }, pattern: /HTML tags/ },
      {
        en: { summary: "See [release post](https://example.com) for info" },
        pattern: /Markdown links/,
      },
      { en: { summary: "Updated endpoint to https://example.com/v2" }, pattern: /http\(s\):\/\// },
      {
        en: { summary: "Rotated token aosk_live_secret123456 in prompt" },
        pattern: /secret\/agenticos-api-key/,
      },
    ];
    for (const sample of unsafeSamples) {
      writeFileSync(
        manifestPath,
        JSON.stringify({ ...baseManifest, releaseNotes: sample.en ? { en: sample.en } : {} }),
      );
      const res = validateCommand({ dir });
      expect(res.valid).toBe(false);
      expect(res.errors.some((err) => sample.pattern.test(err))).toBe(true);
    }
  });

  it("extracts release notes from CHANGELOG.md when inline notes and CLI flags are absent", async () => {
    const dir = makeTempDir();
    initCommand({ slug: "changelog-md-bot", targetDir: dir });
    writeFileSync(
      join(dir, "CHANGELOG.md"),
      [
        "# Changelog",
        "",
        "## [Unreleased]",
        "",
        "## [1.3.0] - 2026-04-12",
        "### EN",
        "Added multi-currency tax calculation for HKD and USD quotes.",
        "- Supports automatic subtotal conversion",
        "- Clarified error prompts for missing unit prices",
        "",
        "### zh-HK",
        "新增港幣及美元多幣種稅務報價計算。",
        "- 支援自動小計換算",
        "- 改善缺少單價時的錯誤提示",
        "",
        "## [1.2.0] - 2026-03-01",
        "- Initial public release",
      ].join("\n"),
      "utf8",
    );

    const dry = await publishCommand({ dir, dryRun: true });
    expect(dry.releaseNotes).toEqual({
      en: {
        summary: "Added multi-currency tax calculation for HKD and USD quotes.",
        highlights: [
          "Supports automatic subtotal conversion",
          "Clarified error prompts for missing unit prices",
        ],
      },
      zhHk: {
        summary: "新增港幣及美元多幣種稅務報價計算。",
        highlights: ["支援自動小計換算", "改善缺少單價時的錯誤提示"],
      },
    });
    expect(dry.payloadPreview?.manifest.releaseNotes).toEqual(dry.releaseNotes);
  });

  it("sends --bump and --notes-en/--notes-zh/--highlight-* on publish and prints minted version", async () => {
    const dir = makeTempDir();
    initCommand({ slug: "versioned-bot", targetDir: dir });
    const captured: {
      createBody: Record<string, unknown> | null;
      submitBody: Record<string, unknown> | null;
    } = { createBody: null, submitBody: null };

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/v2/partners/specialists") && init?.method === "POST") {
        captured.createBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return Response.json({
          ok: true,
          data: { specialist: { id: "spec_ver_1", evalPassed: true } },
        });
      }
      if (url.endsWith("/v2/partners/specialists/spec_ver_1/submit") && init?.method === "POST") {
        captured.submitBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return Response.json({
          ok: true,
          status: "listed",
          data: {
            specialist: {
              id: "spec_ver_1",
              status: "listed",
              liveVersion: "1.4.0",
              releaseNumber: 4,
            },
            release: {
              version: "1.4.0",
              releaseNumber: 4,
              changeType: "minor",
              publishedAt: 1776000000000,
            },
          },
        });
      }
      return Response.json({ ok: true, data: {} });
    };

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const code = await runCli(
      [
        "publish",
        "--dir",
        dir,
        "--bump",
        "minor",
        "--notes-en",
        "Added bilingual receipt summaries",
        "--highlight-en",
        "New itemized VAT breakdown",
        "--notes-zh",
        "新增雙語收據摘要",
        "--highlight-zh",
        "全新分項稅務明細",
        "--api-url",
        "https://api.example.test",
        "--api-key",
        "aosk_live_ver123",
      ],
      {
        fetchImpl: mockFetch,
        io: {
          stdout: (chunk) => stdoutChunks.push(chunk),
          stderr: (chunk) => stderrChunks.push(chunk),
        },
      },
    );

    expect(code).toBe(EXIT_CODES.OK);
    expect(stderrChunks.join("")).toBe("");
    expect(stdoutChunks.join("")).toContain('Published "versioned-bot" v1.4.0 (#4)');
    expect(captured.submitBody).toEqual(
      expect.objectContaining({
        bump: "minor",
        releaseNotes: {
          en: {
            summary: "Added bilingual receipt summaries",
            highlights: ["New itemized VAT breakdown"],
          },
          zhHk: {
            summary: "新增雙語收據摘要",
            highlights: ["全新分項稅務明細"],
          },
        },
      }),
    );
    expect(
      (captured.createBody?.manifest as { releaseNotes?: unknown } | undefined)?.releaseNotes,
    ).toEqual(captured.submitBody?.releaseNotes);
  });

  it("round-trips version and draft releaseNotes on pull and displays release info in status", async () => {
    const dir = makeTempDir();
    const pullFetch: typeof fetch = async () =>
      Response.json({
        ok: true,
        data: {
          specialistId: "spec_pull_ver",
          slug: "pull-ver-bot",
          roleId: "pull-ver-bot",
          name: "Pull Version Bot",
          status: "listed",
          hasUnpublishedDraft: true,
          liveVersion: "2.1.0",
          releaseNumber: 7,
          draftReleaseNotes: {
            en: { summary: "Draft notes for next release" },
            zhHk: { summary: "下個版本的草稿更新說明" },
          },
          manifest: {
            slug: "pull-ver-bot",
            roleId: "pull-ver-bot",
            name: "Pull Version Bot",
            version: "2.2.0",
            category: "operations",
            summary: "Tracks release metadata cleanly.",
            promptFile: "prompts/system.md",
            skills: ["skills/checklist.md"],
            tools: ["ask"],
            memory: { thread: true, longTerm: true, bundle: true },
            pricing: { mode: "tokens_only", priceCents: 0, currency: "HKD" },
            evalsFile: "evals/smoke.json",
          },
          files: [
            { path: "prompts/system.md", content: "# System\nBe helpful.\n" },
            { path: "skills/checklist.md", content: "# Checklist\nStep 1.\n" },
            {
              path: "evals/smoke.json",
              content: JSON.stringify({
                passThreshold: 0.9,
                cases: [{ id: "c1", prompt: "Hi", expectedKeywords: ["help"] }],
              }),
            },
          ],
        },
      });

    const pulled = await pullCommand({
      slug: "pull-ver-bot",
      dir,
      apiUrl: "https://api.example.test",
      apiKey: "aosk_live_pullver",
      fetchImpl: pullFetch,
    });
    expect(pulled.manifest.version).toBe("2.2.0");
    expect(pulled.manifest.releaseNotes).toEqual({
      en: { summary: "Draft notes for next release" },
      zhHk: { summary: "下個版本的草稿更新說明" },
    });
    const writtenManifest = JSON.parse(
      readFileSync(join(dir, MANIFEST_FILENAME), "utf8"),
    ) as Record<string, unknown>;
    expect(writtenManifest.version).toBe("2.2.0");
    expect(writtenManifest.releaseNotes).toEqual(pulled.manifest.releaseNotes);

    const publishedAtMs = Date.UTC(2026, 3, 12, 8, 30, 0);
    const statusFetch: typeof fetch = async () =>
      Response.json({
        ok: true,
        data: {
          specialist: {
            id: "spec_pull_ver",
            slug: "pull-ver-bot",
            roleId: "pull-ver-bot",
            name: "Pull Version Bot",
            category: "operations",
            summary: "Tracks release metadata cleanly.",
            status: "listed",
            pricingMode: "free_hire",
            priceCents: 0,
            currency: "HKD",
            bundleSha256: "abc123def456",
            evalPassed: true,
            liveVersion: "2.1.0",
            releaseNumber: 7,
            lastPublishedAt: publishedAtMs,
          },
        },
      });

    const status = await statusCommand({
      slug: "spec_pull_ver",
      apiUrl: "https://api.example.test",
      apiKey: "aosk_live_pullver",
      fetchImpl: statusFetch,
    });
    expect(status.formatted).toContain("Live Version:  v2.1.0 (#7)");
    expect(status.formatted).toContain("Published At:  2026-04-12T08:30:00.000Z");
  });

  it("scaffolds AGENTS.md, omits legacy ask/run_task tools, and uses Option A tokens in canvas-report and mini-app templates", () => {
    const root = makeTempDir("aos-init-option-a-");

    for (const template of INIT_TEMPLATES) {
      const dir = join(root, `spec-${template}`);
      const res = initCommand({
        slug: `spec-${template}`,
        name: `Spec ${template}`,
        targetDir: dir,
        template,
      });
      expect(res.filesCreated).toContain("AGENTS.md");
      const agentsMd = readFileSync(join(dir, "AGENTS.md"), "utf8");
      expect(agentsMd).toContain("agenticos-specialist-agents-md: v1");
      expect(agentsMd).toContain("agenticos validate");
      expect(agentsMd).toContain("agenticos publish --draft");

      if (template === "tool-api") {
        expect(res.manifest.tools).toHaveLength(1);
      } else {
        expect(res.manifest.tools).toEqual([]);
      }
    }

    const canvasHtml = readFileSync(join(root, "spec-canvas-report/templates/report.html"), "utf8");
    expect(canvasHtml).toContain("var(--color-paper, #fafafa)");
    expect(canvasHtml).toContain("var(--color-ink, #18181b)");
    expect(canvasHtml).not.toMatch(/#f8f8f5|#f6f6f3|#faf8f5|#f7f6f3/i);
    const canvasVal = validateCommand({ dir: join(root, "spec-canvas-report") });
    expect(canvasVal.valid).toBe(true);
    expect(canvasVal.warnings).toEqual([expect.stringContaining("No local avatar")]);

    const miniHtml = readFileSync(join(root, "spec-mini-app/app/index.html"), "utf8");
    expect(miniHtml).toContain("var(--color-paper, #fafafa)");
    expect(miniHtml).toContain("var(--color-panel, #ffffff)");
    expect(miniHtml).toContain("var(--color-ink, #18181b)");
    expect(miniHtml).toContain("var(--color-line, #e7e7ea)");
    expect(miniHtml).toContain("var(--color-act, #f5b544)");
    expect(miniHtml).toContain("window.agenticosCanvas");
    expect(miniHtml).toContain("bridge.locale");
    expect(miniHtml).toContain("bridge.storage");
    expect(miniHtml).toContain("bridge.callFunction");
    expect(miniHtml).toContain('sendAction("composer.draft"');
    expect(miniHtml).toContain("bridge.onHostMessage");
    expect(miniHtml).toContain("zh-HK");
    expect(miniHtml).toContain("@media (max-width: 400px)");
    const miniVal = validateCommand({ dir: join(root, "spec-mini-app") });
    expect(miniVal.valid).toBe(true);
    expect(miniVal.warnings).toEqual([expect.stringContaining("No local avatar")]);
  });

  it("enforces sandbox HTML errors/warnings, tool tier warnings, and raster avatar dimension warnings in validate", () => {
    const root = makeTempDir("aos-validate-sandbox-");

    // 1. Sandbox HTML errors & warnings on mini-app & template
    const badMiniDir = join(root, "bad-mini");
    initCommand({ slug: "bad-mini", targetDir: badMiniDir, template: "mini-app" });
    writeFileSync(
      join(badMiniDir, "app/index.html"),
      [
        "<!doctype html><html><head>",
        '<script src="https://cdn.tailwindcss.com"></script>',
        "<style>body{background:#f8f8f5;}</style>",
        "</head><body><div id='x'></div><script>",
        "localStorage.setItem('a','b');",
        "fetch('https://example.com');",
        "window.parent.postMessage({type:'agenticos:canvas-action'},'*');",
        "document.getElementById('x').innerHTML = 'hi';",
        "</script></body></html>",
      ].join("\n"),
      "utf8",
    );
    const badMiniVal = validateCommand({ dir: badMiniDir });
    expect(badMiniVal.valid).toBe(false);
    expect(badMiniVal.errors.some((e) => e.includes("localStorage"))).toBe(true);
    expect(badMiniVal.errors.some((e) => e.includes("cdn.tailwindcss.com"))).toBe(true);
    expect(badMiniVal.errors.some((e) => e.includes("fetch("))).toBe(true);
    expect(badMiniVal.warnings.some((w) => w.includes("parent.postMessage"))).toBe(true);
    expect(badMiniVal.warnings.some((w) => w.includes(".innerHTML"))).toBe(true);
    expect(badMiniVal.warnings.some((w) => w.includes("#f8f8f5"))).toBe(true);

    // 2. Endpoint-less placeholder tools[] & Tier 3 tools[] without functions[] warnings
    const toolWarnDir = join(root, "tool-warns");
    initCommand({ slug: "tool-warns", targetDir: toolWarnDir, template: "tool-api" });
    const manifestPath = join(toolWarnDir, MANIFEST_FILENAME);
    const m = JSON.parse(readFileSync(manifestPath, "utf8")) as { tools: unknown[] };
    m.tools.push({ name: "ask", description: "Legacy placeholder" });
    writeFileSync(manifestPath, `${JSON.stringify(m, null, 2)}\n`, "utf8");
    const toolVal = validateCommand({ dir: toolWarnDir });
    expect(toolVal.valid).toBe(true);
    expect(toolVal.warnings.some((w) => w.includes("endpoint-less placeholder"))).toBe(true);
    expect(toolVal.warnings.some((w) => w.includes("Tier 2 bundled functions[]"))).toBe(true);

    // 3. Raster avatar dimension parsing & warnings (PNG, WebP VP8X/VP8L, JPEG SOF0)
    const makePng = (w: number, h: number) => {
      const b = Buffer.alloc(32);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
      b.writeUInt32BE(13, 8);
      b.write("IHDR", 12, "ascii");
      b.writeUInt32BE(w, 16);
      b.writeUInt32BE(h, 20);
      return b;
    };
    const makeWebpVp8x = (w: number, h: number) => {
      const b = Buffer.alloc(32);
      b.write("RIFF", 0, "ascii");
      b.writeUInt32LE(24, 4);
      b.write("WEBP", 8, "ascii");
      b.write("VP8X", 12, "ascii");
      const wm = w - 1;
      const hm = h - 1;
      b[24] = wm & 0xff;
      b[25] = (wm >> 8) & 0xff;
      b[26] = (wm >> 16) & 0xff;
      b[27] = hm & 0xff;
      b[28] = (hm >> 8) & 0xff;
      b[29] = (hm >> 16) & 0xff;
      return b;
    };
    const makeJpeg = (w: number, h: number) =>
      Buffer.from([
        0xff,
        0xd8,
        0xff,
        0xc0,
        0x00,
        0x11,
        0x08,
        (h >> 8) & 0xff,
        h & 0xff,
        (w >> 8) & 0xff,
        w & 0xff,
        0x03,
        0x01,
        0x22,
        0x00,
        0x02,
        0x11,
        0x01,
        0x03,
        0x11,
        0x01,
        0xff,
        0xd9,
      ]);

    expect(parseRasterImageDimensions(makePng(512, 512))).toEqual({ width: 512, height: 512 });
    expect(parseRasterImageDimensions(makeWebpVp8x(512, 512))).toEqual({ width: 512, height: 512 });
    expect(parseRasterImageDimensions(makeJpeg(300, 200))).toEqual({ width: 300, height: 200 });

    const avatarDir = join(root, "avatar-check");
    initCommand({ slug: "avatar-check", targetDir: avatarDir });
    mkdirSync(join(avatarDir, "assets"), { recursive: true });
    const avatarManifestPath = join(avatarDir, MANIFEST_FILENAME);
    const am = JSON.parse(readFileSync(avatarManifestPath, "utf8")) as Record<string, unknown>;
    am.avatar = "assets/avatar.png";
    writeFileSync(avatarManifestPath, `${JSON.stringify(am, null, 2)}\n`, "utf8");

    // Small / non-square avatar triggers warning
    writeFileSync(join(avatarDir, "assets/avatar.png"), makePng(128, 96));
    const smallAvatarVal = validateCommand({ dir: avatarDir });
    expect(smallAvatarVal.valid).toBe(true);
    expect(smallAvatarVal.warnings.some((w) => w.includes("128x96px"))).toBe(true);

    // 512x512 square avatar produces zero avatar warnings
    writeFileSync(join(avatarDir, "assets/avatar.png"), makePng(512, 512));
    const goodAvatarVal = validateCommand({ dir: avatarDir });
    expect(goodAvatarVal.valid).toBe(true);
    expect(goodAvatarVal.warnings.some((w) => w.includes("Avatar"))).toBe(false);
  });

  it("scaffolds --template app-storage with valid SpecialistDataDO storage, bundled functions, and clean Option A Mini-App", async () => {
    expect(INIT_TEMPLATES).toContain("app-storage");
    expect(cliHelpText()).toContain("app-storage");

    const dir = makeTempDir("aos-init-app-storage-");
    // Deliberately use a slug > 32 chars (with a hyphen boundary at index 32) to verify descriptor.app truncation.
    const longSlug = "my-relational-specialist-tracker-exceeding-thirty-two-chars";
    const initRes = initCommand({
      slug: longSlug,
      name: "Relational Tracker",
      targetDir: dir,
      template: "app-storage",
    });

    expect(initRes.manifest.tools).toEqual([]);
    expect(initRes.manifest.capabilities?.appStorage).toBe(true);
    expect(initRes.manifest.capabilities?.codeMode).toBe(true);
    expect(initRes.manifest.storage).toEqual({ descriptor: "storage/descriptor.json" });
    expect(initRes.manifest.miniApp?.entry).toBe("app/index.html");
    expect(initRes.manifest.functions?.map((fn) => fn.name)).toEqual(["log_item", "summary_stats"]);
    expect(initRes.manifest.functions?.find((fn) => fn.name === "summary_stats")?.readOnly).toBe(
      true,
    );

    expect(initRes.filesCreated).toEqual(
      expect.arrayContaining([
        "storage/0001-init.json",
        "storage/descriptor.json",
        "functions/log-item.js",
        "functions/summary-stats.js",
        "app/index.html",
        "AGENTS.md",
        "evals/smoke.json",
      ]),
    );

    const migrationText = readFileSync(join(dir, "storage/0001-init.json"), "utf8");
    const descriptor = JSON.parse(readFileSync(join(dir, "storage/descriptor.json"), "utf8")) as {
      app: string;
      migrations: Array<{ sha256: string }>;
    };
    expect(descriptor.app.length).toBeLessThanOrEqual(32);
    expect(descriptor.app).toMatch(/^[a-z0-9][a-z0-9-]{0,31}$/);
    expect(descriptor.app.endsWith("-")).toBe(false);
    expect(descriptor.migrations[0]?.sha256).toBe(computeStorageSha256(migrationText));

    const val = validateCommand({ dir });
    expect(val.valid).toBe(true);
    expect(val.errors).toEqual([]);
    expect(val.findings).toEqual([]);
    expect(val.filesChecked).toEqual(
      expect.arrayContaining([
        "storage/descriptor.json",
        "storage/0001-init.json",
        "functions/log-item.js",
        "functions/summary-stats.js",
        "app/index.html",
      ]),
    );
    expect(val.warnings).toEqual([
      expect.stringContaining("appStorage enabled"),
      expect.stringContaining("No local avatar"),
    ]);

    const appHtml = readFileSync(join(dir, "app/index.html"), "utf8");
    expect(appHtml).toContain("var(--color-paper, #fafafa)");
    expect(appHtml).toContain("var(--color-panel, #ffffff)");
    expect(appHtml).toContain("var(--color-ink, #18181b)");
    expect(appHtml).toContain("var(--color-line, #e7e7ea)");
    expect(appHtml).toContain("var(--color-act, #f5b544)");
    expect(appHtml).not.toMatch(/#f8f8f5|#f6f6f3|#faf8f5|#f7f6f3/i);
    expect(appHtml).toContain("window.agenticosCanvas");
    expect(appHtml).toContain("bridge.db.query");
    expect(appHtml).toContain("bridge.db.aggregate");
    expect(appHtml).toContain("bridge.db.create");
    expect(appHtml).toContain("bridge.db.delete");
    expect(appHtml).toContain("rec.values");
    expect(appHtml).toContain("bridge.storage");
    expect(appHtml).not.toMatch(/\blocalStorage\b|\bsessionStorage\b|\.innerHTML\s*=/);

    const logItemFn = readFileSync(join(dir, "functions/log-item.js"), "utf8");
    const summaryStatsFn = readFileSync(join(dir, "functions/summary-stats.js"), "utf8");
    expect(logItemFn).toContain("ctx.db.create");
    expect(logItemFn).toContain("created.record.values");
    expect(summaryStatsFn).toContain("ctx.db.aggregate");

    const evalRes = await evalCommand({ dir });
    expect(evalRes.passed).toBe(true);
  });

  it("validates capabilities.asyncMediaRender and declarative renderGateway rules cleanly", () => {
    const dir = makeTempDir("aos-render-gateway-");
    initCommand({ slug: "async-render-spec", targetDir: dir, template: "mini-app" });
    const manifestPath = join(dir, MANIFEST_FILENAME);
    const baseManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;

    // 1. capabilities.asyncMediaRender: true without renderGateway fails manifest schema.
    writeFileSync(
      manifestPath,
      JSON.stringify({ ...baseManifest, capabilities: { asyncMediaRender: true } }, null, 2),
      "utf8",
    );
    expect(() => validateCommand({ dir })).toThrow(/renderGateway/);

    // 2. capabilities.asyncMediaRender: false with renderGateway fails manifest schema.
    writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          ...baseManifest,
          capabilities: { asyncMediaRender: false },
          renderGateway: {
            protocol: "async-order-v1",
            baseUrl: "https://render.example.com",
            secretName: "RENDER_SERVICE",
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    expect(() => validateCommand({ dir })).toThrow(/asyncMediaRender/);

    // 3. HTTP, private host, disallowed MIME, and oversized outputs fail validateCommand.
    for (const badGateway of [
      {
        protocol: "async-order-v1",
        baseUrl: "http://render.example.com",
        secretName: "RENDER_SERVICE",
      },
      {
        protocol: "async-order-v1",
        baseUrl: "https://127.0.0.1",
        secretName: "RENDER_SERVICE",
      },
      {
        protocol: "async-order-v1",
        baseUrl: "https://render.example.com/v1",
        secretName: "RENDER_SERVICE",
      },
      {
        protocol: "async-order-v1",
        baseUrl: "https://render.example.com",
        secretName: "RENDER_SERVICE",
        allowedOutputs: { page: { mime: "text/html", maxBytes: 1024 } },
      },
      {
        protocol: "async-order-v1",
        baseUrl: "https://render.example.com",
        secretName: "RENDER_SERVICE",
        allowedOutputs: { doc: { mime: "application/pdf", maxBytes: 10 * 1024 * 1024 } },
      },
    ]) {
      writeFileSync(
        manifestPath,
        JSON.stringify(
          {
            ...baseManifest,
            capabilities: { asyncMediaRender: true },
            renderGateway: badGateway,
          },
          null,
          2,
        ),
        "utf8",
      );
      const res = validateCommand({ dir });
      expect(res.valid).toBe(false);
    }

    // 4. Valid declarative async-order-v1 manifest passes validateCommand cleanly.
    writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          ...baseManifest,
          capabilities: { asyncMediaRender: true },
          renderGateway: {
            protocol: "async-order-v1",
            baseUrl: "https://render.example.com",
            secretName: "RENDER_SERVICE",
            allowedOutputs: {
              video: { mime: "video/mp4", maxBytes: 48 * 1024 * 1024 },
              report: { mime: "application/pdf", maxBytes: 4 * 1024 * 1024 },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    const okRes = validateCommand({ dir });
    expect(okRes.valid).toBe(true);
    expect(okRes.errors).toEqual([]);
  });

  it("validates capabilities.qrScanner and top-level mcpBridge rules and exposes dev-console stubs", () => {
    const dir = makeTempDir("aos-mcp-qr-bridge-");
    initCommand({ slug: "loyalty-counter-spec", targetDir: dir, template: "mini-app" });
    const manifestPath = join(dir, MANIFEST_FILENAME);
    const baseManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;

    // 1. Invalid connectorKey, empty allowedTools, duplicate allowedTools, or out-of-range maxCallsPerMinute fail schema.
    for (const badBridge of [
      { connectorKey: "INVALID KEY", allowedTools: ["lookup"] },
      { connectorKey: "loyalty-pos", allowedTools: [] },
      { connectorKey: "loyalty-pos", allowedTools: ["lookup", "lookup"] },
      { connectorKey: "loyalty-pos", allowedTools: ["lookup"], maxCallsPerMinute: 121 },
    ]) {
      writeFileSync(
        manifestPath,
        JSON.stringify({ ...baseManifest, mcpBridge: badBridge }, null, 2),
        "utf8",
      );
      expect(() => validateCommand({ dir })).toThrow();
    }

    // 2. Valid mcpBridge (defaulting uiOnly: true) + capabilities.qrScanner passes cleanly.
    writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          ...baseManifest,
          capabilities: { qrScanner: true },
          mcpBridge: {
            connectorKey: "loyalty-pos",
            allowedTools: ["execute_tool", "request_action"],
            maxCallsPerMinute: 45,
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    const okRes = validateCommand({ dir });
    expect(okRes.valid).toBe(true);
    expect(okRes.errors).toEqual([]);
    expect(okRes.manifest?.capabilities?.qrScanner).toBe(true);
    expect(okRes.manifest?.mcpBridge).toEqual({
      connectorKey: "loyalty-pos",
      uiOnly: true,
      allowedTools: ["execute_tool", "request_action"],
      maxCallsPerMinute: 45,
    });

    // 3. uiOnly: false emits an isolation warning while remaining valid.
    writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          ...baseManifest,
          capabilities: { qrScanner: true },
          mcpBridge: {
            connectorKey: "loyalty-pos",
            uiOnly: false,
            allowedTools: ["execute_tool"],
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    const sharedRes = validateCommand({ dir });
    expect(sharedRes.valid).toBe(true);
    expect(sharedRes.warnings.some((w) => w.includes("mcpBridge.uiOnly is false"))).toBe(true);

    // 4. Dev console HTML includes window.agenticosCanvas.mcp and window.agenticosCanvas.scanQr stubs.
    const devHtml = buildDevConsoleHtml({
      slug: "loyalty-counter-spec",
      roleId: "loyalty-counter-spec",
      name: "Loyalty Counter",
      mode: "offline",
      miniApp: { title: "Counter", entry: "app/index.html" },
    });
    expect(devHtml).toContain("agenticos:canvas-mcp");
    expect(devHtml).toContain("agenticos:canvas-mcp-result");
    expect(devHtml).toContain("agenticos:canvas-qr");
    expect(devHtml).toContain("agenticos:canvas-qr-result");
    expect(devHtml).toContain("mcp:mcpApi");
    expect(devHtml).toContain("scanQr:scanQr");
  });
});
