import { isRecord, readString } from '@canopy/core-runtime/observability';
import type { AgentAuditStatus } from '@canopy/desktop-shared/types';
import type {
  CoreChatTurnRunAudit,
  CoreChatTurnRunAuditFrame,
} from '@canopy/protocol/canopy-core';
import type { AgentAuditAccountProxyUsage } from '@canopy/execution-engine/types/observability';
import type { AccountProxyResponse } from '../account-proxy/attribution';
import { addAccountProxyResponse } from './account-proxy-usage';
import type { ChatTranscriptStartOptions } from './service';

type DaemonRunEnd = NonNullable<CoreChatTurnRunAudit['end']>;

export interface EndedDaemonRun extends CoreChatTurnRunAudit {
  readonly scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  };
  readonly end: DaemonRunEnd;
}

export interface DaemonChatTurnImport {
  readonly run: EndedDaemonRun;
  readonly frames: readonly CoreChatTurnRunAuditFrame[];
  readonly start: Pick<
    ChatTranscriptStartOptions,
    | 'originalUserText'
    | 'isStandalone'
    | 'standaloneProjectId'
    | 'repoId'
    | 'repoLabel'
  >;
  readonly usageOnly: boolean;
}

export function endedDaemonRun(
  run: CoreChatTurnRunAudit,
): EndedDaemonRun | undefined {
  const { end } = run;
  const { workspaceId, worktreeId, chatId } = run.scope;
  return end &&
    workspaceId !== undefined &&
    worktreeId !== undefined &&
    chatId !== undefined
    ? { ...run, end, scope: { workspaceId, worktreeId, chatId } }
    : undefined;
}

const chatKeyOf = ({ scope }: EndedDaemonRun): string =>
  `chat:${scope.workspaceId}/${scope.worktreeId}/${scope.chatId}`;

export const daemonTurnEntryId = (run: EndedDaemonRun): string =>
  `${chatKeyOf(run)}:${new Date(run.startedAtMs).toISOString()}:${run.turnRunId}`;

export const daemonRunRouting = ({
  payer,
}: Pick<EndedDaemonRun, 'payer'>): {
  readonly aiCreditsRouted?: true;
  readonly accountProxyRouted?: true;
} => ({
  ...((payer === 'ai_credits' || payer === 'model_gateway') && {
    aiCreditsRouted: true,
  }),
  ...(payer === 'account_proxy' && { accountProxyRouted: true }),
});

const MAX_HELD_CHATS = 200;
const MAX_HELD_RESPONSES = 1_000;

interface HeldResponse {
  readonly atMs: number;
  readonly response: AccountProxyResponse;
}

export class DaemonRunAccountProxyUsage {
  private readonly chats = new Map<string, readonly HeldResponse[]>();

  public hold(response: AccountProxyResponse, atMs: number): void {
    const key = `chat:${response.sessionId}`;
    const held = [...(this.chats.get(key) ?? []), { atMs, response }];
    this.chats.delete(key);
    this.chats.set(key, held.slice(-MAX_HELD_RESPONSES));
    for (const oldest of this.chats.keys()) {
      if (this.chats.size <= MAX_HELD_CHATS) break;
      this.chats.delete(oldest);
    }
  }

  public of(run: EndedDaemonRun): AgentAuditAccountProxyUsage | undefined {
    if (run.payer !== 'account_proxy') return undefined;
    let usage: AgentAuditAccountProxyUsage | undefined;
    for (const { atMs, response } of this.chats.get(chatKeyOf(run)) ?? [])
      if (atMs <= run.end.endedAtMs)
        usage = addAccountProxyResponse(usage, response);
    return usage;
  }

  public forget(run: EndedDaemonRun): void {
    const key = chatKeyOf(run);
    const later = (this.chats.get(key) ?? []).filter(
      ({ atMs }) => atMs > run.end.endedAtMs,
    );
    if (later.length > 0) this.chats.set(key, later);
    else this.chats.delete(key);
  }
}

export const DAEMON_TURN_STATUSES: Readonly<
  Record<DaemonRunEnd['outcome'], AgentAuditStatus>
> = {
  completed: 'success',
  failed: 'failure',
  cancelled: 'cancelled',
  interrupted: 'interrupted',
};

export function daemonChatEvent(
  provider: string,
  { payload, atMs }: CoreChatTurnRunAuditFrame,
): unknown {
  if (!isRecord(payload)) return payload;
  const { item } = payload;
  const compaction =
    payload.subtype === 'compact_boundary' ||
    (isRecord(item) && item.type === 'context_compaction');
  const event =
    compaction &&
    !readString(payload, 'timestamp') &&
    !readString(payload, 'completed_at')
      ? { ...payload, timestamp: new Date(atMs).toISOString() }
      : payload;
  return provider === 'codex' ? { type: 'codex', event } : event;
}

export function daemonTurnFailure(
  frames: readonly CoreChatTurnRunAuditFrame[],
): string | undefined {
  for (let index = frames.length - 1; index >= 0; index -= 1) {
    const payload: unknown = frames[index]?.payload;
    if (!isRecord(payload) || payload.parent_tool_use_id != null) continue;
    const { type, error } = payload;
    if (type === 'turn.failed')
      return isRecord(error) ? readString(error, 'message') : undefined;
    if (type === 'error') {
      if (typeof error === 'string') return error;
      return (
        (isRecord(error) ? readString(error, 'message') : undefined) ??
        'Unknown error'
      );
    }
    if (type === 'result')
      return payload.is_error === true && typeof payload.result === 'string'
        ? payload.result
        : undefined;
    if (type === 'turn.completed') return undefined;
  }
  return undefined;
}
