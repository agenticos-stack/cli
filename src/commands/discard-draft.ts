import { CliError, EXIT_CODES } from "../errors.js";
import { assertNoInternalCostLeak } from "../security.js";
import {
  readApiErrorMessage,
  resolvePartnerAuth,
  resolveTargetSlugOrId,
  unwrapApiEnvelope,
  type PartnerAuthOptions,
} from "./partner-api.js";

/** Options for `agenticos discard-draft [slug]`. */
export type DiscardDraftCommandOptions = PartnerAuthOptions & {
  slug?: string | undefined;
  dir?: string | undefined;
};

/** Result returned by `discardDraftCommand`. */
export type DiscardDraftCommandResult = {
  apiUrl: string;
  slug: string;
  specialistId: string;
  status: string;
  formatted: string;
};

/** Discard unpublished draft changes for a specialist on the Partner API. */
export async function discardDraftCommand(
  options: DiscardDraftCommandOptions = {},
): Promise<DiscardDraftCommandResult> {
  const auth = resolvePartnerAuth(options);
  const slug = resolveTargetSlugOrId(options.slug, options.dir);
  const response = await auth.fetchFn(
    `${auth.apiUrl}/v2/partners/studio/specialists/${encodeURIComponent(slug)}/discard-draft`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth.authToken}`,
        Accept: "application/json",
      },
    },
  );
  if (!response.ok) {
    const exitCode =
      response.status === 401 || response.status === 403
        ? EXIT_CODES.AUTH_ERROR
        : EXIT_CODES.RUNTIME_ERROR;
    const msg = await readApiErrorMessage(
      response,
      `Failed to discard draft for "${slug}" (HTTP ${response.status})`,
    );
    throw new CliError(exitCode, msg);
  }
  const raw: unknown = await response.json();
  assertNoInternalCostLeak(raw, "discard-draft");
  const data = unwrapApiEnvelope(raw) as { id?: string; slug?: string; status?: string };
  const specialistId = typeof data?.id === "string" ? data.id : slug;
  const resolvedSlug = typeof data?.slug === "string" ? data.slug : slug;
  const status = typeof data?.status === "string" ? data.status : "listed";
  const formatted = `Discarded unpublished draft for "${resolvedSlug}" (status: ${status}).`;
  return {
    apiUrl: auth.apiUrl,
    slug: resolvedSlug,
    specialistId,
    status,
    formatted,
  };
}
