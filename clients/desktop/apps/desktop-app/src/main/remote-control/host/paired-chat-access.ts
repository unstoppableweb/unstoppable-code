import { isRecord } from '../../lib/type-guards';
import { isWorkflowChatScope } from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type { DeviceKind } from '@canopy/protocol/device-relay';
import { remoteBridgeOfCaller } from '../../canopy-runtime/desktop-ipc-caller';
import { desktopChatReader } from '../../canopy-runtime/desktop-runtime-identity';
import { isChatStateConstructionAdmitted } from '../../services/chat-state-construction-gate';
import {
  isRemoteBridgeSender,
  remoteBridgeCommitGuard,
  remoteBridgeControllerKind,
  remoteBridgeIsFullControl,
  remoteBridgeIsOneWindow,
  resolveRemoteBridgeSender,
} from './bridge-window';
import { findChatOfArchive, findChatOfTask } from './live-chat-query';

export type RemoteChatRead =
  | 'state'
  | 'page'
  | 'visual'
  | 'tool-output'
  | 'image'
  | 'delegate-child'
  | 'delegate-tree'
  | 'queue'
  | 'updates';

const REMOTE_CHAT_READS: Readonly<
  Record<Exclude<DeviceKind, 'desktop'>, ReadonlySet<RemoteChatRead>>
> = {
  mobile: new Set([
    'state',
    'page',
    'visual',
    'tool-output',
    'image',
    'delegate-tree',
    'queue',
    'updates',
  ]),
  browser: new Set(['state', 'page', 'visual', 'delegate-child', 'updates']),
  hosted: new Set(['page', 'updates']),
};

export type PairedChatGrant = 'core.chat.read' | 'core.chat.write';

export interface PairedChatRequest {
  readonly sender: { readonly id: number };
  readonly read?: RemoteChatRead;
  readonly resolveCaller: () => CanopyCallerDescriptor;
}

export interface PairedTaskTarget {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface PairedChatTarget extends PairedTaskTarget {
  readonly chatId: string;
}

export function pairedTaskOpen({
  worktreeId,
}: Pick<PairedTaskTarget, 'worktreeId'>): boolean {
  return !isWorkflowChatScope(worktreeId);
}

export function pairedTaskRowOpen(row: unknown): boolean {
  if (!isRecord(row) || row.worktreeId === undefined) return true;
  return (
    typeof row.worktreeId === 'string' &&
    pairedTaskOpen({
      worktreeId: row.worktreeId,
    })
  );
}

export function pairedTaskPushOpen(payload: unknown): boolean {
  return (
    pairedTaskRowOpen(payload) &&
    (!isRecord(payload) ||
      [
        payload.scope,
        payload.worker,
        payload.patch,
        payload.target,
        payload.destination,
      ].every(pairedTaskRowOpen))
  );
}

export function pairedPushPayload(
  payload: unknown,
): { readonly payload: unknown } | null {
  if (Array.isArray(payload))
    return { payload: payload.filter(pairedTaskPushOpen) };
  if (!pairedTaskPushOpen(payload)) return null;
  if (!isRecord(payload) || !Array.isArray(payload.scopes)) return { payload };
  const scopes = payload.scopes.filter(pairedTaskRowOpen);
  if (scopes.length === payload.scopes.length) return { payload };
  return scopes.length ? { payload: { ...payload, scopes } } : null;
}

export function pairedAuditEvent(event: unknown): unknown {
  if (!isRecord(event)) return null;
  if (event.type === 'entries') {
    if (!Array.isArray(event.entries)) return null;
    const entries = event.entries.filter(pairedTaskRowOpen);
    return entries.length ? { ...event, entries } : null;
  }
  if (event.type === 'snapshot') {
    const { snapshot } = event;
    if (!isRecord(snapshot) || !Array.isArray(snapshot.recentEntries))
      return null;
    return {
      ...event,
      snapshot: {
        ...snapshot,
        recentEntries: snapshot.recentEntries.filter(pairedTaskRowOpen),
      },
    };
  }
  return event;
}

export class PairedChatRefusedError extends Error {
  constructor(message = "This chat isn't available to the paired computer.") {
    super(message);
    this.name = 'PairedChatRefusedError';
  }
}

export const PAIRED_CHAT_READER = desktopChatReader('paired-chat-reads');

export function pairedChatRequest(
  sender: { readonly id: number },
  resolveCaller: () => CanopyCallerDescriptor,
  read?: RemoteChatRead,
): PairedChatRequest | null {
  if (isChatStateConstructionAdmitted()) return null;
  return pairedRequestForSender(sender, resolveCaller, read);
}

export function pairedRequestForSender(
  sender: { readonly id: number },
  resolveCaller: () => CanopyCallerDescriptor,
  read?: RemoteChatRead,
): PairedChatRequest | null {
  return isRemoteBridgeSender(sender) ||
    remoteBridgeOfCaller(resolveCaller()) !== null
    ? { sender, resolveCaller, ...(read === undefined ? {} : { read }) }
    : null;
}

export function pairedComputerHoldsGrant(
  { sender, resolveCaller, read }: PairedChatRequest,
  grant: PairedChatGrant,
): boolean {
  try {
    const kind = remoteBridgeControllerKind(sender);
    if (kind === null) return false;
    if (
      kind !== 'desktop' &&
      (grant !== 'core.chat.read' ||
        read === undefined ||
        !REMOTE_CHAT_READS[kind].has(read))
    )
      return false;
    return liveBridgeCallerHolds({ sender, resolveCaller }, grant);
  } catch {
    return false;
  }
}

function liveBridgeCallerHolds(
  { sender, resolveCaller }: PairedChatRequest,
  grant: PairedChatGrant,
): boolean {
  if (remoteBridgeCommitGuard(sender)?.() !== true) return false;
  const caller = resolveCaller();
  const bridge = remoteBridgeOfCaller(caller);
  return (
    bridge !== null &&
    bridge.bridgeId === sender.id &&
    bridge.controllerDeviceId === resolveRemoteBridgeSender(sender) &&
    caller.grants.includes(grant)
  );
}

const CLOSING_KINDS: ReadonlySet<DeviceKind> = new Set([
  'desktop',
  'mobile',
  'browser',
]);

export function pairedDeviceMayChangeChats(
  request: PairedChatRequest,
): boolean {
  return pairedComputerMayClose(request);
}

export function pairedDeviceMayMarkChats(
  request: PairedChatRequest,
  oneWindow: boolean,
): boolean {
  if (!oneWindow) return pairedDeviceMayChangeChats(request);
  try {
    return (
      remoteBridgeIsOneWindow(request.sender) &&
      liveBridgeCallerHolds(request, 'core.chat.write')
    );
  } catch {
    return false;
  }
}

export function pairedComputerMayClose(request: PairedChatRequest): boolean {
  try {
    const kind = remoteBridgeControllerKind(request.sender);
    return (
      kind !== null &&
      CLOSING_KINDS.has(kind) &&
      !remoteBridgeIsOneWindow(request.sender) &&
      liveBridgeCallerHolds(request, 'core.chat.write')
    );
  } catch {
    return false;
  }
}

export function pairedDeviceMayReadLiveChat(
  request: PairedChatRequest,
  chat: PairedChatTarget,
): boolean {
  return (
    pairedTaskOpen(chat) && pairedComputerHoldsGrant(request, 'core.chat.read')
  );
}

export async function pairedComputerMayUseChat(
  request: PairedChatRequest,
  grant: PairedChatGrant,
  chat: PairedChatTarget,
  {
    liveOnly = false,
    archivedOnly = false,
    archiveId,
  }: {
    readonly liveOnly?: boolean;
    readonly archivedOnly?: boolean;
    readonly archiveId?: string;
  } = {},
): Promise<boolean> {
  if (!pairedTaskOpen(chat) || !pairedComputerHoldsGrant(request, grant))
    return false;
  if (archivedOnly && !remoteBridgeIsFullControl(request.sender)) return false;
  const found =
    archiveId === undefined
      ? await findChatOfTask(chat)
      : await findChatOfArchive(chat, archiveId);
  return (
    ((found === 'live' && !archivedOnly) ||
      (found === 'archived' &&
        !liveOnly &&
        !remoteBridgeIsOneWindow(request.sender))) &&
    pairedComputerHoldsGrant(request, grant)
  );
}

export async function readChatForPairedComputer<Answer, Cut>(input: {
  readonly request: PairedChatRequest;
  readonly chat: PairedChatTarget | (PairedTaskTarget & { chatId?: undefined });
  readonly liveOnly?: boolean;
  readonly archivedOnly?: boolean;
  readonly archiveId?: string;
  readonly refusal?: string;
  readonly read: (caller: CanopyCallerDescriptor) => Promise<Answer>;
  readonly cut: (answer: Answer) => Cut;
}): Promise<Cut> {
  const { request, chat, liveOnly, archivedOnly, archiveId } = input;
  const { refusal, read, cut } = input;
  const allowed = (): Promise<boolean> =>
    chat.chatId === undefined
      ? Promise.resolve(
          pairedTaskOpen(chat) &&
            pairedComputerHoldsGrant(request, 'core.chat.read'),
        )
      : pairedComputerMayUseChat(request, 'core.chat.read', chat, {
          liveOnly,
          archivedOnly,
          archiveId,
        });
  if (!(await allowed())) throw new PairedChatRefusedError(refusal);
  const answer = await read(PAIRED_CHAT_READER);
  if (!(await allowed())) throw new PairedChatRefusedError(refusal);
  return cut(answer);
}
