function firstValue(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

export function resolveGitHubSetupForwardTarget(
  searchParams: Record<string, string | string[] | undefined>,
): string | null {
  if (searchParams.error !== undefined) {
    return null;
  }
  const installationId = firstValue(searchParams.installation_id);
  const setupAction = firstValue(searchParams.setup_action);
  const state = firstValue(searchParams.state);
  if (!installationId || !setupAction || !state) return null;
  const forward = new URLSearchParams();
  forward.set('installation_id', installationId);
  forward.set('setup_action', setupAction);
  forward.set('state', state);
  return `/api/integrations/github/setup?${forward.toString()}`;
}
