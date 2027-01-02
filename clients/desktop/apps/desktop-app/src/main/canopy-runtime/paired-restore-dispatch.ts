import { randomUUID } from 'node:crypto';
import { isCanopyOutcomeUnknown } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  ChatCommandResult,
  ChatTabsFile,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { raceWithTimeout } from '../memory/memory-context';
import { remoteBridgeIsFullControl } from '../remote-control/host/bridge-window';
import { findChatOfTask } from '../remote-control/host/live-chat-query';
import { noteUntoldSendTime } from '../remote-control/host/paired-send-times';
import {
  PairedChatRefusedError,
  pairedComputerHoldsGrant,
  pairedComputerMayUseChat,
  type PairedChatRequest,
  type PairedChatTarget,
} from '../remote-control/host/paired-chat-access';
import {
  dispatchTrustedChatCommand,
  type DispatchChatCommandOptions,
} from './core-chat-command-adapter';
import {
  holdPairedCreateCheck,
  PAIRED_RESTORE_GUARD_PREFIX,
  type PairedCreateCheck,
} from './paired-create-owner-responder';

const OWNER_STREAM_WAIT_MS = 10_000;
const LOOK_AGAIN_MS = [0, 500, 1_500];

export async function awaitDaemonOwnerStream(): Promise<void> {
  await raceWithTimeout(
    import('../pipelines/daemon-pipeline-owner').then(
      ({ ensureDaemonPipelineOwnerSettlement }) =>
        ensureDaemonPipelineOwnerSettlement(),
    ),
    OWNER_STREAM_WAIT_MS,
  );
}

export async function restoreUnderCheck({
  chat,
  commandId,
  guardId,
  check,
  keepsActiveTab,
  options,
}: {
  readonly chat: PairedChatTarget;
  readonly commandId: string;
  readonly guardId: string;
  readonly check: Pick<PairedCreateCheck, 'canCommit' | 'verify'>;
  readonly keepsActiveTab?: true;
  readonly options: DispatchChatCommandOptions;
}): Promise<{ readonly refusedHere: string } | ChatCommandResult> {
  const { projectId, worktreeId, chatId } = chat;
  const command = {
    type: 'chat.restore_archive',
    archiveEntryId: chatId,
  } as const;
  const hold = holdPairedCreateCheck(guardId, {
    projectId,
    worktreeId,
    command,
    ...check,
  });
  try {
    await awaitDaemonOwnerStream();
    const result = await dispatchTrustedChatCommand(
      { schemaVersion: 1, commandId, projectId, worktreeId, command },
      {
        ...options,
        archiveHost: 'daemon',
        pairedRestoreGuardId: guardId,
        ...(keepsActiveTab && { restoreKeepsActiveTab: true }),
      },
    );
    const refusedHere = restored(result) ? undefined : hold.refusal();
    return refusedHere === undefined ? result : { refusedHere };
  } catch (error) {
    const refusedHere = hold.refusal();
    if (refusedHere !== undefined) return { refusedHere };
    if (answerWasLost(error) && (await isBack(chat)))
      return { commandId, revision: 0, outcome: 'applied', entityId: chatId };
    throw error;
  } finally {
    hold.dispose();
  }
}

const restored = ({ outcome }: ChatCommandResult): boolean =>
  outcome === 'applied' || outcome === 'already_applied';

export async function restoreArchiveForPairedComputer({
  request,
  chat,
  options,
  readArchive,
  readTabs,
}: {
  readonly request: PairedChatRequest;
  readonly chat: PairedChatTarget;
  readonly options: DispatchChatCommandOptions;
  readonly readArchive: () => Promise<PersistedChatTab>;
  readonly readTabs: () => Promise<ChatTabsFile>;
}): Promise<PersistedChatTab> {
  if (
    !(await pairedComputerMayUseChat(request, 'core.chat.write', chat, {
      archivedOnly: true,
    }))
  )
    throw new PairedChatRefusedError();
  const archive = await readArchive();
  const { chatId } = chat;
  const result = await restoreUnderCheck({
    chat,
    commandId: randomUUID(),
    guardId: `${PAIRED_RESTORE_GUARD_PREFIX}${randomUUID()}`,
    check: {
      canCommit: () =>
        pairedComputerHoldsGrant(request, 'core.chat.write') &&
        remoteBridgeIsFullControl(request.sender),
      verify: () => Promise.resolve(null),
    },
    options,
  });
  if ('refusedHere' in result) throw new PairedChatRefusedError();
  if (!restored(result))
    throw new Error(result.reason ?? 'Archived chat could not be restored');
  try {
    const { tabs } = await readTabs();
    const tab = tabs.find(({ id }) => id === chatId);
    if (tab) return tab;
  } catch {}
  if (!pairedComputerHoldsGrant(request, 'core.chat.read'))
    throw new PairedChatRefusedError();
  noteUntoldSendTime(request, chat);
  const { transcriptWindow: _window, ...known } = archive;
  void _window;
  return { ...known, messages: [], transcriptLoaded: false };
}

function answerWasLost(error: unknown): boolean {
  return isCanopyOutcomeUnknown(
    error instanceof CanopyOperationError ? error.payload : error,
  );
}

async function isBack(chat: PairedChatTarget): Promise<boolean> {
  for (const wait of LOOK_AGAIN_MS) {
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    if ((await findChatOfTask(chat)) === 'live') return true;
  }
  return false;
}
