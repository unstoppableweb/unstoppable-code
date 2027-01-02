import { openCodexCommandSecrets } from './agent-codex-command-secrets';
import type { DaemonTurnStarterReader } from './agent-claude-bot-tools';
import { realpath, rm } from 'node:fs/promises';
import {
  attachAnsweredMessageId,
  getAnsweredMessageId,
} from '@canopy/core-runtime/node/agent/answered-message';
import { basename, dirname, join } from 'node:path';
import {
  DAEMON_PLAN_UNHIDDEN,
  type ChatSecretPresenceScope,
} from '@canopy/core-runtime/node/agent/secrets';
import { appChatSurfaceOf } from '@canopy/core-runtime/node/agent/worker-turn-surface';
import {
  chatSecretHiding,
  ChatSecretStorageBackstop,
  type ChatSecretHiding,
} from '@canopy/desktop-shared/node/agent-secrets/storage-redaction';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type {
  WorkerAgentSecretsAnswer,
  WorkerAgentSecretsRequest,
} from '@canopy/protocol/canopy-core';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type { DaemonSecretGuard } from './agent-secret-guard';
import type { InProcessDaemonAgentHostOptions } from './agent-host-in-process';
import { MaskedTurnText, type TurnEvent } from './agent-turn-text-masking';
import { isOllamaModel } from './preference-model-facts';

type Call = WorkerAgentSecretsRequest['call'];

export interface DaemonSecretApp {
  supportsCodex?(): boolean | undefined;
  supportsCodexAmbient?(): boolean | undefined;
  supportsAcp?(): boolean | undefined;
  supportsCopilot?(): boolean | undefined;
  call(
    scope: ChatSecretPresenceScope,
    call: Call,
    signal: AbortSignal,
    deadlineMs: number,
  ): Promise<WorkerAgentSecretsAnswer>;
  onLost(listener: () => void): () => void;
}

export interface DaemonTurnSecrets {
  readonly guard: DaemonSecretGuard;
  readonly app: DaemonSecretApp;
}

export function startingSecretApp(
  current: () => DaemonSecretApp | undefined,
): DaemonSecretApp {
  return {
    call: (...args) =>
      current()?.call(...args) ??
      Promise.reject(new Error('The daemon is starting.')),
    supportsCodex: () => current()?.supportsCodex?.(),
    supportsCodexAmbient: () => current()?.supportsCodexAmbient?.(),
    supportsAcp: () => current()?.supportsAcp?.(),
    supportsCopilot: () => current()?.supportsCopilot?.(),
    onLost: (listener) =>
      current()?.onLost(listener) ?? ((): void => undefined),
  };
}

const AMBIENT_WAIT_MS = 10_000;

export const turnMayGetSecrets = ({
  projectId,
  worktreeId,
}: Pick<ChatSecretPresenceScope, 'projectId' | 'worktreeId'>): boolean =>
  appChatSurfaceOf({ workspaceId: projectId, worktreeId }) === null;

export const offersAcpSecretTools = (
  secrets: DaemonTurnSecrets | undefined,
  chat: Pick<ChatSecretPresenceScope, 'projectId' | 'worktreeId'>,
  model: string,
  agent: 'acp' | 'copilot' = 'acp',
): boolean =>
  (agent === 'copilot'
    ? secrets?.app.supportsCopilot?.()
    : secrets?.app.supportsAcp?.()) === true &&
  !isBotProjectId(chat.projectId) &&
  turnMayGetSecrets(chat) &&
  !isOllamaModel(model);

export const secretChatKey = ({
  projectId,
  worktreeId,
  chatId,
}: ChatSecretPresenceScope): string =>
  JSON.stringify([projectId, worktreeId, chatId]);

export function guardCodexEvents(
  secrets: DaemonTurnSecrets,
  chat: ChatSecretPresenceScope,
  cwd: string,
): (event: unknown) => readonly unknown[] {
  const backstop = new ChatSecretStorageBackstop(secrets.guard, chat, cwd);
  return (event) =>
    backstop
      .apply({ type: 'codex', event })
      .events.flatMap((data) => (isRecord(data) ? [data.event] : []));
}

export function guardDaemonTurnEvents(
  secrets: DaemonTurnSecrets | undefined,
  chat: ChatSecretPresenceScope,
  cwd: string,
  onEvent: (data: unknown) => void,
): (data: unknown) => void {
  if (!secrets) return onEvent;
  const backstop = new ChatSecretStorageBackstop(secrets.guard, chat, cwd);
  let started = false;
  return (data) => {
    const { events, refused } = backstop.apply(data);
    const sessionId = startedSession(data);
    if (refused && !started && sessionId !== undefined)
      onEvent({
        type: 'stream_event',
        session_id: sessionId,
        parent_tool_use_id: null,
        event: { type: 'ping' },
      });
    started ||= sessionId !== undefined;
    const answered = getAnsweredMessageId(data);
    for (const event of events) {
      if (answered !== undefined && isRecord(event))
        attachAnsweredMessageId(event, answered);
      onEvent(event);
    }
  };
}

export { DAEMON_PLAN_UNHIDDEN };

export const DAEMON_REASON_UNHIDDEN =
  "This turn failed. Saved secrets couldn't be hidden in the reason, so it isn't shown. Try again.";

export interface TurnEventHiding {
  readonly next: (event: TurnEvent) => readonly TurnEvent[];
  readonly rest: () => readonly TurnEvent[];
}

export function hideInTurnEvents(
  secrets: DaemonTurnSecrets | undefined,
  chat: ChatSecretPresenceScope,
  cwd: string,
): TurnEventHiding {
  if (!secrets) return { next: (event) => [event], rest: () => [] };
  const { guard } = secrets;
  const backstop = new ChatSecretStorageBackstop(guard, chat, cwd);
  const text = new MaskedTurnText();
  const valuesToHide = ():
    | ReturnType<typeof guard.valuesToHide>
    | undefined => {
    try {
      return guard.isLoaded() ? guard.valuesToHide(chat, cwd) : undefined;
    } catch {
      return undefined;
    }
  };
  const hidden = (event: TurnEvent): TurnEvent[] => {
    const shown = backstop.apply(event).events.filter(isRecord);
    const isOwnMessage =
      event.type === 'error' && event.error === DAEMON_PLAN_UNHIDDEN;
    return isOwnMessage
      ? shown.map((each) => ({ ...each, error: DAEMON_PLAN_UNHIDDEN }))
      : shown;
  };
  return {
    next: (event) => {
      const values = valuesToHide();
      if (values) text.learn(values);
      else text.withhold(event);
      return (values ? text.next(event) : [event]).flatMap(hidden);
    },
    rest: () => {
      const values = valuesToHide();
      if (!values) return [];
      text.learn(values);
      return text.finish().flatMap(hidden);
    },
  };
}

export type DaemonSecretHiding = ChatSecretHiding;

const NOTHING_SAVED: Pick<DaemonSecretGuard, 'isLoaded' | 'valuesToHide'> = {
  isLoaded: () => true,
  valuesToHide: () => [],
};

export function daemonSecretHiding(
  secrets: DaemonTurnSecrets | undefined,
  chat: ChatSecretPresenceScope,
  cwd?: string,
): DaemonSecretHiding {
  return chatSecretHiding(secrets?.guard ?? NOTHING_SAVED, chat, cwd);
}

export function hiddenTurnReason(
  hide: DaemonSecretHiding,
  reason: string,
): string {
  const hidden = hide(reason)?.value;
  return typeof hidden === 'string' ? hidden : DAEMON_REASON_UNHIDDEN;
}

const EVENTS_THAT_MAY_SPLIT_A_VALUE = /(?:delta|patchUpdated)$/i;

export function codexTurnSecrets(
  secrets: DaemonTurnSecrets,
  starter?: DaemonTurnStarterReader,
): NonNullable<InProcessDaemonAgentHostOptions['codexSecrets']> {
  const { guard } = secrets;
  return ({ scope, cwd }) => {
    const { workspaceId: projectId, worktreeId, chatId } = scope;
    const chat: ChatSecretPresenceScope = { projectId, worktreeId, chatId };
    const backstop = new ChatSecretStorageBackstop(guard, chat, cwd);
    const nothingToHide = (): boolean => {
      try {
        return guard.isLoaded() && guard.valuesToHide(chat, cwd).length === 0;
      } catch {
        return false;
      }
    };
    return {
      hide: daemonSecretHiding(secrets, chat, cwd),
      commands: (turn) =>
        openCodexCommandSecrets(
          secrets,
          chat,
          cwd,
          turn,
          starter && (() => starter(scope, turn.messageId)),
        ),
      events: (payload) => {
        const { type, threadId, turnId, itemId, delta } = payload;
        if (
          typeof type === 'string' &&
          EVENTS_THAT_MAY_SPLIT_A_VALUE.test(type)
        )
          return [
            nothingToHide()
              ? payload
              : {
                  type,
                  threadId,
                  turnId,
                  itemId,
                  ...(typeof delta === 'string' && { delta: '' }),
                },
          ];
        return backstop
          .apply({ type: 'codex', event: payload })
          .events.flatMap((each) =>
            isRecord(each) && isRecord(each.event) ? [each.event] : [],
          );
      },
    };
  };
}

const AGENT_MESSAGE_TYPES: ReadonlySet<unknown> = new Set([
  'assistant',
  'user',
  'stream_event',
]);

function startedSession(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  if (!AGENT_MESSAGE_TYPES.has(Reflect.get(data, 'type'))) return undefined;
  const id: unknown = Reflect.get(data, 'session_id');
  return typeof id === 'string' && SESSION_ID.test(id) ? id : undefined;
}

const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/;

interface AmbientLaunch {
  readonly id: string;
  readonly envFile: string;
  readonly folder: string;
  readonly inFullAccess: () => boolean;
  readonly fullAccess: () => boolean;
}

const ambientLaunches = new Map<string, AmbientLaunch>();
const closedToAgents = new Set<string>();

async function canonicalFile(path: string): Promise<string> {
  const folder = await realpath(dirname(path)).catch(() => dirname(path));
  return join(folder, basename(path));
}

const removeFolder = (folder: string): Promise<void> =>
  rm(folder, { recursive: true, force: true }).catch(() => undefined);

export async function openDaemonAmbientSecretEnv(
  { guard, app }: DaemonTurnSecrets,
  input: {
    readonly scope: ChatSecretPresenceScope;
    readonly getApprovalMode: () => ApprovalMode;
    readonly inheritedEnvFile?: string;
    readonly forAgent?: boolean;
  },
  platform: NodeJS.Platform = process.platform,
): Promise<{
  readonly env: Readonly<Record<string, string>>;
  dispose(): Promise<void>;
} | null> {
  const inFullAccess = (): boolean => input.getApprovalMode() === 'full-access';
  if (platform === 'win32' || !inFullAccess() || !guard.current()) return null;
  if (!turnMayGetSecrets(input.scope)) return null;
  const { projectId, worktreeId, chatId } = input.scope;
  const chat: ChatSecretPresenceScope = { projectId, worktreeId, chatId };
  const tell = (call: Call): Promise<WorkerAgentSecretsAnswer> =>
    app.call(chat, call, new AbortController().signal, AMBIENT_WAIT_MS);
  const opened = await tell({
    op: 'ambient.open',
    ...(input.inheritedEnvFile !== undefined && {
      inheritedEnvFile: input.inheritedEnvFile,
    }),
  }).catch(() => undefined);
  if (opened?.outcome !== 'ambient') return null;
  const valuesFile = await canonicalFile(opened.valuesFile);
  const envFile = await canonicalFile(opened.envFile);
  const folder = dirname(valuesFile);
  const close = async (): Promise<void> => {
    await tell({ op: 'ambient.close', launchId: opened.launchId }).catch(
      () => undefined,
    );
  };
  if (
    !guard.isAmbientFile(valuesFile) ||
    !guard.isAmbientFile(envFile) ||
    dirname(envFile) !== folder
  ) {
    await close();
    return null;
  }
  const key = secretChatKey(chat);
  if (input.forAgent) closedToAgents.add(key);
  else closedToAgents.delete(key);
  const launch: AmbientLaunch = {
    id: opened.launchId,
    envFile: opened.envFile,
    folder,
    inFullAccess,
    fullAccess: () => inFullAccess() && !closedToAgents.has(key),
  };
  ambientLaunches.set(key, launch);
  const offLost = app.onLost(() => void removeFolder(folder));
  let disposed = false;
  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    offLost();
    if (ambientLaunches.get(key) === launch) ambientLaunches.delete(key);
    await close();
    await removeFolder(folder);
  };
  if (!inFullAccess()) {
    await dispose();
    return null;
  }
  if (!launch.fullAccess()) await daemonAmbientModeChanged({ app }, chat);
  return { env: { CLAUDE_ENV_FILE: opened.envFile }, dispose };
}

export function daemonAmbientEnv(
  chat: ChatSecretPresenceScope,
): Readonly<Record<string, string>> {
  const launch = ambientLaunches.get(secretChatKey(chat));
  return launch?.inFullAccess() ? { CLAUDE_ENV_FILE: launch.envFile } : {};
}

export async function closeAmbientToAgents(
  secrets: DaemonTurnSecrets | undefined,
  chat: ChatSecretPresenceScope,
  closed: boolean,
): Promise<void> {
  const key = secretChatKey(chat);
  if (closedToAgents.has(key) === closed) return;
  if (closed) closedToAgents.add(key);
  else closedToAgents.delete(key);
  if (secrets) await daemonAmbientModeChanged(secrets, chat);
}

export async function daemonAmbientModeChanged(
  { app }: Pick<DaemonTurnSecrets, 'app'>,
  chat: ChatSecretPresenceScope,
): Promise<void> {
  const launch = ambientLaunches.get(secretChatKey(chat));
  if (!launch) return;
  const fullAccess = launch.fullAccess();
  const told = await app
    .call(
      chat,
      { op: 'ambient.mode', launchId: launch.id, fullAccess },
      new AbortController().signal,
      AMBIENT_WAIT_MS,
    )
    .catch(() => undefined);
  if (!fullAccess && told?.outcome !== 'done')
    await removeFolder(launch.folder);
}
