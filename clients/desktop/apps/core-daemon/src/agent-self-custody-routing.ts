import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProviderUsageAuthority } from '@canopy/core-runtime/node/agent/providers';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type {
  CoreProviderAuthStatus,
  WorkerAgentTurnLaunch,
} from '@canopy/protocol/canopy-core';
import {
  CLIENT_FEATURE_FLAGS,
  type CoreFeatureFlagKey,
} from '@canopy/protocol/feature-flags';
import type { PreferencesData } from '@canopy/protocol/preferences';

export type ClaudeTurnRoutingFacts = NonNullable<
  WorkerAgentTurnLaunch['routing']
>;

type KnownAccounts = Pick<PreferencesData, 'nativeProviderAccounts'>;

export interface DaemonClaudeTurnRoutingDeps {
  readonly dataRoot: string;
  readonly usage: Pick<ProviderUsageAuthority, 'limitOf'>;
  readonly flagEnabled: (key: CoreFeatureFlagKey) => boolean;
}

export class ClaudeTurnRoutingUnreadError extends Error {}

export class ClaudeUsageLimitUnreadError extends ClaudeTurnRoutingUnreadError {
  constructor() {
    super('The saved usage limit could not be read.');
  }
}

export interface DaemonClaudeTurnRouting {
  knows(login: string): boolean;
  observe(login: string, status: CoreProviderAuthStatus): void;
  read(preferences: KnownAccounts): Promise<ClaudeTurnRoutingFacts>;
}

export function claudeAccountKey(
  status: Pick<CoreProviderAuthStatus, 'accountEmail' | 'accountLabel'>,
): string | null {
  return (
    status.accountEmail?.trim().toLowerCase() ||
    status.accountLabel?.trim() ||
    null
  );
}

interface Limit {
  readonly reachedAt: number;
  readonly resetsAt?: number;
  readonly account?: string;
  readonly nextCheckAt?: number;
}

const limitEnd = ({ resetsAt, nextCheckAt }: Limit): number =>
  resetsAt ?? nextCheckAt ?? Infinity;

const time = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

async function readSavedLimit(dataRoot: string): Promise<Limit | undefined> {
  let saved: unknown;
  try {
    saved = JSON.parse(
      await readFile(join(dataRoot, 'provider-usage-lock.json'), 'utf8'),
    );
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return undefined;
    throw new ClaudeUsageLimitUnreadError();
  }
  if (!isRecord(saved) || saved.version !== 2 || !isRecord(saved.providers))
    throw new ClaudeUsageLimitUnreadError();
  const { claude } = saved.providers;
  if (claude === undefined) return undefined;
  if (
    !isRecord(claude) ||
    !time(claude.reachedAt) ||
    !time(claude.nextCheckAt) ||
    (claude.resetsAt !== undefined && !time(claude.resetsAt)) ||
    (claude.account !== undefined && typeof claude.account !== 'string')
  )
    throw new ClaudeUsageLimitUnreadError();
  return {
    reachedAt: claude.reachedAt,
    nextCheckAt: claude.nextCheckAt,
    ...(claude.resetsAt !== undefined && { resetsAt: claude.resetsAt }),
    ...(claude.account && { account: claude.account }),
  };
}

export function createDaemonClaudeTurnRouting(
  deps: DaemonClaudeTurnRoutingDeps,
  now: () => number,
): DaemonClaudeTurnRouting {
  let seen:
    | {
        readonly login: string;
        readonly account: string;
        readonly since: number;
        readonly changed: boolean;
      }
    | undefined;

  return {
    knows: (login) => seen?.login === login,

    observe(login, status) {
      const account = claudeAccountKey(status);
      if (account === null)
        throw new ClaudeTurnRoutingUnreadError(
          'The Claude account on this host has no name to know it by.',
        );
      seen =
        seen?.account === account
          ? { ...seen, login }
          : { login, account, since: now(), changed: seen !== undefined };
    },

    async read(preferences) {
      if (!seen)
        throw new ClaudeTurnRoutingUnreadError(
          'The Claude account on this host was not checked.',
        );
      const { account, since, changed } = seen;
      const recorded = preferences.nativeProviderAccounts?.claude;
      const same = recorded?.accountKey === account;
      const changedAt = Math.max(
        (same && recorded.changedAt) || 0,
        changed || (recorded && !same) ? since : 0,
      );
      const restoredAt = (same && recorded.subscriptionRestoredAt) || 0;
      const { restored, limit } = deps.usage.limitOf('claude');
      const limits = [
        limit,
        restored ? undefined : await readSavedLimit(deps.dataRoot),
      ];
      const reached = limits.some(
        (each) =>
          each !== undefined &&
          now() < limitEnd(each) &&
          (each.account === undefined || each.account === account) &&
          each.reachedAt > Math.max(changedAt, restoredAt),
      );
      return {
        route: 'native_subscription',
        quota: reached ? 'reached' : 'clear',
        userCredential: false,
        nativeAccountChangedAtMs: changedAt > 0 ? Math.trunc(changedAt) : null,
        modAdmission: deps.flagEnabled(
          CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key,
        ),
        modSurface: deps.flagEnabled(
          CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface.key,
        ),
      };
    },
  };
}
