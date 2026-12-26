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
  verifyMiniAppAssetFile,
  type SpecialistManifest,
} from "../manifest.js";
import { bundlePartnerFunction } from "../function-bundler.js";
import { scanFilesForSecurityIssues, type SecurityFinding } from "../security.js";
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

  const summaryLength = loaded.manifest.summary.trim().length;
  if (summaryLength > 200) {
    warnings.push(
      `Manifest summary is ${summaryLength} characters (>200); keep summary <= 200 characters to avoid catalog truncation.`,
    );
  }

  const externalHosts = new Set<string>();
  for (const tool of loaded.manifest.tools) {
    if (typeof tool === "string" || !tool.endpoint) continue;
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
  for (const fn of loaded.manifest.functions ?? []) {
    for (const rawHost of fn.allowedHosts ?? []) {
      const host = rawHost.trim().toLowerCase();
      if (host && !host.includes("://") && !host.includes("/")) {
        externalHosts.add(host);
      }
    }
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

  for (const skillPath of loaded.manifest.skills) {
    const skillContent = tryReadContainedFile(loaded.rootDir, skillPath, "skill", errors);
    if (skillContent !== null) {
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
          filesToScan.push({
            file: assetPath,
            content: Buffer.from(assetBytes).toString("utf8"),
          });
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

  if (loaded.manifest.avatar) {
    try {
      const avatarBytes = readContainedBinaryFile(loaded.rootDir, loaded.manifest.avatar, "avatar");
      if (avatarBytes.byteLength === 0 || avatarBytes.byteLength > SPECIALIST_AVATAR_MAX_BYTES) {
        errors.push(
          `Avatar "${loaded.manifest.avatar}" must be between 1 byte and ${SPECIALIST_AVATAR_MAX_BYTES} bytes.`,
        );
      } else if (!detectRasterAvatar(avatarBytes)) {
        errors.push(
          `Avatar "${loaded.manifest.avatar}" must be a valid PNG, JPEG, or WebP image (SVG is rejected).`,
        );
      } else {
        filesChecked.push(loaded.manifest.avatar);
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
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
