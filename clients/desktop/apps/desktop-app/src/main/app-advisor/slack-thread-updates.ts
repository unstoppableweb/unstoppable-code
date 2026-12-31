import { createHash } from 'node:crypto';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  CanopyCloudClientError,
  resolveCanopyCloudCredentialContext,
  type CanopyCloudCredentialContext,
} from '../canopy-cloud/client';
import {
  createSlackThreadUpdatesClient,
  type SlackThreadUpdatesClient,
} from '../canopy-cloud/slack-thread-updates-client';
import {
  subscribeCanopyCloudAccountChanges,
  type CanopyCloudAccountEntry,
} from '../lib/canopy-cloud-account-store';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  isSlackConversationsChat,
  slackThreadUpdatesWakeAllowed,
} from '../remote-control/host/hosted-orchestrator-desktop';
import {
  chatTurnEnded,
  type ChatTurnStateCommit,
  type ChatTurnStateScope,
} from '../services/chat-turn-state-handoff';

export const SLACK_THREAD_UPDATES_DEBOUNCE_MS = 5_000;

export const SLACK_THREAD_UPDATES_REPROBE_MS = 10 * 60_000;

export type SlackThreadUpdatesSupport = 'unknown' | 'supported' | 'unsupported';

export class SlackThreadUpdatesSupportMemory {
  private identity: string | null = null;
  private value: SlackThreadUpdatesSupport = 'unknown';
  private lastUnsupportedSendAt: number | undefined;

  public get support(): SlackThreadUpdatesSupport {
    return this.value;
  }

  public observeIdentity(identity: string | null): void {
    if (identity === this.identity) return;
    this.identity = identity;
    this.reset();
  }

  public reset(): void {
    this.value = 'unknown';
    this.lastUnsupportedSendAt = undefined;
  }

  public maySend(now: number): boolean {
    if (this.value !== 'unsupported') return true;
    return (
      this.lastUnsupportedSendAt === undefined ||
      now - this.lastUnsupportedSendAt >= SLACK_THREAD_UPDATES_REPROBE_MS
    );
  }

  public sending(identity: string, now: number): void {
    if (identity === this.identity && this.value === 'unsupported')
      this.lastUnsupportedSendAt = now;
  }

  public answered(
    identity: string,
    support: Exclude<SlackThreadUpdatesSupport, 'unknown'>,
    sentAt: number,
  ): void {
    if (identity !== this.identity) return;
    if (support === 'unsupported' && this.value !== 'unsupported')
      this.lastUnsupportedSendAt = sentAt;
    this.value = support;
  }
}

const supportMemory = new SlackThreadUpdatesSupportMemory();

export function slackThreadUpdatesSupported(): boolean {
  return supportMemory.support === 'supported';
}

export interface SlackThreadUpdatesNotifierHost {
  onTurnStateCommitted(
    listener: (commit: ChatTurnStateCommit) => void,
  ): () => void;
  onAccountChanged(
    listener: (entry: CanopyCloudAccountEntry | null) => void,
  ): () => void;
  wakeAllowed(): boolean;
  isSlackChat(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): Promise<boolean>;
  credentials(): Promise<CanopyCloudCredentialContext | null>;
  readonly client: SlackThreadUpdatesClient;
  readonly memory: SlackThreadUpdatesSupportMemory;
  now(): number;
  setTimer(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimer(timer: ReturnType<typeof setTimeout>): void;
  warn(message: string, details: Record<string, unknown>): void;
}

function digest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function credentialIdentity(context: CanopyCloudCredentialContext): string {
  const accountId = context.account?.id.trim();
  return `${context.baseUrl}\u0000${
    accountId !== undefined && accountId !== ''
      ? `account:${accountId}`
      : `key:${digest(context.apiKey)}`
  }`;
}

function entryIdentity(entry: CanopyCloudAccountEntry | null): string | null {
  if (entry === null) return null;
  const accountId = entry.account?.id.trim();
  return accountId !== undefined && accountId !== ''
    ? `account:${accountId}`
    : `key:${digest(entry.apiKey)}`;
}

export class SlackThreadUpdatesNotifier {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Set<Promise<void>>();
  private unsubscribe: Array<() => void> | null = null;

  public constructor(private readonly host: SlackThreadUpdatesNotifierHost) {}

  public start(): void {
    let knownAccount: string | null | undefined;
    this.unsubscribe ??= [
      this.host.onTurnStateCommitted((commit) => {
        this.observe(commit);
      }),
      this.host.onAccountChanged((entry) => {
        const identity = entryIdentity(entry);
        if (identity !== knownAccount) this.host.memory.reset();
        knownAccount = identity;
      }),
    ];
  }

  public stop(): void {
    for (const unsubscribe of this.unsubscribe ?? []) unsubscribe();
    this.unsubscribe = null;
    for (const timer of this.timers.values()) this.host.clearTimer(timer);
    this.timers.clear();
  }

  public async settled(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.all([...this.inFlight]);
  }

  private observe(commit: ChatTurnStateCommit): void {
    if (!isBotProjectId(commit.scope.projectId)) return;
    if (!chatTurnEnded(commit) || !this.host.wakeAllowed()) return;
    const scope: ChatTurnStateScope = { ...commit.scope };
    const key = JSON.stringify([
      scope.projectId,
      scope.worktreeId,
      scope.chatId,
    ]);
    const previous = this.timers.get(key);
    if (previous !== undefined) this.host.clearTimer(previous);
    this.timers.set(
      key,
      this.host.setTimer(() => {
        this.timers.delete(key);
        const run = this.send(scope).finally(() => {
          this.inFlight.delete(run);
        });
        this.inFlight.add(run);
      }, SLACK_THREAD_UPDATES_DEBOUNCE_MS),
    );
  }

  private async send(scope: ChatTurnStateScope): Promise<void> {
    try {
      if (!this.host.wakeAllowed()) return;
      if (
        !(await this.host.isSlackChat(
          scope.projectId,
          scope.worktreeId,
          scope.chatId,
        ))
      )
        return;
      const credentials = await this.host.credentials();
      const { memory } = this.host;
      if (credentials === null) {
        memory.observeIdentity(null);
        return;
      }
      const identity = credentialIdentity(credentials);
      memory.observeIdentity(identity);
      const sentAt = this.host.now();
      if (!memory.maySend(sentAt)) return;
      memory.sending(identity, sentAt);
      const outcome = await this.host.client.wake(
        { chatId: scope.chatId },
        credentials,
      );
      if (outcome.ok) {
        memory.answered(identity, 'supported', sentAt);
        return;
      }
      if (outcome.failure.kind === 'route_missing')
        memory.answered(identity, 'unsupported', sentAt);
      this.host.warn('Slack thread updates wake failed', {
        kind: outcome.failure.kind,
        ...(outcome.failure.kind === 'refused'
          ? { code: outcome.failure.code }
          : {}),
      });
    } catch (error) {
      this.host.warn('Slack thread updates wake failed', {
        kind: 'unexpected',
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
}

function defaultHost(
  onTurnStateCommitted: SlackThreadUpdatesNotifierHost['onTurnStateCommitted'],
): SlackThreadUpdatesNotifierHost {
  return {
    onTurnStateCommitted,
    onAccountChanged: subscribeCanopyCloudAccountChanges,
    wakeAllowed: slackThreadUpdatesWakeAllowed,
    isSlackChat: isSlackConversationsChat,
    credentials: () =>
      resolveCanopyCloudCredentialContext().catch((error: unknown) => {
        if (
          error instanceof CanopyCloudClientError &&
          (error.code === 'cloud-not-configured' ||
            error.code === 'missing-api-key')
        )
          return null;
        throw error;
      }),
    client: createSlackThreadUpdatesClient(),
    memory: supportMemory,
    now: () => Date.now(),
    setTimer: (callback, ms) => {
      const timer = setTimeout(callback, ms);
      timer.unref?.();
      return timer;
    },
    clearTimer: (timer) => {
      clearTimeout(timer);
    },
    warn: (message, details) => {
      logMainProcessWarn(message, details);
    },
  };
}

let installed: SlackThreadUpdatesNotifier | null = null;

export function installSlackThreadUpdatesNotifier(
  onTurnStateCommitted: SlackThreadUpdatesNotifierHost['onTurnStateCommitted'],
): void {
  if (installed !== null) return;
  installed = new SlackThreadUpdatesNotifier(defaultHost(onTurnStateCommitted));
  installed.start();
}
