import { createHash } from "node:crypto";
import { z } from "zod";

/** Canonical declarative app-storage contract version. */
export const APP_STORAGE_CONTRACT = "app-storage/v1" as const;

/** Hard limits matching the platform `app-storage/v1` contract and Cloudflare DO SQLite caps. */
export const APP_STORAGE_LIMITS = {
  descriptorBytes: 32 * 1024,
  migrationBytes: 64 * 1024,
  migrationTotalBytes: 256 * 1024,
  migrations: 128,
  tables: 64,
  columns: 64,
  indexes: 32,
  migrationOperations: 128,
  operations: 512,
  defaultRecordBytes: 16 * 1024,
  recordBytes: 256 * 1024,
  records: 100_000,
  page: 100,
  likePatternBytes: 48,
  schemaBytes: 8 * 1024,
} as const;

/** Host-owned columns automatically present on every `app-storage/v1` table. */
export const APP_STORAGE_BASE_COLUMNS: readonly string[] = [
  "id",
  "context_id",
  "revision",
  "created_at",
  "updated_at",
];

/** Compute the canonical `sha256:<64 lowercase hex>` digest for a raw UTF-8 storage file. */
export function computeStorageSha256(content: string): string {
  return `sha256:${createHash("sha256").update(content, "utf8").digest("hex")}`;
}

export const appStorageIdentifierSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,62}$/, "Identifier must match /^[a-z][a-z0-9_]{0,62}$/");

export const appStorageFilePathSchema = z
  .string()
  .regex(
    /^storage\/[a-z0-9][a-z0-9-]{0,31}\.json$/,
    "Storage file path must match storage/<slug>.json (lowercase alphanumeric and '-')",
  );

export const appStorageSha256Schema = z
  .string()
  .regex(/^sha256:[a-f0-9]{64}$/, "sha256 must match sha256:<64 lowercase hex>");

const versionSchema = z.number().int().min(1).max(APP_STORAGE_LIMITS.migrations);
const scalarSchema = z.union([z.string(), z.number().finite(), z.boolean(), z.null()]);
export type AppStorageScalar = z.infer<typeof scalarSchema>;

export const appStorageFormatSchema = z.enum(["email", "phone", "tag"]);
export type AppStorageFormat = z.infer<typeof appStorageFormatSchema>;

export const appStorageJsonSchemaSchema = z
  .union([z.boolean(), z.record(z.string(), z.unknown())])
  .refine((value) => {
    try {
      return Buffer.byteLength(JSON.stringify(value), "utf8") <= APP_STORAGE_LIMITS.schemaBytes;
    } catch {
      return false;
    }
  }, `JSON Schema must be serializable and at most ${APP_STORAGE_LIMITS.schemaBytes} bytes`);

function isColumnValueCompatible(
  column: {
    type: "text" | "integer" | "real" | "boolean" | "json";
    nullable: boolean;
    max_length?: number | undefined;
  },
  value: unknown,
): boolean {
  if (value === null) return column.nullable;
  if (column.type === "text") {
    if (typeof value !== "string") return false;
    if (column.max_length === undefined) return true;
    let length = 0;
    for (let index = 0; index < value.length;) {
      index += value.codePointAt(index)! > 0xffff ? 2 : 1;
      if (++length > column.max_length) return false;
    }
    return true;
  }
  if (column.type === "integer") return typeof value === "number" && Number.isSafeInteger(value);
  if (column.type === "real") return typeof value === "number" && Number.isFinite(value);
  if (column.type === "boolean") return typeof value === "boolean";
  return true;
}

export const appStorageColumnSchema = z
  .strictObject({
    name: appStorageIdentifierSchema.refine((name) => !APP_STORAGE_BASE_COLUMNS.includes(name), {
      message: "record identity, scope, revision and timestamps are host-owned",
    }),
    type: z.enum(["text", "integer", "real", "boolean", "json"]),
    nullable: z.boolean(),
    default: z.json().optional(),
    max_length: z.number().int().positive().max(APP_STORAGE_LIMITS.recordBytes).optional(),
    enum: z.array(scalarSchema).min(1).max(128).optional(),
    format: appStorageFormatSchema.optional(),
    json_schema: appStorageJsonSchemaSchema.optional(),
  })
  .superRefine((column, ctx) => {
    if (column.max_length !== undefined && column.type !== "text") {
      ctx.addIssue({ code: "custom", message: "max_length requires a text column" });
    }
    if (column.enum !== undefined && column.type === "json") {
      ctx.addIssue({ code: "custom", message: "enum requires a scalar column" });
    }
    if (column.format !== undefined && column.type !== "text") {
      ctx.addIssue({ code: "custom", message: "format requires a text column" });
    }
    if (column.enum?.some((value) => !isColumnValueCompatible(column, value))) {
      ctx.addIssue({ code: "custom", message: "enum values must match the column type" });
    }
    if (
      Object.hasOwn(column, "default") &&
      (!isColumnValueCompatible(column, column.default) ||
        (column.enum !== undefined &&
          !column.enum.some((value) => Object.is(value, column.default))))
    ) {
      ctx.addIssue({
        code: "custom",
        message: "default must satisfy the column type and constraints",
      });
    }
  });
export type AppStorageWireColumn = z.infer<typeof appStorageColumnSchema>;

export const appStorageOperationSchema = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("create_table"),
    table: appStorageIdentifierSchema,
    columns: z.array(appStorageColumnSchema).min(1).max(APP_STORAGE_LIMITS.columns),
    record_bytes: z.number().int().positive().max(APP_STORAGE_LIMITS.recordBytes).optional(),
  }),
  z.strictObject({
    op: z.literal("add_column"),
    table: appStorageIdentifierSchema,
    column: appStorageColumnSchema,
  }),
  z.strictObject({
    op: z.literal("create_index"),
    table: appStorageIdentifierSchema,
    name: appStorageIdentifierSchema,
    columns: z.array(appStorageIdentifierSchema).min(1).max(APP_STORAGE_LIMITS.columns),
    unique: z.boolean(),
  }),
  z.strictObject({
    op: z.literal("backfill"),
    table: appStorageIdentifierSchema,
    column: appStorageIdentifierSchema,
    value: scalarSchema,
    only_null: z.boolean(),
  }),
]);
export type AppStorageWireOperation = z.infer<typeof appStorageOperationSchema>;

export const appStorageTransitionGuardsSchema = z
  .array(
    z
      .strictObject({
        column: appStorageIdentifierSchema,
        from: z.string().min(1).max(128),
        to: z.string().min(1).max(128),
        moves: z
          .array(
            z.strictObject({
              from: appStorageIdentifierSchema,
              to: appStorageIdentifierSchema,
            }),
          )
          .min(1)
          .max(APP_STORAGE_LIMITS.columns)
          .optional(),
      })
      .refine((rule) => rule.from !== rule.to, {
        message: "transition guard states must differ",
      })
      .refine(
        (rule) => {
          const names = (rule.moves ?? []).flatMap((move) => [move.from, move.to]);
          return !names.includes(rule.column) && new Set(names).size === names.length;
        },
        {
          message: "transition guard move columns must be distinct from the state and each other",
        },
      ),
  )
  .min(1)
  .max(APP_STORAGE_LIMITS.columns)
  .refine(
    (rules) =>
      new Set(rules.map((rule) => JSON.stringify([rule.column, rule.from, rule.to]))).size ===
      rules.length,
    { message: "transition guards must be distinct" },
  );

export const appStorageTableOptionsSchema = z.strictObject({
  search_columns: z
    .array(appStorageIdentifierSchema)
    .min(1)
    .max(APP_STORAGE_LIMITS.columns)
    .optional(),
  write_schema: appStorageJsonSchemaSchema.optional(),
  append_only: z.boolean().optional(),
  read_role: z.literal("owner").optional(),
  immutable_columns: z
    .array(appStorageIdentifierSchema)
    .min(1)
    .max(APP_STORAGE_LIMITS.columns)
    .refine((columns) => new Set(columns).size === columns.length, {
      message: "immutable_columns must be distinct",
    })
    .optional(),
  transition_guards: appStorageTransitionGuardsSchema.optional(),
  references: z
    .array(
      z.strictObject({
        column: appStorageIdentifierSchema,
        table: appStorageIdentifierSchema,
        key: appStorageIdentifierSchema,
      }),
    )
    .min(1)
    .max(APP_STORAGE_LIMITS.columns)
    .refine((rules) => new Set(rules.map((rule) => rule.column)).size === rules.length, {
      message: "references must use distinct child columns",
    })
    .optional(),
  balanced: z
    .strictObject({
      amount: appStorageIdentifierSchema,
      by: appStorageIdentifierSchema,
    })
    .refine((rule) => rule.amount !== rule.by, { message: "balanced amount and by must differ" })
    .optional(),
  seal_on_create_by: appStorageIdentifierSchema.optional(),
  atomic_children: z
    .strictObject({
      table: appStorageIdentifierSchema,
      by: appStorageIdentifierSchema,
      min: z.number().int().min(1).max(199),
      match: z.array(appStorageIdentifierSchema).min(1).max(APP_STORAGE_LIMITS.columns),
    })
    .refine(
      (rule) => !rule.match.includes(rule.by) && new Set(rule.match).size === rule.match.length,
      {
        message: "atomic_children match fields must be distinct from each other and the group key",
      },
    )
    .optional(),
  lock: z
    .strictObject({
      column: appStorageIdentifierSchema,
      table: appStorageIdentifierSchema,
      key: appStorageIdentifierSchema,
      date_column: appStorageIdentifierSchema.optional(),
      closed_through: z.literal(true).optional(),
      closed: z.strictObject({
        column: appStorageIdentifierSchema,
        value: z.union([z.string(), z.number().finite(), z.boolean()]),
      }),
    })
    .refine((rule) => rule.closed_through !== true || rule.date_column !== undefined, {
      message: "closed_through requires date_column",
    })
    .optional(),
  row_owner: appStorageIdentifierSchema.optional(),
});
export type AppStorageWireTableOptions = z.infer<typeof appStorageTableOptionsSchema>;

export const appStorageDescriptorSchema = z
  .strictObject({
    contract: z.literal(APP_STORAGE_CONTRACT),
    app: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
    schema_version: versionSchema,
    compatible_schema_versions: z.array(versionSchema).min(1).max(APP_STORAGE_LIMITS.migrations),
    default_table: appStorageIdentifierSchema.nullable(),
    record_kind: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
    record_write_schema: appStorageJsonSchemaSchema.optional(),
    record_search_columns: z
      .array(appStorageIdentifierSchema)
      .min(1)
      .max(APP_STORAGE_LIMITS.columns)
      .optional(),
    tables: z
      .record(appStorageIdentifierSchema, appStorageTableOptionsSchema)
      .refine((tables) => Object.keys(tables).length <= APP_STORAGE_LIMITS.tables, {
        message: "tables exceeds the table limit",
      })
      .optional(),
    migrations: z
      .array(
        z.strictObject({
          version: versionSchema,
          path: appStorageFilePathSchema,
          sha256: appStorageSha256Schema,
        }),
      )
      .min(1)
      .max(APP_STORAGE_LIMITS.migrations),
  })
  .superRefine((descriptor, ctx) => {
    if (
      descriptor.migrations.length !== descriptor.schema_version ||
      descriptor.migrations.some((migration, index) => migration.version !== index + 1)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["migrations"],
        message: "migrations must be contiguous from 1 through schema_version",
      });
    }
    if (
      new Set(descriptor.migrations.map((migration) => migration.path)).size !==
      descriptor.migrations.length
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["migrations"],
        message: "migration paths cannot repeat",
      });
    }
    if (
      new Set(descriptor.compatible_schema_versions).size !==
        descriptor.compatible_schema_versions.length ||
      !descriptor.compatible_schema_versions.includes(descriptor.schema_version)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["compatible_schema_versions"],
        message: "compatible_schema_versions must be unique and include schema_version",
      });
    }
    if (
      descriptor.record_search_columns !== undefined &&
      (descriptor.default_table === null ||
        new Set(descriptor.record_search_columns).size !== descriptor.record_search_columns.length)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["record_search_columns"],
        message: "record_search_columns requires a default table and distinct columns",
      });
    }
    if (descriptor.tables !== undefined && descriptor.default_table === null) {
      ctx.addIssue({
        code: "custom",
        path: ["tables"],
        message: "tables requires a default table",
      });
    }
    for (const [name, options] of Object.entries(descriptor.tables ?? {})) {
      if (
        options.search_columns !== undefined &&
        new Set(options.search_columns).size !== options.search_columns.length
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["tables", name, "search_columns"],
          message: `tables.${name}.search_columns must be distinct columns`,
        });
      }
      if (
        name === descriptor.default_table &&
        (options.search_columns !== undefined || options.write_schema !== undefined)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["tables", name],
          message:
            "the default table declares search_columns and write_schema at the top level (record_search_columns, record_write_schema), not in tables",
        });
      }
    }
  });
export type AppStorageDescriptor = z.infer<typeof appStorageDescriptorSchema>;

export const specialistStorageMigrationSchema = z.strictObject({
  version: versionSchema,
  path: appStorageFilePathSchema.optional(),
  name: z.string().trim().min(1).max(120).optional(),
  sha256: appStorageSha256Schema.optional(),
  operations: z.array(appStorageOperationSchema).min(1).max(APP_STORAGE_LIMITS.migrationOperations),
});
export type SpecialistStorageMigration = z.infer<typeof specialistStorageMigrationSchema>;

/** File-referenced storage config in `agenticos.specialist.json` (`storage/descriptor.json`). */
export const specialistStorageFileRefSchema = z.strictObject({
  descriptor: appStorageFilePathSchema,
});
export type SpecialistStorageFileRef = z.infer<typeof specialistStorageFileRefSchema>;

/** Inline `SpecialistStorageBundle` matching `@agenticos-v2/contracts` `SpecialistStorageBundleSchema`. */
export const specialistStorageBundleSchema = z
  .strictObject({
    descriptor: appStorageDescriptorSchema,
    migrations: z.array(specialistStorageMigrationSchema).min(1).max(APP_STORAGE_LIMITS.migrations),
  })
  .superRefine((bundle, ctx) => {
    if (
      bundle.migrations.length !== bundle.descriptor.migrations.length ||
      bundle.migrations.some((migration, index) => migration.version !== index + 1)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["migrations"],
        message:
          "storage migrations must match descriptor.migrations contiguously from 1 through schema_version",
      });
      return;
    }
    for (let index = 0; index < bundle.migrations.length; index += 1) {
      const migration = bundle.migrations[index]!;
      const ref = bundle.descriptor.migrations[index]!;
      if (migration.path !== undefined && migration.path !== ref.path) {
        ctx.addIssue({
          code: "custom",
          path: ["migrations", index, "path"],
          message: `migration ${migration.version} path must match descriptor.migrations[${index}].path`,
        });
      }
      if (migration.sha256 !== undefined && migration.sha256 !== ref.sha256) {
        ctx.addIssue({
          code: "custom",
          path: ["migrations", index, "sha256"],
          message: `migration ${migration.version} sha256 must match descriptor.migrations[${index}].sha256`,
        });
      }
    }
    const modelErrors = validateSpecialistStorageModel(bundle.descriptor, bundle.migrations);
    for (const message of modelErrors) {
      ctx.addIssue({ code: "custom", message });
    }
  });
export type SpecialistStorageBundle = z.infer<typeof specialistStorageBundleSchema>;

/** Manifest `storage` entry: either file-referenced `{ descriptor: "storage/descriptor.json" }` or inline bundle. */
export const specialistStorageManifestSchema = z.union([
  specialistStorageFileRefSchema,
  specialistStorageBundleSchema,
]);
export type SpecialistStorageManifestConfig = z.infer<typeof specialistStorageManifestSchema>;

export function isSpecialistStorageFileRef(
  storage: SpecialistStorageManifestConfig,
): storage is SpecialistStorageFileRef {
  return typeof storage.descriptor === "string";
}

/** Validate a complete `app-storage/v1` descriptor + contiguous migration chain. */
export function validateSpecialistStorageModel(
  descriptor: AppStorageDescriptor,
  migrations: readonly SpecialistStorageMigration[],
): string[] {
  const errors: string[] = [];
  const tables = new Map<
    string,
    {
      columns: Map<string, AppStorageWireColumn>;
      indexes: Set<string>;
      indexColumns: string[][];
      uniques: string[][];
    }
  >();

  let totalOps = 0;
  for (let i = 0; i < migrations.length; i += 1) {
    const migration = migrations[i]!;
    if (migration.version !== i + 1) {
      errors.push(
        `Storage migration versions must be contiguous starting at 1 (expected ${i + 1}, got ${migration.version}).`,
      );
      return errors;
    }
    totalOps += migration.operations.length;
    if (totalOps > APP_STORAGE_LIMITS.operations) {
      errors.push(
        `Storage migration operations exceed the limit of ${APP_STORAGE_LIMITS.operations}.`,
      );
      return errors;
    }
    for (const operation of migration.operations) {
      if (operation.op === "create_table") {
        if (tables.has(operation.table)) {
          errors.push(`Duplicate storage table: ${operation.table}`);
          continue;
        }
        if (tables.size >= APP_STORAGE_LIMITS.tables) {
          errors.push(`Storage table limit exceeded (max ${APP_STORAGE_LIMITS.tables}).`);
          return errors;
        }
        const columns = new Map<string, AppStorageWireColumn>();
        for (const column of operation.columns) {
          if (columns.has(column.name)) {
            errors.push(`Duplicate column "${column.name}" in table "${operation.table}".`);
          } else {
            columns.set(column.name, column);
          }
        }
        tables.set(operation.table, {
          columns,
          indexes: new Set(),
          indexColumns: [],
          uniques: [],
        });
        continue;
      }

      const table = tables.get(operation.table);
      if (table === undefined) {
        errors.push(`Storage migration references undefined table: ${operation.table}`);
        continue;
      }

      if (operation.op === "add_column") {
        const column = operation.column;
        if (table.columns.has(column.name)) {
          errors.push(`Duplicate column "${column.name}" in table "${operation.table}".`);
          continue;
        }
        if (table.columns.size >= APP_STORAGE_LIMITS.columns) {
          errors.push(
            `Storage table "${operation.table}" exceeds column limit (max ${APP_STORAGE_LIMITS.columns}).`,
          );
          continue;
        }
        if (!column.nullable && !Object.hasOwn(column, "default")) {
          errors.push(
            `Non-null additive column "${operation.table}.${column.name}" requires a default value.`,
          );
          continue;
        }
        table.columns.set(column.name, column);
      } else if (operation.op === "create_index") {
        if (table.indexes.has(operation.name)) {
          errors.push(`Duplicate index "${operation.name}" on table "${operation.table}".`);
          continue;
        }
        if (table.indexes.size >= APP_STORAGE_LIMITS.indexes) {
          errors.push(
            `Storage table "${operation.table}" exceeds index limit (max ${APP_STORAGE_LIMITS.indexes}).`,
          );
          continue;
        }
        if (
          new Set(operation.columns).size !== operation.columns.length ||
          operation.columns.some(
            (col) => !table.columns.has(col) && !APP_STORAGE_BASE_COLUMNS.includes(col),
          )
        ) {
          errors.push(
            `Index "${operation.name}" on table "${operation.table}" requires distinct declared columns.`,
          );
          continue;
        }
        table.indexes.add(operation.name);
        table.indexColumns.push(operation.columns);
        if (operation.unique) table.uniques.push(operation.columns);
      } else {
        const column = table.columns.get(operation.column);
        if (column === undefined) {
          errors.push(
            `Backfill references undefined column "${operation.table}.${operation.column}".`,
          );
          continue;
        }
        const check = appStorageColumnSchema.safeParse({ ...column, default: operation.value });
        if (!check.success) {
          errors.push(
            `Backfill value for "${operation.table}.${operation.column}" does not satisfy the column type/constraints.`,
          );
        }
      }
    }
  }

  if (descriptor.default_table !== null && !tables.has(descriptor.default_table)) {
    errors.push(`default_table "${descriptor.default_table}" must name a declared table.`);
  }

  for (const [name, options] of Object.entries(descriptor.tables ?? {})) {
    const table = tables.get(name);
    if (table === undefined) {
      errors.push(`tables names "${name}", which no migration creates.`);
      continue;
    }
    for (const column of options.search_columns ?? []) {
      const declared = table.columns.get(column)?.type;
      if (declared !== "text" && declared !== "json") {
        errors.push(
          `tables.${name}.search_columns "${column}" must name a declared text or json column.`,
        );
      }
    }
    for (const colName of options.immutable_columns ?? []) {
      const column = table.columns.get(colName);
      if (column?.type !== "text" || column.nullable) {
        errors.push(
          `tables.${name}.immutable_columns "${colName}" must name a declared non-null text column.`,
        );
      }
    }
    if (options.balanced !== undefined) {
      if (table.columns.get(options.balanced.amount)?.type !== "integer") {
        errors.push(`tables.${name}.balanced.amount must name a declared integer column.`);
      }
      if (table.columns.get(options.balanced.by)?.type !== "text") {
        errors.push(`tables.${name}.balanced.by must name a declared text column.`);
      }
    }
    for (const rule of options.references ?? []) {
      const parent = tables.get(rule.table);
      const childCol = table.columns.get(rule.column);
      const parentCol = parent?.columns.get(rule.key);
      if (
        rule.table === name ||
        !parent ||
        !childCol ||
        !parentCol ||
        parentCol.nullable ||
        childCol.type !== parentCol.type ||
        childCol.type === "json"
      ) {
        errors.push(
          `tables.${name}.references on "${rule.column}" must reference a matching non-null scalar column on another table.`,
        );
      }
    }
  }

  if (descriptor.record_search_columns !== undefined) {
    const table =
      descriptor.default_table === null ? undefined : tables.get(descriptor.default_table);
    for (const colName of descriptor.record_search_columns) {
      const colType = table?.columns.get(colName)?.type;
      if (colType !== "text" && colType !== "json") {
        errors.push(
          `record_search_columns "${colName}" must name a declared text or json column on default_table.`,
        );
      }
    }
  }

  return errors;
}

export type LoadedStorageBundleFiles = {
  bundle: SpecialistStorageBundle;
  files: Array<{ path: string; content: string }>;
};

export type ResolveStorageResult = {
  bundle?: SpecialistStorageBundle | undefined;
  files: Array<{ path: string; content: string }>;
  errors: string[];
};

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "(root)"}: ${issue.message}`)
    .join("; ");
}

/**
 * Load and validate a specialist's declarative `storage` configuration (either file-referenced
 * `{ descriptor: "storage/descriptor.json" }` or inline `SpecialistStorageBundle`).
 */
export function resolveSpecialistStorage(
  storage: SpecialistStorageManifestConfig,
  readFile: (relPath: string, label: string) => string | null,
): ResolveStorageResult {
  const errors: string[] = [];
  const files: Array<{ path: string; content: string }> = [];

  if (!isSpecialistStorageFileRef(storage)) {
    const descriptorBytes = Buffer.byteLength(JSON.stringify(storage.descriptor), "utf8");
    if (descriptorBytes > APP_STORAGE_LIMITS.descriptorBytes) {
      errors.push(
        `Inline storage descriptor (${descriptorBytes} bytes) exceeds the ${APP_STORAGE_LIMITS.descriptorBytes} byte (32 KiB) limit.`,
      );
    }
    let totalMigrationBytes = 0;
    for (const migration of storage.migrations) {
      const bytes = Buffer.byteLength(JSON.stringify(migration), "utf8");
      totalMigrationBytes += bytes;
      if (bytes > APP_STORAGE_LIMITS.migrationBytes) {
        errors.push(
          `Inline storage migration v${migration.version} (${bytes} bytes) exceeds the ${APP_STORAGE_LIMITS.migrationBytes} byte (64 KiB) limit.`,
        );
      }
    }
    if (totalMigrationBytes > APP_STORAGE_LIMITS.migrationTotalBytes) {
      errors.push(
        `Total inline storage migrations (${totalMigrationBytes} bytes) exceed the ${APP_STORAGE_LIMITS.migrationTotalBytes} byte (256 KiB) limit.`,
      );
    }
    const check = specialistStorageBundleSchema.safeParse(storage);
    if (!check.success) {
      errors.push(`Invalid inline storage bundle: ${formatIssues(check.error)}`);
      return { files, errors };
    }
    return { bundle: check.data, files, errors };
  }

  const descriptorPath = storage.descriptor;
  const descriptorText = readFile(descriptorPath, "storage descriptor");
  if (descriptorText === null) {
    return { files, errors };
  }
  files.push({ path: descriptorPath, content: descriptorText });

  const descriptorBytes = Buffer.byteLength(descriptorText, "utf8");
  if (descriptorBytes === 0 || descriptorBytes > APP_STORAGE_LIMITS.descriptorBytes) {
    errors.push(
      `Storage descriptor "${descriptorPath}" (${descriptorBytes} bytes) must be between 1 and ${APP_STORAGE_LIMITS.descriptorBytes} bytes (32 KiB).`,
    );
  }

  let parsedDescriptorJson: unknown;
  try {
    parsedDescriptorJson = JSON.parse(descriptorText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    errors.push(`Invalid JSON in storage descriptor "${descriptorPath}": ${detail}`);
    return { files, errors };
  }

  const descriptorCheck = appStorageDescriptorSchema.safeParse(parsedDescriptorJson);
  if (!descriptorCheck.success) {
    errors.push(
      `Invalid storage descriptor "${descriptorPath}": ${formatIssues(descriptorCheck.error)}`,
    );
    return { files, errors };
  }
  const descriptor = descriptorCheck.data;

  const migrations: SpecialistStorageMigration[] = [];
  let totalMigrationBytes = 0;

  for (const ref of descriptor.migrations) {
    const migrationText = readFile(ref.path, `storage migration v${ref.version}`);
    if (migrationText === null) continue;
    files.push({ path: ref.path, content: migrationText });

    const migrationBytes = Buffer.byteLength(migrationText, "utf8");
    totalMigrationBytes += migrationBytes;
    if (migrationBytes === 0 || migrationBytes > APP_STORAGE_LIMITS.migrationBytes) {
      errors.push(
        `Storage migration "${ref.path}" (${migrationBytes} bytes) must be between 1 and ${APP_STORAGE_LIMITS.migrationBytes} bytes (64 KiB).`,
      );
    }

    const actualSha256 = computeStorageSha256(migrationText);
    if (actualSha256 !== ref.sha256) {
      errors.push(
        `Storage migration "${ref.path}" sha256 mismatch: descriptor declares "${ref.sha256}", actual file digest is "${actualSha256}".`,
      );
    }

    let parsedMigJson: unknown;
    try {
      parsedMigJson = JSON.parse(migrationText);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      errors.push(`Invalid JSON in storage migration "${ref.path}": ${detail}`);
      continue;
    }

    const migCheck = specialistStorageMigrationSchema.safeParse(parsedMigJson);
    if (!migCheck.success) {
      errors.push(`Invalid storage migration "${ref.path}": ${formatIssues(migCheck.error)}`);
      continue;
    }

    const migration = migCheck.data;
    if (migration.version !== ref.version) {
      errors.push(
        `Storage migration "${ref.path}" declares version ${migration.version}, expected ${ref.version}.`,
      );
      continue;
    }
    if (migration.path !== undefined && migration.path !== ref.path) {
      errors.push(
        `Storage migration "${ref.path}" declares path "${migration.path}", expected "${ref.path}".`,
      );
      continue;
    }
    if (migration.sha256 !== undefined && migration.sha256 !== ref.sha256) {
      errors.push(
        `Storage migration "${ref.path}" declares sha256 "${migration.sha256}", expected "${ref.sha256}".`,
      );
      continue;
    }

    migrations.push({
      ...migration,
      path: ref.path,
      sha256: ref.sha256,
    });
  }

  if (totalMigrationBytes > APP_STORAGE_LIMITS.migrationTotalBytes) {
    errors.push(
      `Total storage migrations size (${totalMigrationBytes} bytes) exceeds the ${APP_STORAGE_LIMITS.migrationTotalBytes} byte (256 KiB) limit.`,
    );
  }

  if (migrations.length === descriptor.migrations.length) {
    const modelErrors = validateSpecialistStorageModel(descriptor, migrations);
    errors.push(...modelErrors);
    return {
      bundle: { descriptor, migrations },
      files,
      errors,
    };
  }

  return { files, errors };
}
