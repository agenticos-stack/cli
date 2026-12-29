/**
 * Pure Draft-7 JSON Schema validator & normalizer for MCP-exposed specialist
 * functions (`mcpExpose: true`).
 *
 * Standalone mirror of `validateMcpFunctionSchema` / `normalizeMcpFunctionSchema`
 * in `@agenticos-v2/contracts/partner-marketplace` (kept standalone so
 * `@agenticos-stack/cli` has zero `@agenticos-v2/*` workspace imports).
 */

export const MCP_FUNCTION_SCHEMA_MAX_DEPTH = 6;
const MCP_FUNCTION_SCHEMA_MAX_NODES = 128;
const MCP_FUNCTION_SCHEMA_MAX_PROPERTIES = 64;
const MCP_FUNCTION_SCHEMA_ALLOWED_TYPES = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
]);
const MCP_FUNCTION_SCHEMA_FORBIDDEN_KEYWORDS = new Set([
  "$ref",
  "$dynamicRef",
  "$recursiveRef",
  "$defs",
  "definitions",
  "$anchor",
  "$dynamicAnchor",
  "$id",
  "id",
  "$vocabulary",
  "patternProperties",
  "unevaluatedProperties",
  "unevaluatedItems",
  "additionalItems",
  "dependentSchemas",
  "dependentRequired",
  "dependencies",
  "if",
  "then",
  "else",
  "not",
  "propertyNames",
  "contains",
  "prefixItems",
  "oneOf",
  "anyOf",
  "allOf",
]);
const MCP_FUNCTION_SCHEMA_COMMON_KEYWORDS = new Set([
  "type",
  "title",
  "description",
  "default",
  "enum",
  "const",
]);
const MCP_FUNCTION_SCHEMA_ALLOWED_FORMATS = new Set([
  "date",
  "date-time",
  "time",
  "email",
  "uri",
  "uuid",
]);
const MCP_FUNCTION_SCHEMA_DRAFT7_URIS = new Set([
  "http://json-schema.org/draft-07/schema#",
  "http://json-schema.org/draft-07/schema",
]);

export type McpFunctionSchemaValidationResult =
  { ok: true; schema: Record<string, unknown> } | { ok: false; errors: string[] };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneJsonLiteral(value: unknown, depth = 0): { ok: true; value: unknown } | { ok: false } {
  if (depth > MCP_FUNCTION_SCHEMA_MAX_DEPTH + 2) return { ok: false };
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return { ok: true, value };
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? { ok: true, value } : { ok: false };
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const cloned = cloneJsonLiteral(item, depth + 1);
      if (!cloned.ok) return { ok: false };
      out.push(cloned.value);
    }
    return { ok: true, value: out };
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const cloned = cloneJsonLiteral(v, depth + 1);
      if (!cloned.ok) return { ok: false };
      out[k] = cloned.value;
    }
    return { ok: true, value: out };
  }
  return { ok: false };
}

function valueMatchesSchemaType(value: unknown, schemaType: string): boolean {
  switch (schemaType) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainRecord(value);
    default:
      return false;
  }
}

function allowedKeywordsForType(schemaType: string, isRoot: boolean): ReadonlySet<string> {
  const allowed = new Set<string>(MCP_FUNCTION_SCHEMA_COMMON_KEYWORDS);
  if (isRoot) allowed.add("$schema");
  if (schemaType === "object") {
    allowed.add("properties");
    allowed.add("required");
    allowed.add("additionalProperties");
  } else if (schemaType === "array") {
    allowed.add("items");
    allowed.add("minItems");
    allowed.add("maxItems");
    allowed.add("uniqueItems");
  } else if (schemaType === "string") {
    allowed.add("minLength");
    allowed.add("maxLength");
    allowed.add("pattern");
    allowed.add("format");
  } else if (schemaType === "number" || schemaType === "integer") {
    allowed.add("minimum");
    allowed.add("maximum");
    allowed.add("exclusiveMinimum");
    allowed.add("exclusiveMaximum");
    allowed.add("multipleOf");
  }
  return allowed;
}

export function validateMcpFunctionSchema(raw: unknown): McpFunctionSchemaValidationResult {
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      errors: [
        'MCP function schema must be a plain JSON object with type "object" and properties.',
      ],
    };
  }

  const errors: string[] = [];
  const ancestors = new Set<object>();
  let nodeCount = 0;

  const visit = (
    node: unknown,
    path: string,
    depth: number,
    isRoot: boolean,
  ): Record<string, unknown> | null => {
    if (!isPlainRecord(node)) {
      errors.push(`${path}: schema node must be a plain JSON object.`);
      return null;
    }
    if (ancestors.has(node)) {
      errors.push(`${path}: circular schema reference is not allowed.`);
      return null;
    }
    if (depth > MCP_FUNCTION_SCHEMA_MAX_DEPTH) {
      errors.push(
        `${path}: schema nesting depth exceeds maximum of ${MCP_FUNCTION_SCHEMA_MAX_DEPTH}.`,
      );
      return null;
    }
    nodeCount += 1;
    if (nodeCount > MCP_FUNCTION_SCHEMA_MAX_NODES) {
      errors.push(`${path}: schema exceeds maximum of ${MCP_FUNCTION_SCHEMA_MAX_NODES} nodes.`);
      return null;
    }

    ancestors.add(node);
    try {
      for (const key of Object.keys(node)) {
        if (MCP_FUNCTION_SCHEMA_FORBIDDEN_KEYWORDS.has(key)) {
          errors.push(`${path}: forbidden JSON Schema keyword "${key}".`);
        }
      }

      if (isRoot && Object.hasOwn(node, "$schema")) {
        if (
          typeof node.$schema !== "string" ||
          !MCP_FUNCTION_SCHEMA_DRAFT7_URIS.has(node.$schema)
        ) {
          errors.push(`${path}.$schema: only Draft-7 JSON Schema URI is allowed.`);
        }
      }

      const rawType = node.type;
      if (typeof rawType !== "string" || !MCP_FUNCTION_SCHEMA_ALLOWED_TYPES.has(rawType)) {
        errors.push(
          `${path}.type: must be one of ${[...MCP_FUNCTION_SCHEMA_ALLOWED_TYPES].join(", ")}.`,
        );
        return null;
      }
      if (isRoot && rawType !== "object") {
        errors.push(`${path}.type: root MCP function schema must have type "object".`);
        return null;
      }

      const allowedKeys = allowedKeywordsForType(rawType, isRoot);
      for (const key of Object.keys(node)) {
        if (!MCP_FUNCTION_SCHEMA_FORBIDDEN_KEYWORDS.has(key) && !allowedKeys.has(key)) {
          errors.push(`${path}: unsupported JSON Schema keyword "${key}" for type "${rawType}".`);
        }
      }

      const normalized: Record<string, unknown> = { type: rawType };

      if (Object.hasOwn(node, "title")) {
        if (typeof node.title !== "string" || node.title.length > 200) {
          errors.push(`${path}.title: must be a string up to 200 characters.`);
        } else {
          normalized.title = node.title;
        }
      }
      if (Object.hasOwn(node, "description")) {
        if (typeof node.description !== "string" || node.description.length > 1000) {
          errors.push(`${path}.description: must be a string up to 1000 characters.`);
        } else {
          normalized.description = node.description;
        }
      }
      if (Object.hasOwn(node, "const")) {
        const cloned = cloneJsonLiteral(node.const);
        if (!cloned.ok || !valueMatchesSchemaType(cloned.value, rawType)) {
          errors.push(`${path}.const: must be a valid JSON value matching type "${rawType}".`);
        } else {
          normalized.const = cloned.value;
        }
      }
      if (Object.hasOwn(node, "enum")) {
        if (!Array.isArray(node.enum) || node.enum.length === 0 || node.enum.length > 64) {
          errors.push(`${path}.enum: must be a non-empty array of at most 64 values.`);
        } else {
          const enumValues: unknown[] = [];
          for (let i = 0; i < node.enum.length; i += 1) {
            const cloned = cloneJsonLiteral(node.enum[i]);
            if (!cloned.ok || !valueMatchesSchemaType(cloned.value, rawType)) {
              errors.push(
                `${path}.enum[${i}]: must be a valid JSON value matching type "${rawType}".`,
              );
            } else {
              enumValues.push(cloned.value);
            }
          }
          normalized.enum = enumValues;
        }
      }
      if (Object.hasOwn(node, "default")) {
        const cloned = cloneJsonLiteral(node.default);
        if (!cloned.ok || !valueMatchesSchemaType(cloned.value, rawType)) {
          errors.push(`${path}.default: must be a valid JSON value matching type "${rawType}".`);
        } else {
          normalized.default = cloned.value;
        }
      }

      if (rawType === "object") {
        if (!isPlainRecord(node.properties)) {
          errors.push(
            `${path}.properties: object schema must declare an explicit properties object.`,
          );
          return null;
        }
        if (Object.hasOwn(node, "additionalProperties") && node.additionalProperties !== false) {
          errors.push(
            `${path}.additionalProperties: must be false (or omitted) on MCP-exposed object schemas.`,
          );
        }
        const propEntries = Object.entries(node.properties);
        if (propEntries.length > MCP_FUNCTION_SCHEMA_MAX_PROPERTIES) {
          errors.push(
            `${path}.properties: exceeds maximum of ${MCP_FUNCTION_SCHEMA_MAX_PROPERTIES} properties.`,
          );
        }
        const normalizedProps: Record<string, unknown> = {};
        for (const [propName, propSchema] of propEntries) {
          if (!propName || propName.length > 128) {
            errors.push(`${path}.properties: invalid property name "${propName}".`);
            continue;
          }
          const child = visit(propSchema, `${path}.properties.${propName}`, depth + 1, false);
          if (child) normalizedProps[propName] = child;
        }
        normalized.properties = normalizedProps;

        if (Object.hasOwn(node, "required")) {
          if (!Array.isArray(node.required)) {
            errors.push(`${path}.required: must be an array of property names.`);
          } else {
            const seenReq = new Set<string>();
            const requiredOut: string[] = [];
            for (const reqKey of node.required) {
              if (typeof reqKey !== "string" || !Object.hasOwn(node.properties, reqKey)) {
                errors.push(
                  `${path}.required: "${String(reqKey)}" must reference a declared property.`,
                );
                continue;
              }
              if (seenReq.has(reqKey)) {
                errors.push(`${path}.required: duplicate required property "${reqKey}".`);
                continue;
              }
              seenReq.add(reqKey);
              requiredOut.push(reqKey);
            }
            if (requiredOut.length > 0) normalized.required = requiredOut;
          }
        }
        normalized.additionalProperties = false;
      } else if (rawType === "array") {
        if (!isPlainRecord(node.items)) {
          errors.push(`${path}.items: array schema must declare a single object items schema.`);
        } else {
          const normalizedItems = visit(node.items, `${path}.items`, depth + 1, false);
          if (normalizedItems) normalized.items = normalizedItems;
        }
        if (Object.hasOwn(node, "minItems")) {
          if (
            typeof node.minItems !== "number" ||
            !Number.isSafeInteger(node.minItems) ||
            node.minItems < 0
          ) {
            errors.push(`${path}.minItems: must be a non-negative integer.`);
          } else {
            normalized.minItems = node.minItems;
          }
        }
        if (Object.hasOwn(node, "maxItems")) {
          if (
            typeof node.maxItems !== "number" ||
            !Number.isSafeInteger(node.maxItems) ||
            node.maxItems < 0
          ) {
            errors.push(`${path}.maxItems: must be a non-negative integer.`);
          } else {
            normalized.maxItems = node.maxItems;
          }
        }
        if (
          typeof normalized.minItems === "number" &&
          typeof normalized.maxItems === "number" &&
          normalized.minItems > normalized.maxItems
        ) {
          errors.push(`${path}: minItems cannot exceed maxItems.`);
        }
        if (Object.hasOwn(node, "uniqueItems")) {
          if (typeof node.uniqueItems !== "boolean") {
            errors.push(`${path}.uniqueItems: must be a boolean.`);
          } else {
            normalized.uniqueItems = node.uniqueItems;
          }
        }
      } else if (rawType === "string") {
        if (Object.hasOwn(node, "minLength")) {
          if (
            typeof node.minLength !== "number" ||
            !Number.isSafeInteger(node.minLength) ||
            node.minLength < 0
          ) {
            errors.push(`${path}.minLength: must be a non-negative integer.`);
          } else {
            normalized.minLength = node.minLength;
          }
        }
        if (Object.hasOwn(node, "maxLength")) {
          if (
            typeof node.maxLength !== "number" ||
            !Number.isSafeInteger(node.maxLength) ||
            node.maxLength < 0
          ) {
            errors.push(`${path}.maxLength: must be a non-negative integer.`);
          } else {
            normalized.maxLength = node.maxLength;
          }
        }
        if (
          typeof normalized.minLength === "number" &&
          typeof normalized.maxLength === "number" &&
          normalized.minLength > normalized.maxLength
        ) {
          errors.push(`${path}: minLength cannot exceed maxLength.`);
        }
        if (Object.hasOwn(node, "pattern")) {
          if (typeof node.pattern !== "string" || node.pattern.length > 256) {
            errors.push(`${path}.pattern: must be a regex string up to 256 characters.`);
          } else {
            try {
              new RegExp(node.pattern);
              normalized.pattern = node.pattern;
            } catch {
              errors.push(`${path}.pattern: invalid regular expression.`);
            }
          }
        }
        if (Object.hasOwn(node, "format")) {
          if (
            typeof node.format !== "string" ||
            !MCP_FUNCTION_SCHEMA_ALLOWED_FORMATS.has(node.format)
          ) {
            errors.push(
              `${path}.format: must be one of ${[...MCP_FUNCTION_SCHEMA_ALLOWED_FORMATS].join(", ")}.`,
            );
          } else {
            normalized.format = node.format;
          }
        }
      } else if (rawType === "number" || rawType === "integer") {
        for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"] as const) {
          if (Object.hasOwn(node, key)) {
            const val = node[key];
            if (typeof val !== "number" || !Number.isFinite(val)) {
              errors.push(`${path}.${key}: must be a finite number.`);
            } else {
              normalized[key] = val;
            }
          }
        }
        if (
          typeof normalized.minimum === "number" &&
          typeof normalized.maximum === "number" &&
          normalized.minimum > normalized.maximum
        ) {
          errors.push(`${path}: minimum cannot exceed maximum.`);
        }
        if (Object.hasOwn(node, "multipleOf")) {
          if (
            typeof node.multipleOf !== "number" ||
            !Number.isFinite(node.multipleOf) ||
            node.multipleOf <= 0
          ) {
            errors.push(`${path}.multipleOf: must be a positive finite number.`);
          } else {
            normalized.multipleOf = node.multipleOf;
          }
        }
      }

      return normalized;
    } finally {
      ancestors.delete(node);
    }
  };

  const normalized = visit(raw, "$", 0, true);
  if (errors.length > 0 || !normalized) {
    return { ok: false, errors: errors.length > 0 ? errors : ["Invalid MCP function schema."] };
  }
  return { ok: true, schema: normalized };
}

export function normalizeMcpFunctionSchema(raw: unknown): Record<string, unknown> | null {
  const result = validateMcpFunctionSchema(raw);
  return result.ok ? result.schema : null;
}
