import { cookies, headers } from 'next/headers';
import { createHash } from 'node:crypto';
import { redirect } from 'next/navigation';
import { auth } from '@/lib/auth';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { DesktopAuthPanel } from '@/components/desktop-auth-panel';
import { readDesktopAuthCallbackCookieParams } from '@/lib/desktop-auth-stash';
import { parseDesktopAuthParams } from '@/lib/desktop-auth-params';
import { recordDesktopOAuthDiagnostic } from '@/lib/desktop-oauth-diagnostics';
import { loggerFor } from '@/lib/logger';

const logger = loggerFor('desktop-auth-page');
const MAX_CORRELATION_STATE_LENGTH = 512;

interface DesktopAuthPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function DesktopAuthPage({
  searchParams,
}: DesktopAuthPageProps) {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  const resolved = await searchParams;
  const params: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(resolved)) {
    params[key] = Array.isArray(value) ? value[0] : value;
  }
  const recoveryParams = readDesktopAuthCallbackCookieParams(
    (await cookies()).getAll(),
    params.state,
  );
  const queryParams = parseDesktopAuthParams(params);
  const parsedRecoveryParams = recoveryParams
    ? parseDesktopAuthParams(recoveryParams)
    : null;
  const paramSource = queryParams
    ? 'query'
    : parsedRecoveryParams
      ? 'recovery_cookie'
      : 'unrecoverable';
  const correlationState =
    paramSource === 'query'
      ? queryParams?.state
      : paramSource === 'recovery_cookie'
        ? parsedRecoveryParams?.state
        : (params.state ?? recoveryParams?.state);
  if (!session) {
    // Fallback for the protected-layout redirect (layouts and pages render in
    // parallel, so this can win the race): preserve the desktop OAuth params in
    // the callbackURL exactly like the layout does, or the round trip strands
    // the user on /desktop-auth with no params after sign-in.
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (typeof value === 'string') query.set(key, value);
    }
    const target =
      query.size > 0 ? `/desktop-auth?${query.toString()}` : '/desktop-auth';
    const login = new URLSearchParams({ callbackURL: target });
    redirect(`/login?${login.toString()}`);
  }

  let correlationId: string | null = null;
  try {
    correlationId =
      correlationState &&
      correlationState.length <= MAX_CORRELATION_STATE_LENGTH
        ? createHash('sha256')
            .update(correlationState)
            .digest('hex')
            .slice(0, 16)
        : null;
  } catch {
    // Correlation is diagnostic-only and must not prevent consent rendering.
  }

  recordDesktopOAuthDiagnostic(logger, 'info', 'desktop_oauth_param_source', {
    correlationId,
    serverParamSource: paramSource,
  });

  const brand = await getBrandForCurrentRequest();

  return (
    // `min-h-full`, not `min-h-[60vh]`: inside the app chrome's fixed-height
    // scrolling region the panel centres against its own region rather than a
    // fraction of the viewport, which otherwise left it sitting high with dead
    // space beneath.
    <main className="flex min-h-full items-center justify-center px-4 py-12">
      <DesktopAuthPanel
        userName={session.user.name}
        brandDisplayName={brand.displayName}
        apiNamespace={brand.web.apiNamespace}
        searchParams={params}
        recoverySearchParams={recoveryParams}
      />
    </main>
  );
}
