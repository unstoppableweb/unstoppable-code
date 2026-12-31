import { hasChatPersistentEffort } from '@canopy/core-runtime/node/chat/state/lib/chat-set-model-reducer';
import type {
  ChatCommand,
  ChatCommandExecutionOptions,
} from '@canopy/desktop-shared/types';
import {
  CoreChatPairedCreateSeedSchema,
  type WorkerPipelineHostRequest,
  type WorkerPipelineOwnerRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import { logMainProcessError } from '../lib/main-process-logging';
import type { DaemonPipelineOwnerAnswer } from '../pipelines/daemon-pipeline-owner';
import { LEGACY_PERSISTENT_EFFORT_REFUSAL } from '../remote-control/host/persistent-effort-compatibility';

export type PairedCreateCommand = Extract<
  ChatCommand,
  { type: 'chat.create_tab' }
>;
export type PairedSettingsCommand = Extract<
  ChatCommand,
  | { type: 'chat.patch_tab_settings' }
  | { type: 'chat.set_scheduled_send_draft' }
>;
export type PairedMarkCommand = Extract<
  ChatCommand,
  | { type: 'chat.activate_tab' }
  | { type: 'chat.mark_read' }
  | { type: 'chat.mark_unread' }
  | { type: 'chat.dismiss_attention' }
  | { type: 'chat.mark_archive_read' }
  | { type: 'chat.mark_all_archives_read' }
>;
export type PairedRestoreCommand = Extract<
  ChatCommand,
  { type: 'chat.restore_archive' }
>;
export type PairedCloseCommand = Extract<
  ChatCommand,
  | { type: 'chat.archive_tab' }
  | { type: 'chat.close_tab' }
  | { type: 'chat.close_tabs' }
>;
type PairedForkCommand = Extract<ChatCommand, { type: 'chat.fork_tab' }>;
export type PairedFileTabCommand = Extract<
  ChatCommand,
  { type: 'chat.create_file_tab' }
>;
export type PairedFilePickCommand = Extract<
  ChatCommand,
  { type: 'chat.patch_tab_settings' }
>;
export const PAIRED_CREATE_GUARD_PREFIX = 'paired-create-';
export const PAIRED_RESTORE_GUARD_PREFIX = 'paired-restore-';
export const PAIRED_CLOSE_GUARD_PREFIX = 'paired-close-';
export const PAIRED_CONTINUE_GUARD_PREFIX = 'paired-continue-';
export const PAIRED_FILE_GUARD_PREFIX = 'paired-file-';
export const PAIRED_SETTINGS_GUARD_PREFIX = 'paired-settings-';
export const PAIRED_MARK_GUARD_PREFIX = 'paired-mark-';
export const PAIRED_GUARD_PREFIX: Readonly<
  Record<
    | PairedCreateCommand['type']
    | PairedRestoreCommand['type']
    | PairedCloseCommand['type']
    | PairedForkCommand['type']
    | PairedFileTabCommand['type']
    | PairedFilePickCommand['type'],
    string
  >
> = {
  'chat.create_tab': PAIRED_CREATE_GUARD_PREFIX,
  'chat.restore_archive': PAIRED_RESTORE_GUARD_PREFIX,
  'chat.archive_tab': PAIRED_CLOSE_GUARD_PREFIX,
  'chat.close_tab': PAIRED_CLOSE_GUARD_PREFIX,
  'chat.close_tabs': PAIRED_CLOSE_GUARD_PREFIX,
  'chat.fork_tab': PAIRED_CONTINUE_GUARD_PREFIX,
  'chat.create_file_tab': PAIRED_FILE_GUARD_PREFIX,
  'chat.patch_tab_settings': PAIRED_FILE_GUARD_PREFIX,
};

const MARK_TYPES: Readonly<Record<PairedMarkCommand['type'], true>> = {
  'chat.mark_read': true,
  'chat.mark_unread': true,
  'chat.dismiss_attention': true,
  'chat.activate_tab': true,
  'chat.mark_archive_read': true,
  'chat.mark_all_archives_read': true,
};

export function pairedUpdateGuardPrefix(type: string): string {
  return Object.prototype.hasOwnProperty.call(MARK_TYPES, type)
    ? PAIRED_MARK_GUARD_PREFIX
    : PAIRED_SETTINGS_GUARD_PREFIX;
}

type PairedCreateRequest = Extract<
  WorkerPipelineOwnerRequest,
  { readonly action: 'owner.chat.pairedCreate.check' }
>;
type PairedCreateAnswer = Extract<
  WorkerPipelineOwnerResult,
  { readonly kind: 'chat.pairedCreate.check' }
>;

export const PAIRED_CREATE_REVOKED_REASON =
  'The paired session no longer authorizes this chat creation.';
export const PAIRED_CREATE_PERSISTENT_REASON =
  "The host computer's default effort is Persistent, which a new chat from another computer can't use yet. Create the chat on the host computer, or change the default effort there.";
export const PAIRED_CREATE_PERSISTENT_CHOICE_REASON =
  "A new chat from another device can't use Persistent effort yet. Choose another effort level, or create the chat on the host computer.";
const PAIRED_CREATE_FAILED_REASON =
  'The chat could not be created. Try creating the chat again.';

interface PairedCheck {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly canCommit: () => boolean;
  readonly verify: NonNullable<
    ChatCommandExecutionOptions['verifyCanCommitCreate']
  >;
  readonly lapsed?: () => string | null;
}

interface PairedRestoreCheck extends PairedCheck {
  readonly command: PairedRestoreCommand | PairedCloseCommand;
}

interface PairedForkCheck extends PairedCheck {
  readonly command: PairedForkCommand;
}

interface PairedFileTabCheck extends PairedCheck {
  readonly command: PairedFileTabCommand | PairedFilePickCommand;
}

interface PairedSettingsCheck extends PairedCheck {
  readonly command: PairedSettingsCommand | PairedMarkCommand;
}

interface PairedChatCheck extends PairedCheck {
  readonly command: PairedCreateCommand;
  readonly prepare: NonNullable<
    ChatCommandExecutionOptions['prepareCreateTab']
  >;
  readonly legacyCodexEffort: boolean;
  readonly deviceChoice?: true;
}

export type PairedCreateCheck =
  | PairedChatCheck
  | PairedRestoreCheck
  | PairedForkCheck
  | PairedFileTabCheck
  | PairedSettingsCheck;

export type PairedHeldCreateCheck = Exclude<
  PairedCreateCheck,
  PairedSettingsCheck
>;

export interface PairedCreateHold {
  refusal(): string | undefined;
  committed(): void;
  dispose(): void;
}

type HeldCheck = PairedCreateCheck & {
  refusal?: string;
  onCommitted?: () => void;
};

const heldChecks = new Map<string, Set<HeldCheck>>();

export function holdPairedCreateCheck(
  guardId: string,
  check: PairedCreateCheck,
): PairedCreateHold {
  const held: HeldCheck = { ...check };
  const checks = heldChecks.get(guardId) ?? new Set<HeldCheck>();
  checks.add(held);
  heldChecks.set(guardId, checks);
  return {
    refusal: () => held.refusal,
    committed: () => held.onCommitted?.(),
    dispose: (): void => {
      checks.delete(held);
      if (checks.size === 0 && heldChecks.get(guardId) === checks)
        heldChecks.delete(guardId);
    },
  };
}

function chatIdOf({
  command,
  worktreeId,
}: Pick<PairedCreateCheck, 'command' | 'worktreeId'>): string | undefined {
  switch (command.type) {
    case 'chat.mark_all_archives_read':
      return worktreeId;
    case 'chat.close_tabs':
      return command.targets[0]?.tabId;
    case 'chat.restore_archive':
    case 'chat.mark_archive_read':
      return command.archiveEntryId;
    case 'chat.fork_tab':
      return command.targetTabId;
    case 'chat.set_scheduled_send_draft':
    case 'chat.mark_read':
    case 'chat.mark_unread':
    case 'chat.dismiss_attention':
      return command.chatId;
    default:
      return command.tabId;
  }
}

function guardPrefixes(
  command: PairedCreateCheck['command'],
): readonly string[] {
  switch (command.type) {
    case 'chat.set_scheduled_send_draft':
    case 'chat.activate_tab':
    case 'chat.mark_read':
    case 'chat.mark_unread':
    case 'chat.dismiss_attention':
    case 'chat.mark_archive_read':
    case 'chat.mark_all_archives_read':
      return [pairedUpdateGuardPrefix(command.type)];
    case 'chat.patch_tab_settings':
      return [PAIRED_SETTINGS_GUARD_PREFIX, PAIRED_FILE_GUARD_PREFIX];
    default:
      return [PAIRED_GUARD_PREFIX[command.type]];
  }
}

function checksFor(request: PairedCreateRequest): HeldCheck[] {
  const checks = Array.from(heldChecks.get(request.guardId) ?? []);
  return checks.every(
    ({ projectId, worktreeId, command }) =>
      guardPrefixes(command).some((prefix) =>
        request.guardId.startsWith(prefix),
      ) &&
      projectId === request.projectId &&
      worktreeId === request.worktreeId &&
      chatIdOf({ command, worktreeId }) === request.chatId,
  )
    ? checks
    : [];
}

function refuse(
  request: PairedCreateRequest,
  reason: string,
): PairedCreateAnswer {
  for (const check of checksFor(request)) check.refusal = reason;
  return { kind: 'chat.pairedCreate.check', allowed: false };
}

function pairingHolds(request: PairedCreateRequest): boolean {
  const checks = checksFor(request);
  return checks.length > 0 && checks.every(({ canCommit }) => canCommit());
}

async function prepare(
  request: PairedCreateRequest,
): Promise<PairedCreateAnswer> {
  if (!pairingHolds(request))
    return refuse(request, PAIRED_CREATE_REVOKED_REASON);
  const [check] = checksFor(request).slice(-1);
  if (!check || !('prepare' in check))
    return refuse(request, PAIRED_CREATE_REVOKED_REASON);
  const prepared = await check.prepare(
    { projectId: check.projectId, worktreeId: check.worktreeId },
    check.command,
  );
  if (!pairingHolds(request))
    return refuse(request, PAIRED_CREATE_REVOKED_REASON);
  if (prepared.outcome === 'rejected') return refuse(request, prepared.reason);
  const { command } = prepared;
  if (hasChatPersistentEffort(command))
    return refuse(
      request,
      check.legacyCodexEffort
        ? LEGACY_PERSISTENT_EFFORT_REFUSAL
        : check.deviceChoice
          ? PAIRED_CREATE_PERSISTENT_CHOICE_REASON
          : PAIRED_CREATE_PERSISTENT_REASON,
    );
  const seed = CoreChatPairedCreateSeedSchema.safeParse({
    providerType: command.providerType,
    model: command.model,
    defaultStampModel: command.defaultStampModel,
    modelConfig: command.modelConfig,
    deferredToolsAllowed: command.deferredToolsAllowed,
    aiCreditsRouting: command.aiCreditsRouting,
    subscriptionBillingOverride: command.subscriptionBillingOverride,
    ...(check.deviceChoice && {
      title: command.title,
      proposalMode: command.proposalMode,
      interfaceMode: command.interfaceMode,
      selectedRepoId: command.selectedRepoId,
      approvalMode: command.approvalMode,
      starter: command.starter,
      activate: true,
    }),
  });
  if (!seed.success) return refuse(request, PAIRED_CREATE_FAILED_REASON);
  check.onCommitted = prepared.onCommitted;
  return { kind: 'chat.pairedCreate.check', allowed: true, seed: seed.data };
}

function refusedNow(request: PairedCreateRequest): string | null {
  if (!pairingHolds(request)) return PAIRED_CREATE_REVOKED_REASON;
  for (const { lapsed } of checksFor(request)) {
    const reason = lapsed?.() ?? null;
    if (reason !== null) return reason;
  }
  return null;
}

async function allowCommit(
  request: PairedCreateRequest,
): Promise<PairedCreateAnswer> {
  const early = refusedNow(request);
  if (early !== null) return refuse(request, early);
  for (const check of checksFor(request)) {
    const refusal = await check.verify();
    if (refusal) return refuse(request, refusal);
  }
  const late = refusedNow(request);
  return late === null
    ? { kind: 'chat.pairedCreate.check', allowed: true }
    : refuse(request, late);
}

export async function answerPairedCreateOwnerRequest({
  request,
}: Pick<
  WorkerPipelineHostRequest,
  'request'
>): Promise<DaemonPipelineOwnerAnswer> {
  if (request.action !== 'owner.chat.pairedCreate.check')
    return {
      result: {
        status: 'failure',
        failureReason: null,
        message: 'This paired chat request is not served here.',
        outputs: {},
      },
    };
  let value: PairedCreateAnswer;
  try {
    value =
      request.phase === 'prepare'
        ? await prepare(request)
        : await allowCommit(request);
  } catch (error) {
    logMainProcessError(
      `[paired-create-owner] ${request.phase} check failed`,
      error,
    );
    value = refuse(request, PAIRED_CREATE_FAILED_REASON);
  }
  return { result: { status: 'owner', value } };
}
