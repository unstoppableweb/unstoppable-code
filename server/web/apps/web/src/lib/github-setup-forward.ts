function firstValue(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

/**
 * Resolve the internal GitHub App setup-router URL to forward to when `/login`
 * receives a GitHub App org-connect install redirect.
 *
 * GitHub Apps have a single fixed Setup URL, so every install lands here
 * regardless of which brand host started the flow. When (and only when) all
 * three install params are present, forward to the signed-state router at
 * `/api/integrations/github/setup`, which re-verifies the opaque `state` and
 * bounces back to the origin host captured at initiation.
 *
 * Returns `null` for every other case (SSO/OAuth returns, bare visits,
 * `?error=` renders), so normal `/login` behavior is preserved. Only our own
 * internal route and a curated param set are forwarded — no open-redirect risk;
 * the `state` is re-validated downstream.
 */
export function resolveGitHubSetupForwardTarget(
  searchParams: Record<string, string | string[] | undefined>,
): string | null {
  // Fail closed on OAuth/SSO error renders: `/login?error=...` must show the
  // login error UI, never forward — even when the `error` value is empty and
  // even if install params are also present. Presence (not truthiness) is the
  // signal, mirroring `login-content.tsx`'s `searchParams.get('error') !== null`.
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
