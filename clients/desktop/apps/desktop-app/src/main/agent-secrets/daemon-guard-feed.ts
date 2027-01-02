import type { AgentSecretGuardSnapshot } from '@canopy/protocol/canopy-core';
import { randomUUID } from 'node:crypto';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type { AgentSecretCall } from '../canopy-runtime/daemon-agent-secret-route';
import {
  getChatSecretStore,
  type ChatSecretGuardState,
  type ChatSecretScope,
} from './chat-secret-store';

const RETRY_MS = [1_000, 5_000, 15_000, 60_000];
const MAX_STATE_BYTES = 6 * 1024 * 1024;
const UNREADABLE = { values: [], blocked: [], files: [] };

export interface ChatSecretGuardFeedDeps {
  readonly send: (call: AgentSecretCall) => Promise<unknown>;
  readonly onDaemonReady: (listener: () => void) => () => void;
}

export function createChatSecretGuardFeed(deps: ChatSecretGuardFeedDeps): {
  tell: (state: ChatSecretGuardState) => Promise<boolean>;
  holdCodex: (
    scope: ChatSecretScope,
    launchId: string,
    signal: AbortSignal,
  ) => Promise<boolean>;
  refresh: () => Promise<void>;
  stop: () => void;
} {
  const epoch = randomUUID();
  let retry: NodeJS.Timeout | undefined;
  let failures = 0;
  let stopped = false;

  const tell = async (
    state: ChatSecretGuardState,
    codex?: AgentSecretGuardSnapshot['codex'],
  ): Promise<boolean> => {
    const { revision, ...values } = state;
    const readable =
      values.readable &&
      Buffer.byteLength(JSON.stringify(values)) <= MAX_STATE_BYTES;
    await deps.send({
      operation: 'core.agent.secretGuard.sync',
      params: {
        epoch,
        revision,
        ...(readable ? values : UNREADABLE),
        ...(readable && codex && { codex }),
        readable,
      },
    });
    return readable;
  };

  const refresh = async (): Promise<void> => {
    clearTimeout(retry);
    if (stopped) return;
    try {
      await tell(await getChatSecretStore().guardState());
      failures = 0;
    } catch {
      if (failures === 0)
        logMainProcessWarn(
          "[agent-secrets] The background service wasn't told which values to hide",
        );
      const delay = RETRY_MS[Math.min(failures, RETRY_MS.length - 1)];
      failures += 1;
      if (stopped) return;
      retry = setTimeout(() => void refresh(), delay);
      retry.unref();
    }
  };

  const stopReady = deps.onDaemonReady(() => void refresh());
  const stopChanges = getChatSecretStore().subscribe((_scope, change) => {
    if (change !== 'usage') void refresh();
  });
  return {
    tell,
    holdCodex: async (scope, launchId, signal) => {
      const { holdCodexCommandSecrets } = await import('./ambient-env');
      return holdCodexCommandSecrets(scope, signal, async (env, revision) => {
        const state = await getChatSecretStore().guardState();
        if (
          stopped ||
          signal.aborted ||
          !state.readable ||
          getChatSecretStore().valuesRevision(scope) !== revision
        )
          return false;
        const indices = state.values.flatMap(({ name, value }, index) =>
          env[name] === value ? [index] : [],
        );
        if (indices.length !== Object.keys(env).length) return false;
        return tell(state, { scope, launchId, indices });
      });
    },
    refresh,
    stop: () => {
      stopped = true;
      clearTimeout(retry);
      stopReady();
      stopChanges();
    },
  };
}

let guardFeed:
  | Promise<ReturnType<typeof createChatSecretGuardFeed>>
  | undefined;

export function startChatSecretGuardFeed(): void {
  if (guardFeed) return;
  const feed = Promise.all([
    import('../canopy-runtime/daemon-agent-secret-route'),
    import('../canopy-runtime/electron-daemon-access'),
  ]).then(([{ sendAgentSecretCall }, { onElectronDaemonLeaseActive }]) =>
    createChatSecretGuardFeed({
      send: sendAgentSecretCall,
      onDaemonReady: onElectronDaemonLeaseActive,
    }),
  );
  guardFeed = feed;
  getChatSecretStore().setGuardGate(async (state) => (await feed).tell(state));
  feed.then(
    (ready) => ready.refresh(),
    () =>
      logMainProcessWarn(
        "[agent-secrets] Couldn't start telling the background service which values to hide",
      ),
  );
}

export async function daemonHidesSavedSecrets({
  projectId,
  worktreeId,
}: {
  readonly projectId: string;
  readonly worktreeId: string;
}): Promise<boolean> {
  if (!guardFeed) return false;
  const [feed, { daemonKeepsSecretsFromSchedules }] = await Promise.all([
    guardFeed,
    import('../canopy-runtime/daemon-agent-secret-route'),
  ]);
  if (!(await daemonKeepsSecretsFromSchedules())) return false;
  const state = await getChatSecretStore().guardState();
  return (
    !state.blocked.some(
      (each) => each.projectId === projectId && each.worktreeId === worktreeId,
    ) && (await feed.tell(state))
  );
}

export async function holdDaemonCodexSecrets(
  scope: ChatSecretScope,
  launchId: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (!guardFeed) return false;
  return (await guardFeed).holdCodex(scope, launchId, signal);
}
