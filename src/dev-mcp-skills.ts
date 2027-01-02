import { createHash } from "node:crypto";
import {
  PLATFORM_TOOLS_PUBLIC_URL,
  PLATFORM_TOOLS_REFERENCE_MD,
} from "./platform-tools-catalog.js";
import type { LoadedSpecialistBundle } from "./specialist-runtime.js";

export const SKILLS_EXTENSION_ID = "io.modelcontextprotocol/skills";
export const DEV_SKILL_URI = "skill://agenticos-specialist-dev/SKILL.md";

export type DevMcpSkillResource = {
  uri: string;
  digest: string;
  size: number;
};

export type DevMcpSkillEntry = {
  uri: string;
  frontmatter: {
    name: string;
    description: string;
  };
  resources: DevMcpSkillResource[];
};

export type DevMcpResourceDescriptor = {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
};

export type DevMcpPromptDescriptor = {
  name: string;
  title: string;
  description: string;
  arguments: Array<{
    name: string;
    description: string;
    required?: boolean | undefined;
  }>;
};

const SPECIALIST_DEV_SKILL_MD = `---
name: agenticos-specialist-dev
description: "Authoritative developer playbook for building AgenticOS specialists: 3-tier tool architecture, Chat Portal Chrome Freeze, Option A visual tokens, zero-CDN sandbox rules, and CLI/MCP workflows."
---

# AgenticOS Specialist Development Guide

Read the bundled reference sheets before modifying specialist manifests, bundled functions, Canvas templates, or Mini-Apps:
- \`skill://agenticos-specialist-dev/references/tool-architecture.md\` — 3-tier tool hierarchy (28 Tier 1 capabilities + \`mcpBridge\` -> Tier 2 bundled \`functions[]\` / \`miniApp\` / \`templates[]\` / \`storage\` -> Tier 3 external \`tools[]\`; zero platform custom tools).
- \`skill://agenticos-specialist-dev/references/platform-tools.md\` — Full Tier 1 platform tool catalog (39 built-in tools + 8 Managed OAuth connectors): exact tool names, parameters, \`run_js\` allowlist, disabled scopes, and retail token charges (also via \`agenticos tools\` or ${PLATFORM_TOOLS_PUBLIC_URL}).
- \`skill://agenticos-specialist-dev/references/chat-surfaces.md\` — Chat Portal Chrome Freeze, surface selection, zero-CDN sandbox CSP, and \`window.agenticosCanvas\` bridge contract.
- \`skill://agenticos-specialist-dev/references/visual-standards.md\` — Option A cool-zinc tokens (\`/canvas-tokens.css\`), bilingual EN/\`zh-HK\` layout, \`360px\` narrow-panel responsiveness, and \`512x512\` raster avatar standards.

## Recommended Local & Cloud Loop
1. \`agenticos init <slug> --template app-storage\` — Scaffold an isolated per-user SQLite + Mini-App + bundled functions starter (see \`examples/hk-personal-finance-analyst/\` for a complete flagship reference).
2. \`agenticos tools --metered\` — Inspect Tier 1 built-in tool names, parameters, \`run_js\` eligibility, and user-wallet token charges offline.
3. \`agenticos validate\` — Verify manifest schema, \`storage/descriptor.json\` + migration SHA-256 digests, sandbox HTML, SSRF rules, secrets, and avatar dimensions.
4. \`agenticos fn test <name> --args '{}'\` — Run Tier 2 bundled functions in a local isolated VM (add \`--live\` for Cloudflare V8).
5. \`agenticos dev\` — Preview Chat, Mini-App (with local in-memory \`window.agenticosCanvas.db\`), Canvas, Trace, and SEP-2640 MCP skills locally with hot-reload.
6. \`agenticos publish --draft\` — Save the candidate before hosted evaluation.
7. \`agenticos eval --live --judge --trace\` — Inspect actual tool calls, status, summaries, response and judge result; use the Dev Console Trace for call details where needed. A static pass or judge score alone does not prove the right calls were made.
8. \`agenticos preview create --guest\` — Share an isolated draft preview link (or author storage schemas over MCP with \`set_specialist_storage\`).
9. \`agenticos publish\` — Submit for Marketplace review when ready.

## Ground specialist answers
- Register a small factual Markdown guide in \`knowledge[]\`, for example \`"knowledge": ["knowledge/production-guide.md"]\`. With \`memory.bundle\` enabled, instruct the specialist to read it for stable behavior; the first entry is \`read_reference({id: "knowledge:1"})\`. Maintain the guide as facts change.
- Look up current support with a read-only live capability tool, not a bundled guide. For example, \`list_media_models({})\` with \`capabilities.mediaGeneration: true\` lists currently published media models and token cost estimates. If a lookup fails or is unavailable, say so; do not invent support.
- For workflows requiring a quote, obtain the actual itemized, user-specific quote from the service for the user's selections and quantities, then obtain explicit approval before proceeding. Neither a knowledge reference nor a capability listing is the user's quote or approval.
- Include eval cases for reference use, current capability lookup, missing information and approval. Hosted live eval checks all saved cases; use \`agenticos dev --cloud\` and the Dev Console Trace for additional exploration. Avoid irrelevant details and claims unsupported by the reference, live result or user input. Live evaluation uses the hosted service and may be metered.
`;

const REF_TOOL_ARCHITECTURE_MD = `# 3-Tier Specialist Tool Architecture

Choose the **lowest tier** that solves the user's job. Never add specialist-specific custom tools, API routes, capability flags, or React panels to the AgenticOS platform.

## Tier 1 — 28 Canonical Horizontal Capabilities (\`capabilities.*\` & \`capabilities.connectors[]\`)
- Core: \`memory\`, \`webBrowsing\`, \`codeMode\`, \`interactiveCanvas\`, \`fileReading\`, \`actionCards\`, \`customSkills\`
- Media & Capture: \`audioCapture\`, \`mediaGeneration\`, \`asyncMediaRender\` (with declarative \`renderGateway\` + host-pinned Partner Secret), \`qrScanner\` (host-mediated \`window.agenticosCanvas.scanQr()\` modal for Mini-Apps), \`videoEditor\`
- Data, Commerce & Structured UI: \`appStorage\`, \`productCards\`, \`structuredRecords\`, \`websitePublishing\`
- Productivity, Messaging & Collaboration: \`teamMembers\`, \`reminders\`, \`email\`, \`googleDrive\`, \`whatsappInbox\`, \`whatsappInboxMode\` (\`"full" | "draft_only"\`), \`whatsappEnquiries\`
- Marketing & Analytics: \`socialMedia\`, \`metaAds\`, \`searchConsole\`, \`analytics\`
- Generic connectors: \`connectors\` (up to 16 lowercase keys: \`gmail\`, \`google_drive\`, \`facebook\`, \`instagram\`, \`meta_ads\`, \`google_search_console\`, \`google_analytics\`, \`imap_smtp\`).
- Top-level \`mcpBridge\` (\`{ connectorKey, uiOnly: true, allowedTools[], maxCallsPerMinute? }\`): Host-mediated User-OAuth MCP bridge for Mini-Apps (\`window.agenticosCanvas.mcp.call()\`). When \`uiOnly: true\` (default), \`connectorKey\` tools are excluded from LLM turns and Code Mode.
- Read \`references/platform-tools.md\` (or run \`agenticos tools\` / visit ${PLATFORM_TOOLS_PUBLIC_URL}) for exact Tier 1 tool names (\`web_search\`, \`fetch_url\`, \`generate_pdf\`, \`list_media_models\`, \`generate_image\`, \`generate_video\`, \`find_team_members\`, etc.), parameters, \`run_js\` eligibility, disabled scopes, and user-wallet token charges.

## Tier 2 — Agent-Bundled Primitives (Default for Specialist Logic & UI)
- **\`functions[]\`:** Up to 8 sandboxed JS/MJS/TS/MTS modules (\`<= 256 KiB\` compiled each, \`512 KiB\` total, relative local imports auto-inlined). Direct network is disabled (\`globalOutbound: null\`); opt into up to 4 public HTTPS \`allowedHosts\` for host-pinned \`ctx.fetch\` with encrypted Partner Secrets and optional per-call \`billing\`. When \`capabilities.appStorage: true\`, functions also receive \`ctx.db.{schema,query,aggregate,get,create,update,delete,batch}\` (mark read-only functions \`readOnly: true\` for \`run_js\` Code Mode).
- **\`storage\` (\`capabilities.appStorage: true\`):** Dedicated isolated per-user SQLite database (\`app-storage/v1\`, zero raw SQL, 48-byte UTF-8 \`LIKE\` cap, 16 MiB soft cap). Scaffold with \`agenticos init --template app-storage\`, author remotely via Consumer MCP \`set_specialist_storage\`, and see \`examples/hk-personal-finance-analyst/\` as the flagship relational Mini-App example.
- **\`miniApp\` + \`miniApp.assets[]\`:** Self-contained \`app/*.html\` (\`<= 200 KiB\`) plus up to 16 companion R2 static/WASM assets (\`<= 2 MiB\` each, \`8 MiB\` total).
- **\`templates[]\`:** Self-contained HTML Canvas deliverables (\`<= 120,000\` chars) or schema-backed data-driven players (\`#canvas-schema\` \`<= 8 KiB\`, \`maxItems <= 256\`).

## Tier 3 — External Partner APIs / MCP (\`tools[]\`)
- Reserve strictly for private partner databases, inbound webhooks, or heavy stateful compute exceeding Tier 2 V8 limits.
- \`http_get\` is read-only \`GET\` over HTTPS; enforce fail-closed constant-time Bearer auth with \`agenticos secrets set\`. Never leave endpoint-less placeholder entries in \`tools[]\` (use \`tools: []\`).
`;

const REF_CHAT_SURFACES_MD = `# Chat Surfaces, Chrome Freeze & Sandbox Bridge

## Chat Portal Chrome Freeze
- Specialists own the conversation, Canvas deliverable body, and bundled Mini-App body — never the Chat portal frame.
- Do NOT duplicate the host's titlebar, version picker, share controls, chat composer, job history list, or fake platform approval dialogs/receipts inside Canvas or Mini-App HTML.
- Only the Canvas header shows the saved version. Omit version badges on single captions or reports. In a collection, independent revisions belong beside each item. Verify the content after editing and reopening from Recent work.
- Choose the smallest surface: plain conversation -> \`render_surface\` -> \`publish_canvas\` deliverable -> bundled \`miniApp\` workspace.

## Mini-App layout and navigation

Chat supplies the only app header: title, Reload, desktop Expand, Close and the switch to an actual Canvas. Start the body with the work. Put the object name or More beside the relevant fields, stage or mode picker, never in a second toolbar.

- **Visual editor** (packaging): keep the object in view. Place appearance controls beside it when wide, below it or in a controls sheet when narrow. Preserve edits on resize.
- **Single task** (invoice): keep fields and line items in one flow. Show the live total once, either in the form or beside the primary action. A printable preview is a result, not another form tab.
- **Tool picker** (QR codes): use one row of named peer modes. If labels do not fit, show a labeled picker with the current mode. Keep each mode’s values when switching.
- **Records** (deposits): after a successful empty read, offer the first useful action, such as Add a deposit. Hide search, empty totals, blank detail panes and disabled comparisons until records exist. Distinguish no matches, loading, unavailable and failed reads from first use. Pair the list with details on wide panels; on phones, Back restores the filter, selected row, scroll and focus.

Keep one primary action per state. Reserve space for any sticky footer. At 390 × 796 CSS pixels, the last essential controls should fit above it. On shorter screens, let the body scroll until the last control and its focus ring are fully visible.

Use steps for ordered work and a labeled More menu for occasional commands. Escape dismisses the innermost menu first and returns focus. Keep costs, review and confirmation visible. A local download or a Chat draft is not a saved Canvas. Show a saved result only after the host confirms one.

Test the panel itself at 360, 390, 768 and 1080 CSS pixels in English and written zh-HK. Use the shared \`--field-text\` size (16px below 768px, 13px otherwise), 44px touch targets and local scrolling for wide tables. Check keyboard operation, edits across mode changes, close/reopen and export. Test Reload separately: it restarts the frame.

For editable work, preserve unsaved values across Reload using the optional device-only session draft bridge when available; restore only the matching draft, communicate recovery, and fall back to memory if unavailable or rejected. Never upload offline drafts as a fallback. No storage is required for read-only apps. Keep new and edit modes distinct: create a new identity for new work, update the selected record only in edit mode, detect collisions or stale revisions and offer a safe recovery without overwriting. Validate required values and domain bounds before saving, show actionable localized errors and retain the user's input.

Align neighboring controls even when labels wrap or only one field has a hint (subgrid or equivalent); put persistent hints and errors below their controls and associate them accessibly. Use native labeled select dropdowns, neutral borders, visible keyboard focus and single-line controls at least 36px high. Preserve native select arrows and host picker styling: do not use \`appearance: none\`, duplicate chevrons or replace selects with JavaScript menus. Keep navigation and state consistent across narrow and wide layouts. Use task language rather than technical labels; preserve print styles.

## Zero-CDN Sandbox CSP
- External \`<script src="https://...">\`, \`<link href="https://...">\`, and CSS \`@import\` from CDNs (\`cdn.tailwindcss.com\`, \`unpkg.com\`, \`cdn.jsdelivr.net\`) are blocked.
- \`localStorage\`, \`sessionStorage\`, \`document.cookie\`, \`window.open()\`, \`fetch()\`, \`XMLHttpRequest\`, \`WebSocket\`, and \`EventSource\` are blocked by opaque sandbox + \`connect-src 'none'\`.
- Avoid \`.innerHTML\` assignments with untrusted data; build DOM nodes with \`textContent\`.

## \`window.agenticosCanvas\` Bridge
- \`locale\`: \`"en"\` | \`"zh-HK"\`
- \`artifact\`: \`{ id, version, inline, canDraft }\`
- \`storage.get(key)\` / \`set(key, value)\` / \`delete(key)\`: per-thread KV (64 KiB cap)
- Optional \`sessionDraft.get()\` / \`sessionDraft.set(json)\` / \`sessionDraft.clear()\`: promises for device-only tab drafts, up to 256 KiB, host-scoped to the signed-in user and role. JSON only; no attachments. Feature-detect and handle rejection with memory-only state; never send offline data to a server. This is not a saved record.
- \`artifacts.list/get/create/patch/delete\`: cross-thread records (\`capabilities.structuredRecords: true\`); supported statuses are \`draft\`, \`reviewed\`, \`archived\`. Put domain-specific status in \`data\`.
- \`db.schema/query/aggregate/get/create/update/delete/batch/snapshot/reset\`: per-user SQLite (\`capabilities.appStorage: true\`); columns live on \`record.values\` (NOT \`record.data\`); escaped \`LIKE\` patterns capped at 48 UTF-8 bytes; fails closed (\`403\`) in guest/widget/preview sessions — always fall back gracefully to \`storage\` or local state
- \`assets\` & \`fetchAsset(name)\`: R2 static/WASM companion assets
- \`callFunction(name, args)\`: zero-LLM call to this specialist's own bundled \`functions[]\`
- \`mcp.call({ tool, arguments?, idempotencyKey? })\`: host-mediated User-OAuth MCP call against \`mcpBridge.connectorKey\` (allowlisted \`mcpBridge.allowedTools\` only; \`uiOnly: true\` excludes the connector from LLM turns; fails closed with \`403\` in guest/widget/preview sessions)
- \`scanQr(opts?)\`: host-mediated QR scanner modal (\`capabilities.qrScanner: true\` in authenticated Chat sessions)
- \`sendAction("composer.draft", { text, mode: "prefill" })\` or \`sendAction(action, payload, label)\`
- \`onHostMessage(handler)\`, \`copyText(text)\`, \`reportResult(summary)\`, \`renderMedia(input)\` (private pilot)
`;

const REF_VISUAL_STANDARDS_MD = `# Option A Visual & Avatar Standards

## Unified Cool-Zinc Palette (\`/canvas-tokens.css\`)
Use CSS custom properties with Option A fallbacks — never legacy warm-stone palettes (\`#f8f8f5\`, \`#f6f6f3\`, \`#faf8f5\`, \`#f7f6f3\`):
- Surfaces: \`--color-paper: #fafafa\`, \`--color-paper-2: #f0f0f1\`, \`--color-panel: #ffffff\`, \`--color-panel-subtle: #f4f4f5\`
- Ink: \`--color-ink: #18181b\`, \`--color-ink-soft: #52525b\`, \`--color-ink-faint: #71717a\`
- Borders: \`--color-line: #e7e7ea\`, \`--color-line-strong: #d9d9de\`
- Action & status: \`--color-act: #f5b544\` (hover \`#e09a2e\`, ink \`#1a1a1a\`), \`--color-green-dark: #0e8a5f\`, \`--color-amber: #b26b00\`, \`--color-red: #df1b41\`

## Layout, Typography & Bilingual Support
- Use \`--font-chat\` (with \`PingFang HK\` / \`Noto Sans TC\` fallback), \`--font-mono\` for IDs/metrics, and \`font-variant-numeric: tabular-nums\`.
- Support both \`en\` and \`zh-HK\` via \`window.agenticosCanvas.locale\`.
- Design cleanly for both \`360px\` narrow sidebar panels (single-column stack) and desktop widths, \`>= 44px\` touch targets on coarse pointers, and \`@media print\` for printable deliverables.

## Avatar Standard
- Square raster PNG/WebP (\`512x512\` recommended, minimum \`256x256\`, max 2 MiB; SVG rejected).
- Keep the main subject centered and safe for \`26px\`, \`36px\`, and \`96px\` circular crops with zero embedded text or logos.
`;

const BUILTIN_DEV_FILES: Readonly<Record<string, { description: string; text: string }>> = {
  "SKILL.md": {
    description:
      "Authoritative developer playbook for building AgenticOS specialists (3-tier tools, Chrome Freeze, Option A visual tokens, sandbox bridge).",
    text: SPECIALIST_DEV_SKILL_MD,
  },
  "references/chat-surfaces.md": {
    description: "Chat Portal Chrome Freeze, surface selection, sandbox CSP, and bridge contract.",
    text: REF_CHAT_SURFACES_MD,
  },
  "references/tool-architecture.md": {
    description: "3-tier specialist tool architecture (Tier 1/2/3) and zero platform custom tools.",
    text: REF_TOOL_ARCHITECTURE_MD,
  },
  "references/platform-tools.md": {
    description:
      "Full Tier 1 platform tool catalog (39 built-in tools + 8 connectors): names, params, run_js allowlist, and retail token charges.",
    text: PLATFORM_TOOLS_REFERENCE_MD,
  },
  "references/visual-standards.md": {
    description: "Option A cool-zinc visual tokens, responsive layout, and raster avatar rules.",
    text: REF_VISUAL_STANDARDS_MD,
  },
};

function sha256Digest(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

function toKebabSkillName(rawPath: string, fallbackIndex: number): string {
  const leaf = (rawPath.split("/").pop() ?? rawPath).replace(/\.md$/i, "");
  const normalized = leaf
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return normalized || `skill-${fallbackIndex + 1}`;
}

function normalizeBundledSkillMd(
  expectedName: string,
  rawSkillMd: string,
  fallbackDescription: string,
): string {
  const normalized = rawSkillMd.replace(/\r\n?/g, "\n");
  const safeDesc = (fallbackDescription.trim() || expectedName)
    .replace(/[\r\n]+/g, " ")
    .slice(0, 1024);
  const lines = normalized.split("\n");
  if (lines[0]?.trim() === "---") {
    const end = lines.indexOf("---", 1);
    if (end > 0) {
      const front = lines.slice(1, end);
      const body = lines.slice(end + 1).join("\n");
      let hasName = false;
      let hasDescription = false;
      const updated: string[] = [];
      for (const line of front) {
        if (/^name\s*:/.test(line)) {
          if (!hasName) {
            updated.push(`name: ${expectedName}`);
            hasName = true;
          }
          continue;
        }
        if (/^description\s*:/.test(line)) {
          hasDescription = true;
          const rawVal = line.replace(/^description\s*:/, "").trim();
          const alreadyQuoted =
            (rawVal.startsWith('"') && rawVal.endsWith('"')) ||
            (rawVal.startsWith("'") && rawVal.endsWith("'"));
          if (!alreadyQuoted && rawVal.includes(": ")) {
            updated.push(`description: ${JSON.stringify(rawVal)}`);
            continue;
          }
        }
        updated.push(line);
      }
      if (!hasName) updated.unshift(`name: ${expectedName}`);
      if (!hasDescription) updated.push(`description: ${JSON.stringify(safeDesc)}`);
      return ["---", ...updated, "---", body].join("\n");
    }
  }
  return `---\nname: ${expectedName}\ndescription: ${JSON.stringify(safeDesc)}\n---\n\n${normalized}`;
}

function extractFrontmatterDescription(skillMd: string, fallback: string): string {
  const match = /^description\s*:\s*(.+)$/m.exec(skillMd);
  if (!match) return fallback;
  const raw = match[1]!.trim();
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "string" && parsed.trim()) return parsed.trim();
    } catch {
      // Fallback to raw trimmed text.
    }
  }
  if (raw.startsWith("'") && raw.endsWith("'")) {
    return raw.slice(1, -1).trim() || fallback;
  }
  return raw || fallback;
}

type BuiltCatalog = {
  skills: DevMcpSkillEntry[];
  skillByUri: Map<string, DevMcpSkillEntry>;
  resources: DevMcpResourceDescriptor[];
  textByUri: Map<string, string>;
};

/** Build the live SEP-2640 skills + MCP resources catalog for `agenticos dev`. */
export function buildDevMcpSkillsCatalog(bundle: LoadedSpecialistBundle): BuiltCatalog {
  const skills: DevMcpSkillEntry[] = [];
  const skillByUri = new Map<string, DevMcpSkillEntry>();
  const resources: DevMcpResourceDescriptor[] = [];
  const textByUri = new Map<string, string>();

  // 1. Built-in AgenticOS specialist development playbook + reference sheets.
  const devResources: DevMcpSkillResource[] = [];
  for (const relPath of Object.keys(BUILTIN_DEV_FILES).sort()) {
    const file = BUILTIN_DEV_FILES[relPath]!;
    const uri = `skill://agenticos-specialist-dev/${relPath}`;
    devResources.push({
      uri,
      digest: sha256Digest(file.text),
      size: Buffer.byteLength(file.text, "utf8"),
    });
    resources.push({
      uri,
      name:
        relPath === "SKILL.md" ? "agenticos-specialist-dev" : `agenticos-specialist-dev/${relPath}`,
      description: file.description,
      mimeType: "text/markdown",
    });
    textByUri.set(uri, file.text);
  }
  const devSkillEntry: DevMcpSkillEntry = {
    uri: DEV_SKILL_URI,
    frontmatter: {
      name: "agenticos-specialist-dev",
      description: BUILTIN_DEV_FILES["SKILL.md"]!.description,
    },
    resources: devResources,
  };
  skills.push(devSkillEntry);
  skillByUri.set(devSkillEntry.uri, devSkillEntry);

  // 2. Local specialist's bundled skills (`skills/*.md`) read live from disk/bundle
  //    (excluding `mcpVisibility: "private"` skills, which stay server-side only).
  const usedNames = new Set<string>();
  bundle.skills.forEach((skill, idx) => {
    if (skill.mcpVisibility === "private") return;
    let skillName = toKebabSkillName(skill.path, idx);
    if (usedNames.has(skillName)) {
      let suffix = 2;
      while (usedNames.has(`${skillName}-${suffix}`)) suffix += 1;
      skillName = `${skillName}-${suffix}`;
    }
    usedNames.add(skillName);

    const uri = `skill://specialists/${bundle.manifest.slug}/${skillName}/SKILL.md`;
    const fallbackDesc = `${bundle.manifest.name} skill: ${skill.title} (${skill.path})`;
    const normalizedMd = normalizeBundledSkillMd(skillName, skill.content, fallbackDesc);
    const description = extractFrontmatterDescription(normalizedMd, fallbackDesc);
    const entry: DevMcpSkillEntry = {
      uri,
      frontmatter: {
        name: skillName,
        description,
      },
      resources: [
        {
          uri,
          digest: sha256Digest(normalizedMd),
          size: Buffer.byteLength(normalizedMd, "utf8"),
        },
      ],
    };
    skills.push(entry);
    skillByUri.set(uri, entry);
    resources.push({
      uri,
      name: `${bundle.manifest.slug}/${skillName}`,
      description,
      mimeType: "text/markdown",
    });
    textByUri.set(uri, normalizedMd);
  });

  skills.sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0));
  resources.sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0));

  return { skills, skillByUri, resources, textByUri };
}

export const DEV_MCP_RESOURCE_TEMPLATES = [
  {
    uriTemplate: "skill://{+path}",
    name: SKILLS_EXTENSION_ID,
    description:
      "Read AgenticOS specialist development guides and local specialist bundled skills via skill:// URIs.",
    mimeType: "text/markdown",
  },
] as const;

export const DEV_MCP_PROMPTS: readonly DevMcpPromptDescriptor[] = [
  {
    name: "design-specialist",
    title: "Design an AgenticOS Specialist",
    description:
      "Architecture and surface planning workflow following AgenticOS 3-tier tools, Chat Chrome Freeze, and Option A visual standards.",
    arguments: [
      {
        name: "goal",
        description: "What user problem or domain workflow the specialist should solve.",
        required: true,
      },
      {
        name: "locale",
        description: "Primary locale focus (e.g. en, zh-HK, bilingual).",
        required: false,
      },
    ],
  },
  {
    name: "review-specialist-bundle",
    title: "Review Local Specialist Bundle",
    description:
      "Audit the current local specialist manifest, prompt, skills, functions, templates, and Mini-App against AgenticOS platform guardrails.",
    arguments: [
      {
        name: "focus",
        description: "Optional review focus (e.g. tools, sandbox, visuals, evals).",
        required: false,
      },
    ],
  },
];

export function getDevMcpPrompt(
  bundle: LoadedSpecialistBundle,
  name: string,
  args: Record<string, unknown> = {},
): {
  description: string;
  messages: Array<{ role: "user"; content: { type: "text"; text: string } }>;
} | null {
  if (name === "design-specialist") {
    const goal =
      typeof args.goal === "string" && args.goal.trim()
        ? args.goal.trim()
        : `Improve ${bundle.manifest.name} (${bundle.manifest.slug})`;
    const locale =
      typeof args.locale === "string" && args.locale.trim()
        ? args.locale.trim()
        : "bilingual EN/zh-HK";
    return {
      description: DEV_MCP_PROMPTS[0]!.description,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Design an AgenticOS specialist plan for: ${goal}`,
              `Target locale: ${locale}`,
              `Current local specialist: ${bundle.manifest.name} (${bundle.manifest.slug}, category: ${bundle.manifest.category})`,
              "",
              "Before proposing changes, read `skill://agenticos-specialist-dev/SKILL.md` and its references (`tool-architecture.md`, `platform-tools.md`, `chat-surfaces.md`, `visual-standards.md`).",
              "Cover:",
              "1. Tier 1 built-in capabilities (`capabilities.*`, `capabilities.connectors[]`) vs Tier 2 bundled `functions[]` / `miniApp` / `templates[]` vs Tier 3 external `tools[]` (zero platform custom tools).",
              "2. Smallest Chat surface required (respecting Chat Portal Chrome Freeze — no duplicate titlebar, composer, history, or fake approval dialogs).",
              "3. Option A cool-zinc visual tokens (`/canvas-tokens.css`), zero-CDN CSP, `window.agenticosCanvas` bridge usage, and a layout chosen by task: visual editor, single task, tool picker or records. Describe navigation and the primary action on narrow and wide panels.",
              "4. Editable drafts across Reload, memory-only fallback, input validation, safe new versus edit and collision recovery; read-only apps need no storage.",
              "5. Aligned labels, controls and hints, native selects, accessible errors, locale and responsive navigation; concrete verification (`agenticos validate`, `agenticos fn test`, `agenticos dev`, `agenticos eval --live`).",
            ].join("\n"),
          },
        },
      ],
    };
  }

  if (name === "review-specialist-bundle") {
    const focus =
      typeof args.focus === "string" && args.focus.trim() ? args.focus.trim() : "all guardrails";
    const fnNames = bundle.functions.map((f) => f.name).join(", ") || "none";
    const skillPaths = bundle.skills.map((s) => s.path).join(", ") || "none";
    const tplPaths = bundle.templates.map((t) => t.path).join(", ") || "none";
    return {
      description: DEV_MCP_PROMPTS[1]!.description,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Review local AgenticOS specialist bundle \`${bundle.manifest.slug}\` (${bundle.manifest.name}) with focus on: ${focus}.`,
              `- Prompt: ${bundle.manifest.promptFile}`,
              `- Skills: ${skillPaths}`,
              `- Functions: ${fnNames}`,
              `- Templates: ${tplPaths}`,
              `- Mini-App: ${bundle.miniApp ? bundle.miniApp.entry : "none"}`,
              `- Storage: ${bundle.storage ? `${bundle.storage.bundle.descriptor.app} (v${bundle.storage.bundle.descriptor.schema_version})` : "none"}`,
              `- External Tools: ${bundle.manifest.tools.length}`,
              "",
              "Check against `skill://agenticos-specialist-dev/SKILL.md` and `references/platform-tools.md`:",
              "1. No endpoint-less placeholder tools in `tools[]`; prefer Tier 2 `functions[]` over Tier 3 external endpoints.",
              "2. Zero-CDN sandbox compliance in HTML templates & Mini-App (no external CDNs, `localStorage`, `sessionStorage`, `window.open`, `fetch`, or raw `parent.postMessage`).",
              "3. Option A cool-zinc visual tokens (`/canvas-tokens.css`), EN/`zh-HK` locale handling, and `360px` narrow-panel responsiveness.",
              "4. Chat Portal Chrome Freeze compliance (no duplicate host chrome or fake approvals) and `512x512` square raster avatar.",
              "5. Exercise desktop/narrow layouts, aligned hints and native selects, both locales, Back, Escape and focus restoration. Reload editable work and verify device-only draft recovery, memory-only fallback, validation, new/edit identity and collision handling. Do not require storage for read-only work. Distinguish drafts and exports from saved records or Canvas results.",
            ].join("\n"),
          },
        },
      ],
    };
  }

  return null;
}
