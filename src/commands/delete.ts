import { CliError, EXIT_CODES } from "../errors.js";
import {
  readApiErrorMessage,
  resolveOwnedSpecialistId,
  resolvePartnerAuth,
  unwrapApiEnvelope,
  type PartnerAuthOptions,
} from "./partner-api.js";

/** Options for `agenticos delete <slug> --force`. */
export type DeleteCommandOptions = PartnerAuthOptions & {
  slug: string;
  force?: boolean | undefined;
};

/** Result returned by `deleteCommand`. */
export type DeleteCommandResult = {
  apiUrl: string;
  slug: string;
  specialistId: string;
  deleted: boolean;
  formatted: string;
};

/** Permanently delete an owned specialist (requires `--force`). */
export async function deleteCommand(options: DeleteCommandOptions): Promise<DeleteCommandResult> {
  const slug = options.slug.trim();
  if (!slug) {
    throw new CliError(EXIT_CODES.USAGE_ERROR, "Usage: agenticos delete <slug> --force");
  }
  if (!options.force) {
    throw new CliError(
      EXIT_CODES.USAGE_ERROR,
      `Refusing to delete "${slug}" without --force. Re-run: agenticos delete ${slug} --force`,
    );
  }

  const auth = resolvePartnerAuth(options);
  const specialistId = slug.startsWith("spec_") ? slug : await resolveOwnedSpecialistId(auth, slug);

  const response = await auth.fetchFn(
    `${auth.apiUrl}/v2/partners/specialists/${encodeURIComponent(specialistId)}`,
    {
      method: "DELETE",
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
      `Failed to delete specialist "${slug}" (HTTP ${response.status})`,
    );
    throw new CliError(exitCode, msg);
  }
  const data = unwrapApiEnvelope(await response.json()) as { deleted?: boolean; id?: string };
  const deleted = Boolean(data?.deleted ?? true);
  const resolvedId = typeof data?.id === "string" ? data.id : specialistId;
  return {
    apiUrl: auth.apiUrl,
    slug,
    specialistId: resolvedId,
    deleted,
    formatted: `Deleted specialist "${slug}" (${resolvedId}).`,
  };
}
