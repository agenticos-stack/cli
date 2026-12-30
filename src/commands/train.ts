import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { DEFAULT_API_URL, readCredentials, type ConfigLocationOptions } from "../config.js";
import { CliError, EXIT_CODES } from "../errors.js";
import {
  MANIFEST_FILENAME,
  loadManifest,
  resolveManifestPath,
  skillEntryPath,
  type SpecialistManifest,
  type SpecialistTool,
} from "../manifest.js";
import { assertNoInternalCostLeak } from "../security.js";
import { loadSpecialistBundle, type LoadedSpecialistBundle } from "../specialist-runtime.js";
import { readApiErrorMessage } from "./partner-api.js";

const trainResponseSchema = z.object({
  reply: z.string().min(1),
  routingNote: z.string().optional(),
  proposedPatch: z.object({
    instructions: z
      .object({
        next: z.string().min(1),
        summary: z.string().min(1),
      })
      .optional(),
    skills: z
      .array(
        z.object({
          action: z.enum(["upsert", "remove"]),
          filename: z.string().min(1),
          description: z.string().optional(),
          content: z.string().optional(),
          summary: z.string().min(1),
        }),
      )
      .optional(),
    knowledge: z
      .array(
        z.object({
          action: z.enum(["upsert", "remove"]),
          filename: z.string().min(1),
          kind: z.enum(["reference", "playbook", "template"]).optional(),
          content: z.string().optional(),
          summary: z.string().min(1),
        }),
      )
      .optional(),
    externalTools: z
      .array(
        z.object({
          action: z.enum(["upsert", "remove"]),
          label: z.string().min(1),
          endpointUrl: z.string().url().optional(),
          description: z.string().optional(),
          transport: z.enum(["http_get", "mcp"]).optional(),
          parameters: z.record(z.string(), z.unknown()).optional(),
          summary: z.string().min(1),
        }),
      )
      .optional(),
    evalCases: z
      .array(
        z.object({
          id: z.string().min(1),
          name: z.string().min(1),
          prompt: z.string().min(1),
          expectedIncludes: z.array(z.string().min(1)),
          forbiddenIncludes: z.array(z.string().min(1)).optional(),
          summary: z.string().min(1),
        }),
      )
      .optional(),
  }),
});

export type TrainCommandProposedPatch = z.infer<typeof trainResponseSchema>["proposedPatch"];

/** Options for `agenticos train "<feedback>"`. */
export type TrainCommandOptions = ConfigLocationOptions & {
  feedback: string;
  dir?: string | undefined;
  slug?: string | undefined;
  apply?: boolean | undefined;
  apiUrl?: string | undefined;
  apiKey?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
};

/** Result returned by `trainCommand`. */
export type TrainCommandResult = {
  slug: string;
  roleId: string;
  reply: string;
  routingNote?: string | undefined;
  proposedPatch: TrainCommandProposedPatch;
  applied: boolean;
  filesModified: string[];
  previewUrl: string;
  apiUrl: string;
};

const reviewedProposalSchema = z.strictObject({
  version: z.literal(1),
  root: z.string(),
  slug: z.string(),
  roleId: z.string(),
  bundleHash: z.string(),
  changes: z
    .array(
      z.strictObject({
        path: z.string(),
        before: z.string().nullable(),
        after: z.string().nullable(),
      }),
    )
    .min(1),
});

type ReviewedProposal = z.infer<typeof reviewedProposalSchema>;
type ProposalChange = ReviewedProposal["changes"][number];

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function bundleFingerprint(bundle: LoadedSpecialistBundle): string {
  return digest(JSON.stringify(bundle));
}

function proposalError(message: string): never {
  throw new CliError(EXIT_CODES.RUNTIME_ERROR, message);
}

// Never follow a symlink in a destination, including a dangling symlink.
function safeDestination(root: string, path: string): string {
  const parts = path.split("/");
  let current = root;
  for (const part of parts) {
    current = resolve(current, part);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) proposalError(`Unsafe symlink in proposal destination: ${path}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return current;
}

function nonTrainingFields(manifest: Record<string, unknown>) {
  const other = { ...manifest };
  delete other.skills;
  delete other.knowledge;
  return other;
}

function isSharedDestination(
  bundle: LoadedSpecialistBundle,
  kind: "skills" | "knowledge",
  path: string,
): boolean {
  const other = nonTrainingFields(JSON.parse(bundle.rawManifestText));
  const containsPath = (value: unknown): boolean =>
    typeof value === "string"
      ? value === path
      : Array.isArray(value)
        ? value.some(containsPath)
        : value !== null && typeof value === "object"
          ? Object.values(value).some(containsPath)
          : false;
  return (
    containsPath(other) ||
    (kind === "skills"
      ? (bundle.manifest.knowledge ?? [])
      : bundle.manifest.skills.map(skillEntryPath)
    ).includes(path)
  );
}

function reviewedChanges(
  bundle: LoadedSpecialistBundle,
  patch: TrainCommandProposedPatch,
): ProposalChange[] {
  if (patch.instructions || patch.externalTools?.length || patch.evalCases?.length) {
    proposalError(
      "Reviewed improvements may only change knowledge and skills; reject instructions, tools and evals.",
    );
  }
  const manifest = JSON.parse(bundle.rawManifestText) as Record<string, unknown>;
  const changes: ProposalChange[] = [];
  const seen = new Set<string>();
  for (const kind of ["skills", "knowledge"] as const) {
    const existing = bundle.manifest[kind] ?? [];
    const entries = [...existing];
    const entryPathOf = (entry: (typeof entries)[number]) =>
      typeof entry === "string" ? entry : skillEntryPath(entry);
    for (const item of patch[kind] ?? []) {
      if (
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,76}\.md$/.test(item.filename) ||
        item.filename.includes("..")
      ) {
        proposalError(`Unsafe proposal filename: ${item.filename}`);
      }
      const path = `${kind}/${item.filename}`;
      if (seen.has(path)) proposalError(`Duplicate proposal destination: ${path}`);
      seen.add(path);
      const abs = safeDestination(bundle.rootDir, path);
      const index = entries.findIndex((entry) => entryPathOf(entry) === path);
      if (item.action === "remove") {
        if (index < 0) proposalError(`Cannot remove unlisted file: ${path}`);
        if (isSharedDestination(bundle, kind, path)) {
          proposalError(`Proposal destination is shared with another bundle asset: ${path}`);
        }
        changes.push({ path, before: readFileSync(abs, "utf8"), after: null });
        entries.splice(index, 1);
        continue;
      }
      if (item.content === undefined || !item.content.trim())
        proposalError(`Missing content for ${path}`);
      if (index < 0 && existsSync(abs))
        proposalError(`Refusing to overwrite untracked file: ${path}`);
      if (isSharedDestination(bundle, kind, path))
        proposalError(`Proposal destination is shared with another bundle asset: ${path}`);
      const before = index < 0 ? null : readFileSync(abs, "utf8");
      const after = `${item.content.trimEnd()}\n`;
      if (before !== after) changes.push({ path, before, after });
      if (index < 0) entries.push(path);
    }
    if (JSON.stringify(entries) !== JSON.stringify(existing)) manifest[kind] = entries;
  }
  const manifestAfter = `${JSON.stringify(manifest, null, 2)}\n`;
  if (JSON.stringify(manifest) !== JSON.stringify(JSON.parse(bundle.rawManifestText))) {
    safeDestination(bundle.rootDir, MANIFEST_FILENAME);
    changes.push({ path: MANIFEST_FILENAME, before: bundle.rawManifestText, after: manifestAfter });
  }
  if (!changes.length)
    proposalError("The proposal contains no applicable knowledge or skill changes.");
  return changes;
}

/** Generate a local, reviewable proposal without changing the specialist bundle. */
export async function saveTrainProposal(
  options: TrainCommandOptions & { proposalPath: string },
): Promise<{ proposalPath: string; sha256: string }> {
  if (options.apply) proposalError("A saved proposal cannot be applied during generation.");
  const before = loadSpecialistBundle(options.dir);
  if (options.slug && options.slug.trim() !== before.manifest.slug) {
    proposalError("Proposal specialist slug must match the local manifest.");
  }
  const result = await trainCommand({ ...options, apply: false });
  const bundle = loadSpecialistBundle(options.dir);
  if (bundleFingerprint(before) !== bundleFingerprint(bundle)) {
    proposalError("Specialist bundle changed while the proposal was generated.");
  }
  const proposal: ReviewedProposal = {
    version: 1,
    root: realpathSync(bundle.rootDir),
    slug: bundle.manifest.slug,
    roleId: bundle.manifest.roleId,
    bundleHash: bundleFingerprint(bundle),
    changes: reviewedChanges(bundle, result.proposedPatch),
  };
  const text = `${JSON.stringify(proposal, null, 2)}\n`;
  writeFileSync(options.proposalPath, text, { encoding: "utf8", flag: "wx" });
  return { proposalPath: options.proposalPath, sha256: digest(text) };
}

/** Inspect the complete before/after changes and their exact review digest. */
export function inspectTrainProposal(proposalPath: string): ReviewedProposal & { sha256: string } {
  const text = readFileSync(proposalPath, "utf8");
  const proposal = reviewedProposalSchema.parse(JSON.parse(text));
  return { ...proposal, sha256: digest(text) };
}

/** Apply only the exact proposal reviewed against the same unchanged local bundle. */
export function applyTrainProposal(options: {
  dir?: string | undefined;
  proposalPath: string;
  reviewedSha256: string;
}): { filesModified: string[] } {
  const proposal = inspectTrainProposal(options.proposalPath);
  if (
    !/^[a-f0-9]{64}$/.test(options.reviewedSha256) ||
    proposal.sha256 !== options.reviewedSha256
  ) {
    proposalError("Proposal does not match the reviewed SHA-256.");
  }
  const bundle = loadSpecialistBundle(options.dir);
  if (
    realpathSync(bundle.rootDir) !== proposal.root ||
    bundle.manifest.slug !== proposal.slug ||
    bundle.manifest.roleId !== proposal.roleId ||
    bundleFingerprint(bundle) !== proposal.bundleHash
  ) {
    proposalError("Proposal does not match this specialist or its bundle has changed.");
  }
  const seen = new Set<string>();
  const currentManifest = JSON.parse(bundle.rawManifestText) as Record<string, unknown>;
  let expectedManifest: Record<string, unknown> | undefined;
  for (const change of proposal.changes) {
    if (seen.has(change.path)) proposalError(`Duplicate proposal destination: ${change.path}`);
    seen.add(change.path);
    if (change.path === MANIFEST_FILENAME) {
      if (change.before !== bundle.rawManifestText || change.after === null)
        proposalError("Invalid manifest change.");
      expectedManifest = JSON.parse(change.after) as Record<string, unknown>;
      if (
        JSON.stringify(nonTrainingFields(currentManifest)) !==
        JSON.stringify(nonTrainingFields(expectedManifest))
      )
        proposalError("Proposal changes unrelated manifest fields.");
    } else if (
      !/^(skills|knowledge)\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,76}\.md$/.test(change.path) ||
      change.path.includes("..") ||
      (change.before === null && change.after === null)
    ) {
      proposalError(`Unsafe proposal destination: ${change.path}`);
    }
    const abs = safeDestination(bundle.rootDir, change.path);
    const actual = existsSync(abs) ? readFileSync(abs, "utf8") : null;
    if (actual !== change.before) proposalError(`Proposal destination changed: ${change.path}`);
  }
  // Manifest edits may only add/remove the paths represented in this proposal's diff.
  // Removals have no file change; each removed path must already be listed.
  const next = expectedManifest ?? currentManifest;
  for (const kind of ["skills", "knowledge"] as const) {
    const oldPaths =
      kind === "skills"
        ? bundle.manifest.skills.map(skillEntryPath)
        : (bundle.manifest.knowledge ?? []);
    const rawNext = next[kind] ?? [];
    if (!Array.isArray(rawNext)) proposalError("Invalid proposal manifest paths.");
    const nextPaths: string[] = [];
    for (const entry of rawNext) {
      if (typeof entry === "string") {
        nextPaths.push(entry);
      } else if (
        kind === "skills" &&
        entry &&
        typeof entry === "object" &&
        !Array.isArray(entry) &&
        typeof (entry as Record<string, unknown>).path === "string"
      ) {
        nextPaths.push((entry as Record<string, unknown>).path as string);
      } else {
        proposalError("Invalid proposal manifest paths.");
      }
    }
    if (new Set(nextPaths).size !== nextPaths.length)
      proposalError("Invalid proposal manifest paths.");
    for (const path of nextPaths) {
      if (
        !oldPaths.includes(path) &&
        !proposal.changes.some((c) => c.path === path && c.before === null)
      ) {
        proposalError(`Unreviewed manifest addition: ${path}`);
      }
    }
    for (const path of oldPaths) {
      if (
        !nextPaths.includes(path) &&
        !proposal.changes.some((c) => c.path === path && c.after === null)
      ) {
        proposalError(`Unreviewed manifest removal: ${path}`);
      }
    }
    for (const change of proposal.changes.filter((c) => c.path.startsWith(`${kind}/`))) {
      if (nextPaths.includes(change.path) !== (change.after !== null))
        proposalError(`Invalid proposal destination: ${change.path}`);
      if (change.before === null && oldPaths.includes(change.path))
        proposalError(`Invalid new file: ${change.path}`);
      if (change.before !== null && !oldPaths.includes(change.path))
        proposalError(`Untracked proposal destination: ${change.path}`);
      if (isSharedDestination(bundle, kind, change.path)) {
        proposalError(`Proposal destination is shared with another bundle asset: ${change.path}`);
      }
    }
  }
  const written: ProposalChange[] = [];
  try {
    for (const change of proposal.changes) {
      const abs = safeDestination(bundle.rootDir, change.path);
      mkdirSync(dirname(abs), { recursive: true });
      if (change.after === null) unlinkSync(abs);
      else
        writeFileSync(abs, change.after, {
          encoding: "utf8",
          ...(change.before === null ? { flag: "wx" } : {}),
        });
      written.push(change);
    }
  } catch (error) {
    for (const change of written.reverse()) {
      const abs = resolve(bundle.rootDir, change.path);
      if (change.before === null) unlinkSync(abs);
      else writeFileSync(abs, change.before, "utf8");
    }
    throw error;
  }
  return { filesModified: proposal.changes.map((change) => change.path) };
}

function sanitizeMdName(raw: string, fallback: string): string {
  const base = raw.trim().split("/").pop()?.trim() ?? "";
  const withExt = base.endsWith(".md") ? base : `${base}.md`;
  return /^[a-z0-9][a-z0-9._-]{0,76}\.md$/i.test(withExt) ? withExt.toLowerCase() : fallback;
}

/**
 * Send coaching feedback for a specialist (using local workspace bundle overrides)
 * to the shared Trainer API and optionally apply proposed diffs to local files.
 */
export async function trainCommand(options: TrainCommandOptions): Promise<TrainCommandResult> {
  const feedback = options.feedback.trim();
  if (!feedback) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      'Usage: agenticos train "<feedback>" [--dir <path>] [--slug <slug>] [--apply]',
    );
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

  const loadedManifest = loadManifest(options.dir);
  const bundle = loadSpecialistBundle(options.dir);
  const targetSlug = options.slug?.trim() || loadedManifest.manifest.slug;

  const response = await fetchFn(
    `${apiUrl}/v2/partners/studio/specialists/${encodeURIComponent(targetSlug)}/train`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${authToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        message: feedback,
        bundleOverride: {
          instructions: bundle.promptContent,
          skills: bundle.skills.map((skill, idx) => ({
            id: `sk-${idx + 1}`,
            filename: skill.path.split("/").pop() ?? skill.path,
            description: skill.title,
            content: skill.content,
          })),
          knowledge: bundle.knowledge.map((kb, idx) => ({
            id: `kb-${idx + 1}`,
            filename: kb.path.split("/").pop() ?? kb.path,
            kind: "reference" as const,
            status: "active" as const,
            previewContent: kb.content,
          })),
        },
      }),
    },
  );
  if (response.status === 401 || response.status === 403) {
    const fallback = `Authentication failed (HTTP ${response.status}). Run "agenticos login" to re-authenticate.`;
    const detail = await readApiErrorMessage(response, fallback);
    throw new CliError(
      EXIT_CODES.AUTH_ERROR,
      detail === fallback ? fallback : `${fallback} (${detail})`,
    );
  }
  if (!response.ok) {
    const fallback = `Specialist training failed (HTTP ${response.status})`;
    const detail = await readApiErrorMessage(response, fallback);
    throw new CliError(
      EXIT_CODES.RUNTIME_ERROR,
      detail === fallback ? fallback : `${fallback}: ${detail}`,
    );
  }

  const envelope = (await response.json()) as { data?: unknown };
  const payload = envelope?.data !== undefined ? envelope.data : envelope;
  assertNoInternalCostLeak(payload, "train-response");
  const parsed = trainResponseSchema.parse(payload);

  const filesModified: string[] = [];
  if (options.apply) {
    const patch = parsed.proposedPatch;
    const nextManifest: SpecialistManifest = {
      ...loadedManifest.manifest,
      skills: [...loadedManifest.manifest.skills],
      knowledge: [...(loadedManifest.manifest.knowledge ?? [])],
      tools: [...loadedManifest.manifest.tools],
    };
    let manifestDirty = false;

    if (patch.instructions) {
      const promptAbs = resolveManifestPath(loadedManifest.rootDir, nextManifest.promptFile);
      mkdirSync(dirname(promptAbs), { recursive: true });
      writeFileSync(promptAbs, `${patch.instructions.next.trimEnd()}\n`, "utf8");
      filesModified.push(nextManifest.promptFile);
    }

    if (patch.skills && patch.skills.length > 0) {
      for (let i = 0; i < patch.skills.length; i += 1) {
        const item = patch.skills[i]!;
        const fileName = sanitizeMdName(item.filename, `skill-${i + 1}.md`);
        const relPath = `skills/${fileName}`;
        if (item.action === "remove") {
          nextManifest.skills = nextManifest.skills.filter((p) => skillEntryPath(p) !== relPath);
          manifestDirty = true;
        } else {
          const abs = resolveManifestPath(loadedManifest.rootDir, relPath);
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, `${(item.content ?? "").trimEnd()}\n`, "utf8");
          filesModified.push(relPath);
          if (!nextManifest.skills.some((p) => skillEntryPath(p) === relPath)) {
            nextManifest.skills.push(relPath);
            manifestDirty = true;
          }
        }
      }
    }

    if (patch.knowledge && patch.knowledge.length > 0) {
      const kbList = nextManifest.knowledge ?? [];
      for (let i = 0; i < patch.knowledge.length; i += 1) {
        const item = patch.knowledge[i]!;
        const fileName = sanitizeMdName(item.filename, `knowledge-${i + 1}.md`);
        const relPath = `knowledge/${fileName}`;
        if (item.action === "remove") {
          nextManifest.knowledge = kbList.filter((p) => p !== relPath);
          manifestDirty = true;
        } else {
          const abs = resolveManifestPath(loadedManifest.rootDir, relPath);
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, `${(item.content ?? "").trimEnd()}\n`, "utf8");
          filesModified.push(relPath);
          if (!kbList.includes(relPath)) {
            kbList.push(relPath);
            manifestDirty = true;
          }
        }
      }
      nextManifest.knowledge = kbList;
    }

    if (patch.externalTools && patch.externalTools.length > 0) {
      const nextTools: SpecialistTool[] = [...nextManifest.tools];
      for (const tool of patch.externalTools) {
        const idx = nextTools.findIndex((existing) =>
          typeof existing === "string" ? existing === tool.label : existing.name === tool.label,
        );
        if (tool.action === "remove") {
          if (idx >= 0) {
            nextTools.splice(idx, 1);
            manifestDirty = true;
          }
        } else if (tool.endpointUrl) {
          const record: SpecialistTool = {
            name: tool.label,
            description: tool.description || `${tool.label} endpoint`,
            endpoint: tool.endpointUrl,
            transport: tool.transport ?? "http_get",
            ...(tool.parameters ? { parameters: tool.parameters } : {}),
          };
          if (idx >= 0) nextTools[idx] = record;
          else nextTools.push(record);
          manifestDirty = true;
        }
      }
      nextManifest.tools = nextTools;
    }

    if (manifestDirty) {
      writeFileSync(
        resolve(loadedManifest.rootDir, MANIFEST_FILENAME),
        `${JSON.stringify(nextManifest, null, 2)}\n`,
        "utf8",
      );
      filesModified.push(MANIFEST_FILENAME);
    }

    if (patch.evalCases && patch.evalCases.length > 0) {
      const evalsAbs = resolveManifestPath(loadedManifest.rootDir, nextManifest.evalsFile);
      let existingCases: Array<Record<string, unknown>> = [];
      let existingPassThreshold: number | undefined;
      if (existsSync(evalsAbs)) {
        try {
          const existingJson = JSON.parse(readFileSync(evalsAbs, "utf8")) as {
            passThreshold?: unknown;
            cases?: Array<Record<string, unknown>>;
          };
          if (typeof existingJson.passThreshold === "number") {
            existingPassThreshold = existingJson.passThreshold;
          }
          if (Array.isArray(existingJson.cases)) {
            existingCases = [...existingJson.cases];
          }
        } catch {
          existingCases = [];
        }
      }
      for (const ev of patch.evalCases) {
        const nextEntry = {
          id: ev.id,
          input: ev.prompt,
          assert: {
            contains: ev.expectedIncludes,
            ...(ev.forbiddenIncludes && ev.forbiddenIncludes.length > 0
              ? { notContains: ev.forbiddenIncludes }
              : {}),
          },
        };
        const idx = existingCases.findIndex((c) => c.id === ev.id);
        if (idx >= 0) existingCases[idx] = nextEntry;
        else existingCases.push(nextEntry);
      }
      mkdirSync(dirname(evalsAbs), { recursive: true });
      const nextEvalsDoc = {
        ...(existingPassThreshold !== undefined ? { passThreshold: existingPassThreshold } : {}),
        cases: existingCases,
      };
      writeFileSync(evalsAbs, `${JSON.stringify(nextEvalsDoc, null, 2)}\n`, "utf8");
      filesModified.push(nextManifest.evalsFile);
    }
  }

  return {
    slug: loadedManifest.manifest.slug,
    roleId: loadedManifest.manifest.roleId,
    reply: parsed.reply,
    ...(parsed.routingNote ? { routingNote: parsed.routingNote } : {}),
    proposedPatch: parsed.proposedPatch,
    applied: Boolean(options.apply),
    filesModified,
    previewUrl: `https://chat.agenticos.hk/r/${encodeURIComponent(loadedManifest.manifest.roleId)}?draft=1`,
    apiUrl,
  };
}
