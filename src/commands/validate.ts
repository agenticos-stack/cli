import {
  MANIFEST_FILENAME,
  SPECIALIST_AVATAR_MAX_BYTES,
  detectRasterAvatar,
  formatZodError,
  loadManifest,
  readContainedBinaryFile,
  readContainedRegularFile,
  type SpecialistManifest,
} from "../manifest.js";
import { scanFilesForSecurityIssues, type SecurityFinding } from "../security.js";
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

export const MAX_BUNDLE_UPLOAD_BYTES = 500 * 1024;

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

/**
 * Validate `agenticos.specialist.json`, verify all referenced prompt/skill/eval files exist
 * as non-symlink regular files inside the root, validate `evalsFile` against `evalSuiteSchema`,
 * validate tool endpoints against HTTPS/SSRF rules, check bundle size limits, and run the
 * half-transparent opacity and secret scanner across the bundle.
 */
export function validateCommand(options: ValidateCommandOptions = {}): ValidateCommandResult {
  const loaded = loadManifest(options.dir);
  const errors: string[] = [];
  const filesToScan: Array<{ file: string; content: string }> = [
    { file: MANIFEST_FILENAME, content: loaded.rawText },
  ];
  const filesChecked = [MANIFEST_FILENAME];

  validateDeclaredToolEndpoints(loaded.manifest, errors);

  const promptContent = tryReadContainedFile(
    loaded.rootDir,
    loaded.manifest.promptFile,
    "promptFile",
    errors,
  );
  if (promptContent !== null) {
    filesChecked.push(loaded.manifest.promptFile);
    filesToScan.push({ file: loaded.manifest.promptFile, content: promptContent });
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
    }
  }

  for (const kbPath of loaded.manifest.knowledge ?? []) {
    const kbContent = tryReadContainedFile(loaded.rootDir, kbPath, "knowledge", errors);
    if (kbContent !== null) {
      filesChecked.push(kbPath);
      filesToScan.push({ file: kbPath, content: kbContent });
    }
  }

  for (const tplPath of loaded.manifest.templates ?? []) {
    const tplContent = tryReadContainedFile(loaded.rootDir, tplPath, "template", errors);
    if (tplContent !== null) {
      filesChecked.push(tplPath);
      filesToScan.push({ file: tplPath, content: tplContent });
    }
  }

  const toolNames = new Set(
    loaded.manifest.tools.map((tool) => (typeof tool === "string" ? tool : tool.name)),
  );
  const seenFnNames = new Set<string>();
  for (const fn of loaded.manifest.functions ?? []) {
    if (seenFnNames.has(fn.name)) {
      errors.push(`Duplicate function name "${fn.name}" in manifest.`);
    } else if (toolNames.has(fn.name)) {
      errors.push(`Function "${fn.name}" collides with a declared tool of the same name.`);
    }
    seenFnNames.add(fn.name);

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
      const fnBytes = Buffer.byteLength(fnContent, "utf8");
      if (fnBytes === 0 || fnBytes > 32_768) {
        errors.push(
          `Function "${fn.name}" (${fn.entry}) must be between 1 and 32768 bytes (got ${fnBytes}).`,
        );
      }
      if (!/\bexport\s+(?:default\b|(?:async\s+)?function\s+run\b|const\s+run\b)/.test(fnContent)) {
        errors.push(
          `Function "${fn.name}" (${fn.entry}) must export a default function or named run(input) function.`,
        );
      }
      filesChecked.push(fn.entry);
      filesToScan.push({ file: fn.entry, content: fnContent });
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

  const totalTextBytes = filesToScan.reduce(
    (sum, item) => sum + Buffer.byteLength(item.content, "utf8"),
    0,
  );
  if (totalTextBytes > MAX_BUNDLE_UPLOAD_BYTES) {
    errors.push(
      `Total specialist bundle text size (${totalTextBytes} bytes) exceeds the ${MAX_BUNDLE_UPLOAD_BYTES} byte upload limit (API cap: 512 KiB).`,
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
    findings: scan.findings,
  };
}
