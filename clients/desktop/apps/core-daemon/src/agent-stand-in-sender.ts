import { createHmac } from 'node:crypto';
import type { WorkOwnershipReader } from '@canopy/core-runtime/node/agent/host-requests';
import type { CloudAccountAuthorityRead } from '@canopy/core-runtime/node/cloud-account/authority';
import {
  cloudAccountRouteIdentity,
  isGuestCloudAccount,
} from '@canopy/core-runtime/node/cloud-account/record';
import type { ChatTurnLaunchAttemptRecord } from './chat-host-ports';
import type { DaemonClaudeSignIn } from './provider-auth-claude-status';

type SentOwner = NonNullable<ChatTurnLaunchAttemptRecord['sentOwner']>;

const RECORD_LIMIT_MS = 1_500;
const CHECK_LIMIT_MS = 12_000;
const LOGIN_READS = 2;

export interface DaemonStandInSender {
  readonly active: () => boolean;
  readonly workOwnership: WorkOwnershipReader;
  ownerNow(workspaceId: string): Promise<SentOwner | undefined>;
  ownerAtStart?(workspaceId: string): Promise<SentOwner | undefined>;
  isStillSender(owner: SentOwner | undefined): Promise<boolean>;
}

export interface DaemonSavingSender extends DaemonStandInSender {
  signInAtSave(workspaceId: string): Promise<string | undefined>;
}

interface SeenSignIn extends DaemonClaudeSignIn {
  readonly login: string;
}

export interface DaemonStandInSenderDeps {
  readonly active: () => boolean;
  readonly enabled: () => boolean;
  readonly workOwnership: WorkOwnershipReader;
  readonly account: () => Promise<CloudAccountAuthorityRead> | undefined;
  readonly login: (signal: AbortSignal) => Promise<string | undefined>;
  readonly probeSignIn: (run: {
    readonly signal: AbortSignal;
  }) => Promise<DaemonClaudeSignIn | undefined>;
  readonly signInKey: () => Promise<Buffer>;
  readonly recordLimitMs?: number;
}

function within<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T | undefined> {
  return new Promise((resolve) => {
    const over = (): void => resolve(undefined);
    if (signal.aborted) over();
    else signal.addEventListener('abort', over, { once: true });
    work.then(resolve, over).finally(() => {
      signal.removeEventListener('abort', over);
    });
  });
}

function signInOf(
  seen: DaemonClaudeSignIn | undefined,
  account: CloudAccountAuthorityRead | undefined,
  key: Buffer | undefined,
): string | undefined {
  const { status, organization } = seen ?? {};
  const email = status?.accountEmail?.trim().toLowerCase();
  if (
    !status?.authenticated ||
    status.probeFailed === true ||
    status.accountKind !== 'subscription' ||
    status.userSuppliedCredential === true ||
    !email ||
    !organization ||
    !key ||
    !account ||
    account.kind === 'unavailable'
  )
    return undefined;
  const record = account.kind === 'ok' ? account.record : null;
  if (record && isGuestCloudAccount(record)) return undefined;
  return createHmac('sha256', key)
    .update(
      JSON.stringify([
        'claude',
        email,
        organization,
        record ? cloudAccountRouteIdentity(record) : null,
      ]),
    )
    .digest('hex');
}

export function createDaemonStandInSender(
  deps: DaemonStandInSenderDeps,
): DaemonSavingSender {
  let seen: SeenSignIn | undefined;
  let looking = false;
  const look = async (signal: AbortSignal): Promise<SeenSignIn | undefined> => {
    for (let reads = 0; reads < LOGIN_READS && !signal.aborted; reads += 1) {
      const login = await within(deps.login(signal), signal);
      if (login === undefined) return undefined;
      if (seen?.login === login) return seen;
      const found = await within(deps.probeSignIn({ signal }), signal);
      if (!found || found.status.probeFailed === true) return undefined;
      if ((await within(deps.login(signal), signal)) !== login) continue;
      seen = { ...found, login };
      return seen;
    }
    return undefined;
  };
  const atHand = async (
    signal: AbortSignal,
  ): Promise<SeenSignIn | undefined> => {
    const login = await within(deps.login(signal), signal);
    if (login !== undefined && seen?.login === login) return seen;
    if (login !== undefined && !looking) {
      looking = true;
      void look(AbortSignal.timeout(CHECK_LIMIT_MS)).finally(() => {
        looking = false;
      });
    }
    return undefined;
  };
  const signInNow = async (
    signal: AbortSignal,
    waits: boolean,
  ): Promise<string | undefined> => {
    const [found, account, key] = await Promise.all([
      waits ? look(signal) : atHand(signal),
      within(
        Promise.resolve().then(() => deps.account()),
        signal,
      ),
      within(deps.signInKey(), signal),
    ]);
    return signInOf(found, account, key);
  };
  const readOwner = async (
    workspaceId: string,
    waitsForSignIn: boolean,
  ): Promise<SentOwner | undefined> => {
    if (!deps.enabled()) return undefined;
    const signal = AbortSignal.timeout(
      waitsForSignIn ? CHECK_LIMIT_MS : (deps.recordLimitMs ?? RECORD_LIMIT_MS),
    );
    const [owner, signIn] = await Promise.all([
      within(deps.workOwnership(workspaceId), signal),
      signInNow(signal, waitsForSignIn),
    ]);
    if (!owner || owner.kind === 'unknown') return undefined;
    if (owner.kind === 'organization')
      return { kind: 'organization', organizationId: owner.organizationId };
    return signIn === undefined ? undefined : { kind: 'personal', signIn };
  };
  return {
    active: deps.active,
    workOwnership: deps.workOwnership,
    ownerNow: (workspaceId) => readOwner(workspaceId, deps.active()),
    ownerAtStart: (workspaceId) => readOwner(workspaceId, true),
    async isStillSender(owner) {
      if (owner?.kind !== 'personal' || owner.signIn === undefined)
        return false;
      const signIn = await signInNow(AbortSignal.timeout(CHECK_LIMIT_MS), true);
      return signIn === owner.signIn;
    },
    async signInAtSave(workspaceId) {
      if (!deps.enabled()) return undefined;
      const signal = AbortSignal.timeout(CHECK_LIMIT_MS);
      const login = await within(deps.login(signal), signal);
      if (login === undefined) return undefined;
      const [owner, signIn] = await Promise.all([
        within(deps.workOwnership(workspaceId), signal),
        signInNow(signal, true),
      ]);
      return owner?.kind === 'personal' && seen?.login === login
        ? signIn
        : undefined;
    },
  };
}
