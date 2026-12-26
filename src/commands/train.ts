import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { DEFAULT_API_URL, readCredentials, type ConfigLocationOptions } from "../config.js";
import { CliError, EXIT_CODES } from "../errors.js";
import {
  MANIFEST_FILENAME,
  loadManifest,
  resolveManifestPath,
  type SpecialistManifest,
  type SpecialistTool,
} from "../manifest.js";
import { assertNoInternalCostLeak } from "../security.js";
import { loadSpecialistBundle } from "../specialist-runtime.js";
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
          nextManifest.skills = nextManifest.skills.filter((p) => p !== relPath);
          manifestDirty = true;
        } else {
          const abs = resolveManifestPath(loadedManifest.rootDir, relPath);
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, `${(item.content ?? "").trimEnd()}\n`, "utf8");
          filesModified.push(relPath);
          if (!nextManifest.skills.includes(relPath)) {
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
