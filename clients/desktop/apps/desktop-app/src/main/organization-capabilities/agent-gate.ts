type OrganizationAgentGate = (
  projectId: string,
  agentId: string,
) => Promise<boolean>;

let gate: OrganizationAgentGate | null = null;

export function setOrganizationAgentGate(
  next: OrganizationAgentGate | null,
): void {
  gate = next;
}

export function organizationAgentGateAllows(
  projectId: string | undefined,
  agentId: string,
): Promise<boolean> {
  if (projectId === undefined || gate === null) return Promise.resolve(true);
  return gate(projectId, agentId);
}
