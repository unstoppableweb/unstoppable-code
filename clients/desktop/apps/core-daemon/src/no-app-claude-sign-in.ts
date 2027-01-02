import { hasUserSuppliedClaudeCredentialInEnv } from '@canopy/core-runtime/node/agent/provider-auth';
import type { DaemonClaudeLoginChecks } from './agent-self-custody-claude';
import { CustodyRefusedError } from './agent-self-custody-refusal';
import type { NoAppReaderDeps } from './no-app-readers';
import type {
  DaemonClaudeSignIn,
  DaemonClaudeSignInPort,
} from './provider-auth-claude-status';

const LOGIN_READS = 2;
const ORGANIZATION_ID = 'orgId:';

const unsupported = (message: string): CustodyRefusedError =>
  new CustodyRefusedError('native_auth', 'unsupported', message);
const unchecked = (message: string): CustodyRefusedError =>
  new CustodyRefusedError('native_auth', 'unchecked', message);

function accountOf({ status, organization }: DaemonClaudeSignIn): string {
  if (status.probeFailed === true)
    throw unchecked('The Claude login could not be checked.');
  if (!status.authenticated)
    throw new CustodyRefusedError(
      'native_auth',
      'signed_out',
      'Claude is not signed in on this host.',
    );
  if (
    status.accountKind !== 'subscription' ||
    status.userSuppliedCredential === true
  )
    throw unsupported('Only a Claude subscription login works here.');
  const email = status.accountEmail?.trim().toLowerCase();
  if (!email || !organization?.startsWith(ORGANIZATION_ID))
    throw unchecked('The Claude login names no account.');
  return JSON.stringify([email, organization]);
}

export function createNoAppClaudeSignIn(options: {
  readonly checks: Pick<
    DaemonClaudeLoginChecks,
    'requireRoute' | 'requireLoginFile'
  >;
  readonly probeSignIn: DaemonClaudeSignInPort['probeSignIn'];
  readonly environment: () => Readonly<Record<string, string | undefined>>;
}): NonNullable<NoAppReaderDeps['claudeSignIn']> {
  const { checks } = options;
  return async ({ project }, signal) => {
    if (hasUserSuppliedClaudeCredentialInEnv(options.environment()))
      throw unsupported('A provider key or endpoint is set for Claude.');
    if (!project)
      throw unsupported('Claude work without a project has no checked payer.');
    await checks.requireRoute(project.projectId, signal);
    for (let reads = 0; reads < LOGIN_READS; reads += 1) {
      const before = await checks.requireLoginFile(signal);
      const seen = await options.probeSignIn({ signal });
      if ((await checks.requireLoginFile(signal)) === before)
        return accountOf(seen);
    }
    throw unchecked('The Claude login changed while it was checked.');
  };
}
