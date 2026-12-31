/**
 * Static code requirements for the signed files a release ships, shared by the
 * peer-identity services and the release package check (CAN-9055 B1,
 * CAN-9921). No imports, so the package check can load it as plain Node.
 * Callers validate `team` and `identifier` first.
 */

/** Developer ID-anchored and signed by `team`. */
export function teamRequirement(team: string): string {
  return `anchor apple generic and certificate leaf[subject.OU] = "${team}"`;
}

/** Signed by `team` under `identifier`. */
export function teamIdentifierRequirement(
  team: string,
  identifier: string,
): string {
  return `${teamRequirement(team)} and identifier "${identifier}"`;
}

/** Where release staging puts the daemon, relative to the app's Contents. */
export function sealedDaemonResource(identifier: string): string {
  return `Resources/bin/${identifier}`;
}
