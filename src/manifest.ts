import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { CliError, EXIT_CODES } from "./errors.js";
import { validateMcpFunctionSchema } from "./mcp-schema.js";
import { specialistStorageManifestSchema } from "./storage.js";

/** Canonical specialist manifest filename expected in a specialist directory. */
export const MANIFEST_FILENAME = "agenticos.specialist.json";

/** Supported specialist hire pricing modes (`free_hire` aliases `tokens_only`). */
export const PRICING_MODES = [
  "tokens_only",
  "free_hire",
  "per_task",
  "per_hour",
  "per_day",
  "per_week",
  "per_month",
] as const;
export type PricingMode = (typeof PRICING_MODES)[number];

const isFreePricingMode = (mode: PricingMode): boolean =>
  mode === "tokens_only" || mode === "free_hire";

/** Canonical specialist Colleague Bean avatar look presets (matches marketplace role looks). */
export const SPECIALIST_LOOKS = [
  "operations",
  "support",
  "content",
  "custom",
  "reception",
  "bookkeeper",
  "builder",
  "designer",
  "tester",
  "guard",
  "robot",
  "whatsapp-cs",
] as const;
export type SpecialistLook = (typeof SPECIALIST_LOOKS)[number];

export const SPECIALIST_AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const SPECIALIST_FUNCTION_MAX_BYTES = 262_144;
export const SPECIALIST_FUNCTIONS_TOTAL_MAX_BYTES = 524_288;
export const SPECIALIST_MINI_APP_ASSET_MAX_BYTES = 2 * 1024 * 1024;
export const SPECIALIST_MINI_APP_ASSETS_TOTAL_MAX_BYTES = 8 * 1024 * 1024;
export const SPECIALIST_MINI_APP_MAX_ASSETS = 16;

export const MINI_APP_ASSET_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/;
export const MINI_APP_ASSET_PATH_RE =
  /^(?:app|assets)\/[a-zA-Z0-9._/-]+\.(?:js|mjs|wasm|webp|png|jpg|jpeg|svg|json|css|woff2)$/i;

const MINI_APP_ASSET_MIME_BY_EXT: Readonly<Record<string, string>> = {
  js: "application/javascript; charset=utf-8",
  mjs: "application/javascript; charset=utf-8",
  wasm: "application/wasm",
  webp: "image/webp",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  svg: "image/svg+xml",
  json: "application/json; charset=utf-8",
  css: "text/css; charset=utf-8",
  woff2: "font/woff2",
};

const UNSAFE_SVG_ASSET_PATTERNS: readonly RegExp[] = [
  /<script\b/i,
  /<foreignObject\b/i,
  /\bon[a-z]+\s*=/i,
  /javascript\s*:/i,
  /vbscript\s*:/i,
  /data\s*:\s*text\/html/i,
];

/** Verify a local Mini-App companion asset's filename, extension allowlist, magic bytes, and safety. */
export function verifyMiniAppAssetFile(
  assetName: string,
  bytes: Uint8Array,
): { ok: true; ext: string; contentType: string; isText: boolean } | { ok: false; error: string } {
  const trimmed = assetName.trim();
  if (!MINI_APP_ASSET_NAME_RE.test(trimmed) || trimmed.includes("..")) {
    return {
      ok: false,
      error: `Mini-App asset name "${trimmed}" must be a safe filename without path separators.`,
    };
  }
  if (bytes.byteLength === 0 || bytes.byteLength > SPECIALIST_MINI_APP_ASSET_MAX_BYTES) {
    return {
      ok: false,
      error: `Mini-App asset "${trimmed}" must be between 1 byte and ${SPECIALIST_MINI_APP_ASSET_MAX_BYTES} bytes.`,
    };
  }
  const dot = trimmed.lastIndexOf(".");
  const ext = dot > 0 ? trimmed.slice(dot + 1).toLowerCase() : "";
  const contentType = MINI_APP_ASSET_MIME_BY_EXT[ext];
  if (!ext || !contentType) {
    return {
      ok: false,
      error: `Mini-App asset "${trimmed}" has unsupported extension. Allowed: .js, .mjs, .wasm, .webp, .png, .jpg, .jpeg, .svg, .json, .css, .woff2.`,
    };
  }
  if (ext === "wasm") {
    if (
      bytes.byteLength < 8 ||
      bytes[0] !== 0x00 ||
      bytes[1] !== 0x61 ||
      bytes[2] !== 0x73 ||
      bytes[3] !== 0x6d
    ) {
      return { ok: false, error: `Mini-App asset "${trimmed}" is not a valid WebAssembly binary.` };
    }
    return { ok: true, ext, contentType, isText: false };
  }
  if (ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "webp") {
    const raster = detectRasterAvatar(bytes);
    const expected = ext === "jpeg" ? "jpg" : ext;
    if (!raster || raster.ext !== expected) {
      return {
        ok: false,
        error: `Mini-App asset "${trimmed}" does not match valid ${expected.toUpperCase()} magic bytes.`,
      };
    }
    return { ok: true, ext: expected, contentType: raster.contentType, isText: false };
  }
  if (ext === "woff2") {
    if (
      bytes.byteLength < 4 ||
      bytes[0] !== 0x77 ||
      bytes[1] !== 0x4f ||
      bytes[2] !== 0x46 ||
      bytes[3] !== 0x32
    ) {
      return { ok: false, error: `Mini-App asset "${trimmed}" is not a valid WOFF2 font file.` };
    }
    return { ok: true, ext, contentType, isText: false };
  }
  if (bytes.includes(0x00)) {
    return { ok: false, error: `Text Mini-App asset "${trimmed}" must not contain NUL bytes.` };
  }
  const text = Buffer.from(bytes).toString("utf8");
  if (ext === "json") {
    try {
      JSON.parse(text);
    } catch {
      return { ok: false, error: `Mini-App asset "${trimmed}" is not valid JSON.` };
    }
  }
  if (ext === "svg") {
    if (!/<svg\b/i.test(text)) {
      return { ok: false, error: `SVG Mini-App asset "${trimmed}" must contain an <svg> root.` };
    }
    if (UNSAFE_SVG_ASSET_PATTERNS.some((pattern) => pattern.test(text))) {
      return {
        ok: false,
        error: `SVG Mini-App asset "${trimmed}" must not contain scripts, event handlers, javascript: URLs, or foreignObject.`,
      };
    }
  }
  return { ok: true, ext, contentType, isText: true };
}

/** Verify PNG, JPEG, or WebP raster magic bytes (rejects SVG/HTML uploads). */
export function detectRasterAvatar(
  bytes: Uint8Array,
): { ext: "png" | "jpg" | "webp"; contentType: "image/png" | "image/jpeg" | "image/webp" } | null {
  if (bytes.length < 12) return null;
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { ext: "png", contentType: "image/png" };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: "jpg", contentType: "image/jpeg" };
  }
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { ext: "webp", contentType: "image/webp" };
  }
  return null;
}

/** Safe relative POSIX-style file path that cannot escape the specialist root. */
export const safeRelativePathSchema = z
  .string()
  .trim()
  .min(1, "Path must not be empty")
  .max(240, "Path is too long")
  .refine((value) => !value.includes("\0"), "Path must not contain NUL bytes")
  .refine((value) => !isAbsolute(value) && !/^[A-Za-z]:/.test(value), "Path must be relative")
  .refine(
    (value) => !value.startsWith("\\") && !value.includes("\\"),
    "Use forward slashes in paths",
  )
  .refine(
    (value) =>
      !value.split("/").some((segment) => segment === "" || segment === "." || segment === ".."),
    "Path must not contain empty, '.' or '..' segments",
  );

/** External or built-in tool declaration for a specialist manifest. */
export const specialistToolBillingSchema = z
  .strictObject({
    mode: z.literal("per_call"),
    maxFeeTokens: z.int().min(1).max(5_000_000),
    defaultFeeTokens: z.int().min(0).max(5_000_000).optional(),
  })
  .refine(
    (b) => b.defaultFeeTokens === undefined || b.defaultFeeTokens <= b.maxFeeTokens,
    "defaultFeeTokens cannot exceed maxFeeTokens",
  );

/** Billing metadata for bundled functions (canonical per_call cap or fixed feeTokens shorthand). */
export const specialistFunctionBillingSchema = z.union([
  specialistToolBillingSchema,
  z.strictObject({
    mode: z.literal("per_call").optional(),
    feeTokens: z.int().min(1).max(5_000_000),
  }),
]);
export type SpecialistFunctionBilling = z.infer<typeof specialistFunctionBillingSchema>;

export const specialistToolSchema = z.union([
  z.string().trim().min(1).max(64),
  z.strictObject({
    name: z.string().trim().min(1).max(64),
    description: z.string().trim().min(1).max(300),
    endpoint: z.string().url().optional(),
    transport: z.enum(["http_get", "mcp"]).optional(),
    method: z.enum(["GET"]).optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
    requiresConfirmation: z.boolean().optional(),
    billing: specialistToolBillingSchema.optional(),
  }),
]);
export type SpecialistTool = z.infer<typeof specialistToolSchema>;

/** MCP exposure visibility for a bundled specialist skill (`"entitled"` default; `"private"` hides from all MCP surfaces while keeping active in server-side `ask`). */
export const specialistSkillMcpVisibilitySchema = z.enum(["entitled", "private"]);
export type SpecialistSkillMcpVisibility = z.infer<typeof specialistSkillMcpVisibilitySchema>;

/** Skill entry in `agenticos.specialist.json`: either a plain path string or `{ path, mcpVisibility? }`. */
export const specialistSkillEntrySchema = z.union([
  safeRelativePathSchema,
  z.strictObject({
    path: safeRelativePathSchema,
    mcpVisibility: specialistSkillMcpVisibilitySchema.optional(),
  }),
]);
export type SpecialistSkillEntry = z.infer<typeof specialistSkillEntrySchema>;

/** Extract the relative file path from a string or object skill entry. */
export function skillEntryPath(entry: SpecialistSkillEntry): string {
  return typeof entry === "string" ? entry : entry.path;
}

/** Extract the normalized MCP visibility from a string or object skill entry. */
export function skillEntryMcpVisibility(entry: SpecialistSkillEntry): SpecialistSkillMcpVisibility {
  return typeof entry === "string" ? "entitled" : (entry.mcpVisibility ?? "entitled");
}

/** Sandboxed V8 isolate JS/MJS/TS function declaration (zero direct network; optional host-pinned ctx.fetch). */
export const specialistFunctionSchema = z
  .strictObject({
    name: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z0-9_-]{1,64}$/, "Function name must be alphanumeric, '_' or '-'"),
    description: z.string().trim().min(1).max(300),
    entry: safeRelativePathSchema.refine(
      (value) => /^functions\/[a-zA-Z0-9._/-]+\.(?:js|mjs|ts|mts)$/.test(value),
      "Function entry must be a .js, .mjs, .ts, or .mts file under functions/",
    ),
    parameters: z.record(z.string(), z.unknown()).optional(),
    allowedHosts: z.array(z.string().trim().min(1).max(255)).max(4).optional(),
    readOnly: z.boolean().optional(),
    threadState: z.boolean().optional(),
    mcpExpose: z.boolean().optional(),
    billing: specialistFunctionBillingSchema.optional(),
  })
  .superRefine((fn, ctx) => {
    if (fn.threadState && fn.allowedHosts?.length) {
      ctx.addIssue({
        code: "custom",
        message: "threadState functions cannot declare allowedHosts",
        path: ["threadState"],
      });
    }
    if (fn.mcpExpose === true) {
      if (fn.threadState === true) {
        ctx.addIssue({
          code: "custom",
          message: "mcpExpose functions cannot use threadState",
          path: ["threadState"],
        });
      }
      const checked = validateMcpFunctionSchema(fn.parameters);
      if (!checked.ok) {
        ctx.addIssue({
          code: "custom",
          message: `Invalid MCP function parameters schema: ${checked.errors[0]}`,
          path: ["parameters"],
        });
      }
    }
  });
export type SpecialistFunction = z.infer<typeof specialistFunctionSchema>;

/** Max UTF-8 byte size for a self-contained bundled Mini-App HTML file (200 KiB). */
export const SPECIALIST_MINI_APP_MAX_BYTES = 204_800;

/** Self-contained client-side Mini-App declaration (`app/*.html`) bundled with the specialist. */
export const specialistMiniAppSchema = z.strictObject({
  title: z.string().trim().min(1).max(64),
  titleZh: z.string().trim().min(1).max(64).optional(),
  entry: safeRelativePathSchema.refine(
    (value) => /^app\/[a-zA-Z0-9._/-]+\.html$/.test(value),
    "Mini-App entry must be an .html file under app/ (e.g. app/index.html)",
  ),
  autoOpen: z.boolean().optional(),
  assets: z
    .array(
      safeRelativePathSchema.refine(
        (value) => MINI_APP_ASSET_PATH_RE.test(value),
        "Mini-App assets must be under app/ or assets/ with an allowed extension (.js, .mjs, .wasm, .webp, .png, .jpg, .jpeg, .svg, .json, .css, .woff2)",
      ),
    )
    .max(SPECIALIST_MINI_APP_MAX_ASSETS)
    .optional(),
});
export type SpecialistMiniApp = z.infer<typeof specialistMiniAppSchema>;

// Kept standalone for the npm CLI; matches the public partner-widget contract.
const hostParameter = z.union([
  z.strictObject({ type: z.enum(["string", "boolean"]) }),
  z
    .strictObject({
      type: z.literal("integer"),
      minimum: z.int().optional(),
      maximum: z.int().optional(),
    })
    .refine(
      ({ minimum, maximum }) =>
        minimum === undefined || maximum === undefined || minimum <= maximum,
    ),
]);
const hostActions = z
  .array(
    z.strictObject({
      name: z
        .string()
        .max(64)
        .regex(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/),
      label: z.string().trim().min(1).max(64),
      description: z.string().trim().min(1).max(300),
      requiresConfirmation: z.boolean(),
      parameters: z
        .record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/), hostParameter)
        .refine((fields) => Object.keys(fields).length <= 12),
    }),
  )
  .max(16)
  .refine(
    (items) => new Set(items.map((item) => item.name)).size === items.length,
    "Duplicate host action",
  );

// Standalone mirror of the server's specialistContextSchema.
const contextAccess = z.enum(["disabled", "read", "read_write"]);
const contextSource = z.discriminatedUnion("reuse", [
  z.strictObject({
    id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
    tool: z.string().trim().min(1).max(64),
    reuse: z.literal("public"),
    ttlSeconds: z.number().int().min(1).max(86_400),
  }),
  z.strictObject({
    id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
    tool: z.string().trim().min(1).max(64),
    reuse: z.literal("private"),
  }),
]);
const specialistContextSchema = z.strictObject({
  memory: z
    .strictObject({
      user: contextAccess.optional(),
      specialist: contextAccess.optional(),
      business: contextAccess.optional(),
    })
    .optional(),
  sources: z
    .array(contextSource)
    .max(12)
    .refine(
      (items) =>
        new Set(items.map((item) => item.id)).size === items.length &&
        new Set(items.map((item) => item.tool)).size === items.length,
      "Source ids and tools must be unique",
    )
    .optional(),
});

/** 3-tier memory configuration matching ConsumerAgentDO capabilities. */
export const specialistMemorySchema = z.strictObject({
  thread: z.boolean(),
  longTerm: z.boolean(),
  bundle: z.boolean(),
});
export type SpecialistMemory = z.infer<typeof specialistMemorySchema>;

/** Built-in runtime capability toggles for a specialist manifest. */
export const specialistCapabilitiesSchema = z.strictObject({
  teamMembers: z
    .union([
      z.boolean(),
      z
        .array(
          z
            .string()
            .min(1)
            .max(160)
            .regex(/^[a-zA-Z0-9_-]+$/)
            .refine((id) => id !== "nova"),
        )
        .max(100)
        .refine((ids) => new Set(ids).size === ids.length, "Choose each specialist only once."),
    ])
    .optional(),
  memory: z.boolean().optional(),
  webBrowsing: z.boolean().optional(),
  codeMode: z.boolean().optional(),
  interactiveCanvas: z.boolean().optional(),
  actionCards: z.boolean().optional(),
  audioCapture: z.boolean().optional(),
  mediaGeneration: z.boolean().optional(),
  websitePublishing: z.boolean().optional(),
  websiteFormSubmissionsRead: z.boolean().optional(),
  fileReading: z.boolean().optional(),
  reminders: z.boolean().optional(),
  email: z.boolean().optional(),
  googleDrive: z.boolean().optional(),
  socialMedia: z.boolean().optional(),
  metaAds: z.boolean().optional(),
  searchConsole: z.boolean().optional(),
  analytics: z.boolean().optional(),
  productCards: z.boolean().optional(),
  structuredRecords: z.boolean().optional(),
  appStorage: z.boolean().optional(),
  asyncMediaRender: z.boolean().optional(),
  qrScanner: z.boolean().optional(),
  videoEditor: z.boolean().optional(),
  whatsappInbox: z.boolean().optional(),
  whatsappInboxMode: z.enum(["full", "draft_only"]).optional(),
  whatsappEnquiries: z.boolean().optional(),
  customSkills: z.boolean().optional(),
  connectors: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(64)
        .regex(
          /^[a-z][a-z0-9_-]{0,63}$/,
          "Connector key must be lowercase alphanumeric with '-' or '_'",
        ),
    )
    .max(16)
    .optional(),
});
export type SpecialistCapabilities = z.infer<typeof specialistCapabilitiesSchema>;

/** Declarative async partner-order / binary-artifact render gateway output rule. */
export const specialistRenderGatewayOutputRuleSchema = z.strictObject({
  mime: z.string().trim().min(3).max(80),
  maxBytes: z.number().int().positive().max(50_331_648),
});
export type SpecialistRenderGatewayOutputRule = z.infer<
  typeof specialistRenderGatewayOutputRuleSchema
>;

/** Declarative async partner-order / binary-artifact render gateway declaration. */
export const specialistRenderGatewaySchema = z.strictObject({
  protocol: z.enum(["async-order-v1", "presenter-v1"]),
  baseUrl: z.string().trim().url().max(300),
  secretName: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(
      /^[A-Z][A-Z0-9_]{0,63}$/,
      "secretName must match /^[A-Z][A-Z0-9_]{0,63}$/ (e.g. RENDER_SERVICE)",
    ),
  allowedOutputs: z
    .record(z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/), specialistRenderGatewayOutputRuleSchema)
    .optional(),
});
export type SpecialistRenderGateway = z.infer<typeof specialistRenderGatewaySchema>;

/** Declarative host-mediated UI-only User-OAuth MCP Mini-App bridge declaration. */
export const specialistMcpBridgeSchema = z.strictObject({
  connectorKey: z
    .string()
    .trim()
    .regex(
      /^[a-z][a-z0-9_-]{0,63}$/,
      "connectorKey must be lowercase alphanumeric with '-' or '_'",
    ),
  uiOnly: z.boolean().default(true),
  allowedTools: z
    .array(
      z
        .string()
        .trim()
        .regex(/^[a-zA-Z0-9._:-]{1,80}$/, "Invalid MCP tool name"),
    )
    .min(1)
    .max(16),
  maxCallsPerMinute: z.number().int().min(1).max(120).optional(),
});
export type SpecialistMcpBridge = z.infer<typeof specialistMcpBridgeSchema>;

const hexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Expected #RRGGBB hex color");

/** Canvas visual theme & inline/panel default display options for a specialist manifest. */
export const specialistCanvasSchema = z.strictObject({
  theme: z.enum(["editorial", "custom"]).optional(),
  defaultDisplay: z.enum(["panel", "inline", "auto"]).optional(),
  inlineMaxHeightPx: z.number().int().min(220).max(520).optional(),
  tokens: z
    .strictObject({
      accent: hexColorSchema.optional(),
      paper: hexColorSchema.optional(),
      ink: hexColorSchema.optional(),
    })
    .optional(),
});
export type SpecialistCanvasConfig = z.infer<typeof specialistCanvasSchema>;

/** Open-benchmark Private Image Review configuration for a specialist manifest. */
export const specialistImageReviewSchema = z.strictObject({
  enabled: z.boolean(),
  workflow: z.literal("guided").optional(),
  requiredSkill: z
    .string()
    .min(1)
    .max(230)
    .regex(/^[^/\\\s\0][^/\\\0]*$/)
    .optional(),
  mode: z.enum(["private"]).optional(),
  display: z.enum(["panel"]).optional(),
  locale: z.enum(["auto", "en", "zh-HK"]).optional(),
  focusDetector: z.enum(["none"]).optional(),
  overlay: z
    .strictObject({
      defaultGrid: z.enum(["none", "thirds"]).optional(),
      allowUserReference: z.boolean().optional(),
    })
    .optional(),
  benchmarks: z
    .strictObject({
      allowCustom: z.boolean().optional(),
      promptHint: z.string().trim().max(240).optional(),
      presets: z
        .array(
          z.strictObject({
            id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/),
            label: z.string().trim().min(1).max(64),
            criteria: z.string().trim().min(1).max(240),
          }),
        )
        .max(12)
        .optional(),
    })
    .optional(),
  labels: z
    .strictObject({
      eyebrow: z.string().trim().min(1).max(48).optional(),
      observation: z.string().trim().min(1).max(48).optional(),
      action: z.string().trim().min(1).max(48).optional(),
    })
    .optional(),
});
export type SpecialistImageReviewConfig = z.infer<typeof specialistImageReviewSchema>;

/** Single active pricing tier inside a manifest `pricing.plans` list. */
export const specialistPricingPlanSchema = z
  .strictObject({
    mode: z.enum(PRICING_MODES),
    priceCents: z.number().int().nonnegative(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/, "Currency must be a 3-letter ISO code (e.g. HKD, USD)"),
    isDefault: z.boolean().optional(),
    tasksIncluded: z.number().int().positive().optional(),
  })
  .superRefine((plan, ctx) => {
    if (isFreePricingMode(plan.mode) && plan.priceCents !== 0) {
      ctx.addIssue({
        code: "custom",
        path: ["priceCents"],
        message: `${plan.mode} pricing mode must set priceCents to 0`,
      });
    }
    if (!isFreePricingMode(plan.mode) && plan.priceCents <= 0) {
      ctx.addIssue({
        code: "custom",
        path: ["priceCents"],
        message: `${plan.mode} pricing mode requires priceCents > 0`,
      });
    }
  });
export type SpecialistPricingPlan = z.infer<typeof specialistPricingPlanSchema>;

/** Creator hire pricing plan configuration (kept separate from internal token metering). */
export const specialistPricingSchema = z
  .strictObject({
    mode: z.enum(PRICING_MODES),
    priceCents: z.number().int().nonnegative(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/, "Currency must be a 3-letter ISO code (e.g. HKD, USD)"),
    plans: z.array(specialistPricingPlanSchema).min(1).max(1).optional(),
  })
  .superRefine((pricing, ctx) => {
    if (isFreePricingMode(pricing.mode) && pricing.priceCents !== 0) {
      ctx.addIssue({
        code: "custom",
        path: ["priceCents"],
        message: `${pricing.mode} pricing mode must set priceCents to 0`,
      });
    }
    if (!isFreePricingMode(pricing.mode) && pricing.priceCents <= 0) {
      ctx.addIssue({
        code: "custom",
        path: ["priceCents"],
        message: `${pricing.mode} pricing mode requires priceCents > 0`,
      });
    }
    if (pricing.plans) {
      const seen = new Set<string>();
      for (let i = 0; i < pricing.plans.length; i += 1) {
        const plan = pricing.plans[i]!;
        if (seen.has(plan.mode)) {
          ctx.addIssue({
            code: "custom",
            path: ["plans", i, "mode"],
            message: `Duplicate pricing mode "${plan.mode}" in pricing.plans`,
          });
        }
        seen.add(plan.mode);
      }
    }
  });
export type SpecialistPricing = z.infer<typeof specialistPricingSchema>;

/** Optional public marketplace listing metadata for self-serve SEO, worked examples & discovery. */
export const specialistListingWorkedExampleSchema = z.strictObject({
  job: z.string().trim().min(1).max(140),
  prompt: z.string().trim().min(1).max(600),
  summary: z.string().trim().min(1).max(320),
  source: z.string().trim().min(1).max(500),
  result: z.string().trim().min(1).max(600),
  exception: z.string().trim().min(1).max(320),
  check: z.string().trim().min(1).max(320),
  context: z.string().trim().min(1).max(320).optional(),
  steps: z
    .array(z.tuple([z.string().trim().min(1).max(80), z.string().trim().min(1).max(260)]))
    .min(2)
    .max(3)
    .optional(),
});
export type SpecialistListingWorkedExample = z.infer<typeof specialistListingWorkedExampleSchema>;

const publicShareIdSchema = z
  .string()
  .trim()
  .regex(/^sh_[a-f0-9]{20,32}$/, "sampleShareId must match sh_<20-32 lowercase hex chars>");

export const specialistListingLocaleSchema = z.strictObject({
  sampleShareId: publicShareIdSchema.optional(),
  metaTitle: z.string().trim().min(1).max(120).optional(),
  metaDescription: z.string().trim().min(1).max(220).optional(),
  outputLabel: z.string().trim().min(1).max(80).optional(),
  cardLabel: z.string().trim().min(1).max(32).optional(),
  workedExample: specialistListingWorkedExampleSchema.optional(),
  faqs: z
    .array(
      z.strictObject({
        q: z.string().trim().min(1).max(160),
        a: z.string().trim().min(1).max(420),
      }),
    )
    .max(4)
    .optional(),
});
export type SpecialistListingLocale = z.infer<typeof specialistListingLocaleSchema>;

export const specialistListingSchema = z.strictObject({
  searchAliases: z.array(z.string().trim().min(1).max(60)).max(10).optional(),
  pairedSlugs: z
    .array(
      z
        .string()
        .trim()
        .min(2)
        .max(64)
        .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "pairedSlugs must be lowercase kebab-case"),
    )
    .max(3)
    .optional(),
  en: specialistListingLocaleSchema.optional(),
  zhHk: specialistListingLocaleSchema.optional(),
});
export type SpecialistListing = z.infer<typeof specialistListingSchema>;

const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function isPublicPublisherUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  const hostname = parsed.hostname.toLowerCase();
  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    IPV4_LITERAL_RE.test(hostname) ||
    hostname.includes(":") ||
    hostname.startsWith("[") ||
    !hostname.includes(".")
  ) {
    return false;
  }
  return true;
}

export const SPECIALIST_RELEASE_BUMPS = ["patch", "minor", "major"] as const;
export type SpecialistReleaseBump = (typeof SPECIALIST_RELEASE_BUMPS)[number];

/** Localized release notes for a specialist version (en or zhHk). */
export const specialistReleaseLocaleNotesSchema = z.strictObject({
  summary: z.string().trim().min(4).max(240),
  highlights: z.array(z.string().trim().min(2).max(180)).max(6).optional(),
});
export type SpecialistReleaseLocaleNotes = z.infer<typeof specialistReleaseLocaleNotesSchema>;

/** Bilingual release notes schema mirroring the public specialist release contract. */
export const specialistReleaseNotesSchema = z
  .strictObject({
    en: specialistReleaseLocaleNotesSchema.optional(),
    zhHk: specialistReleaseLocaleNotesSchema.optional(),
  })
  .refine(
    (value) => Boolean(value.en || value.zhHk),
    "Provide release notes in English (en) or Traditional Chinese (zhHk).",
  );
export type SpecialistReleaseNotes = z.infer<typeof specialistReleaseNotesSchema>;

const starterActionsSchema = z
  .array(
    z.strictObject({
      label: z.string().trim().min(1).max(60),
      prompt: z.string().trim().min(1).max(300),
      icon: z.enum(["plus", "edit", "eye", "tag", "file", "search", "chart", "message"]),
      action: z.enum(["send", "draft", "example"]),
    }),
  )
  .min(1)
  .max(4)
  .superRefine((actions, ctx) => {
    const labels = new Set<string>();
    actions.forEach((action, index) => {
      if (labels.has(action.label)) {
        ctx.addIssue({
          code: "custom",
          path: [index, "label"],
          message: "Starter action labels must be unique within a locale",
        });
      }
      labels.add(action.label);
    });
  });

/** Zod schema for `agenticos.specialist.json`. */
export const specialistManifestSchema = z
  .strictObject({
    slug: z
      .string()
      .trim()
      .min(2)
      .max(64)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "slug must be lowercase kebab-case"),
    roleId: z
      .string()
      .trim()
      .min(2)
      .max(64)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "roleId must be lowercase kebab-case"),
    name: z.string().trim().min(1).max(120),
    version: z
      .string()
      .regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, "version must be MAJOR.MINOR.PATCH")
      .optional(),
    releaseNotes: specialistReleaseNotesSchema.optional(),
    category: z.string().trim().min(1).max(64),
    look: z.enum(SPECIALIST_LOOKS).optional(),
    avatar: safeRelativePathSchema.optional(),
    publisherName: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .refine((value) => !value.includes("@"), "publisherName must not contain an email address")
      .optional(),
    publisherUrl: z
      .string()
      .trim()
      .max(200)
      .refine(
        (value) => isPublicPublisherUrl(value),
        "publisherUrl must be a public https:// URL (no localhost, IP literals, or embedded credentials)",
      )
      .optional(),
    sampleShareId: publicShareIdSchema.optional(),
    summary: z.string().trim().min(1).max(500),
    promptFile: safeRelativePathSchema,
    skills: z.array(specialistSkillEntrySchema),
    knowledge: z.array(safeRelativePathSchema).optional(),
    templates: z.array(safeRelativePathSchema).optional(),
    tools: z.array(specialistToolSchema),
    functions: z.array(specialistFunctionSchema).max(8).optional(),
    miniApp: specialistMiniAppSchema.optional(),
    storage: specialistStorageManifestSchema.optional(),
    renderGateway: specialistRenderGatewaySchema.optional(),
    mcpBridge: specialistMcpBridgeSchema.optional(),
    hostActions: hostActions.optional(),
    preferredModel: z.string().trim().min(1).max(160).optional(),
    modelMode: z.enum(["default", "pinned"]).optional(),
    delegateModels: z.array(z.string().trim().min(1).max(160)).max(6).optional(),
    memory: specialistMemorySchema,
    context: specialistContextSchema.optional(),
    capabilities: specialistCapabilitiesSchema.optional(),
    canvas: specialistCanvasSchema.optional(),
    imageReview: specialistImageReviewSchema.optional(),
    videoStockManifestUrl: z
      .string()
      .trim()
      .url()
      .max(2048)
      .refine((v) => v.startsWith("https://"), "videoStockManifestUrl must use https://")
      .optional(),
    videoPrompts: z
      .strictObject({
        edit: z.string().trim().min(1).max(4000).optional(),
        direct: z.string().trim().min(1).max(4000).optional(),
        proofread: z.string().trim().min(1).max(4000).optional(),
      })
      .optional(),
    starterPrompts: z.array(z.string().trim().min(1).max(300)).min(1).max(4).optional(),
    listing: specialistListingSchema.optional(),
    locales: z
      .strictObject({
        en: z
          .strictObject({
            title: z.string().trim().min(1).max(120).optional(),
            summary: z.string().trim().min(1).max(500).optional(),
            welcomeMessage: z.string().trim().min(1).max(320).optional(),
            welcomeHint: z.string().trim().min(1).max(160).optional(),
            starterActions: starterActionsSchema.optional(),
            starterPrompts: z.array(z.string().trim().min(1).max(300)).min(1).max(4).optional(),
          })
          .optional(),
        zhHk: z
          .strictObject({
            title: z.string().trim().min(1).max(120).optional(),
            summary: z.string().trim().min(1).max(500).optional(),
            welcomeMessage: z.string().trim().min(1).max(320).optional(),
            welcomeHint: z.string().trim().min(1).max(160).optional(),
            starterActions: starterActionsSchema.optional(),
            starterPrompts: z.array(z.string().trim().min(1).max(300)).min(1).max(4).optional(),
          })
          .optional(),
      })
      .optional(),
    pricing: specialistPricingSchema,
    visibility: z.enum(["public", "protected", "private"]).optional(),
    allowPublicShare: z.boolean().optional(),
    evalsFile: safeRelativePathSchema,
  })
  .superRefine((manifest, ctx) => {
    const team = manifest.capabilities?.teamMembers;
    if (Array.isArray(team) && team.includes(manifest.roleId))
      ctx.addIssue({
        code: "custom",
        path: ["capabilities", "teamMembers"],
        message: "A specialist cannot ask itself for help.",
      });
    for (const [index, source] of (manifest.context?.sources ?? []).entries()) {
      const matches = manifest.tools.filter(
        (tool) => (typeof tool === "string" ? tool : tool.name) === source.tool,
      );
      const tool = matches[0];
      if (matches.length !== 1) {
        ctx.addIssue({
          code: "custom",
          path: ["context", "sources", index, "tool"],
          message: "Context source must reference exactly one tool",
        });
      } else if (
        source.reuse === "public" &&
        (typeof tool === "string" ||
          !tool?.endpoint?.startsWith("https://") ||
          (tool.transport !== undefined && tool.transport !== "http_get") ||
          (tool.method !== undefined && tool.method !== "GET") ||
          tool.requiresConfirmation === true ||
          tool.billing !== undefined)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["context", "sources", index, "tool"],
          message: "Public source requires an unbilled HTTP GET tool without confirmation",
        });
      }
    }
    if (manifest.capabilities?.appStorage === true && manifest.storage === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["storage"],
        message:
          'capabilities.appStorage requires a "storage" declaration (e.g. { "descriptor": "storage/descriptor.json" })',
      });
    }
    if (manifest.capabilities?.appStorage === false && manifest.storage !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["capabilities", "appStorage"],
        message: "storage cannot be declared when capabilities.appStorage is explicitly false",
      });
    }
    if (manifest.capabilities?.asyncMediaRender === true && manifest.renderGateway === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["renderGateway"],
        message:
          'capabilities.asyncMediaRender requires a "renderGateway" declaration (protocol, baseUrl, secretName)',
      });
    }
    if (manifest.capabilities?.asyncMediaRender === false && manifest.renderGateway !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["capabilities", "asyncMediaRender"],
        message:
          "renderGateway cannot be declared when capabilities.asyncMediaRender is explicitly false",
      });
    }
    if (
      manifest.capabilities?.whatsappInboxMode !== undefined &&
      manifest.capabilities?.whatsappInbox !== true
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["capabilities", "whatsappInboxMode"],
        message: "capabilities.whatsappInboxMode requires capabilities.whatsappInbox: true",
      });
    }
    if (
      manifest.capabilities?.whatsappEnquiries === true &&
      manifest.capabilities?.whatsappInbox !== true
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["capabilities", "whatsappEnquiries"],
        message: "capabilities.whatsappEnquiries requires capabilities.whatsappInbox: true",
      });
    }
    if (manifest.mcpBridge) {
      const seenTools = new Set<string>();
      for (let i = 0; i < manifest.mcpBridge.allowedTools.length; i += 1) {
        const tool = manifest.mcpBridge.allowedTools[i]!;
        if (seenTools.has(tool)) {
          ctx.addIssue({
            code: "custom",
            path: ["mcpBridge", "allowedTools", i],
            message: `Duplicate tool "${tool}" in mcpBridge.allowedTools`,
          });
        }
        seenTools.add(tool);
      }
    }
    const required = manifest.imageReview?.requiredSkill;
    if (required === undefined) return;
    const matches = manifest.skills.filter(
      (entry) => (skillEntryPath(entry).split("/").pop() ?? "").replace(/\.md$/i, "") === required,
    );
    if (
      manifest.imageReview?.workflow !== "guided" ||
      required.trim() !== required ||
      matches.length !== 1
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["imageReview", "requiredSkill"],
        message:
          "requiredSkill requires guided review and must exactly match one bundled skill basename without .md",
      });
    }
  });
export type SpecialistManifest = z.infer<typeof specialistManifestSchema>;

/** Loaded manifest alongside resolved filesystem locations. */
export type LoadedManifest = {
  manifestPath: string;
  rootDir: string;
  rawText: string;
  manifest: SpecialistManifest;
};

function assertInsideRoot(realRoot: string, realTarget: string, displayPath: string): void {
  const rel = relative(realRoot, realTarget);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Path "${displayPath}" escapes specialist root directory`,
    );
  }
}

/**
 * Resolve a manifest-relative path and enforce both lexical containment and
 * non-symlink / realpath containment within `rootDir`.
 */
export function resolveManifestPath(rootDir: string, relativePath: string): string {
  const parsed = safeRelativePathSchema.safeParse(relativePath);
  if (!parsed.success) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Invalid path "${relativePath}": ${formatZodError(parsed.error).join("; ")}`,
    );
  }
  const checked = parsed.data;
  const absRoot = resolve(rootDir);
  const absTarget = resolve(absRoot, checked);
  const rel = relative(absRoot, absTarget);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Path "${relativePath}" escapes specialist root directory`,
    );
  }

  let realRoot = absRoot;
  if (existsSync(absRoot)) {
    if (lstatSync(absRoot).isSymbolicLink()) {
      throw new CliError(
        EXIT_CODES.VALIDATION_ERROR,
        `Specialist root directory must not be a symlink: ${absRoot}`,
      );
    }
    realRoot = realpathSync(absRoot);
  }

  let cursor = absRoot;
  const segments = checked.split("/");
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    cursor = join(cursor, segment);
    if (!existsSync(cursor)) break;
    const stats = lstatSync(cursor);
    if (stats.isSymbolicLink()) {
      throw new CliError(
        EXIT_CODES.VALIDATION_ERROR,
        `Symlinks are not permitted in specialist bundle paths: ${relativePath}`,
      );
    }
  }

  if (existsSync(absTarget)) {
    const realTarget = realpathSync(absTarget);
    assertInsideRoot(realRoot, realTarget, relativePath);
    return realTarget;
  }

  return absTarget;
}

/**
 * Safely read a regular file inside `rootDir`, rejecting symlinks, directories,
 * missing files, and realpath escapes.
 */
export function readContainedRegularFile(
  rootDir: string,
  relativePath: string,
  label: string,
): string {
  const bytes = readContainedBinaryFile(rootDir, relativePath, label);
  return Buffer.from(bytes).toString("utf8");
}

/**
 * Safely read binary bytes from a regular file inside `rootDir`, rejecting symlinks,
 * directories, missing files, and realpath escapes.
 */
export function readContainedBinaryFile(
  rootDir: string,
  relativePath: string,
  label: string,
): Uint8Array {
  const resolvedPath = resolveManifestPath(rootDir, relativePath);
  if (!existsSync(resolvedPath)) {
    throw new CliError(EXIT_CODES.VALIDATION_ERROR, `Missing ${label} file: ${relativePath}`);
  }
  const lstats = lstatSync(resolvedPath);
  if (lstats.isSymbolicLink()) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Referenced ${label} path must not be a symlink: ${relativePath}`,
    );
  }
  if (!lstats.isFile()) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Referenced ${label} path is not a regular file: ${relativePath}`,
    );
  }
  const realRoot = realpathSync(resolve(rootDir));
  const realTarget = realpathSync(resolvedPath);
  assertInsideRoot(realRoot, realTarget, relativePath);
  return new Uint8Array(readFileSync(realTarget));
}

/** Format Zod validation issues into readable single-line strings. */
export function formatZodError(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

/** Resolve manifest file and directory path from either a directory or manifest file path. */
export function locateManifest(dirOrFilePath: string = process.cwd()): {
  manifestPath: string;
  rootDir: string;
} {
  const target = resolve(dirOrFilePath);
  try {
    const stats = statSync(target);
    if (stats.isDirectory()) {
      return {
        manifestPath: resolve(target, MANIFEST_FILENAME),
        rootDir: target,
      };
    }
    return {
      manifestPath: target,
      rootDir: resolve(target, ".."),
    };
  } catch {
    return {
      manifestPath: resolve(target, MANIFEST_FILENAME),
      rootDir: target,
    };
  }
}

/** Read, parse, and validate `agenticos.specialist.json` from a directory or file path. */
export function loadManifest(dirOrFilePath: string = process.cwd()): LoadedManifest {
  const { manifestPath, rootDir } = locateManifest(dirOrFilePath);
  if (existsSync(rootDir) && lstatSync(rootDir).isSymbolicLink()) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Specialist root directory must not be a symlink: ${rootDir}`,
    );
  }
  if (!existsSync(manifestPath)) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Unable to read manifest at ${manifestPath}: file does not exist`,
    );
  }
  const manifestLstat = lstatSync(manifestPath);
  if (manifestLstat.isSymbolicLink() || !manifestLstat.isFile()) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Manifest at ${manifestPath} must be a regular non-symlink file`,
    );
  }
  const realRoot = realpathSync(rootDir);
  const realManifest = realpathSync(manifestPath);
  assertInsideRoot(realRoot, realManifest, MANIFEST_FILENAME);

  let rawText: string;
  try {
    rawText = readFileSync(realManifest, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Unable to read manifest at ${manifestPath}: ${detail}`,
      undefined,
      error,
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Invalid JSON in ${manifestPath}: ${detail}`,
      undefined,
      error,
    );
  }

  const result = specialistManifestSchema.safeParse(parsedJson);
  if (!result.success) {
    throw new CliError(
      EXIT_CODES.VALIDATION_ERROR,
      `Invalid specialist manifest in ${manifestPath}:\n  - ${formatZodError(result.error).join("\n  - ")}`,
    );
  }

  return {
    manifestPath: realManifest,
    rootDir: realRoot,
    rawText,
    manifest: result.data,
  };
}
