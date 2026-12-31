import 'server-only';
import { createHash, randomBytes } from 'node:crypto';
import {
  TELEGRAM_LINK_TOKEN_TTL_MS,
  type AccountTelegramLinkStartResult,
} from '@canopy/protocol/settings/account-telegram-link';
import { loggerFor } from '@/lib/logger';
import type {
  ChannelLinkCommit,
  ChannelLinkCommitResult,
  ChannelLinkComputer,
} from '@/lib/messaging-channels/channel-links';
import type {
  ChannelLinkAttemptStore,
  NewChannelLinkAttempt,
} from '@/lib/messaging-channels/core/ports';
import type { TelegramStart } from '@/lib/messaging-channels/adapters/telegram/update';
import type { PolicyToolCatalog } from '@/lib/oauth-server/contract';
import type { OAuthServerIdentity } from '@/lib/oauth-server/issuer';
import { buildSlackConnectionPolicy } from '@/lib/slack/link/connection-policy';
import type { TelegramConfig } from './config';

const log = loggerFor('telegram/link');

export const TELEGRAM_LINK_PENDING_CAP = 5;

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

const REDELIVERY_WINDOW_MS = 60_000;

export function mintTelegramLinkToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashTelegramLinkToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function telegramDeepLink(username: string, token: string): string {
  return `https://t.me/${encodeURIComponent(username)}?start=${token}`;
}

export interface TelegramLinkStartDeps {
  readonly config: () => TelegramConfig | null;
  readonly gateEnabled: () => Promise<boolean>;
  readonly findComputer: (
    userId: number,
    lookup: { readonly remoteId: string },
  ) => Promise<ChannelLinkComputer | null>;
  readonly countPending: (userId: number, now: Date) => Promise<number>;
  readonly attempts: Pick<ChannelLinkAttemptStore, 'create'>;
  readonly mintToken?: () => string;
}

export async function startTelegramLink(
  input: {
    readonly userId: number;
    readonly sessionId: string | null;
    readonly remoteId: string;
    readonly now?: Date;
  },
  deps: TelegramLinkStartDeps,
): Promise<AccountTelegramLinkStartResult | { readonly unavailable: true }> {
  const now = input.now ?? new Date();
  const config = deps.config();
  if (config === null || !(await deps.gateEnabled()))
    return { unavailable: true };
  const computer = await deps.findComputer(input.userId, {
    remoteId: input.remoteId,
  });
  if (computer === null || !computer.paired)
    return { ok: false, reason: 'computer_not_paired' };
  if ((await deps.countPending(input.userId, now)) >= TELEGRAM_LINK_PENDING_CAP)
    return { ok: false, reason: 'too_many_attempts' };
  const token = (deps.mintToken ?? mintTelegramLinkToken)();
  const expiresAt = new Date(now.getTime() + TELEGRAM_LINK_TOKEN_TTL_MS);
  const attempt: NewChannelLinkAttempt = {
    channel: 'telegram',
    flow: 'deep_link',
    stateHash: hashTelegramLinkToken(token),
    nonceHash: null,
    userId: input.userId,
    sessionId: input.sessionId,
    realm: config.botId,
    agentRemoteIdentityId: computer.agentRemoteIdentityId,
    expiresAt,
  };
  await deps.attempts.create(attempt, now);
  return {
    ok: true,
    url: telegramDeepLink(config.username, token),
    expiresAt: expiresAt.toISOString(),
  };
}

export type TelegramLinkOutcome =
  | {
      readonly kind: 'linked';
      readonly computerName: string;
      readonly accountLabel: string;
    }
  | {
      readonly kind: 'already_linked';
      readonly computerName: string;
      readonly accountLabel: string;
    }
  | { readonly kind: 'linked_elsewhere' }
  | { readonly kind: 'hello'; readonly computerName: string | null }
  | { readonly kind: 'expired' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'computer_unpaired' }
  | { readonly kind: 'failed' };

export interface TelegramLinkAccount {
  readonly externalId: string;
  readonly active: boolean;
  readonly label: string;
}

export function maskTelegramAccountEmail(email: string | null): string {
  if (email === null) return '';
  const at = email.lastIndexOf('@');
  if (at < 1) return '';
  return `${Array.from(email)[0] ?? ''}•••${email.slice(at)}`;
}

export interface TelegramLinkCompleteDeps {
  readonly config: () => TelegramConfig | null;
  readonly attempts: Pick<ChannelLinkAttemptStore, 'consume'>;
  readonly loadAccount: (userId: number) => Promise<TelegramLinkAccount | null>;
  readonly gateEnabledFor: (userId: number) => Promise<boolean>;
  readonly findComputer: (
    userId: number,
    lookup: { readonly agentRemoteIdentityId: number },
  ) => Promise<ChannelLinkComputer | null>;
  readonly computerName: (agentRemoteIdentityId: number) => Promise<string>;
  readonly activeLink: (
    botId: string,
    senderId: string,
  ) => Promise<{
    readonly userId: number;
    readonly computerName: string;
    readonly linkedAt: Date;
  } | null>;
  readonly consumedAttempt: (stateHash: string) => Promise<{
    readonly userId: number;
    readonly consumedAt: Date;
  } | null>;
  readonly identity: () => OAuthServerIdentity | null;
  readonly catalog: PolicyToolCatalog;
  readonly ensureClient: () => Promise<void>;
  readonly commit: (
    commit: ChannelLinkCommit,
  ) => Promise<ChannelLinkCommitResult>;
}

function errorName(error: unknown): string {
  return error instanceof Error &&
    /^[A-Za-z][A-Za-z0-9_.]{0,63}$/.test(error.name)
    ? error.name
    : 'Error';
}

export async function completeTelegramLink(
  start: TelegramStart,
  deps: TelegramLinkCompleteDeps,
  now: Date = new Date(),
): Promise<TelegramLinkOutcome> {
  try {
    return await complete(start, deps, now);
  } catch (error) {
    log.error('Telegram link failed', { errorName: errorName(error) });
    return { kind: 'failed' };
  }
}

async function complete(
  start: TelegramStart,
  deps: TelegramLinkCompleteDeps,
  now: Date,
): Promise<TelegramLinkOutcome> {
  const config = deps.config();
  if (config === null) return { kind: 'unavailable' };
  if (start.payload === null) {
    const active = await deps.activeLink(config.botId, start.senderId);
    return { kind: 'hello', computerName: active?.computerName ?? null };
  }
  if (!TOKEN_SHAPE.test(start.payload)) return { kind: 'expired' };
  const stateHash = hashTelegramLinkToken(start.payload);
  const attempt = await deps.attempts.consume('telegram', stateHash, now);
  if (attempt === null) {
    const [consumed, active] = await Promise.all([
      deps.consumedAttempt(stateHash),
      deps.activeLink(config.botId, start.senderId),
    ]);
    if (
      consumed !== null &&
      active !== null &&
      active.userId === consumed.userId &&
      Math.abs(active.linkedAt.getTime() - consumed.consumedAt.getTime()) <=
        REDELIVERY_WINDOW_MS
    ) {
      const account = await deps.loadAccount(active.userId);
      return {
        kind: 'already_linked',
        computerName: active.computerName,
        accountLabel: account?.label ?? '',
      };
    }
    log.warn('Telegram link refused', { reason: 'token_unknown' });
    return { kind: 'expired' };
  }
  if (
    attempt.flow !== 'deep_link' ||
    attempt.realm !== config.botId ||
    attempt.agentRemoteIdentityId === null
  ) {
    log.warn('Telegram link refused', { reason: 'attempt_mismatch' });
    return { kind: 'expired' };
  }
  const account = await deps.loadAccount(attempt.userId);
  if (account === null || !account.active) {
    log.warn('Telegram link refused', { reason: 'account_inactive' });
    return { kind: 'unavailable' };
  }
  if (!(await deps.gateEnabledFor(attempt.userId))) {
    log.warn('Telegram link refused', { reason: 'gate_off' });
    return { kind: 'unavailable' };
  }
  const computer = await deps.findComputer(attempt.userId, {
    agentRemoteIdentityId: attempt.agentRemoteIdentityId,
  });
  if (computer === null || !computer.paired) {
    log.warn('Telegram link refused', { reason: 'computer_unpaired' });
    return { kind: 'computer_unpaired' };
  }
  const identity = deps.identity();
  if (identity === null) {
    log.warn('Telegram link refused', { reason: 'identity_missing' });
    return { kind: 'unavailable' };
  }
  const policy = buildSlackConnectionPolicy(computer.remoteId, deps.catalog);
  if (policy === null) {
    log.warn('Telegram link refused', { reason: 'policy_over_bound' });
    return { kind: 'failed' };
  }
  await deps.ensureClient();
  const committed = await deps.commit({
    channel: 'telegram',
    realm: config.botId,
    realmName: config.username,
    externalUserId: start.senderId,
    userId: attempt.userId,
    userExternalId: account.externalId,
    computer: {
      agentRemoteIdentityId: computer.agentRemoteIdentityId,
      remoteId: computer.remoteId,
    },
    connection: {
      brand: identity.brand,
      resourceUrl: identity.resources.tasks,
      issuerUrl: identity.issuer.issuerUrl,
      redirectUri: `https://t.me/${config.username}`,
      policy,
      catalog: deps.catalog,
    },
    now,
  });
  if (!committed.ok) {
    log.warn('Telegram link refused', { reason: committed.reason });
    return committed.reason === 'linked_elsewhere'
      ? { kind: 'linked_elsewhere' }
      : { kind: 'unavailable' };
  }
  log.info('Telegram account linked', {
    superseded: String(committed.superseded),
  });
  return {
    kind: 'linked',
    computerName: await deps.computerName(computer.agentRemoteIdentityId),
    accountLabel: account.label,
  };
}
