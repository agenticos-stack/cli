/**
 * Pure, zero-import static validator for sandboxed Canvas HTML templates and
 * bundled Mini-App HTML files.
 *
 * Mirrored byte-identically into `packages/partner-cli/src/sandbox-html-validator.ts`
 * so CLI, Partner API, and Consumer MCP enforce the exact same sandbox rules.
 */

export interface SandboxHtmlDiagnostic {
  level: "error" | "warning";
  code: string;
  message: string;
}

export interface SandboxHtmlValidationResult {
  errors: SandboxHtmlDiagnostic[];
  warnings: SandboxHtmlDiagnostic[];
}

export type SandboxHtmlKind = "template" | "mini-app";

export const SANDBOX_TEMPLATE_MAX_CHARS = 120_000;
export const SANDBOX_SCHEMA_MAX_BYTES = 8_192;
export const SANDBOX_SCHEMA_MAX_ITEMS = 256;

const EXTERNAL_URL_RE = /^(?:https?:)?\/\/[a-z0-9]/i;
const CSS_EXTERNAL_IMPORT_RE =
  /@import\s+(?:url\(\s*(?:"\s*(?:https?:)?\/\/[^"]*"|'\s*(?:https?:)?\/\/[^']*'|(?:\s*)(?:https?:)?\/\/[^)\s]+)\s*\)|"\s*(?:https?:)?\/\/[^"]*"|'\s*(?:https?:)?\/\/[^']*')/i;
const LEGACY_PALETTE_RE = /(?:#f8f8f5|#f6f6f3|#faf8f5|#f7f6f3)(?![0-9a-f])/gi;
const EXTERNAL_FONT_FACE_RE = /@font-face\s*\{[^}]*\burl\(\s*['"]?\s*(?:https?:)?\/\/[^}]*\}/i;
const RAW_POSTMESSAGE_RE = /(?:\bwindow\s*\.\s*)?\bparent\s*\.\s*postMessage\s*\(/;
const AGENTICOS_MSG_RE = /agenticos:/i;
const INNER_HTML_ASSIGN_RE = /\.innerHTML\s*(?:\+?=)/;
const INLINE_HANDLER_ATTR_RE = /\bon[a-z]+\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
const JAVASCRIPT_URL_ATTR_RE =
  /\b(?:href|src|action|formaction)\s*=\s*(?:"\s*javascript:([^"]*)"|'\s*javascript:([^']*)')/gi;

interface ExtractedScript {
  openTag: string;
  body: string;
  id: string | null;
  type: string | null;
  src: string | null;
  isJson: boolean;
}

interface ExtractedStyle {
  body: string;
}

interface ExtractedHtmlParts {
  markup: string;
  scripts: ExtractedScript[];
  styles: ExtractedStyle[];
}

function getHtmlAttr(tag: string, attrName: string): string | null {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`, "i");
  const match = re.exec(tag);
  if (!match) return null;
  return (match[1] ?? match[2] ?? match[3] ?? "").trim();
}

function stripJsComments(code: string): string {
  let out = "";
  let i = 0;
  const len = code.length;
  let quote: '"' | "'" | "`" | null = null;

  while (i < len) {
    const ch = code[i]!;
    const next = i + 1 < len ? code[i + 1]! : "";

    if (quote !== null) {
      out += ch;
      if (ch === "\\" && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && code[i] !== "\n" && code[i] !== "\r") {
        i += 1;
      }
      out += " ";
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < len && !(code[i] === "*" && code[i + 1] === "/")) {
        i += 1;
      }
      i = i + 1 < len ? i + 2 : len;
      out += " ";
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

// Network diagnostics concern executable calls, not quoted help text. Leave template
// literals intact: ${...} can contain executable code. Keep strings on the original
// surface for checks that use literal values (e.g. the agenticos: message prefix).
function networkSurface(code: string): string {
  if (!/fetch|XMLHttpRequest|WebSocket|EventSource/.test(code)) return code;
  return code.replace(/"(?:[^"\\\r\n]|\\[\s\S])*"|'(?:[^'\\\r\n]|\\[\s\S])*'/g, " ");
}

function stripCssComments(css: string): string {
  let out = "";
  let i = 0;
  const len = css.length;
  let quote: '"' | "'" | null = null;

  while (i < len) {
    const ch = css[i]!;
    const next = i + 1 < len ? css[i + 1]! : "";

    if (quote !== null) {
      out += ch;
      if (ch === "\\" && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < len && !(css[i] === "*" && css[i + 1] === "/")) {
        i += 1;
      }
      i = i + 1 < len ? i + 2 : len;
      out += " ";
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function findTagEnd(html: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ">") return i;
  }
  return -1;
}

function extractHtmlParts(html: string): ExtractedHtmlParts {
  const lower = html.toLowerCase();
  const scripts: ExtractedScript[] = [];
  const styles: ExtractedStyle[] = [];
  let markup = "";
  let i = 0;
  const len = html.length;

  while (i < len) {
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      i = end >= 0 ? end + 3 : len;
      markup += " ";
      continue;
    }

    if (lower.startsWith("<script", i) && (i + 7 >= len || /[\s/>]/.test(lower[i + 7]!))) {
      const tagEnd = findTagEnd(html, i + 7);
      if (tagEnd < 0) {
        markup += html.slice(i);
        break;
      }
      const openTag = html.slice(i, tagEnd + 1);
      const closeMatch = /<\/script\s*>/i.exec(html.slice(tagEnd + 1));
      const bodyStart = tagEnd + 1;
      const bodyEnd = closeMatch ? bodyStart + closeMatch.index : len;
      const body = html.slice(bodyStart, bodyEnd);
      const id = getHtmlAttr(openTag, "id");
      const type = getHtmlAttr(openTag, "type");
      const src = getHtmlAttr(openTag, "src");
      const lowerType = type?.toLowerCase() ?? "";
      const lowerId = id?.toLowerCase() ?? "";
      const isJson =
        lowerType === "application/json" ||
        lowerType === "application/ld+json" ||
        lowerType === "importmap" ||
        lowerType === "speculationrules" ||
        lowerId === "canvas-schema" ||
        lowerId === "canvas-data" ||
        lowerId === "canvas-live" ||
        lowerId === "canvas-live-config";

      scripts.push({ openTag, body, id, type, src, isJson });
      i = closeMatch ? bodyEnd + closeMatch[0].length : len;
      continue;
    }

    if (lower.startsWith("<style", i) && (i + 6 >= len || /[\s/>]/.test(lower[i + 6]!))) {
      const tagEnd = findTagEnd(html, i + 6);
      if (tagEnd < 0) {
        markup += html.slice(i);
        break;
      }
      const closeMatch = /<\/style\s*>/i.exec(html.slice(tagEnd + 1));
      const bodyStart = tagEnd + 1;
      const bodyEnd = closeMatch ? bodyStart + closeMatch.index : len;
      styles.push({ body: html.slice(bodyStart, bodyEnd) });
      i = closeMatch ? bodyEnd + closeMatch[0].length : len;
      continue;
    }

    markup += html[i]!;
    i += 1;
  }

  return { markup, scripts, styles };
}

function findExcessiveMaxItems(value: unknown, seen: WeakSet<object>): number[] {
  if (typeof value !== "object" || value === null) return [];
  if (seen.has(value)) return [];
  seen.add(value);

  const violations: number[] = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      violations.push(...findExcessiveMaxItems(item, seen));
    }
    return violations;
  }

  for (const [key, entry] of Object.entries(value)) {
    if (
      key === "maxItems" &&
      typeof entry === "number" &&
      Number.isFinite(entry) &&
      entry > SANDBOX_SCHEMA_MAX_ITEMS
    ) {
      violations.push(entry);
    }
    violations.push(...findExcessiveMaxItems(entry, seen));
  }

  return violations;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** Advisory checks also used for separately bundled Mini-App stylesheets. */
export function validateSandboxCssAdvisories(
  css: string,
  fileLabel?: string,
  includeExternalImports = false,
): SandboxHtmlDiagnostic[] {
  const cleanCss = stripCssComments(css);
  const prefix = fileLabel ? `${fileLabel}: ` : "";
  const warnings: SandboxHtmlDiagnostic[] = [];
  const colors = [
    ...new Set((cleanCss.match(LEGACY_PALETTE_RE) ?? []).map((hex) => hex.toLowerCase())),
  ];
  if (colors.length) {
    warnings.push({
      level: "warning",
      code: "sandbox_legacy_palette",
      message: `${prefix}Legacy palette color (${colors.join(", ")}) detected. Migrate to /canvas-tokens.css variables (--color-paper, --color-panel, --color-ink, --color-line, --color-act) instead.`,
    });
  }
  if (
    EXTERNAL_FONT_FACE_RE.test(cleanCss) ||
    (includeExternalImports && CSS_EXTERNAL_IMPORT_RE.test(cleanCss))
  ) {
    warnings.push({
      level: "warning",
      code: "sandbox_external_font",
      message: `${prefix}External stylesheet or font dependency detected; sandbox CSP may block it. Use system fonts or bundle permitted local font assets instead.`,
    });
  }
  return warnings;
}

export function validateSandboxHtml(
  html: string,
  kind: SandboxHtmlKind,
  fileLabel?: string,
): SandboxHtmlValidationResult {
  const errors: SandboxHtmlDiagnostic[] = [];
  const warnings: SandboxHtmlDiagnostic[] = [];
  const prefix = fileLabel ? `${fileLabel}: ` : "";

  if (kind === "template" && html.length > SANDBOX_TEMPLATE_MAX_CHARS) {
    errors.push({
      level: "error",
      code: "sandbox_template_size",
      message: `${prefix}HTML template length (${html.length.toLocaleString("en-US")} chars) exceeds the ${SANDBOX_TEMPLATE_MAX_CHARS.toLocaleString("en-US")} char sandbox limit.`,
    });
  }

  const { markup, scripts, styles } = extractHtmlParts(html);

  // Build comment-stripped JavaScript surface (executable <script> blocks + inline event handlers).
  const jsChunks: string[] = [];
  for (const script of scripts) {
    if (!script.isJson && script.body.trim().length > 0) {
      jsChunks.push(stripJsComments(script.body));
    }
  }
  INLINE_HANDLER_ATTR_RE.lastIndex = 0;
  for (
    let match = INLINE_HANDLER_ATTR_RE.exec(markup);
    match !== null;
    match = INLINE_HANDLER_ATTR_RE.exec(markup)
  ) {
    const handlerCode = match[1] ?? match[2] ?? match[3] ?? "";
    if (handlerCode.trim().length > 0) {
      jsChunks.push(stripJsComments(handlerCode));
    }
  }
  JAVASCRIPT_URL_ATTR_RE.lastIndex = 0;
  for (
    let match = JAVASCRIPT_URL_ATTR_RE.exec(markup);
    match !== null;
    match = JAVASCRIPT_URL_ATTR_RE.exec(markup)
  ) {
    const handlerCode = match[1] ?? match[2] ?? "";
    if (handlerCode.trim().length > 0) {
      jsChunks.push(stripJsComments(handlerCode));
    }
  }
  if (scripts.length === 0 && !/<[a-z!/]/i.test(markup) && markup.trim().length > 0) {
    jsChunks.push(stripJsComments(markup));
  }
  const jsSurface = jsChunks.join("\n");

  // Build comment-stripped CSS surface.
  const cssChunks: string[] = styles.map((style) => stripCssComments(style.body));
  const cssSurface = cssChunks.join("\n");

  // 1. Storage / popup APIs (blocked or broken in sandboxed iframes).
  const storageMatches: string[] = [];
  if (/\blocalStorage\b/.test(jsSurface)) storageMatches.push("localStorage");
  if (/\bsessionStorage\b/.test(jsSurface)) storageMatches.push("sessionStorage");
  if (/\bdocument\s*\.\s*cookie\b/.test(jsSurface)) storageMatches.push("document.cookie");
  if (/\bwindow\s*\.\s*open\s*\(/.test(jsSurface)) storageMatches.push("window.open(");
  if (storageMatches.length > 0) {
    errors.push({
      level: "error",
      code: "sandbox_storage_api",
      message: `${prefix}Blocked sandbox browser API (${storageMatches.join(", ")}). Use window.agenticosCanvas.storage or window.agenticosCanvas.sendAction instead.`,
    });
  }

  // 2. External CDN assets (violates zero-CDN sandbox CSP).
  const externalCdnReasons: string[] = [];
  for (const script of scripts) {
    if (script.src && EXTERNAL_URL_RE.test(script.src)) {
      externalCdnReasons.push(`<script src="${script.src}">`);
    }
  }
  const linkTags = markup.match(/<link\b[^>]*>/gi) ?? [];
  for (const tag of linkTags) {
    const href = getHtmlAttr(tag, "href");
    if (href && EXTERNAL_URL_RE.test(href)) {
      externalCdnReasons.push(`<link href="${href}">`);
    }
  }
  if (CSS_EXTERNAL_IMPORT_RE.test(cssSurface) || CSS_EXTERNAL_IMPORT_RE.test(markup)) {
    externalCdnReasons.push("CSS @import from external http(s) URL");
  }
  if (externalCdnReasons.length > 0) {
    errors.push({
      level: "error",
      code: "sandbox_external_cdn",
      message: `${prefix}External CDN dependency blocked by zero-CDN sandbox CSP (${externalCdnReasons.slice(0, 3).join(", ")}). Bundle assets locally or use /canvas-tokens.css.`,
    });
  }

  // 3. Direct network APIs (blocked by connect-src 'none').
  const networkMatches: string[] = [];
  const networkCode = networkSurface(jsSurface);
  if (
    /(?<![.\w$])fetch\s*\(/.test(networkCode) ||
    /\b(?:window|globalThis|self)\s*\.\s*fetch\s*\(/.test(networkCode)
  ) {
    networkMatches.push("fetch(");
  }
  if (/\bnew\s+(?:(?:window|globalThis|self)\s*\.\s*)?XMLHttpRequest\b/.test(networkCode)) {
    networkMatches.push("new XMLHttpRequest");
  }
  if (/\bnew\s+(?:(?:window|globalThis|self)\s*\.\s*)?WebSocket\b/.test(networkCode)) {
    networkMatches.push("new WebSocket");
  }
  if (/\bnew\s+(?:(?:window|globalThis|self)\s*\.\s*)?EventSource\b/.test(networkCode)) {
    networkMatches.push("new EventSource");
  }
  if (networkMatches.length > 0) {
    errors.push({
      level: "error",
      code: "sandbox_network_api",
      message: `${prefix}Direct network API (${networkMatches.join(", ")}) is blocked by sandbox CSP connect-src 'none'. Use window.agenticosCanvas.callFunction(...) or window.agenticosCanvas.fetchAsset(...) instead.`,
    });
  }

  // 4. <script id="canvas-schema" type="application/json"> size & maxItems bounds.
  const schemaScripts = scripts.filter((script) => script.id?.toLowerCase() === "canvas-schema");
  for (const schemaScript of schemaScripts) {
    const bytes = utf8ByteLength(schemaScript.body);
    if (bytes > SANDBOX_SCHEMA_MAX_BYTES) {
      errors.push({
        level: "error",
        code: "sandbox_schema_size",
        message: `${prefix}<script id="canvas-schema"> is ${bytes} UTF-8 bytes, exceeding the ${SANDBOX_SCHEMA_MAX_BYTES}-byte limit.`,
      });
    }

    let excessiveMaxItems: number[] = [];
    try {
      const parsed: unknown = JSON.parse(schemaScript.body);
      excessiveMaxItems = findExcessiveMaxItems(parsed, new WeakSet<object>());
    } catch {
      const regex = /"maxItems"\s*:\s*(\d+)/g;
      for (
        let match = regex.exec(schemaScript.body);
        match !== null;
        match = regex.exec(schemaScript.body)
      ) {
        const num = Number(match[1]);
        if (Number.isFinite(num) && num > SANDBOX_SCHEMA_MAX_ITEMS) {
          excessiveMaxItems.push(num);
        }
      }
    }

    if (excessiveMaxItems.length > 0) {
      errors.push({
        level: "error",
        code: "sandbox_schema_max_items",
        message: `${prefix}<script id="canvas-schema"> declares maxItems (${excessiveMaxItems[0]}) exceeding the ${SANDBOX_SCHEMA_MAX_ITEMS} item limit.`,
      });
    }
  }

  // 5. Warning: raw parent.postMessage referencing agenticos: protocol.
  if (RAW_POSTMESSAGE_RE.test(jsSurface) && AGENTICOS_MSG_RE.test(jsSurface)) {
    warnings.push({
      level: "warning",
      code: "sandbox_raw_postmessage",
      message: `${prefix}Raw parent.postMessage referencing "agenticos:" detected. Prefer the window.agenticosCanvas bridge methods (sendAction, storage, callFunction, onHostMessage).`,
    });
  }

  // 6. Warning: .innerHTML assignment sink.
  if (INNER_HTML_ASSIGN_RE.test(jsSurface)) {
    warnings.push({
      level: "warning",
      code: "sandbox_innerhtml_sink",
      message: `${prefix}Assignment to .innerHTML detected. Escape dynamic values carefully or build DOM nodes using textContent and document.createElement.`,
    });
  }

  // Inspect styles and inline style attributes, without treating script contents as CSS.
  const inlineStyles = [...markup.matchAll(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)]
    .map((match) => match[1] ?? match[2] ?? "")
    .join("\n");
  warnings.push(...validateSandboxCssAdvisories(`${cssSurface}\n${inlineStyles}`, fileLabel));

  return { errors, warnings };
}
