import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  PlatformProcessInspection,
  StorageOwnershipRow,
} from '@canopy/core-runtime';
import {
  type AgentSettingsNotes,
  type AgreedAgentSettings,
  type ClaudeSettingsGate,
  type StepCommands,
  createAgentSettingsNotes,
  createClaudeSettingsGate,
  withheldForStep,
} from '@canopy/core-runtime/node/agent/agent-settings';
import type { ClaudeModsAgentSettingsHost } from '@canopy/core-runtime/node/catalog/claude-mods-handlers';
import type { PipelineAgentSettingsAnswer } from '@canopy/core-runtime/node/pipeline/host';

import {
  type CheckCodexSettings,
  type CodexSettingsPeople,
  type CodexSettingsQuestion,
  createCodexSettingsQuestion,
} from './codex-settings-question';

const MAX_ENDED_FOLDERS = 200;
const ENDED_WAIT_MS = 25_000;

interface ConfinedWrites {
  readonly folder: string;
  readonly pid: number;
  readonly contained: boolean;
  readonly noteId?: string;
}

function createEndedFolders(
  notes: Pick<AgentSettingsNotes, 'onClosed'>,
  waitMs: number,
): ClaudeModsAgentSettingsHost['ended'] {
  const run = randomUUID();
  const ended: string[] = [];
  const waiting = new Set<() => void>();
  let count = 0;
  notes.onClosed((folder) => {
    if (folder === undefined) return;
    count += 1;
    ended.push(folder);
    if (ended.length > MAX_ENDED_FOLDERS) ended.shift();
    for (const wake of [...waiting]) wake();
  });
  const next = (signal: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', wake);
        waiting.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, waitMs);
      timer.unref();
      signal.addEventListener('abort', wake, { once: true });
      waiting.add(wake);
    });
  return async (after, signal) => {
    const isCaughtUp = after?.run === run && after.count === count;
    if (isCaughtUp && !signal.aborted) await next(signal);
    const now = { run, count };
    if (!after) return { now, folders: [] };
    const missed = count - after.count;
    return {
      now,
      folders:
        after.run !== run || missed < 0 || missed > ended.length
          ? null
          : [...new Set(missed === 0 ? [] : ended.slice(-missed))],
    };
  };
}

const CODEX_CHECK_MS = 10_000;
const MAX_LISTED_FILES = 200;

function createCodexCheck(
  notes: Pick<AgentSettingsNotes, 'check'>,
  limitMs: number,
): CheckCodexSettings {
  return async (folder) => {
    const over = new AbortController();
    try {
      const found = await Promise.race([
        notes.check(folder, 'loaded', 'codex'),
        delay(limitMs, null, { signal: over.signal, ref: false }),
      ]);
      if (found?.agreed) return null;
      return (found?.changes ?? [])
        .slice(0, MAX_LISTED_FILES)
        .map(({ path, kind }) => `${path} (${kind})`);
    } catch {
      return [];
    } finally {
      over.abort();
    }
  };
}

export interface DaemonAgentSettings {
  readonly notes: AgentSettingsNotes;
  readonly gate: ClaudeSettingsGate;
  readonly codex: CodexSettingsQuestion;
  readonly noteWrites: (
    writes: ConfinedWrites,
  ) => Promise<(commands: StepCommands) => Promise<void>>;
  readonly answer: PipelineAgentSettingsAnswer;
  readonly question: ClaudeModsAgentSettingsHost;
}

export function createDaemonAgentSettings({
  dataRoot,
  ownership,
  inspectProcess,
  readBoot,
  endedWaitMs = ENDED_WAIT_MS,
  codexCheckMs = CODEX_CHECK_MS,
  people,
}: {
  readonly dataRoot: string;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly inspectProcess: (request: {
    readonly pid: number;
  }) => Promise<PlatformProcessInspection>;
  readonly readBoot: () => string | null;
  readonly endedWaitMs?: number;
  readonly codexCheckMs?: number;
  readonly people?: () => CodexSettingsPeople | undefined;
}): DaemonAgentSettings {
  const notes = createAgentSettingsNotes({
    platform: hostOperatingSystem(),
    dataRoot,
    inspectProcess,
    readBoot: () => Promise.resolve(readBoot()),
    ...(ownership && { ownership }),
  });
  const gate = createClaudeSettingsGate(notes);
  const codex = createCodexSettingsQuestion(
    createCodexCheck(notes, codexCheckMs),
    people,
  );
  const openFor = async ({
    folder,
    pid,
    contained,
    noteId,
  }: ConfinedWrites): Promise<string> => {
    const found = await inspectProcess({ pid }).catch(() => undefined);
    return notes.open({
      folder,
      contained,
      ...(noteId !== undefined && { id: noteId }),
      process:
        found?.state === 'running'
          ? { pid, startIdentity: found.startIdentity }
          : null,
    });
  };
  return {
    notes,
    gate,
    codex,
    question: {
      checkCodex: async (folder, asking) => {
        const { files, isAsked } = await codex.look(
          folder,
          asking && {
            chat: asking.context,
            messageId: asking.messageId,
            waitId: asking.waitId,
            wasAsked: asking.wasAsked,
          },
        );
        return { files: files && [...files], isAsked };
      },
      waitingMessage: codex.waitingMessage,
      check: async (folder, reach) => {
        const isWatched = await notes.isWatched(folder);
        const found = await notes.check(folder, reach, 'claude');
        return { isWatched, withheld: found.agreed ? null : found };
      },
      ended: createEndedFolders(notes, endedWaitMs),
      note: openFor,
      end: notes.end,
      changes: async (folder) => {
        const found = await notes.check(folder);
        return found.agreed ? null : found;
      },
      agree: async (folder, shown) => {
        const found = await notes.check(folder);
        if (found.agreed) return true;
        const isShown = (change: AgreedAgentSettings): boolean =>
          shown.some(
            ({ path, fingerprint }) =>
              path === change.path && fingerprint === change.fingerprint,
          );
        const agreed = found.changes.filter(isShown);
        await notes.agree(agreed);
        return agreed.length === shown.length;
      },
    },
    noteWrites: async (writes) => {
      const id = await openFor(writes);
      return (commands) => notes.end(id, commands);
    },
    answer: async (request) => {
      switch (request.action) {
        case 'owner.agentSettings.note':
          return { kind: 'agentSettings.note', noteId: await openFor(request) };
        case 'owner.agentSettings.end':
          await notes.end(request.noteId, request.commands);
          return { kind: 'agentSettings.end' };
        case 'owner.agentSettings.check':
          if (request.reader === 'codex') {
            const files = await codex.check(request.folder);
            return {
              kind: 'agentSettings.check',
              withheld: files && {
                files: [...files],
                unsearched: files.length === 0,
                deny: [],
                ask: [],
              },
            };
          }
          return {
            kind: 'agentSettings.check',
            withheld: await withheldForStep(gate, request.folder),
          };
      }
    },
  };
}
