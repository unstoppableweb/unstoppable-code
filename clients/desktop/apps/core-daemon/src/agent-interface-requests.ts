import { CanopyOperationError } from '@canopy/core-runtime';
import type { AgentHostRequestBroker } from '@canopy/core-runtime/node/agent/host-requests';
import {
  WORKER_AGENT_HOST_REQUEST_UNANSWERED,
  WORKER_AGENT_TURN_CAPABILITIES_UNCHECKED,
  WorkerAgentFileCommentsChangedRequestSchema,
  WorkerAgentPlanCommentsChangedRequestSchema,
  WorkerAgentShowFilesRequestSchema,
  WorkerAgentTurnCapabilitiesRequestSchema,
  type WorkerAgentFileCommentsChangedRequest,
  type WorkerAgentHostActionRequest,
  type WorkerAgentPlanCommentsChangedRequest,
  type WorkerAgentShowFilesRequest,
  type WorkerAgentShowFilesResult,
  type WorkerAgentTurnCapabilities,
  type WorkerAgentTurnCapabilitiesRequest,
} from '@canopy/protocol/canopy-core';

type OwnerBroker = Pick<
  AgentHostRequestBroker,
  'ownerSubscribed' | 'onOwnerLost' | 'raise'
>;

export type DaemonShowFilesRequest = Omit<WorkerAgentShowFilesRequest, 'kind'>;

const SHOW_FILES_DEADLINE_MS = 35_000;

export const DAEMON_SHOW_FILES_NO_APP =
  "The app isn't open, so no file was shown. Tell the person which files to open instead.";

export function interfaceRequestRefused(
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    { kind: 'failed_precondition', message, retry: { kind: 'never' } },
    cause,
  );
}

export async function raiseDaemonShowFiles(
  broker: OwnerBroker,
  request: DaemonShowFilesRequest,
  signal: AbortSignal,
): Promise<WorkerAgentShowFilesResult> {
  if (!broker.ownerSubscribed())
    throw interfaceRequestRefused(DAEMON_SHOW_FILES_NO_APP);
  const parsed = WorkerAgentShowFilesRequestSchema.safeParse({
    kind: 'owner.interface.showFiles',
    ...request,
  });
  if (!parsed.success)
    throw interfaceRequestRefused('Unable to open requested files.');
  const lost = new AbortController();
  const unsubscribe = broker.onOwnerLost(() => lost.abort());
  try {
    const result = await broker.raise(
      parsed.data,
      AbortSignal.any([signal, lost.signal]),
      { deadlineMs: SHOW_FILES_DEADLINE_MS },
    );
    if (result.status === 'interface.filesShown') return result.result;
    throw interfaceRequestRefused(
      result.status === 'failure'
        ? result.message
        : 'Unable to open requested files.',
    );
  } catch (error) {
    if (error instanceof CanopyOperationError || signal.aborted) throw error;
    throw interfaceRequestRefused(
      lost.signal.aborted
        ? DAEMON_SHOW_FILES_NO_APP
        : "The app didn't answer in time, so the files may not be open.",
      error,
    );
  } finally {
    unsubscribe();
  }
}

export type DaemonTurnCapabilitiesRequest = Omit<
  WorkerAgentTurnCapabilitiesRequest,
  'kind'
>;

const TURN_CAPABILITIES_DEADLINE_MS = 60_000;
const OWNER_RETURN_WAIT_MS = 5_000;

export const DAEMON_TURN_CAPABILITIES_NO_APP =
  "The app isn't open, so they couldn't be checked. Open it, then send your message again.";
export const SERVICE_TURN_CAPABILITIES_UNSUPPORTED =
  "The background service can't load all of them on its own. Turn off this chat's collections, single skills, MCP servers and any plugin that comes from a default, then send your message again.";
export const SERVICE_TURN_CAPABILITIES_UNREADABLE =
  "The background service couldn't read which ones this chat uses. Send your message again.";
const TURN_CAPABILITIES_UNANSWERED =
  "The app didn't answer in time. Send your message again.";

const TURN_CAPABILITIES_UNREAD: readonly string[] = [
  DAEMON_TURN_CAPABILITIES_NO_APP,
  SERVICE_TURN_CAPABILITIES_UNREADABLE,
  TURN_CAPABILITIES_UNANSWERED,
  WORKER_AGENT_TURN_CAPABILITIES_UNCHECKED,
  WORKER_AGENT_HOST_REQUEST_UNANSWERED,
];

export const turnCapabilitiesUnread = ({
  unprepared,
}: {
  readonly unprepared: readonly string[];
}): boolean =>
  unprepared.some((reason) => TURN_CAPABILITIES_UNREAD.includes(reason));

export function refusedWithUnreadyPicks(
  answer: WorkerAgentTurnCapabilities,
): WorkerAgentTurnCapabilities {
  const { unreadyPicks = [], unprepared } = answer;
  return unreadyPicks.length === 0
    ? answer
    : {
        skills: [],
        plugins: [],
        unprepared: [
          ...new Set([
            ...unprepared,
            ...unreadyPicks.map(({ reason }) => reason),
          ]),
        ],
      };
}

const unpreparedOnly = (reason: string): WorkerAgentTurnCapabilities => ({
  skills: [],
  plugins: [],
  unprepared: [reason],
});

export async function raiseDaemonTurnCapabilities(
  broker: OwnerBroker,
  request: DaemonTurnCapabilitiesRequest,
  signal: AbortSignal,
  returnWaitMs = OWNER_RETURN_WAIT_MS,
): Promise<WorkerAgentTurnCapabilities> {
  if (!broker.ownerSubscribed())
    return unpreparedOnly(DAEMON_TURN_CAPABILITIES_NO_APP);
  const parsed = WorkerAgentTurnCapabilitiesRequestSchema.safeParse({
    kind: 'owner.turn.capabilities',
    ...request,
  });
  if (!parsed.success)
    return unpreparedOnly("This chat's saved picks can't be read.");
  const lost = new AbortController();
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  const unsubscribe = broker.onOwnerLost(() => {
    clearTimeout(giveUp);
    giveUp = setTimeout(() => {
      if (!broker.ownerSubscribed()) lost.abort();
    }, returnWaitMs);
  });
  try {
    const result = await broker.raise(
      parsed.data,
      AbortSignal.any([signal, lost.signal]),
      { deadlineMs: TURN_CAPABILITIES_DEADLINE_MS },
    );
    if (result.status === 'turn.capabilities') return result.capabilities;
    return unpreparedOnly(
      result.status === 'failure'
        ? result.message
        : TURN_CAPABILITIES_UNANSWERED,
    );
  } catch {
    signal.throwIfAborted();
    return unpreparedOnly(
      lost.signal.aborted
        ? DAEMON_TURN_CAPABILITIES_NO_APP
        : TURN_CAPABILITIES_UNANSWERED,
    );
  } finally {
    clearTimeout(giveUp);
    unsubscribe();
  }
}

const MCP_RELEASE_DEADLINE_MS = 10_000;

export function releaseDaemonTurnMcpServers(
  broker: OwnerBroker,
  leaseId: string,
): void {
  if (!broker.ownerSubscribed()) return;
  const lost = new AbortController();
  const unsubscribe = broker.onOwnerLost(() => lost.abort());
  void broker
    .raise({ kind: 'owner.turn.mcpServers.release', leaseId }, lost.signal, {
      deadlineMs: MCP_RELEASE_DEADLINE_MS,
    })
    .catch(() => undefined)
    .finally(unsubscribe);
}

export type DaemonFileCommentsChange = Omit<
  WorkerAgentFileCommentsChangedRequest,
  'kind'
>;

export type DaemonPlanCommentsChange = Omit<
  WorkerAgentPlanCommentsChangedRequest,
  'kind'
>;

const COMMENT_NOTICE_DEADLINE_MS = 10_000;

function announce(
  broker: OwnerBroker,
  request: WorkerAgentHostActionRequest,
): void {
  const lost = new AbortController();
  const unsubscribe = broker.onOwnerLost(() => lost.abort());
  void broker
    .raise(request, lost.signal, { deadlineMs: COMMENT_NOTICE_DEADLINE_MS })
    .catch(() => undefined)
    .finally(unsubscribe);
}

export function announceDaemonFileComments(
  broker: OwnerBroker,
  change: DaemonFileCommentsChange,
): void {
  if (!broker.ownerSubscribed()) return;
  const parsed = WorkerAgentFileCommentsChangedRequestSchema.safeParse({
    kind: 'owner.interface.fileCommentsChanged',
    ...change,
  });
  if (parsed.success) announce(broker, parsed.data);
}

export function announceDaemonPlanComments(
  broker: OwnerBroker,
  change: DaemonPlanCommentsChange,
): void {
  if (!broker.ownerSubscribed()) return;
  const parsed = WorkerAgentPlanCommentsChangedRequestSchema.safeParse({
    kind: 'owner.interface.planCommentsChanged',
    ...change,
  });
  if (parsed.success) announce(broker, parsed.data);
}
