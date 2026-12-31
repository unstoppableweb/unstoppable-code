export function teamRequirement(team: string): string {
  return `anchor apple generic and certificate leaf[subject.OU] = "${team}"`;
}

export function teamIdentifierRequirement(
  team: string,
  identifier: string,
): string {
  return `${teamRequirement(team)} and identifier "${identifier}"`;
}

export function sealedDaemonResource(identifier: string): string {
  return `Resources/bin/${identifier}`;
}
