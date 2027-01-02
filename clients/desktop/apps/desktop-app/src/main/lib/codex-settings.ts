import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { CodexSettingsHooks } from '@canopy/execution-engine/node/codex-runtime';
import type {
  CatalogClaudeAgentSettingsCheckCodexParams,
  CatalogClaudeAgentSettingsCheckCodexResult,
} from '@canopy/protocol/canopy-core';
import {
  type AgentSettingsService,
  ANSWER_MS,
  askUntilAnswered,
  keepsNoNotes,
} from './claude-starts';
import type * as DaemonClaudeModsRoute from './daemon-claude-mods-route';

const WAIT_MS = 11 * 60_000;
const LOOK_AGAIN_MS = 2_000;

export interface CodexSettingsService extends Pick<
  AgentSettingsService,
  'isUsed'
> {
  readonly check: (
    params: CatalogClaudeAgentSettingsCheckCodexParams,
  ) => Promise<CatalogClaudeAgentSettingsCheckCodexResult>;
}

export function createCodexSettingsHooks(
  service: CodexSettingsService,
  { answerMs = ANSWER_MS, waitMs = WAIT_MS, lookAgainMs = LOOK_AGAIN_MS } = {},
): CodexSettingsHooks {
  const look = async (
    params: CatalogClaudeAgentSettingsCheckCodexParams,
  ): Promise<
    CatalogClaudeAgentSettingsCheckCodexResult | 'no answer' | 'no notes'
  > => {
    if (!(await service.isUsed())) return 'no notes';
    return askUntilAnswered(() => service.check(params), answerMs).catch(
      (error: unknown) => (keepsNoNotes(error) ? 'no notes' : 'no answer'),
    );
  };
  return {
    checkSettings: async (folder) => {
      const found = await look({ folder });
      if (found === 'no notes') return null;
      return found === 'no answer' ? [] : found.files;
    },
    askForSettings: async ({ chat, messageId, folder, signal }) => {
      const end = Date.now() + waitMs;
      const { projectId, worktreeId, chatId } = chat;
      const context = { projectId, worktreeId, chatId };
      const waitId = randomUUID();
      let wasAsked = false;
      while (Date.now() < end && !signal.aborted) {
        const found = await look({
          folder,
          asking: { context, messageId, waitId, wasAsked },
        });
        if (found === 'no notes') return !wasAsked;
        if (found !== 'no answer') {
          if (found.files === null) return true;
          if (!found.isAsked) return false;
          wasAsked = true;
        } else if (!wasAsked) return false;
        await delay(lookAgainMs, undefined, { signal });
      }
      return false;
    },
  };
}

let hooksInApp: CodexSettingsHooks | undefined;

export const codexSettingsInApp = (): CodexSettingsHooks | undefined =>
  hooksInApp;

export function checkCodexSettingsWith(
  next: CodexSettingsHooks | undefined,
): void {
  hooksInApp = next;
}

const loadRoute = (): Promise<typeof DaemonClaudeModsRoute> =>
  import('./daemon-claude-mods-route');

export function checkCodexSettingsInApp(): void {
  checkCodexSettingsWith(
    createCodexSettingsHooks({
      isUsed: async () => (await loadRoute()).usesDaemonForClaudeMods(),
      check: async (params) =>
        (await loadRoute()).checkCodexSettingsInDaemon(params),
    }),
  );
}
