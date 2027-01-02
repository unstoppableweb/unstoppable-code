import type { CloudAccountAuthority } from '@canopy/core-runtime/node/cloud-account/authority';
import { isGitHubBrokerError } from '@canopy/core-runtime/node/github/broker/errors';
import type { DaemonGitHubBroker } from '@canopy/core-runtime/node/github/daemon-github-broker';
import type { PrReadIdentity } from '@canopy/core-runtime/node/github/pr-poller-refresh';
import { isBoundDispatchScope } from '@canopy/core-runtime/node/github/pr-poller-sweep-read';
import type {
  PrTrackingDispatchScope,
  PrTrackingReader,
} from '@canopy/core-runtime/node/github/pr-tracking-snapshot';

export interface DaemonPrPollerGitHubReads {
  readonly broker: Pick<
    DaemonGitHubBroker,
    'dispatch' | 'current' | 'subscribeRateLimits'
  >;
  readonly reader: PrTrackingReader;
  resolveScope(): Promise<PrTrackingDispatchScope>;
  derivedScope(accountIdentity?: string): Promise<string | null>;
}

export interface DaemonPrReadIdentity extends PrReadIdentity {
  readonly generation: number;
}

export interface DaemonPrPollerIdentity {
  unavailableIdentity(): DaemonPrReadIdentity;
  readIdentity(): Promise<DaemonPrReadIdentity>;
  verifyIdentity(identity: DaemonPrReadIdentity): Promise<string | undefined>;
  identityCurrent(identity: DaemonPrReadIdentity): boolean;
  credentialUsable(): Promise<boolean>;
  subscribeCredentialLost(listener: () => void): () => void;
  watchRejection<T>(
    scope: PrTrackingDispatchScope | undefined,
    read: () => Promise<T>,
  ): Promise<T>;
}

const SUPERSEDED = -1;

const scopeKey = (scope: PrTrackingDispatchScope | undefined): string =>
  JSON.stringify([scope?.githubCliScope, scope?.credentialScope]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function savedScopeAccountIdentity(
  cloudAccount: Pick<CloudAccountAuthority, 'read'> | undefined,
): Promise<string> {
  const read = await cloudAccount?.read();
  if (!read || read.kind === 'inactive') return '';
  if (read.kind !== 'ok')
    throw new Error('Cloud account state is unavailable.');
  const { record } = read;
  if (!record) return '';
  const { account } = record.entry;
  const id =
    isRecord(account) && typeof account.id === 'string' ? account.id : '';
  return `${id}\0${record.createdAt}\0${record.apiKey}`;
}

export function createDaemonPrPollerIdentity(options: {
  readonly reads: () => DaemonPrPollerGitHubReads;
  readonly cloudAccount: () => Pick<CloudAccountAuthority, 'read'> | undefined;
}): DaemonPrPollerIdentity {
  let generation = 0;
  let observed: string | undefined;
  let rejected: string | undefined;
  const lostListeners = new Set<() => void>();
  const lost = (): void => {
    for (const listener of [...lostListeners]) listener();
  };
  const isCurrentScope = (scope: string): Promise<boolean> =>
    Promise.resolve()
      .then(() => options.reads().resolveScope())
      .then(
        (current) => scopeKey(current) === scope,
        () => true,
      );
  const isUsable = ({ dispatchScope }: PrReadIdentity): boolean =>
    isBoundDispatchScope(dispatchScope) && scopeKey(dispatchScope) !== rejected;

  const unavailableIdentity = (): DaemonPrReadIdentity => ({
    dispatchScope: undefined,
    authenticationScope: undefined,
    credentialScope: undefined,
    generation,
  });

  async function current(): Promise<PrReadIdentity> {
    const reads = options.reads();
    const dispatchScope = await reads.resolveScope();
    const accountIdentity = await savedScopeAccountIdentity(
      options.cloudAccount(),
    );
    const authenticationScope = await reads.derivedScope();
    const credentialScope = await reads.derivedScope(accountIdentity);
    if (authenticationScope === null || credentialScope === null)
      throw new Error('GitHub credential unavailable.');
    return { dispatchScope, authenticationScope, credentialScope };
  }

  function observe(identity: PrReadIdentity): void {
    const next = JSON.stringify([
      identity.dispatchScope?.githubCliScope,
      identity.dispatchScope?.credentialScope,
      identity.authenticationScope,
      identity.credentialScope,
    ]);
    if (observed !== undefined && observed !== next) generation += 1;
    observed = next;
  }

  const identityCurrent = (identity: DaemonPrReadIdentity): boolean =>
    identity.generation === generation;

  return {
    unavailableIdentity,
    identityCurrent,
    readIdentity: async () => {
      const started = generation;
      let identity: PrReadIdentity;
      try {
        identity = await current();
      } catch {
        lost();
        return unavailableIdentity();
      }
      if (!isUsable(identity)) lost();
      const superseded = generation !== started;
      observe(identity);
      return {
        ...identity,
        generation: superseded ? SUPERSEDED : generation,
      };
    },
    verifyIdentity: async (identity) => {
      if (!identity.authenticationScope)
        throw new Error('GitHub credential unavailable.');
      observe(await current());
      if (!identityCurrent(identity))
        throw new Error('GitHub acquisition identity changed.');
      return identity.credentialScope;
    },
    credentialUsable: () => current().then(isUsable, () => false),
    subscribeCredentialLost: (listener) => {
      lostListeners.add(listener);
      return () => {
        lostListeners.delete(listener);
      };
    },
    watchRejection: async (scope, read) => {
      try {
        return await read();
      } catch (error) {
        if (
          isGitHubBrokerError(error) &&
          error.code === 'not_authenticated' &&
          error.status === 401
        ) {
          const refused = scopeKey(scope);
          if (scope === undefined || (await isCurrentScope(refused))) {
            rejected = refused;
            lost();
          }
        }
        throw error;
      }
    },
  };
}
