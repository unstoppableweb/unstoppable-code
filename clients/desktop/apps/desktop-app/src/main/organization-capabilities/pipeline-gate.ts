type OrganizationPipelineLookup = (
  projectId: string,
) => Promise<{ readonly switchedOff: ReadonlySet<string> } | undefined>;

let lookup: OrganizationPipelineLookup | null = null;

export function setOrganizationPipelineLookup(
  next: OrganizationPipelineLookup | null,
): void {
  lookup = next;
}

const NONE: ReadonlySet<string> = new Set();

export async function organizationPipelinesSwitchedOff(
  projectId: string | undefined,
): Promise<ReadonlySet<string>> {
  if (projectId === undefined || lookup === null) return NONE;
  return (await lookup(projectId))?.switchedOff ?? NONE;
}

export const ORGANIZATION_PIPELINE_SWITCHED_OFF =
  'Workflow unavailable (switched-off-in-project)';

export async function assertOrganizationPipelineAllowed(
  projectId: string | undefined,
  remoteId: string,
): Promise<void> {
  if ((await organizationPipelinesSwitchedOff(projectId)).has(remoteId))
    throw new Error(ORGANIZATION_PIPELINE_SWITCHED_OFF);
}
