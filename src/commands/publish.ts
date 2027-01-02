import { createHash } from "node:crypto";
import { z } from "zod";
import { DEFAULT_API_URL, readCredentials, type ConfigLocationOptions } from "../config.js";
import { CliError, EXIT_CODES } from "../errors.js";
import {
  detectRasterAvatar,
  locateManifest,
  readContainedBinaryFile,
  SPECIALIST_RELEASE_BUMPS,
  verifyMiniAppAssetFile,
  type SpecialistManifest,
  type SpecialistReleaseBump,
  type SpecialistReleaseNotes,
} from "../manifest.js";
import { resolvePublishReleaseNotes } from "../release-notes.js";
import { assertNoInternalCostLeak } from "../security.js";
import { loadSpecialistBundle, withCompiledFunctionEntries } from "../specialist-runtime.js";
import {
  evalCommand,
  evalSuiteSchema,
  validateLiveEvaluation,
  type EvalCommandResult,
  type EvalEvaluator,
} from "./eval.js";
import { readApiErrorMessage } from "./partner-api.js";
import { validateCommand } from "./validate.js";

/** Bundled file entry included in the deterministic publish payload. */
export type DeterministicBundleFile = {
  path: string;
  bytes: number;
  sha256: string;
  content: string;
};

/** Deterministic JSON bundle uploaded to the Partner API. */
export type SpecialistBundlePayload = {
  schemaVersion: 1;
  manifest: SpecialistManifest;
  files: DeterministicBundleFile[];
  evalSummary: {
    passed: true;
    passRate: number;
    threshold: number;
    total: number;
    passedCount: number;
    skippedLocal?: boolean | undefined;
    deferredCaseIds?: string[] | undefined;
  };
};

/** Options for `agenticos publish`. */
export type PublishCommandOptions = ConfigLocationOptions & {
  dir?: string | undefined;
  dryRun?: boolean | undefined;
  draft?: boolean | undefined;
  live?: boolean | undefined;
  judge?: boolean | undefined;
  bump?: SpecialistReleaseBump | undefined;
  notesEn?: string | undefined;
  notesZh?: string | undefined;
  highlightsEn?: readonly string[] | undefined;
  highlightsZh?: readonly string[] | undefined;
  releaseNotes?: SpecialistReleaseNotes | undefined;
  apiUrl?: string | undefined;
  apiKey?: string | undefined;
  threshold?: number | undefined;
  evaluator?: EvalEvaluator | undefined;
  fetchImpl?: typeof fetch | undefined;
};

/** Result emitted by `publishCommand`. */
export type PublishCommandResult = {
  dryRun: boolean;
  draft?: boolean | undefined;
  slug: string;
  roleId: string;
  bundleSha256: string;
  fileCount: number;
  totalBytes: number;
  specialistId?: string | undefined;
  submissionId?: string | undefined;
  status: string;
  version?: string | undefined;
  releaseNumber?: number | undefined;
  changeType?: string | undefined;
  bump?: SpecialistReleaseBump | undefined;
  releaseNotes?: SpecialistReleaseNotes | undefined;
  previewUrl?: string | undefined;
  warnings?: string[] | undefined;
  evalSummary: SpecialistBundlePayload["evalSummary"];
  payloadPreview?: SpecialistBundlePayload | undefined;
};

const createSpecialistResponseSchema = z.object({
  id: z.string().min(1).optional(),
  specialistId: z.string().min(1).optional(),
  slug: z.string().min(1).optional(),
  data: z
    .object({
      specialist: z
        .object({
          id: z.string().min(1).optional(),
          slug: z.string().min(1).optional(),
          evalPassed: z.boolean().optional(),
        })
        .optional(),
    })
    .optional(),
});

const submittedReleaseSchema = z.object({
  version: z.string().min(1).optional(),
  releaseNumber: z.number().int().positive().optional(),
  changeType: z.string().min(1).optional(),
  publishedAt: z.number().int().positive().optional(),
});

const submitSpecialistResponseSchema = z.object({
  status: z.string().min(1).optional(),
  submissionId: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
  version: z.string().min(1).nullable().optional(),
  releaseNumber: z.number().int().positive().nullable().optional(),
  release: submittedReleaseSchema.nullable().optional(),
  data: z
    .object({
      specialist: z
        .object({
          id: z.string().min(1).optional(),
          status: z.string().min(1).optional(),
          version: z.string().min(1).nullable().optional(),
          liveVersion: z.string().min(1).nullable().optional(),
          currentVersion: z.string().min(1).nullable().optional(),
          releaseNumber: z.number().int().positive().nullable().optional(),
          currentReleaseNumber: z.number().int().positive().nullable().optional(),
          lastPublishedAt: z.number().int().positive().nullable().optional(),
        })
        .optional(),
      release: submittedReleaseSchema.nullable().optional(),
      version: z.string().min(1).nullable().optional(),
      releaseNumber: z.number().int().positive().nullable().optional(),
    })
    .optional(),
});

/** Recursively sort object keys so JSON serialization is byte-for-byte deterministic. */
export function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJson(item));
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, val]) => val !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    const sorted: Record<string, unknown> = {};
    for (const [key, val] of entries) {
      sorted[key] = canonicalizeJson(val);
    }
    return sorted;
  }
  return value;
}

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

async function formatApiHttpError(response: Response, fallback: string): Promise<string> {
  const detail = await readApiErrorMessage(response, fallback);
  return detail === fallback ? fallback : `${fallback}: ${detail}`;
}

/** Build deterministic sorted bundle JSON and its SHA-256 digest from validated specialist files. */
export function buildSpecialistBundle(
  dir: string | undefined,
  evalResult: EvalCommandResult & { skippedLocal?: boolean | undefined },
  options?: { releaseNotes?: SpecialistReleaseNotes | undefined },
): {
  bundle: SpecialistBundlePayload;
  canonicalJson: string;
  bundleSha256: string;
  totalBytes: number;
} {
  if (!evalResult.passed) {
    throw new CliError(
      EXIT_CODES.EVAL_FAILED,
      `Cannot bundle specialist: eval pass rate ${(evalResult.passRate * 100).toFixed(1)}% is below threshold ${(evalResult.threshold * 100).toFixed(1)}%`,
    );
  }

  const loaded = loadSpecialistBundle(dir);
  const required = loaded.manifest.imageReview?.requiredSkill;
  if (required !== undefined) {
    const skill = loaded.skills.find(
      (item) => (item.path.split("/").pop() ?? "").replace(/\.md$/i, "") === required,
    );
    if (!skill?.content.trim() || skill.content.trim().length > 64_000) {
      throw new CliError(
        EXIT_CODES.VALIDATION_ERROR,
        "The required image review skill must have content of at most 64000 characters.",
      );
    }
  }
  const rawEntries: Array<{ path: string; content: string }> = [
    { path: loaded.manifest.promptFile, content: loaded.promptContent },
    ...loaded.skills.map((skill) => ({ path: skill.path, content: skill.content })),
    ...loaded.knowledge.map((kb) => ({ path: kb.path, content: kb.content })),
    ...loaded.templates.map((tpl) => ({ path: tpl.path, content: tpl.content })),
    ...loaded.functions.map((fn) => ({ path: fn.entry, content: fn.content })),
    ...(loaded.miniApp ? [{ path: loaded.miniApp.entry, content: loaded.miniApp.content }] : []),
    ...(loaded.storage?.files ?? []),
    { path: loaded.manifest.evalsFile, content: loaded.evalsContent },
  ];

  rawEntries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const seenPaths = new Set<string>();
  const files: DeterministicBundleFile[] = [];
  let totalBytes = 0;

  for (const entry of rawEntries) {
    if (seenPaths.has(entry.path)) continue;
    seenPaths.add(entry.path);
    const bytes = Buffer.byteLength(entry.content, "utf8");
    totalBytes += bytes;
    files.push({
      path: entry.path,
      bytes,
      sha256: sha256Hex(entry.content),
      content: entry.content,
    });
  }

  const manifestWithCompiled = withCompiledFunctionEntries(loaded.manifest);
  const effectiveManifest: SpecialistManifest = options?.releaseNotes
    ? { ...manifestWithCompiled, releaseNotes: options.releaseNotes }
    : manifestWithCompiled;

  const payload: SpecialistBundlePayload = {
    schemaVersion: 1,
    manifest: effectiveManifest,
    files,
    evalSummary: {
      passed: true,
      passRate: evalResult.passRate,
      threshold: evalResult.threshold,
      total: evalResult.total,
      passedCount: evalResult.passedCount,
      ...(evalResult.skippedLocal || evalResult.total === 0 ? { skippedLocal: true } : {}),
      ...(evalResult.deferredCaseIds ? { deferredCaseIds: evalResult.deferredCaseIds } : {}),
    },
  };

  const canonicalBundle = canonicalizeJson(payload) as SpecialistBundlePayload;
  const canonicalJson = JSON.stringify(canonicalBundle);
  assertNoInternalCostLeak(canonicalJson, "publish-bundle");
  const bundleSha256 = sha256Hex(canonicalJson);

  return {
    bundle: canonicalBundle,
    canonicalJson,
    bundleSha256,
    totalBytes,
  };
}

/**
 * Validate, evaluate, bundle deterministically with SHA-256, and either preview (`--dry-run`)
 * or publish + submit the specialist to the AgenticOS Partner API.
 */
export async function publishCommand(
  options: PublishCommandOptions = {},
): Promise<PublishCommandResult> {
  if (
    options.bump !== undefined &&
    !(SPECIALIST_RELEASE_BUMPS as readonly string[]).includes(options.bump)
  ) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      `Invalid --bump "${String(options.bump)}". Expected ${SPECIALIST_RELEASE_BUMPS.join(", ")}.`,
    );
  }

  const validation = validateCommand({ dir: options.dir });
  if (!validation.valid || !validation.manifest) {
    const details = [
      ...validation.errors,
      ...validation.findings.map(
        (finding) => `${finding.file}:${finding.line} [${finding.ruleId}] ${finding.message}`,
      ),
    ];
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Specialist validation failed:\n  - ${details.join("\n  - ")}`,
      { errors: validation.errors, findings: validation.findings },
    );
  }

  const resolvedNotes = resolvePublishReleaseNotes({
    rootDir: validation.rootDir,
    manifest: validation.manifest,
    releaseNotes: options.releaseNotes,
    notesEn: options.notesEn,
    notesZh: options.notesZh,
    highlightsEn: options.highlightsEn,
    highlightsZh: options.highlightsZh,
  });
  const effectiveReleaseNotes = resolvedNotes.releaseNotes;

  const skipLocalDummyEval = Boolean(options.live || options.draft) && !options.evaluator;
  let evalResult: EvalCommandResult & { skippedLocal?: boolean | undefined };
  if (skipLocalDummyEval) {
    const loadedForSuite = loadSpecialistBundle(options.dir);
    const suite = evalSuiteSchema.parse(JSON.parse(loadedForSuite.evalsContent));
    const threshold = options.threshold ?? suite.passThreshold;
    if (threshold < 0 || threshold > 1) {
      throw new CliError(
        EXIT_CODES.USAGE_ERROR,
        `Eval threshold must be between 0 and 1 (got ${threshold})`,
      );
    }
    evalResult = {
      passed: true,
      passRate: 0,
      threshold,
      total: suite.cases.length,
      passedCount: 0,
      failedCount: 0,
      skippedLocal: true,
      results: [],
    };
  } else {
    evalResult = await evalCommand({
      dir: options.dir,
      threshold: options.threshold,
      evaluator: options.evaluator,
    });
    if (!evalResult.passed) {
      const failedCases = evalResult.results
        .filter((entry) => !entry.passed)
        .map((entry) => `${entry.id}: ${entry.failures.join("; ")}`);
      throw new CliError(
        EXIT_CODES.EVAL_FAILED,
        `Publish blocked by eval gate (${evalResult.passedCount}/${evalResult.total} passed, threshold ${(evalResult.threshold * 100).toFixed(0)}%):\n  - ${failedCases.join("\n  - ")}`,
        evalResult,
      );
    }
  }

  const warnings = [...validation.warnings];
  if (evalResult.deferredCaseIds?.length) {
    const message = `${evalResult.deferredCaseIds.length} case(s) require a live response and were not scored locally. Use "agenticos publish --live --judge" to evaluate before submission.`;
    if (!options.dryRun) throw new CliError(EXIT_CODES.EVAL_FAILED, message, evalResult);
    warnings.push(message);
  }
  const { bundle, bundleSha256, totalBytes } = buildSpecialistBundle(
    options.dir,
    evalResult,
    effectiveReleaseNotes ? { releaseNotes: effectiveReleaseNotes } : undefined,
  );
  if (resolvedNotes.source !== "manifest") {
    for (const warning of resolvedNotes.warnings) {
      if (!warnings.includes(warning)) warnings.push(warning);
    }
  }
  const declaresPublicSource = (bundle.manifest.context?.sources ?? []).some(
    (s) => s.reuse === "public",
  );
  const buildWarningsField = () => (warnings.length > 0 ? { warnings } : {});

  if (options.dryRun) {
    return {
      dryRun: true,
      slug: bundle.manifest.slug,
      roleId: bundle.manifest.roleId,
      bundleSha256,
      fileCount: bundle.files.length,
      totalBytes,
      status: "dry_run",
      ...(options.bump ? { bump: options.bump } : {}),
      ...(effectiveReleaseNotes ? { releaseNotes: effectiveReleaseNotes } : {}),
      ...buildWarningsField(),
      evalSummary: bundle.evalSummary,
      payloadPreview: bundle,
    };
  }

  const credentials = readCredentials(options);
  const authToken = options.apiKey?.trim() || credentials?.apiKey || credentials?.sessionToken;
  if (!authToken) {
    throw new CliError(
      EXIT_CODES.AUTH_ERROR,
      'Authentication required: run "agenticos login" or pass --api-key <aosk_...>',
    );
  }
  const apiUrl = (options.apiUrl?.trim() || credentials?.apiUrl || DEFAULT_API_URL).replace(
    /\/+$/,
    "",
  );
  const fetchFn = options.fetchImpl ?? fetch;

  const createResponse = await fetchFn(`${apiUrl}/v2/partners/specialists`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${authToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      manifest: bundle.manifest,
      bundleSha256,
      bundle: {
        schemaVersion: bundle.schemaVersion,
        files: bundle.files,
      },
      evalSummary: bundle.evalSummary,
      ...(options.draft ? { draft: true } : {}),
      ...(options.bump ? { bump: options.bump } : {}),
      ...(effectiveReleaseNotes ? { releaseNotes: effectiveReleaseNotes } : {}),
    }),
  });
  if (!createResponse.ok) {
    const exitCode =
      createResponse.status === 401 || createResponse.status === 403
        ? EXIT_CODES.AUTH_ERROR
        : EXIT_CODES.RUNTIME_ERROR;
    throw new CliError(
      exitCode,
      await formatApiHttpError(
        createResponse,
        `Specialist upload failed (HTTP ${createResponse.status})`,
      ),
    );
  }

  const created = createSpecialistResponseSchema.parse(await createResponse.json());
  const specialistId =
    created.specialistId ??
    created.id ??
    created.data?.specialist?.id ??
    created.slug ??
    created.data?.specialist?.slug ??
    bundle.manifest.slug;

  if (bundle.manifest.avatar) {
    const { rootDir } = locateManifest(options.dir);
    const avatarBytes = readContainedBinaryFile(rootDir, bundle.manifest.avatar, "avatar");
    const verified = detectRasterAvatar(avatarBytes);
    if (!verified) {
      throw new CliError(
        EXIT_CODES.VALIDATION_ERROR,
        `Avatar "${bundle.manifest.avatar}" is not a verified PNG, JPEG, or WebP image.`,
      );
    }
    const avatarFilename = bundle.manifest.avatar.split("/").pop() || `avatar.${verified.ext}`;
    const avatarForm = new FormData();
    avatarForm.set(
      "file",
      new Blob([Uint8Array.from(avatarBytes)], { type: verified.contentType }),
      avatarFilename,
    );
    const avatarPath = options.draft
      ? `${apiUrl}/v2/partners/specialists/${encodeURIComponent(specialistId)}/avatar?draft=1`
      : `${apiUrl}/v2/partners/specialists/${encodeURIComponent(specialistId)}/avatar`;
    const avatarRes = await fetchFn(avatarPath, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${authToken}`,
      },
      body: avatarForm,
    });
    if (!avatarRes.ok) {
      const exitCode =
        avatarRes.status === 401 || avatarRes.status === 403
          ? EXIT_CODES.AUTH_ERROR
          : EXIT_CODES.RUNTIME_ERROR;
      throw new CliError(
        exitCode,
        await formatApiHttpError(
          avatarRes,
          `Specialist avatar upload failed (HTTP ${avatarRes.status})`,
        ),
      );
    }
  }

  const miniAppAssets = bundle.manifest.miniApp?.assets ?? [];
  if (miniAppAssets.length > 0) {
    const { rootDir } = locateManifest(options.dir);
    for (const assetPath of miniAppAssets) {
      const assetName = assetPath.split("/").pop() ?? assetPath;
      const assetBytes = readContainedBinaryFile(rootDir, assetPath, "miniApp asset");
      const verified = verifyMiniAppAssetFile(assetName, assetBytes);
      if (!verified.ok) {
        throw new CliError(EXIT_CODES.VALIDATION_ERROR, verified.error);
      }
      const assetForm = new FormData();
      assetForm.set(
        "file",
        new Blob([Uint8Array.from(assetBytes)], { type: verified.contentType }),
        assetName,
      );
      assetForm.set("name", assetName);
      assetForm.set("path", assetPath);
      const assetEndpoint = options.draft
        ? `${apiUrl}/v2/partners/specialists/${encodeURIComponent(specialistId)}/mini-app/assets?draft=1`
        : `${apiUrl}/v2/partners/specialists/${encodeURIComponent(specialistId)}/mini-app/assets`;
      const assetRes = await fetchFn(assetEndpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${authToken}`,
        },
        body: assetForm,
      });
      if (!assetRes.ok) {
        const exitCode =
          assetRes.status === 401 || assetRes.status === 403
            ? EXIT_CODES.AUTH_ERROR
            : EXIT_CODES.RUNTIME_ERROR;
        throw new CliError(
          exitCode,
          await formatApiHttpError(
            assetRes,
            `Mini-App asset "${assetName}" upload failed (HTTP ${assetRes.status})`,
          ),
        );
      }
    }
  }

  const previewUrl = `https://chat.agenticos.hk/r/${encodeURIComponent(bundle.manifest.roleId)}`;

  const reconcilePublicSourceWarnings = async () => {
    if (!declaresPublicSource) return;
    try {
      const statusRes = await fetchFn(
        `${apiUrl}/v2/partners/specialists/${encodeURIComponent(specialistId)}`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${authToken}`,
            Accept: "application/json",
          },
        },
      );
      if (!statusRes.ok) return;
      const body = (await statusRes.json()) as {
        data?: { contextStatus?: { sources?: unknown } };
        contextStatus?: { sources?: unknown };
      };
      const sources = body.data?.contextStatus?.sources ?? body.contextStatus?.sources;
      if (!Array.isArray(sources)) return;
      const approvedIds = new Set(
        sources
          .filter(
            (entry): entry is { id?: string | null; status?: string } =>
              Boolean(entry && typeof entry === "object") &&
              (entry as { status?: unknown }).status === "approved",
          )
          .map((entry) => entry.id)
          .filter((value): value is string => typeof value === "string" && value.length > 0),
      );
      if (approvedIds.size > 0) {
        for (let idx = warnings.length - 1; idx >= 0; idx -= 1) {
          const msg = warnings[idx]!;
          if (!msg.includes("requires operator approval before runtime use")) continue;
          const isApproved = [...approvedIds].some((id) =>
            msg.startsWith(`Public context source "${id}" `),
          );
          if (isApproved) warnings.splice(idx, 1);
        }
      }
      const unregisteredIds = sources
        .filter(
          (entry): entry is { id?: string | null; tool?: string; status?: string } =>
            Boolean(entry && typeof entry === "object") &&
            (entry as { status?: unknown }).status === "unregistered",
        )
        .map((entry) => entry.id || entry.tool)
        .filter((value): value is string => typeof value === "string" && value.length > 0);
      if (unregisteredIds.length > 0) {
        warnings.push(
          `Unregistered public source(s): ${unregisteredIds.join(", ")}. Runtime calls will fail closed until approved by an operator.`,
        );
      }
    } catch {
      // Tolerate older API servers or transient read errors during advisory warning check.
    }
  };

  if (options.draft) {
    await reconcilePublicSourceWarnings();
    return {
      dryRun: false,
      draft: true,
      slug: bundle.manifest.slug,
      roleId: bundle.manifest.roleId,
      bundleSha256,
      fileCount: bundle.files.length,
      totalBytes,
      specialistId,
      status: "draft",
      ...(options.bump ? { bump: options.bump } : {}),
      ...(effectiveReleaseNotes ? { releaseNotes: effectiveReleaseNotes } : {}),
      previewUrl,
      ...buildWarningsField(),
      evalSummary: bundle.evalSummary,
    };
  }

  let finalEvalSummary = bundle.evalSummary;
  const evalRequired = Boolean(options.live) || created.data?.specialist?.evalPassed === false;
  if (evalRequired) {
    const evalBodyPayload = options.live
      ? { mode: "live", ...(options.judge ? { useJudge: true } : {}) }
      : {};
    const remoteEvalResponse = await fetchFn(
      `${apiUrl}/v2/partners/specialists/${encodeURIComponent(specialistId)}/eval`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${authToken}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(evalBodyPayload),
      },
    );
    if (!remoteEvalResponse.ok && (options.live || remoteEvalResponse.status !== 404)) {
      const exitCode =
        remoteEvalResponse.status === 401 || remoteEvalResponse.status === 403
          ? EXIT_CODES.AUTH_ERROR
          : EXIT_CODES.EVAL_FAILED;
      throw new CliError(
        exitCode,
        await formatApiHttpError(
          remoteEvalResponse,
          `Server-side specialist evaluation failed (HTTP ${remoteEvalResponse.status})`,
        ),
      );
    }
    if (remoteEvalResponse.ok) {
      const evalBody = (await remoteEvalResponse.json().catch(() => null)) as {
        data?: {
          eval?: {
            passed?: boolean;
            passRate?: number;
            totalCases?: number;
            passedCases?: number;
            deferredCaseIds?: string[];
            caseResults?: Array<{ id?: string; passed?: boolean; reason?: string }>;
          };
        };
      } | null;
      const remoteEval = evalBody?.data?.eval;
      if (options.live) {
        const suiteFile = bundle.files.find((file) => file.path === bundle.manifest.evalsFile);
        if (!suiteFile) {
          throw new CliError(EXIT_CODES.EVAL_FAILED, "Saved evaluation suite is missing. Submission blocked.");
        }
        const suite = evalSuiteSchema.parse(JSON.parse(suiteFile.content));
        const receipt = validateLiveEvaluation(evalBody, suite.cases.map((entry) => entry.id));
        if (!receipt.eval.passed || !receipt.evalRun.readyToSubmit ||
            receipt.eval.passRate < (options.threshold ?? suite.passThreshold)) {
          throw new CliError(EXIT_CODES.EVAL_FAILED, "Server-side live evaluation did not pass. Submission blocked.");
        }
      }
      if (remoteEval?.deferredCaseIds?.length) {
        warnings.push(
          `Hosted static checks did not run ${remoteEval.deferredCaseIds.length} output case(s). Run "agenticos eval --live" to check generated replies.`,
        );
      }
      if (remoteEval?.passed === false) {
        const failedDetails = (remoteEval.caseResults ?? [])
          .filter((entry) => entry.passed === false)
          .map((entry) => `${entry.id ?? "case"}: ${entry.reason ?? "failed"}`);
        const suffix = failedDetails.length > 0 ? `\n  - ${failedDetails.join("\n  - ")}` : "";
        throw new CliError(
          EXIT_CODES.EVAL_FAILED,
          `Server-side specialist evaluation did not pass.${suffix}`,
        );
      }
      if (
        remoteEval?.passed === true &&
        typeof remoteEval.totalCases === "number" &&
        typeof remoteEval.passedCases === "number"
      ) {
        finalEvalSummary = {
          passed: true,
          passRate:
            typeof remoteEval.passRate === "number"
              ? remoteEval.passRate
              : remoteEval.totalCases > 0
                ? remoteEval.passedCases / remoteEval.totalCases
                : 1,
          threshold: bundle.evalSummary.threshold,
          total: remoteEval.totalCases,
          passedCount: remoteEval.passedCases,
        };
      }
    }
  }

  const submitResponse = await fetchFn(
    `${apiUrl}/v2/partners/specialists/${encodeURIComponent(specialistId)}/submit`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${authToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        bundleSha256,
        ...(options.bump ? { bump: options.bump } : {}),
        ...(effectiveReleaseNotes ? { releaseNotes: effectiveReleaseNotes } : {}),
      }),
    },
  );
  if (!submitResponse.ok) {
    const exitCode =
      submitResponse.status === 401 || submitResponse.status === 403
        ? EXIT_CODES.AUTH_ERROR
        : EXIT_CODES.RUNTIME_ERROR;
    throw new CliError(
      exitCode,
      await formatApiHttpError(
        submitResponse,
        `Specialist submission failed (HTTP ${submitResponse.status})`,
      ),
    );
  }

  const submitted = submitSpecialistResponseSchema.parse(await submitResponse.json());
  const submissionId = submitted.submissionId ?? submitted.id ?? submitted.data?.specialist?.id;
  const finalStatus = submitted.status ?? submitted.data?.specialist?.status ?? "submitted";
  const mintedVersion =
    submitted.data?.release?.version ??
    submitted.release?.version ??
    submitted.data?.version ??
    submitted.version ??
    submitted.data?.specialist?.liveVersion ??
    submitted.data?.specialist?.currentVersion ??
    submitted.data?.specialist?.version ??
    undefined;
  const mintedReleaseNumber =
    submitted.data?.release?.releaseNumber ??
    submitted.release?.releaseNumber ??
    submitted.data?.releaseNumber ??
    submitted.releaseNumber ??
    submitted.data?.specialist?.releaseNumber ??
    submitted.data?.specialist?.currentReleaseNumber ??
    undefined;
  const mintedChangeType =
    submitted.data?.release?.changeType ?? submitted.release?.changeType ?? undefined;
  await reconcilePublicSourceWarnings();
  return {
    dryRun: false,
    slug: bundle.manifest.slug,
    roleId: bundle.manifest.roleId,
    bundleSha256,
    fileCount: bundle.files.length,
    totalBytes,
    specialistId,
    ...(submissionId ? { submissionId } : {}),
    status: finalStatus,
    ...(mintedVersion ? { version: mintedVersion } : {}),
    ...(mintedReleaseNumber !== undefined ? { releaseNumber: mintedReleaseNumber } : {}),
    ...(mintedChangeType ? { changeType: mintedChangeType } : {}),
    ...(options.bump ? { bump: options.bump } : {}),
    ...(effectiveReleaseNotes ? { releaseNotes: effectiveReleaseNotes } : {}),
    previewUrl,
    ...buildWarningsField(),
    evalSummary: finalEvalSummary,
  };
}
