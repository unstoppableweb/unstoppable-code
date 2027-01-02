import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type {
  ExecutionState,
  JobResult,
} from '@canopy/execution-engine/types/pipeline';

type Provider = 'claude' | 'codex';

export interface RestartResumeLedger {
  readonly w: readonly (readonly [number, number])[];
  readonly k: readonly (readonly [string, number])[];
  readonly c?: readonly (readonly [string, number, string])[];
}

export interface RestartChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly provider: string;
  readonly detectedAt: number;
  readonly userMessageId: string;
}

export interface RestartResumeIo {
  readonly dataDir: string;
  readonly write: (path: string, text: string) => Promise<void>;
  readonly isClear: (provider: Provider) => boolean;
  readonly botAvailable: (state: ExecutionState) => Promise<boolean>;
}

const ledgerFile = (io: Pick<RestartResumeIo, 'dataDir'>): string =>
  join(io.dataDir, 'bot-restart-resumes.json');

function isLedger(value: unknown): value is RestartResumeLedger {
  if (typeof value !== 'object' || value === null) return false;
  const w: unknown = Reflect.get(value, 'w');
  const k: unknown = Reflect.get(value, 'k');
  const c: unknown = Reflect.get(value, 'c') ?? [];
  return (
    Array.isArray(w) &&
    Array.isArray(k) &&
    w.every(
      (window: unknown) =>
        Array.isArray(window) &&
        window.length === 2 &&
        window.every(Number.isFinite),
    ) &&
    k.every(
      (entry: unknown) =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === 'string' &&
        Number.isFinite(entry[1]),
    ) &&
    Array.isArray(c) &&
    c.every(
      (entry: unknown) =>
        Array.isArray(entry) &&
        entry.length === 3 &&
        typeof entry[0] === 'string' &&
        Number.isFinite(entry[1]) &&
        typeof entry[2] === 'string',
    )
  );
}

const chatKey = (chat: RestartChat): string =>
  JSON.stringify([
    'chat',
    {
      projectId: chat.projectId,
      worktreeId: chat.worktreeId,
      chatId: chat.chatId,
    },
    chat.detectedAt,
    chat.userMessageId,
  ]);

function restartChatOf(key: string, provider: string): RestartChat | null {
  let value: unknown;
  try {
    value = JSON.parse(key);
  } catch {
    return null;
  }
  if (!Array.isArray(value) || value.length !== 4 || value[0] !== 'chat')
    return null;
  const target: unknown = value[1];
  const detectedAt: unknown = value[2];
  const userMessageId: unknown = value[3];
  if (
    typeof target !== 'object' ||
    target === null ||
    typeof detectedAt !== 'number' ||
    typeof userMessageId !== 'string'
  )
    return null;
  const projectId: unknown = Reflect.get(target, 'projectId');
  const worktreeId: unknown = Reflect.get(target, 'worktreeId');
  const chatId: unknown = Reflect.get(target, 'chatId');
  return typeof projectId === 'string' &&
    typeof worktreeId === 'string' &&
    typeof chatId === 'string'
    ? { projectId, worktreeId, chatId, provider, detectedAt, userMessageId }
    : null;
}

export async function readRestartResumeLedger(
  io: Pick<RestartResumeIo, 'dataDir'>,
): Promise<RestartResumeLedger | null> {
  try {
    const value: unknown = JSON.parse(await readFile(ledgerFile(io), 'utf8'));
    return isLedger(value) ? value : null;
  } catch (error) {
    return typeof error === 'object' &&
      error !== null &&
      Reflect.get(error, 'code') === 'ENOENT'
      ? { w: [], k: [] }
      : null;
  }
}

let writes: Promise<unknown> = Promise.resolve();

export function updateRestartResumeLedger(
  io: Pick<RestartResumeIo, 'dataDir' | 'write'>,
  add:
    | { window: [number, number]; chats?: readonly RestartChat[] }
    | { key: [string, number] },
): Promise<void> {
  const next = writes.then(async () => {
    const ledger = await readRestartResumeLedger(io);
    if (!ledger) throw new Error('Restart resume ledger unreadable');
    const w = ('window' in add ? [...ledger.w, add.window] : ledger.w).slice(
      -20,
    );
    const kept = ([, to]: readonly [string, number, ...unknown[]]): boolean =>
      w.some((window) => window[1] === to);
    const k = ('key' in add ? [...ledger.k, add.key] : ledger.k).filter(kept);
    const c = [
      ...(ledger.c ?? []),
      ...('window' in add
        ? (add.chats ?? []).map(
            (chat) => [chatKey(chat), add.window[1], chat.provider] as const,
          )
        : []),
    ].filter(kept);
    await io.write(ledgerFile(io), JSON.stringify({ w, k, c }));
  });
  writes = next.catch(() => undefined);
  return next;
}

export function botRunRestartResumeReasonIds(
  state: ExecutionState,
  trigger: Provider | 'any',
  isClear: (provider: Provider) => boolean,
  windows: RestartResumeLedger['w'],
): { ids: string[]; window: readonly [number, number] } | null {
  const initiator = state.initiator;
  const checkpoint = state.shutdown_checkpoint;
  if (
    state.rerun_source_id !== undefined ||
    !(initiator?.kind === 'automation'
      ? initiator.background
      : (initiator?.kind === 'agent' || initiator?.kind === 'app_advisor') &&
        initiator.chat &&
        isBotProjectId(initiator.chat.projectId)) ||
    state.authentication_pause ||
    state.pending_pauses.length > 0 ||
    (state.status_reasons.length === 0 && !checkpoint) ||
    Object.values(state.jobs).some((job: JobResult) =>
      Object.values(job.steps).some(
        (step) =>
          step.pause_reason?.kind === 'app_shutdown' && !step.agent_recovery,
      ),
    )
  )
    return null;
  const times = checkpoint ? [Date.parse(checkpoint.detected_at)] : [];
  const named = new Set<string>();
  for (const reason of state.status_reasons) {
    if (
      reason.kind !== 'app_shutdown' ||
      reason.auto_resume_suppressed ||
      reason.source.child_execution_id !== undefined
    )
      return null;
    times.push(Date.parse(reason.detected_at));
    if (reason.provider) named.add(reason.provider);
  }
  const providers = (['claude', 'codex'] as const).filter(
    (provider) => named.size === 0 || named.has(provider),
  );
  const window = windows.find(([from, to]) =>
    times.every((time) => time >= from && time <= to),
  );
  return window &&
    (trigger === 'any' || providers.includes(trigger)) &&
    providers.every(isClear)
    ? {
        ids: [
          ...state.status_reasons.map((reason) => reason.id),
          ...(checkpoint ? [checkpoint.id] : []),
        ],
        window,
      }
    : null;
}

export async function claimRestartResume(
  io: RestartResumeIo,
  state: ExecutionState,
  trigger: Provider | 'any',
  isStopped: () => boolean,
): Promise<string[] | null> {
  const ledger = await readRestartResumeLedger(io);
  if (!ledger) throw new Error('Restart resume ledger unreadable');
  const decide = (): ReturnType<typeof botRunRestartResumeReasonIds> =>
    botRunRestartResumeReasonIds(state, trigger, io.isClear, ledger.w);
  if (!decide() || !(await io.botAvailable(state))) return null;
  const claim = decide();
  if (!claim || isStopped()) return null;
  const key = JSON.stringify(['run', state.id, ...[...claim.ids].sort()]);
  if (ledger.k.some(([claimed]) => claimed === key)) return null;
  await updateRestartResumeLedger(io, { key: [key, claim.window[1]] });
  return claim.ids;
}

const RESTART_CHAT_EXPIRY_MS = 7 * 24 * 60 * 60_000;

interface UnclaimedRestartChat {
  readonly chat: RestartChat;
  readonly key: string;
  readonly to: number;
}

function unclaimedOf(ledger: RestartResumeLedger): UnclaimedRestartChat[] {
  const claimed = new Set(ledger.k.map(([key]) => key));
  return (ledger.c ?? []).flatMap(([key, to, provider]) => {
    const chat = restartChatOf(key, provider);
    if (
      !chat ||
      claimed.has(key) ||
      Date.now() - chat.detectedAt >= RESTART_CHAT_EXPIRY_MS
    )
      return [];
    claimed.add(key);
    return [{ chat, key, to }];
  });
}

export async function unclaimedRestartChats(
  io: Pick<RestartResumeIo, 'dataDir'>,
): Promise<RestartChat[]> {
  const ledger = await readRestartResumeLedger(io);
  if (!ledger) throw new Error('Restart resume ledger unreadable');
  return unclaimedOf(ledger).map(({ chat }) => chat);
}

export async function resumeRestartChats(
  io: Omit<RestartResumeIo, 'botAvailable'> & {
    readonly botAvailable: (projectId: string) => Promise<boolean>;
    readonly botOf: (chat: RestartChat) => Promise<string | null>;
  },
  trigger: Provider | 'any',
  isStopped: () => boolean,
  resume: (chat: RestartChat) => Promise<void>,
): Promise<void> {
  const ledger = await readRestartResumeLedger(io);
  if (!ledger) throw new Error('Restart resume ledger unreadable');
  for (const { chat, key, to } of unclaimedOf(ledger)) {
    const { provider } = chat;
    const waits = (): boolean =>
      provider === 'claude' || provider === 'codex'
        ? !io.isClear(provider) || (trigger !== 'any' && trigger !== provider)
        : trigger !== 'any';
    if (waits()) continue;
    const bot = await io.botOf(chat).catch(() => undefined);
    if (
      bot === undefined ||
      (bot !== null && (!(await io.botAvailable(bot)) || waits()))
    )
      continue;
    if (isStopped()) return;
    await updateRestartResumeLedger(io, { key: [key, to] });
    if (bot !== null) await resume(chat);
  }
}
