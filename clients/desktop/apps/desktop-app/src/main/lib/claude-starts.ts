import { setTimeout as delay } from 'node:timers/promises';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  type AgentSettingsNotes,
  type ClaudeFolderSettings,
  type ClaudeSettingsGate,
  createClaudeSettingsGate,
  readAgentSettingsRules,
} from '@canopy/core-runtime/node/agent/agent-settings';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  checkClaudeStartsWith,
  type ClaudeStarts,
} from '@canopy/execution-engine/node/claude/claude-query';
import type {
  CatalogClaudeAgentSettingsCheckParams,
  CatalogClaudeAgentSettingsCheckResult,
  CatalogClaudeAgentSettingsEndedParams,
  CatalogClaudeAgentSettingsEndedResult,
} from '@canopy/protocol/canopy-core';
import type * as DaemonClaudeModsRoute from './daemon-claude-mods-route';
import { logMainProcessWarn } from './main-process-logging';

export const ANSWER_MS = 10_000;
const RETRY_MS = 5_000;
const ASK_AGAIN_MS = 500;

export interface AgentSettingsService {
  readonly isUsed: () => boolean | Promise<boolean>;
  readonly check: (
    folder: string,
    reach: CatalogClaudeAgentSettingsCheckParams['reach'],
  ) => Promise<CatalogClaudeAgentSettingsCheckResult>;
  readonly nextEnded: (
    after: CatalogClaudeAgentSettingsEndedParams['after'],
    signal: AbortSignal,
  ) => Promise<CatalogClaudeAgentSettingsEndedResult>;
}

type RemoteNotes = Pick<
  AgentSettingsNotes,
  'check' | 'isWatched' | 'rules' | 'onClosed'
>;
type EndedListener = Parameters<AgentSettingsNotes['onClosed']>[0];

const NOT_ASKED: ClaudeFolderSettings = {
  withheld: () => undefined,
  isWatched: () => Promise.resolve(false),
  check: () => Promise.resolve(true),
  apply: (options) => options,
  close: () => undefined,
};

const refusalOf = (error: unknown): Record<string, unknown> => {
  const payload = isRecord(error) ? error.payload : undefined;
  return isRecord(payload) ? payload : {};
};

export const keepsNoNotes = (error: unknown): boolean =>
  refusalOf(error).kind === 'capability_unavailable';

const isServiceOff = (error: unknown): boolean =>
  error instanceof CanopyOperationError && error.payload.retry.kind === 'never';

async function answerInTime<T>(answer: Promise<T>, ms: number): Promise<T> {
  const over = new AbortController();
  try {
    return await Promise.race([
      answer,
      delay(ms, undefined, { signal: over.signal, ref: false }).then(() => {
        throw new Error('The background service did not answer in time.');
      }),
    ]);
  } finally {
    over.abort();
  }
}

export async function askUntilAnswered<T>(
  ask: () => Promise<T>,
  answerMs: number,
): Promise<T> {
  const end = Date.now() + answerMs;
  for (;;) {
    try {
      return await answerInTime(ask(), end - Date.now());
    } catch (error) {
      if (
        keepsNoNotes(error) ||
        isServiceOff(error) ||
        Date.now() + ASK_AGAIN_MS >= end
      )
        throw error;
      await delay(ASK_AGAIN_MS);
    }
  }
}

function createRemoteNotes(
  service: AgentSettingsService,
  answerMs: number,
  retryMs: number,
): RemoteNotes {
  const listeners = new Set<EndedListener>();
  let listening: AbortController | undefined;

  const ask = (
    folder: string,
    reach: 'loaded' | 'below',
  ): Promise<CatalogClaudeAgentSettingsCheckResult> =>
    askUntilAnswered(() => service.check(folder, reach), answerMs).catch(
      (error: unknown) => {
        if (keepsNoNotes(error)) return { isWatched: false, withheld: null };
        throw error;
      },
    );
  const listen = async (signal: AbortSignal): Promise<void> => {
    let after: CatalogClaudeAgentSettingsEndedParams['after'] = null;
    while (!signal.aborted) {
      try {
        const isFirst: boolean = after === null;
        const { now, folders } = await service.nextEnded(after, signal);
        after = now;
        if (signal.aborted) return;
        const ended = isFirst || !folders ? [undefined] : folders;
        for (const folder of ended)
          for (const listener of [...listeners]) listener(folder);
      } catch (error) {
        if (keepsNoNotes(error)) return;
        await delay(retryMs, undefined, { signal, ref: false }).catch(
          () => undefined,
        );
      }
    }
  };
  return {
    check: async (folder, reach = 'below') => {
      const { withheld } = await ask(folder, reach);
      return withheld
        ? {
            agreed: false,
            changes: withheld.files,
            unsearched: withheld.unsearched,
            rules: withheld.rules,
          }
        : { agreed: true };
    },
    isWatched: async (folder) => (await ask(folder, 'loaded')).isWatched,
    rules: readAgentSettingsRules,
    onClosed: (listener) => {
      listeners.add(listener);
      if (!listening) {
        listening = new AbortController();
        void listen(listening.signal);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        listening?.abort();
        listening = undefined;
      };
    },
  };
}

export function createAppClaudeSettingsGate(
  service: AgentSettingsService,
  { answerMs = ANSWER_MS, retryMs = RETRY_MS } = {},
): ClaudeSettingsGate {
  const gate = createClaudeSettingsGate(
    createRemoteNotes(service, answerMs, retryMs),
  );
  return {
    open: async (folder) =>
      (await service.isUsed()) ? gate.open(folder) : NOT_ASKED,
  };
}

const loadRoute = (): Promise<typeof DaemonClaudeModsRoute> =>
  import('./daemon-claude-mods-route');

const tellChat: ClaudeStarts['tellChat'] = (chat, notice) => {
  void import('../canopy-runtime/daemon-chat-settings-notice')
    .then(({ recordSettingsNoticeOnDaemon }) =>
      recordSettingsNoticeOnDaemon(chat, notice),
    )
    .catch((error: unknown) => {
      logMainProcessWarn('A notice about agent settings was not saved', error);
    });
};

export function checkClaudeStartsInApp(): void {
  checkClaudeStartsWith({
    gate: createAppClaudeSettingsGate({
      isUsed: async () => (await loadRoute()).usesDaemonForClaudeMods(),
      check: async (folder, reach) =>
        (await loadRoute()).checkAgentSettingsInDaemon(folder, reach),
      nextEnded: async (after, signal) =>
        (await loadRoute()).nextEndedAgentSettingsInDaemon(after, signal),
    }),
    onWithheld: (_folder, { changes, unsearched }) =>
      logMainProcessWarn('Claude started without project agent settings', {
        files: changes.length,
        unsearched,
      }),
    tellChat,
  });
}
