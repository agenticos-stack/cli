import { clearCredentials, resolveCredentialsPath, type ConfigLocationOptions } from "../config.js";

/** Options for `agenticos logout`. */
export type LogoutCommandOptions = ConfigLocationOptions;

/** Result returned by `logoutCommand`. */
export type LogoutCommandResult = {
  removed: boolean;
  credentialsPath: string;
  formatted: string;
};

/** Remove stored local Partner CLI credentials from `~/.agenticos/credentials.json`. */
export function logoutCommand(options: LogoutCommandOptions = {}): LogoutCommandResult {
  const credentialsPath = resolveCredentialsPath(options);
  const removed = clearCredentials(options);
  const formatted = removed
    ? `Logged out and removed credentials at ${credentialsPath}.`
    : `No stored credentials found at ${credentialsPath}.`;
  return { removed, credentialsPath, formatted };
}
