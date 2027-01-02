import {
  MANIFEST_FILENAME,
  SPECIALIST_AVATAR_MAX_BYTES,
  SPECIALIST_FUNCTION_MAX_BYTES,
  SPECIALIST_FUNCTIONS_TOTAL_MAX_BYTES,
  SPECIALIST_MINI_APP_ASSETS_TOTAL_MAX_BYTES,
  SPECIALIST_MINI_APP_MAX_ASSETS,
  SPECIALIST_MINI_APP_MAX_BYTES,
  detectRasterAvatar,
  formatZodError,
  loadManifest,
  readContainedBinaryFile,
  readContainedRegularFile,
  skillEntryPath,
  verifyMiniAppAssetFile,
  type SpecialistManifest,
} from "../manifest.js";
import { validateMcpFunctionSchema } from "../mcp-schema.js";
import { bundlePartnerFunction } from "../function-bundler.js";
import { validateReleaseNotesContent } from "../release-notes.js";
import { validateSandboxCssAdvisories, validateSandboxHtml } from "../sandbox-html-validator.js";
import { scanFilesForSecurityIssues, type SecurityFinding } from "../security.js";
import { APP_STORAGE_LIMITS, resolveSpecialistStorage } from "../storage.js";
import { resolveCompiledFunctionEntry } from "../ts-function.js";
import { evalSuiteSchema } from "./eval.js";

/** Options for `agenticos validate`. */
export type ValidateCommandOptions = {
  dir?: string | undefined;
};

/** Result produced by `validateCommand`. */
export type ValidateCommandResult = {
  valid: boolean;
  rootDir: string;
  manifestPath: string;
  manifest?: SpecialistManifest | undefined;
  filesChecked: string[];
  errors: string[];
  warnings: string[];
  findings: SecurityFinding[];
};

function tryReadContainedFile(
  rootDir: string,
  relPath: string,
  label: string,
  errors: string[],
): string | null {
  try {
    return readContainedRegularFile(rootDir, relPath, label);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    return null;
  }
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) >>> 0) +
    ((bytes[offset + 1]! << 16) >>> 0) +
    ((bytes[offset + 2]! << 8) >>> 0) +
    bytes[offset + 3]!
  );
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

/**
 * Parse pixel dimensions from PNG (IHDR), WebP (VP8 / VP8L / VP8X), or JPEG (SOF) headers
 * using pure byte inspection with zero external dependencies.
 */
export function parseRasterImageDimensions(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  // PNG: 8-byte signature + length (4) + "IHDR" (4) + width (4 BE) + height (4 BE)
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a &&
    bytes[12] === 0x49 &&
    bytes[13] === 0x48 &&
    bytes[14] === 0x44 &&
    bytes[15] === 0x52
  ) {
    const width = readUint32BE(bytes, 16);
    const height = readUint32BE(bytes, 20);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // WebP: RIFF....WEBP + chunk FourCC at offset 12..15
  if (
    bytes.length >= 25 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const c0 = bytes[12];
    const c1 = bytes[13];
    const c2 = bytes[14];
    const c3 = bytes[15];
    // VP8X
    if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x58 && bytes.length >= 30) {
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      return width > 0 && height > 0 ? { width, height } : null;
    }
    // VP8L
    if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x4c && bytes[20] === 0x2f) {
      const bits = (bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24)) >>> 0;
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    // VP8 (lossy)
    if (
      c0 === 0x56 &&
      c1 === 0x50 &&
      c2 === 0x38 &&
      c3 === 0x20 &&
      bytes.length >= 30 &&
      bytes[23] === 0x9d &&
      bytes[24] === 0x01 &&
      bytes[25] === 0x2a
    ) {
      const width = (bytes[26]! | (bytes[27]! << 8)) & 0x3fff;
      const height = (bytes[28]! | (bytes[29]! << 8)) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    return null;
  }

  // JPEG: SOI (FF D8) followed by marker segments until SOF0..SOF3 / SOF5..SOF7 / SOF9..SOF11 / SOF13..SOF15
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 1 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
      if (offset >= bytes.length) break;
      const marker = bytes[offset]!;
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (offset + 2 > bytes.length) break;
      const segmentLength = readUint16BE(bytes, offset);
      if (segmentLength < 2 || offset + segmentLength > bytes.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segmentLength >= 7) {
        const height = readUint16BE(bytes, offset + 3);
        const width = readUint16BE(bytes, offset + 5);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += segmentLength;
    }
  }

  return null;
}

export const MAX_BUNDLE_UPLOAD_BYTES = 900 * 1024;

function isPrivateOrInternalHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (!bare) return true;
  if (
    bare === "localhost" ||
    bare.endsWith(".localhost") ||
    bare.endsWith(".local") ||
    bare.endsWith(".internal") ||
    bare.endsWith(".localdomain") ||
    bare.endsWith(".lan") ||
    bare.endsWith(".home") ||
    bare.endsWith(".corp") ||
    bare.endsWith(".intranet") ||
    bare.endsWith(".private") ||
    bare.endsWith(".arpa")
  ) {
    return true;
  }
  if (
    bare === "::1" ||
    bare === "::" ||
    /^fe[89ab][0-9a-f]:/i.test(bare) ||
    /^f[cd][0-9a-f]{2}:/i.test(bare)
  ) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    ) {
      return true;
    }
  }
  if (!bare.includes(".") && !bare.includes(":")) return true;
  return false;
}

const RENDER_GATEWAY_VIDEO_MAX_BYTES = 48 * 1024 * 1024;
const RENDER_GATEWAY_OTHER_MAX_BYTES = 4 * 1024 * 1024;
const RENDER_GATEWAY_MIME_CEILINGS: ReadonlyMap<string, number> = new Map([
  ["video/mp4", RENDER_GATEWAY_VIDEO_MAX_BYTES],
  ["video/webm", RENDER_GATEWAY_VIDEO_MAX_BYTES],
  ["audio/mpeg", RENDER_GATEWAY_OTHER_MAX_BYTES],
  ["audio/mp4", RENDER_GATEWAY_OTHER_MAX_BYTES],
  ["audio/wav", RENDER_GATEWAY_OTHER_MAX_BYTES],
  ["audio/ogg", RENDER_GATEWAY_OTHER_MAX_BYTES],
  ["audio/webm", RENDER_GATEWAY_OTHER_MAX_BYTES],
  ["image/jpeg", RENDER_GATEWAY_OTHER_MAX_BYTES],
  ["image/png", RENDER_GATEWAY_OTHER_MAX_BYTES],
  ["image/webp", RENDER_GATEWAY_OTHER_MAX_BYTES],
  ["image/gif", RENDER_GATEWAY_OTHER_MAX_BYTES],
  ["application/pdf", RENDER_GATEWAY_OTHER_MAX_BYTES],
  ["application/json", RENDER_GATEWAY_OTHER_MAX_BYTES],
  ["application/x-subrip", RENDER_GATEWAY_OTHER_MAX_BYTES],
  ["text/plain", RENDER_GATEWAY_OTHER_MAX_BYTES],
  ["text/vtt", RENDER_GATEWAY_OTHER_MAX_BYTES],
  ["text/csv", RENDER_GATEWAY_OTHER_MAX_BYTES],
  ["text/markdown", RENDER_GATEWAY_OTHER_MAX_BYTES],
]);

function validateRenderGateway(
  manifest: SpecialistManifest,
  errors: string[],
  warnings: string[],
  externalHosts: Set<string>,
): void {
  const gw = manifest.renderGateway;
  if (!gw) return;

  if (manifest.capabilities?.asyncMediaRender !== true) {
    warnings.push(
      'Manifest declares "renderGateway" without capabilities.asyncMediaRender: true; set capabilities.asyncMediaRender: true to enable the declarative async render gateway at runtime.',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(gw.baseUrl);
  } catch {
    errors.push("renderGateway.baseUrl must be a valid https:// URL.");
    return;
  }
  if (parsed.protocol !== "https:") {
    errors.push(`renderGateway.baseUrl must use https:// (got ${parsed.protocol}).`);
  } else if (
    parsed.username ||
    parsed.password ||
    parsed.port ||
    (parsed.pathname && parsed.pathname !== "/") ||
    parsed.search ||
    parsed.hash
  ) {
    errors.push(
      "renderGateway.baseUrl must be a bare https:// origin without port, path, query, or credentials.",
    );
  } else if (isPrivateOrInternalHost(parsed.hostname)) {
    errors.push(
      `renderGateway.baseUrl host "${parsed.hostname}" is private or internal and blocked by SSRF policy.`,
    );
  } else {
    externalHosts.add(parsed.hostname.toLowerCase());
  }

  if (gw.allowedOutputs) {
    const entries = Object.entries(gw.allowedOutputs);
    if (entries.length === 0 || entries.length > 32) {
      errors.push("renderGateway.allowedOutputs must declare between 1 and 32 outputs.");
    }
    for (const [key, rule] of entries) {
      const mime = rule.mime.trim().toLowerCase();
      const ceiling = RENDER_GATEWAY_MIME_CEILINGS.get(mime);
      if (ceiling === undefined) {
        errors.push(
          `renderGateway.allowedOutputs.${key} uses disallowed MIME "${rule.mime}". Allowed: video (mp4/webm <= 48 MiB), audio/image/pdf/json/text (<= 4 MiB).`,
        );
        continue;
      }
      if (rule.maxBytes > ceiling) {
        errors.push(
          `renderGateway.allowedOutputs.${key} maxBytes (${rule.maxBytes}) exceeds the ${ceiling} byte ceiling for ${mime}.`,
        );
      }
    }
  }
}

function validateDeclaredToolEndpoints(manifest: SpecialistManifest, errors: string[]): void {
  for (const tool of manifest.tools) {
    if (typeof tool === "string") continue;
    const transport = tool.transport ?? "http_get";
    if (transport === "mcp") {
      if (!tool.endpoint) {
        errors.push(`MCP tool "${tool.name}" requires an explicit HTTPS endpoint.`);
        continue;
      }
      if (/\{[a-zA-Z0-9_.-]+\}/.test(tool.endpoint)) {
        errors.push(`MCP tool "${tool.name}" does not support templated URL placeholders.`);
        continue;
      }
    } else {
      if (tool.method && tool.method.toUpperCase() !== "GET") {
        errors.push(
          `Tool "${tool.name}" uses method "${tool.method}"; only read-only GET is supported for http_get tools.`,
        );
      }
    }

    if (tool.endpoint) {
      const probeUrl = tool.endpoint.replace(/\{[a-zA-Z0-9_.-]+\}/g, "probe");
      let parsed: URL;
      try {
        parsed = new URL(probeUrl);
      } catch {
        errors.push(`Tool "${tool.name}" has an invalid endpoint URL.`);
        continue;
      }
      if (parsed.protocol !== "https:") {
        errors.push(`Tool "${tool.name}" endpoint must use https:// (got ${parsed.protocol}).`);
        continue;
      }
      if (parsed.username || parsed.password) {
        errors.push(`Tool "${tool.name}" endpoint must not embed credentials.`);
        continue;
      }
      if (isPrivateOrInternalHost(parsed.hostname)) {
        errors.push(
          `Tool "${tool.name}" endpoint host "${parsed.hostname}" is private or internal and blocked by SSRF policy.`,
        );
      }
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const CANVAS_SCHEMA_OPEN = '<script type="application/json" id="canvas-schema">';
const CANVAS_DATA_OPEN = '<script type="application/json" id="canvas-data">';
const CANVAS_SCRIPT_CLOSE = "</script>";

function findCanvasScriptBlock(
  tplPath: string,
  html: string,
  open: string,
  id: string,
  errors: string[],
): { start: number; end: number; text: string } | null {
  const marker = new RegExp(`<script\\b[^<>]*\\sid\\s*=\\s*["']?${id}(?=["'\\s>])`, "gi");
  if (!marker.test(html) || marker.test(html)) {
    errors.push(`Template "${tplPath}" must contain exactly one ${id} script marker.`);
    return null;
  }
  const startTag = html.indexOf(open);
  if (startTag < 0) {
    errors.push(
      `Template "${tplPath}" must use the exact ${id} application/json script tag (${open}).`,
    );
    return null;
  }
  const start = startTag + open.length;
  const end = html.indexOf(CANVAS_SCRIPT_CLOSE, start);
  if (end < 0) {
    errors.push(`Template "${tplPath}" is missing closing </script> tag for ${id}.`);
    return null;
  }
  return { start, end, text: html.slice(start, end) };
}

function checkCanvasSchemaUnionArrays(
  tplPath: string,
  node: unknown,
  path: string,
  errors: string[],
): void {
  if (!isPlainObject(node)) return;
  if (Array.isArray(node.type)) {
    errors.push(
      `Template "${tplPath}" canvas-schema at ${path}.type uses a JSON Schema union array (${JSON.stringify(node.type)}); replace it with "anyOf" (for example {"anyOf":[{"type":"number"},{"type":"null"}]}).`,
    );
  }
  if (isPlainObject(node.properties)) {
    for (const [key, child] of Object.entries(node.properties)) {
      checkCanvasSchemaUnionArrays(tplPath, child, `${path}.properties.${key}`, errors);
    }
  }
  if (node.items !== undefined) {
    if (Array.isArray(node.items)) {
      for (let i = 0; i < node.items.length; i += 1) {
        checkCanvasSchemaUnionArrays(tplPath, node.items[i], `${path}.items[${i}]`, errors);
      }
    } else {
      checkCanvasSchemaUnionArrays(tplPath, node.items, `${path}.items`, errors);
    }
  }
  for (const kw of ["anyOf", "oneOf", "allOf"] as const) {
    const arr = node[kw];
    if (Array.isArray(arr)) {
      for (let i = 0; i < arr.length; i += 1) {
        checkCanvasSchemaUnionArrays(tplPath, arr[i], `${path}.${kw}[${i}]`, errors);
      }
    }
  }
  if (isPlainObject(node.additionalProperties)) {
    checkCanvasSchemaUnionArrays(
      tplPath,
      node.additionalProperties,
      `${path}.additionalProperties`,
      errors,
    );
  }
}

function validateCanvasTemplateHtml(tplPath: string, html: string, errors: string[]): void {
  if (!/<script\b[^<>]*\sid\s*=\s*["']?canvas-schema(?=["'\s>])/i.test(html)) {
    return;
  }
  const schemaBlock = findCanvasScriptBlock(
    tplPath,
    html,
    CANVAS_SCHEMA_OPEN,
    "canvas-schema",
    errors,
  );
  const dataBlock = findCanvasScriptBlock(tplPath, html, CANVAS_DATA_OPEN, "canvas-data", errors);
  if (!schemaBlock || !dataBlock) return;
  if (schemaBlock.start < dataBlock.end && dataBlock.start < schemaBlock.end) {
    errors.push(`Template "${tplPath}" canvas-schema and canvas-data blocks must not overlap.`);
    return;
  }
  if (dataBlock.text.includes("<")) {
    errors.push(
      `Template "${tplPath}" canvas-data must escape "<" characters as JSON Unicode escapes (\\u003c).`,
    );
  }
  let declaration: unknown;
  try {
    declaration = JSON.parse(schemaBlock.text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    errors.push(`Template "${tplPath}" has invalid JSON in canvas-schema: ${detail}`);
    return;
  }
  try {
    JSON.parse(dataBlock.text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    errors.push(`Template "${tplPath}" has invalid JSON in canvas-data: ${detail}`);
  }
  if (!isPlainObject(declaration)) {
    errors.push(
      `Template "${tplPath}" canvas-schema must be a JSON object with schema and collection.`,
    );
    return;
  }
  const keys = Object.keys(declaration);
  if (
    keys.length !== 2 ||
    typeof declaration.collection !== "string" ||
    !declaration.collection ||
    !Object.hasOwn(declaration, "schema") ||
    !isPlainObject(declaration.schema)
  ) {
    errors.push(
      `Template "${tplPath}" canvas-schema declaration must contain only "schema" and non-empty "collection".`,
    );
    return;
  }
  const schema = declaration.schema;
  const collection = declaration.collection;
  const required = Array.isArray(schema.required) ? schema.required : [];
  if (
    schema.type !== "object" ||
    schema.additionalProperties !== false ||
    !required.includes(collection)
  ) {
    errors.push(
      `Template "${tplPath}" canvas-schema must be an object with additionalProperties: false and require "${collection}".`,
    );
  }
  const props = isPlainObject(schema.properties) ? schema.properties : null;
  const collectionSchema = props ? props[collection] : undefined;
  if (
    !isPlainObject(collectionSchema) ||
    collectionSchema.type !== "array" ||
    collectionSchema.items === undefined
  ) {
    errors.push(
      `Template "${tplPath}" canvas-schema collection "${collection}" must be an array with declared items.`,
    );
  }
  checkCanvasSchemaUnionArrays(tplPath, schema, "schema", errors);
}

/**
 * Validate `agenticos.specialist.json`, verify all referenced prompt/skill/eval files exist
 * as non-symlink regular files inside the root, validate `evalsFile` against `evalSuiteSchema`,
 * validate tool endpoints against HTTPS/SSRF rules, check bundle size limits, and run the
 * half-transparent opacity and secret scanner across the bundle.
 */
export function validateCommand(options: ValidateCommandOptions = {}): ValidateCommandResult {
  const loaded = loadManifest(options.dir);
  const errors: string[] = [];
  const warnings: string[] = [];
  const filesToScan: Array<{ file: string; content: string }> = [
    { file: MANIFEST_FILENAME, content: loaded.rawText },
  ];
  const bundleTextFiles: Array<{ file: string; content: string }> = [
    { file: MANIFEST_FILENAME, content: loaded.rawText },
  ];
  const filesChecked = [MANIFEST_FILENAME];

  validateDeclaredToolEndpoints(loaded.manifest, errors);

  const { locales, starterPrompts } = loaded.manifest;
  if (starterPrompts || locales?.en?.starterPrompts || locales?.zhHk?.starterPrompts) {
    warnings.push(
      "Legacy starterPrompts remain supported. For richer choices, migrate each locale to starterActions (label, prompt, icon and action); actions take precedence over prompts in that locale.",
    );
  }
  const en = locales?.en;
  const zh = locales?.zhHk;
  const enPrompts = en?.starterActions?.map((action) => action.prompt) ?? en?.starterPrompts;
  const zhPrompts = zh?.starterActions?.map((action) => action.prompt) ?? zh?.starterPrompts;
  if (
    zhPrompts?.length &&
    [enPrompts, starterPrompts].some(
      (prompts) =>
        prompts?.length === zhPrompts.length &&
        prompts.every((prompt) => zhPrompts.includes(prompt)) &&
        zhPrompts.every((prompt) => prompts.includes(prompt)),
    )
  ) {
    warnings.push(
      "locales.zhHk uses the same starter prompt collection as the English/default prompts. Translate and adapt the Chinese choices for zh-HK.",
    );
  }
  for (const field of ["welcomeMessage", "welcomeHint", "summary"] as const) {
    if (en?.[field] && zh?.[field] === en[field]) {
      warnings.push(
        `locales.zhHk.${field} matches locales.en.${field}. Translate and adapt it for zh-HK.`,
      );
    }
  }

  if (loaded.manifest.releaseNotes) {
    const releaseNotesCheck = validateReleaseNotesContent(
      loaded.manifest.releaseNotes,
      "manifest.releaseNotes",
    );
    errors.push(...releaseNotesCheck.errors);
    warnings.push(...releaseNotesCheck.warnings);
  }

  const summaryLength = loaded.manifest.summary.trim().length;
  if (summaryLength > 200) {
    warnings.push(
      `Manifest summary is ${summaryLength} characters (>200); keep summary <= 200 characters to avoid catalog truncation.`,
    );
  }

  const externalHosts = new Set<string>();
  const placeholderToolNames: string[] = [];
  let endpointToolCount = 0;
  for (const tool of loaded.manifest.tools) {
    if (typeof tool === "string") {
      placeholderToolNames.push(tool);
      continue;
    }
    if (!tool.endpoint) {
      placeholderToolNames.push(tool.name);
      continue;
    }
    endpointToolCount += 1;
    try {
      const probeUrl = tool.endpoint.replace(/\{[a-zA-Z0-9_.-]+\}/g, "probe");
      const parsed = new URL(probeUrl);
      if (parsed.protocol === "https:" && parsed.hostname) {
        externalHosts.add(parsed.hostname.toLowerCase());
      }
    } catch {
      // Invalid endpoint already reported by validateDeclaredToolEndpoints.
    }
  }
  if (placeholderToolNames.length > 0) {
    warnings.push(
      `Manifest declares endpoint-less placeholder tool(s) (${placeholderToolNames.join(", ")}). Remove unused placeholder entries from tools[] (use tools: []) or migrate logic to Tier 2 bundled functions[].`,
    );
  }
  if (endpointToolCount > 0 && (loaded.manifest.functions ?? []).length === 0) {
    warnings.push(
      `Manifest declares ${endpointToolCount} Tier 3 external tool(s) with no Tier 2 bundled functions[]. Prefer bundled functions[] (isolated V8 with optional allowedHosts) unless private backends, webhooks, or heavy stateful compute require an external endpoint.`,
    );
  }
  for (const fn of loaded.manifest.functions ?? []) {
    for (const rawHost of fn.allowedHosts ?? []) {
      const host = rawHost.trim().toLowerCase();
      if (host && !host.includes("://") && !host.includes("/")) {
        externalHosts.add(host);
      }
    }
  }
  validateRenderGateway(loaded.manifest, errors, warnings, externalHosts);
  if (loaded.manifest.mcpBridge) {
    if (!loaded.manifest.miniApp) {
      warnings.push(
        'Manifest declares "mcpBridge" without a bundled "miniApp"; add a miniApp to call window.agenticosCanvas.mcp.call() from the App Sidebar.',
      );
    }
    if (loaded.manifest.mcpBridge.uiOnly === false) {
      warnings.push(
        `mcpBridge.uiOnly is false; tools from connector "${loaded.manifest.mcpBridge.connectorKey}" remain available to both the LLM and Mini-App. Set uiOnly: true to keep user-OAuth operations isolated from LLM turns.`,
      );
    }
  }
  if (loaded.manifest.capabilities?.qrScanner === true && !loaded.manifest.miniApp) {
    warnings.push(
      'capabilities.qrScanner is enabled without a bundled "miniApp"; window.agenticosCanvas.scanQr() is only available inside bundled Mini-Apps.',
    );
  }
  if (externalHosts.size > 0) {
    warnings.push(
      `External tool host(s) declared (${[...externalHosts].sort().join(", ")}). If any endpoint calls paid/metered APIs or accesses private data, enforce fail-closed constant-time Bearer auth (no wildcard CORS) and register a host-pinned Partner Secret via: agenticos secrets set <NAME> --host <hostname> --value-env <ENV>.`,
    );
  }

  const promptContent = tryReadContainedFile(
    loaded.rootDir,
    loaded.manifest.promptFile,
    "promptFile",
    errors,
  );
  if (promptContent !== null) {
    filesChecked.push(loaded.manifest.promptFile);
    filesToScan.push({ file: loaded.manifest.promptFile, content: promptContent });
    bundleTextFiles.push({ file: loaded.manifest.promptFile, content: promptContent });
  }

  const voiceGuidance: string[] = promptContent === null ? [] : [promptContent];

  for (const skillEntry of loaded.manifest.skills) {
    const skillPath = skillEntryPath(skillEntry);
    const skillContent = tryReadContainedFile(loaded.rootDir, skillPath, "skill", errors);
    if (skillContent !== null) {
      voiceGuidance.push(skillContent);
      if (
        (skillPath.split("/").pop() ?? "").replace(/\.md$/i, "") ===
          loaded.manifest.imageReview?.requiredSkill &&
        (!skillContent.trim() || skillContent.trim().length > 64_000)
      ) {
        errors.push(
          "The required image review skill must have content of at most 64000 characters.",
        );
      }
      filesChecked.push(skillPath);
      filesToScan.push({ file: skillPath, content: skillContent });
      bundleTextFiles.push({ file: skillPath, content: skillContent });
    }
  }

  const voiceText = voiceGuidance.join("\n");
  const requestsNativeCapture =
    /\bmeeting_capture\b/i.test(voiceText) ||
    /\b(?:start|begin|use|enable|open|launch|activate)\b[^.\n]{0,60}\b(?:(?:native\s+)?(?:audio|voice)\s+(?:capture|recording|recorder)|microphone|mic)\b|\b(?:record|capture)\b[^.\n]{0,40}\b(?:audio|voice)\b|開始[^。\n]{0,20}(?:錄音|語音收音)/i.test(
      voiceText,
    );
  const explainsCaptureMode =
    /\bvoice_note\b|\bmode\b[`"']?\s*[:=]\s*[`"']?(?:meeting|interview|call|custom)\b/i.test(
      voiceText,
    );
  if (requestsNativeCapture && loaded.manifest.capabilities?.audioCapture !== true) {
    warnings.push(
      "Prompt or skill guidance appears to request native audio capture, but capabilities.audioCapture is not enabled. Enable it if native capture is intended, or clarify that users should upload audio or paste a transcript.",
    );
  } else if (loaded.manifest.capabilities?.audioCapture === true && !explainsCaptureMode) {
    warnings.push(
      "capabilities.audioCapture is enabled, but prompt and skill guidance do not explain the capture mode. Specify meeting_capture with mode: 'voice_note' for general input or mode: 'meeting' for meetings. Disable audioCapture if you only accept transcripts.",
    );
  }

  if (!loaded.manifest.memory.bundle && loaded.manifest.knowledge?.length) {
    warnings.push(
      "memory.bundle is false: knowledge files will be uploaded but unavailable in chat and evaluations.",
    );
  }
  for (const kbPath of loaded.manifest.knowledge ?? []) {
    const kbContent = tryReadContainedFile(loaded.rootDir, kbPath, "knowledge", errors);
    if (kbContent !== null) {
      filesChecked.push(kbPath);
      filesToScan.push({ file: kbPath, content: kbContent });
      bundleTextFiles.push({ file: kbPath, content: kbContent });
    }
  }

  for (const tplPath of loaded.manifest.templates ?? []) {
    const tplContent = tryReadContainedFile(loaded.rootDir, tplPath, "template", errors);
    if (tplContent !== null) {
      validateCanvasTemplateHtml(tplPath, tplContent, errors);
      if (/\.html?$/i.test(tplPath)) {
        const sandboxCheck = validateSandboxHtml(tplContent, "template", tplPath);
        for (const diag of sandboxCheck.errors) errors.push(diag.message);
        for (const diag of sandboxCheck.warnings) warnings.push(diag.message);
      }
      filesChecked.push(tplPath);
      filesToScan.push({ file: tplPath, content: tplContent });
      bundleTextFiles.push({ file: tplPath, content: tplContent });
    }
  }

  const toolNames = new Set(
    loaded.manifest.tools.map((tool) => (typeof tool === "string" ? tool : tool.name)),
  );
  const seenFnNames = new Set<string>();
  const seenCompiledEntries = new Set<string>();
  const seenHelperPaths = new Set<string>();
  let totalFunctionCompiledBytes = 0;
  for (const fn of loaded.manifest.functions ?? []) {
    if (seenFnNames.has(fn.name)) {
      errors.push(`Duplicate function name "${fn.name}" in manifest.`);
    } else if (toolNames.has(fn.name)) {
      errors.push(`Function "${fn.name}" collides with a declared tool of the same name.`);
    }
    seenFnNames.add(fn.name);

    if (fn.mcpExpose === true) {
      if (fn.threadState === true) {
        errors.push(`Function "${fn.name}" cannot set both mcpExpose: true and threadState: true.`);
      }
      const schemaCheck = validateMcpFunctionSchema(fn.parameters);
      if (!schemaCheck.ok) {
        errors.push(
          `Function "${fn.name}" has an invalid MCP Draft-7 parameters schema: ${schemaCheck.errors[0]}`,
        );
      }
    }

    const compiledEntry = resolveCompiledFunctionEntry(fn.entry);
    if (seenCompiledEntries.has(compiledEntry)) {
      errors.push(
        `Duplicate compiled function entry "${compiledEntry}" (from "${fn.entry}"). Rename or remove the conflicting file.`,
      );
    }
    seenCompiledEntries.add(compiledEntry);

    if (fn.allowedHosts && fn.allowedHosts.length > 0) {
      if (fn.allowedHosts.length > 4) {
        errors.push(`Function "${fn.name}" declares more than 4 allowedHosts.`);
      }
      for (const rawHost of fn.allowedHosts) {
        const trimmed = rawHost.trim().toLowerCase();
        if (
          !trimmed ||
          trimmed.includes("://") ||
          trimmed.includes("/") ||
          trimmed.includes("?") ||
          trimmed.includes("#") ||
          trimmed.includes("@") ||
          trimmed.includes(":")
        ) {
          errors.push(
            `Function "${fn.name}" allowedHost "${rawHost}" must be a bare public HTTPS hostname (no scheme, port, path, or credentials).`,
          );
          continue;
        }
        let parsedHost: URL;
        try {
          parsedHost = new URL(`https://${trimmed}`);
        } catch {
          errors.push(
            `Function "${fn.name}" allowedHost "${rawHost}" is not a valid public hostname.`,
          );
          continue;
        }
        if (
          parsedHost.port ||
          parsedHost.pathname !== "/" ||
          parsedHost.search ||
          parsedHost.hash
        ) {
          errors.push(
            `Function "${fn.name}" allowedHost "${rawHost}" must be a bare public HTTPS hostname.`,
          );
          continue;
        }
        if (isPrivateOrInternalHost(parsedHost.hostname)) {
          errors.push(
            `Function "${fn.name}" allowedHost "${rawHost}" is private or internal and blocked by SSRF policy.`,
          );
        }
      }
    }

    const fnContent = tryReadContainedFile(loaded.rootDir, fn.entry, "function", errors);
    if (fnContent !== null) {
      filesChecked.push(fn.entry);
      filesToScan.push({ file: fn.entry, content: fnContent });
      try {
        const compiled = bundlePartnerFunction(loaded.rootDir, fn.entry);
        const fnBytes = Buffer.byteLength(compiled.code, "utf8");
        totalFunctionCompiledBytes += fnBytes;
        if (fnBytes === 0 || fnBytes > SPECIALIST_FUNCTION_MAX_BYTES) {
          errors.push(
            `Function "${fn.name}" (${compiled.compiledEntry}) must be between 1 and ${SPECIALIST_FUNCTION_MAX_BYTES} bytes after compilation (got ${fnBytes}).`,
          );
        }
        if (
          !/\bexport\s+(?:default\b|(?:async\s+)?function\s+run\b|const\s+run\b)/.test(
            compiled.code,
          )
        ) {
          errors.push(
            `Function "${fn.name}" (${fn.entry}) must export a default function or named run(input) function.`,
          );
        }
        for (const helper of compiled.importedFiles) {
          if (!seenHelperPaths.has(helper.path)) {
            seenHelperPaths.add(helper.path);
            filesChecked.push(helper.path);
            filesToScan.push({ file: helper.path, content: helper.content });
          }
        }
        bundleTextFiles.push({ file: compiled.compiledEntry, content: compiled.code });
        if (compiled.transpiled || compiled.bundled) {
          filesToScan.push({ file: compiled.compiledEntry, content: compiled.code });
        }
      } catch (err) {
        errors.push(
          err instanceof Error
            ? err.message
            : `Failed to compile function "${fn.name}" (${fn.entry}).`,
        );
      }
    }
  }
  if (totalFunctionCompiledBytes > SPECIALIST_FUNCTIONS_TOTAL_MAX_BYTES) {
    errors.push(
      `Total compiled functions size (${totalFunctionCompiledBytes} bytes) exceeds the ${SPECIALIST_FUNCTIONS_TOTAL_MAX_BYTES} byte (512 KiB) bundle cap.`,
    );
  }

  if (loaded.manifest.miniApp) {
    const miniAppContent = tryReadContainedFile(
      loaded.rootDir,
      loaded.manifest.miniApp.entry,
      "miniApp",
      errors,
    );
    if (miniAppContent !== null) {
      const miniAppBytes = Buffer.byteLength(miniAppContent, "utf8");
      if (miniAppBytes === 0 || miniAppBytes > SPECIALIST_MINI_APP_MAX_BYTES) {
        errors.push(
          `Mini-App "${loaded.manifest.miniApp.entry}" must be between 1 and ${SPECIALIST_MINI_APP_MAX_BYTES} bytes (got ${miniAppBytes}).`,
        );
      }
      const sandboxCheck = validateSandboxHtml(
        miniAppContent,
        "mini-app",
        loaded.manifest.miniApp.entry,
        loaded.manifest.roleId,
      );
      for (const diag of sandboxCheck.errors) errors.push(diag.message);
      for (const diag of sandboxCheck.warnings) warnings.push(diag.message);
      filesChecked.push(loaded.manifest.miniApp.entry);
      filesToScan.push({ file: loaded.manifest.miniApp.entry, content: miniAppContent });
      bundleTextFiles.push({ file: loaded.manifest.miniApp.entry, content: miniAppContent });
    }

    const declaredAssets = loaded.manifest.miniApp.assets ?? [];
    if (declaredAssets.length > SPECIALIST_MINI_APP_MAX_ASSETS) {
      errors.push(
        `Mini-App declares ${declaredAssets.length} companion assets (max ${SPECIALIST_MINI_APP_MAX_ASSETS}).`,
      );
    }
    const seenAssetNames = new Set<string>();
    let totalAssetBytes = 0;
    for (const assetPath of declaredAssets) {
      const assetName = assetPath.split("/").pop() ?? assetPath;
      if (seenAssetNames.has(assetName)) {
        errors.push(
          `Duplicate Mini-App asset filename "${assetName}" (from "${assetPath}"). Companion assets must have unique filenames.`,
        );
        continue;
      }
      seenAssetNames.add(assetName);
      try {
        const assetBytes = readContainedBinaryFile(loaded.rootDir, assetPath, "miniApp asset");
        const verified = verifyMiniAppAssetFile(assetName, assetBytes);
        if (!verified.ok) {
          errors.push(verified.error);
          continue;
        }
        totalAssetBytes += assetBytes.byteLength;
        filesChecked.push(assetPath);
        if (verified.isText) {
          const content = Buffer.from(assetBytes).toString("utf8");
          filesToScan.push({ file: assetPath, content });
          if (verified.ext === "css") {
            warnings.push(
              ...validateSandboxCssAdvisories(content, assetPath, true).map((diag) => diag.message),
            );
          }
        }
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (totalAssetBytes > SPECIALIST_MINI_APP_ASSETS_TOTAL_MAX_BYTES) {
      errors.push(
        `Total Mini-App companion assets size (${totalAssetBytes} bytes) exceeds the ${SPECIALIST_MINI_APP_ASSETS_TOTAL_MAX_BYTES} byte (8 MiB) limit.`,
      );
    }
  }

  if (loaded.manifest.storage) {
    const resolvedStorage = resolveSpecialistStorage(loaded.manifest.storage, (relPath, label) =>
      tryReadContainedFile(loaded.rootDir, relPath, label, errors),
    );
    for (const storageFile of resolvedStorage.files) {
      filesChecked.push(storageFile.path);
      filesToScan.push({ file: storageFile.path, content: storageFile.content });
      bundleTextFiles.push({ file: storageFile.path, content: storageFile.content });
    }
    errors.push(...resolvedStorage.errors);
    if (loaded.manifest.capabilities?.appStorage !== true) {
      warnings.push(
        'Manifest declares "storage" without capabilities.appStorage: true; set capabilities.appStorage: true to enable per-user Specialist DO SQLite at runtime.',
      );
    }
  }
  if (loaded.manifest.capabilities?.appStorage === true) {
    warnings.push(
      `appStorage enabled: queries use structured app-storage/v1 filters only (zero raw SQL); escaped LIKE patterns (contains/prefix/query) are capped at ${APP_STORAGE_LIMITS.likePatternBytes} UTF-8 bytes, and per-user SQLite storage is soft-capped at 16 MiB.`,
    );
  }

  if (loaded.manifest.avatar) {
    try {
      const avatarBytes = readContainedBinaryFile(loaded.rootDir, loaded.manifest.avatar, "avatar");
      const raster = detectRasterAvatar(avatarBytes);
      if (avatarBytes.byteLength === 0 || avatarBytes.byteLength > SPECIALIST_AVATAR_MAX_BYTES) {
        errors.push(
          `Avatar "${loaded.manifest.avatar}" must be between 1 byte and ${SPECIALIST_AVATAR_MAX_BYTES} bytes.`,
        );
      } else if (!raster) {
        errors.push(
          `Avatar "${loaded.manifest.avatar}" must be a valid PNG, JPEG, or WebP image (SVG is rejected).`,
        );
      } else {
        const dims = parseRasterImageDimensions(avatarBytes);
        const jpeg = raster.ext === "jpg";
        const undersized =
          dims && (dims.width !== dims.height || dims.width < 256 || dims.height < 256);
        if (jpeg || undersized) {
          const details = [jpeg ? "JPEG" : "", undersized ? `${dims.width}x${dims.height}px` : ""]
            .filter(Boolean)
            .join(", ");
          warnings.push(
            `Avatar "${loaded.manifest.avatar}" is ${details}. Use a square raster image of at least 256x256px (512x512px PNG/WebP recommended) safe for 26/36/96px circular crops.`,
          );
        }
        filesChecked.push(loaded.manifest.avatar);
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  } else {
    warnings.push(
      "No local avatar is declared. Consider adding a square 512x512px PNG/WebP avatar; an existing published avatar may already be present.",
    );
  }

  const evalsContent = tryReadContainedFile(
    loaded.rootDir,
    loaded.manifest.evalsFile,
    "evalsFile",
    errors,
  );
  if (evalsContent !== null) {
    filesChecked.push(loaded.manifest.evalsFile);
    filesToScan.push({ file: loaded.manifest.evalsFile, content: evalsContent });
    bundleTextFiles.push({ file: loaded.manifest.evalsFile, content: evalsContent });
    try {
      const parsedEvals: unknown = JSON.parse(evalsContent);
      const suiteCheck = evalSuiteSchema.safeParse(parsedEvals);
      if (!suiteCheck.success) {
        errors.push(
          `Invalid evalsFile ${loaded.manifest.evalsFile}: ${formatZodError(suiteCheck.error).join("; ")}`,
        );
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      errors.push(`Invalid JSON in evalsFile ${loaded.manifest.evalsFile}: ${detail}`);
    }
  }

  const totalTextBytes = bundleTextFiles.reduce(
    (sum, item) => sum + Buffer.byteLength(item.content, "utf8"),
    0,
  );
  if (totalTextBytes > MAX_BUNDLE_UPLOAD_BYTES) {
    errors.push(
      `Total specialist bundle text size (${totalTextBytes} bytes) exceeds the ${MAX_BUNDLE_UPLOAD_BYTES} byte upload limit.`,
    );
  }

  const scan = scanFilesForSecurityIssues(filesToScan);
  const valid = errors.length === 0 && scan.ok;

  for (const source of loaded.manifest.context?.sources ?? []) {
    if (source.reuse === "public") {
      warnings.push(
        `Public context source "${source.id}" (tool "${source.tool}") requires operator approval before runtime use; unapproved public sources fail closed.`,
      );
    }
  }

  return {
    valid,
    rootDir: loaded.rootDir,
    manifestPath: loaded.manifestPath,
    manifest: loaded.manifest,
    filesChecked,
    errors,
    warnings,
    findings: scan.findings,
  };
}
