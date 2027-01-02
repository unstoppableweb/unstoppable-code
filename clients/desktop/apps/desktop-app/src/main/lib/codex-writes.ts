import { randomUUID } from 'node:crypto';
import type { NoteCodexConfinedWrites } from '@canopy/execution-engine/node/codex-runtime';
import type {
  CatalogClaudeAgentSettingsEndParams,
  CatalogClaudeAgentSettingsNoteParams,
} from '@canopy/protocol/canopy-core';
import {
  type AgentSettingsService,
  ANSWER_MS,
  askUntilAnswered,
  keepsNoNotes,
} from './claude-starts';
import type * as DaemonClaudeModsRoute from './daemon-claude-mods-route';
import { logMainProcessWarn } from './main-process-logging';

export interface CodexWritesService extends Pick<
  AgentSettingsService,
  'isUsed'
> {
  readonly note: (
    writes: CatalogClaudeAgentSettingsNoteParams,
  ) => Promise<void>;
  readonly end: (end: CatalogClaudeAgentSettingsEndParams) => Promise<void>;
}

const NOTHING_TO_END = (): Promise<void> => Promise.resolve();

export function createCodexWritesNoter(
  service: CodexWritesService,
  answerMs = ANSWER_MS,
): NoteCodexConfinedWrites {
  return async (writes) => {
    if (!(await service.isUsed())) return NOTHING_TO_END;
    const noteId = randomUUID();
    const end = (
      commands: CatalogClaudeAgentSettingsEndParams['commands'],
    ): Promise<void> => {
      askUntilAnswered(() => service.end({ noteId, commands }), answerMs).catch(
        (error: unknown) =>
          logMainProcessWarn('A Codex note was not ended', error),
      );
      return Promise.resolve();
    };
    const asked: Promise<void>[] = [];
    try {
      await askUntilAnswered(() => {
        const answer = service.note({ noteId, ...writes });
        asked.push(answer);
        return answer;
      }, answerMs);
    } catch (error) {
      if (keepsNoNotes(error)) return NOTHING_TO_END;
      const neverRan = (): Promise<void> => end('nothing ran');
      void Promise.allSettled(asked).then(neverRan);
      throw error;
    }
    return end;
  };
}

let writesInApp: NoteCodexConfinedWrites | undefined;

export const codexWritesInApp = (): NoteCodexConfinedWrites | undefined =>
  writesInApp;

export function noteCodexWritesWith(
  next: NoteCodexConfinedWrites | undefined,
): void {
  writesInApp = next;
}

const loadRoute = (): Promise<typeof DaemonClaudeModsRoute> =>
  import('./daemon-claude-mods-route');

export function noteCodexWritesInApp(): void {
  noteCodexWritesWith(
    createCodexWritesNoter({
      isUsed: async () => (await loadRoute()).usesDaemonForClaudeMods(),
      note: async (writes) =>
        (await loadRoute()).noteAgentSettingsInDaemon(writes),
      end: async (end) => (await loadRoute()).endAgentSettingsNoteInDaemon(end),
    }),
  );
}
