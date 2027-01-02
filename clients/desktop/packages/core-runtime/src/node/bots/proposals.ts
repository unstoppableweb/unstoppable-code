import { createHash, randomUUID } from 'node:crypto';
import { screenWakeCheckCommand } from '@canopy/protocol/bot-wake-check';
import {
  BOT_GRANTS,
  BOT_INSTRUCTIONS_MAX_LENGTH,
  botProposalChangeDecision,
  botProposalChangeOffersAlwaysAllow,
  botProposalPartsOf,
  botProposalSavedPart,
  definedBotChangeKeys,
  type BotBrowserProfileSetting,
  type BotChangeUndo,
  type BotChangeUndoEntry,
  type BotCreateParams,
  type BotGetParams,
  type BotProposalAnswerParams,
  type BotProposalAnswerResult,
  type BotProposalGovernedChange,
  type BotProposalPart,
  type BotProposalSavedPart,
  type BotRecord,
  type BotResult,
  type BotSetPinsParams,
  type BotUpdateParams,
  type BotUpdateUndo,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { stableStringify } from '@canopy/protocol/plans';
import { botNameTaken } from '@canopy/protocol/ui-labels';
import { CanopyOperationError } from '../../runtime/errors';
import {
  applyBotInstructionsEdit,
  BotInstructionsChangeError,
  botInstructionsWritePlan,
  restoreBotInstructions,
  saveBotInstructionsEdit,
  saveNewBotInstructions,
  type BotInstructionsIo,
  type BotInstructionsWritePlan,
} from './instructions-change';
import {
  botProposalOffersUndo,
  botUpdateUndo,
  mergeBotUndo,
  newerBotChangeOverlaps,
  planBotUndo,
} from './change-undo';
import {
  BOT_PROPOSAL_MAX_NOTICES,
  BOT_PROPOSAL_REFUSAL_REASONS,
  BotProposalError,
  type BotAlwaysAllowWriter,
  type BotProposalBrowserProfileMark,
  type BotProposalChange,
  type BotProposalChangeRequest,
  type BotProposalFailure,
  type BotProposalNotice,
  type BotProposalRecord,
  type BotProposalRefusalReason,
  type BotProposalStore,
  type BotProposalTransaction,
  type BotProposer,
} from './proposal-store';
import { botArchiveLifecycle } from './registry-store';
import {
  BotBrowserProfileAgentAccessOffError,
  BotBrowserProfileCreateRefusedError,
  BotBrowserProfileUnknownError,
  botBrowserProfileCreateOperationId,
  type BotBrowserProfileHost,
  type BotNamedBrowserProfile,
} from './browser-profile-setting';
import {
  wakeCheckCommandSha256,
  wakeCheckWriteOutcome,
  type BotWakeCheckIo,
  type BotWakeCheckRoutine,
} from './wake-check';

export const BOT_PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;
export const BOT_PROPOSAL_MAX_OPEN_PER_CHAT = 5;
export const BOT_PROPOSAL_MAX_OPEN = 100;

const DEFAULT_LOCAL_AUTHORITY_ID = 'local-desktop';

function personCaller(authorityId: string): CanopyCallerDescriptor {
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main-bot-proposals',
    authorityId,
    interfaceKind: 'desktop',
    grants: [BOT_GRANTS.read, BOT_GRANTS.write],
  };
}

export interface BotProposalRuntime {
  query(
    method: 'core.bots.get',
    params: BotGetParams,
    options: { caller: CanopyCallerDescriptor },
  ): Promise<BotResult>;
  instruction(
    method: 'core.bots.create',
    params: BotCreateParams,
    options: {
      caller: CanopyCallerDescriptor;
      metadata?: { idempotencyKey?: string };
    },
  ): Promise<BotResult>;
  instruction(
    method: 'core.bots.update',
    params: BotUpdateParams,
    options: {
      caller: CanopyCallerDescriptor;
      metadata?: { idempotencyKey?: string };
    },
  ): Promise<BotResult>;
  instruction(
    method: 'core.bots.pins.set',
    params: BotSetPinsParams,
    options: {
      caller: CanopyCallerDescriptor;
      metadata?: { idempotencyKey?: string };
    },
  ): Promise<BotResult>;
}

const REGISTRY_REASONS: readonly BotProposalFailure[] = [
  'unknown_bot',
  'name_conflict',
  'invalid_input',
  'unknown_project',
  'default_bot_protected',
  'revision_conflict',
  'experiment_off',
];

export interface BotProposalServiceDependencies {
  store: BotProposalStore;
  isEnabled: () => boolean;
  newProposalId: () => string;
  readVisibleBots: () => Promise<BotRecord[]>;
  proposerProjectIds: (proposer: BotProposer) => Promise<ReadonlySet<string>>;
  readChatArchived: (proposer: BotProposer) => Promise<boolean | null>;
  runtime: () => BotProposalRuntime;
  authorityId?: string;
  botCreatedForSetUp?: (
    proposalId: string,
  ) => Promise<BotRecord['botId'] | null>;
  instructions?: BotInstructionsIo;
  wakeChecks?: BotWakeCheckIo;
  browserProfiles?: {
    host: BotBrowserProfileHost;
    save: (
      botId: BotRecord['botId'],
      setting: BotBrowserProfileSetting,
    ) => Promise<BotBrowserProfileSetting>;
  };
  onInstructionsChanged?: (botId: BotRecord['botId']) => void | Promise<void>;
  isUnattendedTurn?: (proposer: BotProposer) => Promise<boolean>;
  botRunsElevatedRoutine?: (
    botId: BotRecord['botId'],
  ) => Promise<boolean | null>;
  whileNoElevatedRoutine?: <T>(
    botId: string,
    save: (stillHeld?: () => boolean) => Promise<T>,
  ) => Promise<{ saved: true; value: T } | { saved: false }>;
}

export interface BotProposalAcceptResult {
  proposalId: string;
  botId: BotRecord['botId'];
  revision: number;
}

export function isBotPlacementChange(change: BotProposalChange): boolean {
  if (change.kind !== 'update') return false;
  const { pins, showInSidebar, pinnedToTop, ...others } = change.patch;
  return (
    Object.values(others).every((value) => value === undefined) &&
    (pins !== undefined ||
      showInSidebar !== undefined ||
      pinnedToTop !== undefined)
  );
}

class StandingChoiceUnavailable extends Error {
  constructor() {
    super('standing_choice_unavailable');
    this.name = 'StandingChoiceUnavailable';
  }
}

class SaveNotAdmitted extends Error {
  constructor() {
    super('save_not_admitted');
    this.name = 'SaveNotAdmitted';
  }
}

type HandOver = <T>(write: () => Promise<T>) => Promise<T>;

type AcceptMode =
  | { by: 'person'; alwaysAllow: boolean }
  | {
      by: 'standing_choice';
      covered: () => Promise<boolean>;
      assertTurnCurrent: () => void | Promise<void>;
    };

export interface BotProposalProposeResult {
  proposalId: string;
  applied: BotProposalAcceptResult | null;
  savedPart?: BotProposalSavedPart;
}

export interface BotProposalService {
  propose(input: {
    proposer: BotProposer;
    change: BotProposalChangeRequest;
    requestKey?: string;
    assertCurrent?: () => true | Promise<true>;
    signal?: AbortSignal;
  }): Promise<BotProposalProposeResult>;
  get(proposalId: string): Promise<BotProposalRecord | undefined>;
  accept(
    proposalId: string,
    options?: { alwaysAllow?: boolean },
  ): Promise<BotProposalAcceptResult>;
  decline(proposalId: string): Promise<void>;
  setUp(proposalId: string): Promise<void>;
  undo(proposalId: string): Promise<void>;
  undoState(proposalId: string): Promise<'available' | 'undone' | null>;
  offersAlwaysAllow(proposalId: string): Promise<boolean>;
  alwaysAllowBotChanges(): Promise<boolean>;
  setAlwaysAllowBotChanges(
    enabled: boolean,
    by?: BotAlwaysAllowWriter,
  ): Promise<void>;
}

function refusalReason(
  failure: BotProposalError,
): BotProposalRefusalReason | null {
  return (
    BOT_PROPOSAL_REFUSAL_REASONS.find(
      (candidate) => candidate === failure.reason,
    ) ?? null
  );
}

function withNotice(
  record: BotProposalRecord,
  notice: BotProposalNotice,
  savedMore = false,
): BotProposalRecord {
  const notices = record.notices ?? [];
  const last = notices[notices.length - 1];
  if (
    notices.length >= BOT_PROPOSAL_MAX_NOTICES ||
    (!savedMore &&
      notice.outcome === 'refused' &&
      last?.outcome === 'refused' &&
      last.reason === notice.reason)
  )
    return record;
  return { ...record, notices: [...notices, notice] };
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function sameChat(left: BotProposer, right: BotProposer): boolean {
  return (
    left.projectId === right.projectId &&
    left.worktreeId === right.worktreeId &&
    left.chatId === right.chatId
  );
}

function replaced(
  records: readonly BotProposalRecord[],
  next: BotProposalRecord,
): BotProposalRecord[] {
  return records.map((record) =>
    record.proposalId === next.proposalId ? next : record,
  );
}

function instructionsFailure(
  error: BotInstructionsChangeError,
): BotProposalError {
  return new BotProposalError(
    error.reason === 'too_long'
      ? 'instructions_too_long'
      : error.reason === 'unknown_bot'
        ? 'unknown_bot'
        : 'instructions_changed',
  );
}

function markBrowserProfile(
  record: BotProposalRecord,
  mark: BotProposalBrowserProfileMark | null,
): BotProposalRecord {
  const { browserProfileMade, ...rest } = record;
  if (mark === 'made' && browserProfileMade !== true)
    return { ...rest, browserProfileMade: true };
  if (mark === 'gone' && browserProfileMade !== undefined) return rest;
  return record;
}

function coreFailure(error: unknown): BotProposalError {
  if (error instanceof BotProposalError) return error;
  if (error instanceof BotInstructionsChangeError)
    return instructionsFailure(error);
  if (!(error instanceof CanopyOperationError))
    return new BotProposalError('storage_failed', { outcomeUnknown: true });
  const details: unknown = error.payload.details;
  const reason =
    typeof details === 'object' && details !== null && 'reason' in details
      ? details.reason
      : undefined;
  return new BotProposalError(
    REGISTRY_REASONS.find((candidate) => candidate === reason) ??
      'storage_failed',
    { outcomeUnknown: error.payload.retry.kind === 'same_idempotency_key' },
  );
}

export function createBotProposalService(
  dependencies: BotProposalServiceDependencies,
): BotProposalService {
  const caller = personCaller(
    dependencies.authorityId ?? DEFAULT_LOCAL_AUTHORITY_ID,
  );

  function requireEnabled(): void {
    if (!dependencies.isEnabled()) throw new BotProposalError('experiment_off');
  }

  function notice(
    outcome: BotProposalNotice['outcome'],
    reason: BotProposalRefusalReason | null,
    now: Date,
  ): BotProposalNotice {
    return {
      noticeId: `bot-proposal-notice-${randomUUID()}`,
      outcome,
      reason,
      createdAt: now.toISOString(),
      deliveredAt: null,
    };
  }

  function refused(
    record: BotProposalRecord,
    failure: BotProposalError,
    now: Date,
    tell = true,
    savedMore = false,
  ): BotProposalRecord {
    const reason = refusalReason(failure);
    const reopened = {
      ...record,
      acceptStartedAt: null,
      acceptWrite: null,
      acceptBase: null,
    };
    if (reason === null) return reopened;
    const kept = {
      ...reopened,
      lastRefusal: { reason, at: now.toISOString() },
    };
    return tell
      ? withNotice(kept, notice('refused', reason, now), savedMore)
      : kept;
  }

  async function unattended(proposer: BotProposer): Promise<boolean> {
    if (dependencies.isUnattendedTurn === undefined) return true;
    try {
      return await dependencies.isUnattendedTurn(proposer);
    } catch {
      return true;
    }
  }

  async function governedChange(
    change: BotProposalChange,
  ): Promise<BotProposalGovernedChange> {
    switch (change.kind) {
      case 'create':
        return {
          kind: 'bot_create',
          draftKeys: definedBotChangeKeys(change.draft),
        };
      case 'update':
        return {
          kind: 'bot_update',
          patchKeys: definedBotChangeKeys(change.patch),
          addsPins: (change.patch.pins?.add?.length ?? 0) > 0,
        };
      case 'instructions': {
        let elevated: boolean | null = null;
        try {
          elevated =
            (await dependencies.botRunsElevatedRoutine?.(change.botId)) ?? null;
        } catch {
          elevated = null;
        }
        return {
          kind: 'bot_instructions',
          targetRunsElevatedRoutine: elevated,
        };
      }
      default:
        return { kind: 'other' };
    }
  }

  function requireInstructions(): BotInstructionsIo {
    if (dependencies.instructions === undefined)
      throw new BotProposalError('invalid_input');
    return dependencies.instructions;
  }

  function requireBrowserProfiles(): NonNullable<
    BotProposalServiceDependencies['browserProfiles']
  > {
    if (dependencies.browserProfiles === undefined)
      throw new BotProposalError('browser_profiles_unavailable');
    return dependencies.browserProfiles;
  }

  async function checkNamedBrowserProfile(profileId: string): Promise<void> {
    let profile: BotNamedBrowserProfile | null;
    try {
      profile = await requireBrowserProfiles().host.readNamed(profileId);
    } catch (error) {
      if (error instanceof BotProposalError) throw error;
      throw new BotProposalError('browser_profiles_unavailable');
    }
    if (profile === null) throw new BotProposalError('unknown_browser_profile');
    if (!profile.allowEnable)
      throw new BotProposalError('browser_profile_agent_access_off');
  }

  function requireWakeChecks(): BotWakeCheckIo {
    if (dependencies.wakeChecks === undefined)
      throw new BotProposalError('invalid_input');
    return dependencies.wakeChecks;
  }

  async function checkWakeCheck(
    change: Extract<
      BotProposalChangeRequest | BotProposalChange,
      { kind: 'wake_check' }
    >,
    proposer: BotProposer,
  ): Promise<BotWakeCheckRoutine> {
    if (botIdForProjectId(proposer.projectId) !== change.botId)
      throw new BotProposalError('not_own_routine');
    const screen =
      'base' in change || change.ifCommand === null
        ? null
        : screenWakeCheckCommand(change.ifCommand);
    if (screen?.allowed === false)
      throw new BotProposalError(
        screen.reason === 'secret'
          ? 'wake_check_secret'
          : 'wake_check_invisible',
      );
    let routine: BotWakeCheckRoutine | null;
    try {
      routine = await requireWakeChecks().read(
        change.automationId,
        change.botId,
      );
    } catch (error) {
      if (error instanceof BotProposalError) throw error;
      throw new BotProposalError('storage_failed');
    }
    if (routine === null || !routine.local)
      throw new BotProposalError('unknown_routine');
    if (!routine.ownedByBot) throw new BotProposalError('not_own_routine');
    if (!('base' in change)) {
      if (routine.ifCommand === change.ifCommand)
        throw new BotProposalError('wake_check_unchanged');
      return routine;
    }
    const outcome = wakeCheckWriteOutcome(routine, change);
    if (outcome !== 'applied' && outcome !== 'already_applied')
      throw new BotProposalError(outcome);
    return routine;
  }

  async function validate(
    change: BotProposalChangeRequest | BotProposalChange,
    proposer: BotProposer,
  ): Promise<{
    target: BotRecord | undefined;
    routine?: BotWakeCheckRoutine;
  }> {
    const bots = await dependencies.readVisibleBots();
    const target =
      change.kind === 'create'
        ? undefined
        : bots.find((bot) => bot.botId === change.botId);
    if (change.kind !== 'create' && target === undefined)
      throw new BotProposalError('unknown_bot');
    if (change.kind === 'wake_check')
      return { target, routine: await checkWakeCheck(change, proposer) };
    if (change.kind === 'browser_profile') {
      requireBrowserProfiles();
      if (change.browserProfile.kind === 'named')
        await checkNamedBrowserProfile(change.browserProfile.profileId);
      return { target };
    }
    if (change.kind === 'instructions') {
      let current: string;
      try {
        current = (await requireInstructions().read(change.botId)).content;
      } catch (error) {
        if (error instanceof BotProposalError) throw error;
        throw new BotProposalError('storage_failed');
      }
      let next: string;
      try {
        next = applyBotInstructionsEdit(current, change.edit);
      } catch (error) {
        if (error instanceof BotInstructionsChangeError)
          throw instructionsFailure(error);
        throw error;
      }
      if (next.length > BOT_INSTRUCTIONS_MAX_LENGTH)
        throw new BotProposalError('instructions_too_long');
      return { target };
    }
    const name =
      change.kind === 'create' ? change.draft.name : change.patch.name;
    if (name !== undefined) {
      if (target?.botId === APP_ADVISOR_BOT_ID)
        throw new BotProposalError('default_bot_protected');
      if (botNameTaken(name, target?.botId, bots))
        throw new BotProposalError('name_conflict');
    }
    const pins =
      change.kind === 'create'
        ? (change.draft.pins ?? [])
        : [
            ...(change.patch.pins?.add ?? []),
            ...(change.patch.pins?.remove ?? []),
          ];
    if (pins.length === 0) return { target };
    let visible: ReadonlySet<string>;
    try {
      visible = await dependencies.proposerProjectIds(proposer);
    } catch {
      throw new BotProposalError('storage_failed');
    }
    for (const projectId of pins) {
      if (
        projectId === APP_ADVISOR_PROJECT_ID ||
        isBotProjectId(projectId) ||
        !visible.has(projectId)
      )
        throw new BotProposalError('unknown_project');
    }
    return { target };
  }

  async function apply(
    record: BotProposalRecord,
    resumed: boolean,
    keepWrite: (plan: BotInstructionsWritePlan) => Promise<void>,
    handOver: HandOver,
    target: BotRecord | undefined,
    landed: (
      parts: readonly BotProposalPart[],
      undo: BotChangeUndo | null,
    ) => Promise<void>,
  ): Promise<BotProposalAcceptResult> {
    const runtime = dependencies.runtime();
    const key = (
      step: string,
      parameters: object,
    ): { idempotencyKey: string } => ({
      idempotencyKey: `bots.proposal:${record.proposalId}:${step}:${sha256(
        stableStringify(parameters) ?? 'null',
      )}`,
    });
    const change = record.change;
    if (change.kind === 'wake_check') {
      const admitted: { bot: BotRecord | null } = { bot: null };
      const outcome = await requireWakeChecks().write(change, async () => {
        requireEnabled();
        const { bot } = await runtime.query(
          'core.bots.get',
          { botId: change.botId },
          { caller },
        );
        if (botArchiveLifecycle(bot) !== 'active')
          throw new BotProposalError('unknown_bot');
        admitted.bot = bot;
      });
      if (outcome !== 'applied' && outcome !== 'already_applied')
        throw new BotProposalError(outcome);
      const { bot } = admitted;
      if (bot === null)
        throw new BotProposalError('storage_failed', { outcomeUnknown: true });
      return {
        proposalId: record.proposalId,
        botId: bot.botId,
        revision: bot.revision,
      };
    }
    if (change.kind === 'browser_profile') {
      const io = requireBrowserProfiles();
      const activeBot = async (): Promise<BotRecord> => {
        requireEnabled();
        const { bot: current } = await runtime.query(
          'core.bots.get',
          { botId: change.botId },
          { caller },
        );
        if (botArchiveLifecycle(current) !== 'active')
          throw new BotProposalError('unknown_bot');
        return current;
      };
      let bot = await activeBot();
      const choice = change.browserProfile;
      let setting: BotBrowserProfileSetting;
      let made = false;
      try {
        if (choice.kind === 'new') {
          let created: BotNamedBrowserProfile;
          try {
            created = await io.host.createNamed(
              botBrowserProfileCreateOperationId(record.proposalId),
              choice.displayName,
            );
          } catch (error) {
            if (error instanceof BotBrowserProfileCreateRefusedError)
              throw new BotProposalError('browser_profile_not_created');
            throw new BotProposalError('storage_failed', {
              outcomeUnknown: true,
            });
          }
          made = true;
          setting = { kind: 'named', profileId: created.profileId };
          bot = await activeBot();
        } else {
          setting = choice;
        }
        try {
          await io.save(change.botId, setting);
        } catch (error) {
          if (error instanceof BotBrowserProfileUnknownError)
            throw error.unreadable
              ? new BotProposalError('browser_profiles_unavailable')
              : new BotProposalError(
                  'unknown_browser_profile',
                  choice.kind === 'new' ? { browserProfile: 'gone' } : {},
                );
          if (error instanceof BotBrowserProfileAgentAccessOffError)
            throw new BotProposalError('browser_profile_agent_access_off');
          throw coreFailure(error);
        }
      } catch (error) {
        if (!made) throw error;
        const failure = coreFailure(error);
        if (failure.browserProfile === 'gone') throw failure;
        throw new BotProposalError(failure.reason, {
          outcomeUnknown: failure.outcomeUnknown,
          browserProfile: 'made',
        });
      }
      return {
        proposalId: record.proposalId,
        botId: bot.botId,
        revision: bot.revision,
      };
    }
    if (change.kind === 'instructions') {
      const io = requireInstructions();
      const saved = await saveBotInstructionsEdit(
        {
          read: (botId) => io.read(botId),
          save: (botId, request) => handOver(() => io.save(botId, request)),
        },
        change.botId,
        change.edit,
        {
          beforeWrite: keepWrite,
          interrupted: resumed ? (record.acceptWrite ?? null) : null,
        },
      );
      await landed(
        ['instructions'],
        saved.before === saved.after
          ? null
          : {
              kind: 'instructions',
              before: saved.before,
              afterSha256: botInstructionsWritePlan(saved.before, saved.after)
                .afterSha256,
            },
      );
      await dependencies.onInstructionsChanged?.(change.botId);
      const { bot } = await runtime.query(
        'core.bots.get',
        { botId: change.botId },
        { caller },
      );
      return {
        proposalId: record.proposalId,
        botId: bot.botId,
        revision: bot.revision,
      };
    }
    if (change.kind === 'create') {
      const { instructions, ...withBrief } = change.draft;
      const draft: Omit<typeof withBrief, 'brief'> & { brief?: string } = {
        ...withBrief,
      };
      delete draft.brief;
      const metadata = key('create', draft);
      const { bot } = await handOver(() =>
        runtime.instruction(
          'core.bots.create',
          { ...draft, _meta: metadata },
          { caller, metadata },
        ),
      );
      await landed(['bot'], null);
      if (instructions !== undefined) {
        const io = requireInstructions();
        await saveNewBotInstructions(
          {
            read: (botId) => io.read(botId),
            save: (botId, request) => handOver(() => io.save(botId, request)),
          },
          bot.botId,
          instructions,
        );
        await landed(['instructions'], null);
        await dependencies.onInstructionsChanged?.(bot.botId);
      }
      return {
        proposalId: record.proposalId,
        botId: bot.botId,
        revision: bot.revision,
      };
    }
    const { pins, ...fields } = change.patch;
    const acceptBase =
      isBotPlacementChange(change) &&
      record.acceptBase !== undefined &&
      record.acceptBase !== null
        ? record.acceptBase
        : null;
    const baseRevision = acceptBase ?? change.expectedRevision;
    let bot: BotRecord | undefined;
    const undoOf = (
      after: BotRecord,
      pinsBefore: string[] = [],
      pinsAfter: string[] = [],
    ): BotChangeUndo | null =>
      target === undefined
        ? null
        : botUpdateUndo({
            patch: fields,
            before: target,
            after,
            pinsBefore,
            pinsAfter,
          });
    if (Object.values(fields).some((value) => value !== undefined)) {
      const update = {
        botId: change.botId,
        expectedRevision: baseRevision,
        patch: fields,
      };
      const metadata = key('update', update);
      ({ bot } = await handOver(() =>
        runtime.instruction(
          'core.bots.update',
          { ...update, _meta: metadata },
          { caller, metadata },
        ),
      ));
      await landed(botProposalPartsOf(fields), undoOf(bot));
    }
    if (pins !== undefined) {
      const current =
        bot ??
        (
          await runtime.query(
            'core.bots.get',
            { botId: change.botId },
            { caller },
          )
        ).bot;
      const remove = new Set(pins.remove ?? []);
      const base = current.pins
        .map((pin) => pin.projectId)
        .filter((projectId) => !remove.has(projectId));
      const projectIds = [
        ...base,
        ...(pins.add ?? []).filter((projectId) => !base.includes(projectId)),
      ];
      const pinsSet = {
        botId: change.botId,
        expectedRevision: bot?.revision ?? baseRevision,
        projectIds,
      };
      const metadata = key('pins', pinsSet);
      ({ bot } = await handOver(() =>
        runtime.instruction(
          'core.bots.pins.set',
          { ...pinsSet, _meta: metadata },
          { caller, metadata },
        ),
      ));
      const kept = bot.pins.map((pin) => pin.projectId);
      await landed(
        ['pins'],
        undoOf(
          bot,
          current.pins
            .map((pin) => pin.projectId)
            .filter(
              (projectId) => remove.has(projectId) || kept.includes(projectId),
            ),
          kept,
        ),
      );
    }
    if (bot === undefined) throw new BotProposalError('invalid_input');
    return {
      proposalId: record.proposalId,
      botId: bot.botId,
      revision: bot.revision,
    };
  }

  async function undoUpdate(
    proposalId: string,
    undo: BotUpdateUndo,
    bot: BotRecord,
    bots: readonly BotRecord[],
  ): Promise<void> {
    const plan = planBotUndo(undo, bot);
    if (plan === 'changed') throw new BotProposalError('undo_changed');
    const name = plan.patch?.name;
    if (name !== undefined && botNameTaken(name, bot.botId, bots))
      throw new BotProposalError('undo_gone');
    const metadata = (parameters: object): { idempotencyKey: string } => ({
      idempotencyKey: `bots.proposal:${proposalId}:undo:${sha256(
        stableStringify(parameters) ?? 'null',
      )}`,
    });
    const runtime = dependencies.runtime();
    let expectedRevision = bot.revision;
    if (plan.projectIds !== null) {
      const pins = {
        botId: bot.botId,
        expectedRevision,
        projectIds: plan.projectIds,
      };
      const meta = metadata(pins);
      const saved = await runtime.instruction(
        'core.bots.pins.set',
        { ...pins, _meta: meta },
        { caller, metadata: meta },
      );
      expectedRevision = saved.bot.revision;
    }
    if (plan.patch === null) return;
    const update = { botId: bot.botId, expectedRevision, patch: plan.patch };
    const meta = metadata(update);
    try {
      await runtime.instruction(
        'core.bots.update',
        { ...update, _meta: meta },
        { caller, metadata: meta },
      );
    } catch (error) {
      if (plan.projectIds !== null)
        throw new BotProposalError('storage_failed');
      throw error;
    }
  }

  function undoFailure(error: unknown): BotProposalError {
    if (error instanceof BotInstructionsChangeError)
      return new BotProposalError(
        error.reason === 'too_long' ? 'undo_gone' : 'undo_changed',
      );
    const failure = coreFailure(error);
    switch (failure.reason) {
      case 'undo_changed':
      case 'undo_gone':
      case 'experiment_off':
        return failure;
      case 'unknown_bot':
      case 'name_conflict':
      case 'unknown_project':
      case 'invalid_input':
      case 'default_bot_protected':
        return new BotProposalError('undo_gone');
      default:
        return new BotProposalError('storage_failed');
    }
  }

  function requireOpen(
    records: readonly BotProposalRecord[],
    proposalId: string,
  ): BotProposalRecord {
    const record = records.find(
      (candidate) => candidate.proposalId === proposalId,
    );
    if (record === undefined) throw new BotProposalError('not_found');
    if (record.state !== 'open') throw new BotProposalError(record.state);
    return record;
  }

  async function admitSave<T>(
    write: () => Promise<T>,
    assertTurnCurrent: () => void | Promise<void>,
    plainRoutinesOf: string | null,
  ): Promise<T> {
    const handed = { over: false };
    const save = (stillHeld?: () => boolean): Promise<T> => {
      const hand = (): Promise<T> => {
        if (stillHeld?.() === false) throw new SaveNotAdmitted();
        handed.over = true;
        return write();
      };
      const checked = assertTurnCurrent();
      return checked instanceof Promise ? checked.then(hand) : hand();
    };
    try {
      if (plainRoutinesOf === null) return await save();
      const held = await dependencies.whileNoElevatedRoutine?.(
        plainRoutinesOf,
        save,
      );
      if (held?.saved === true) return held.value;
    } catch (error) {
      if (handed.over) throw error;
    }
    throw new SaveNotAdmitted();
  }

  async function acceptInTx(
    tx: BotProposalTransaction,
    initial: BotProposalRecord,
    mode: AcceptMode,
  ): Promise<BotProposalAcceptResult> {
    let record = initial;
    const resumed = record.acceptStartedAt !== null;
    const placement = isBotPlacementChange(record.change);
    if (
      mode.by === 'person' &&
      mode.alwaysAllow &&
      !botProposalChangeOffersAlwaysAllow(await governedChange(record.change))
    )
      throw new BotProposalError('invalid_input');
    if (mode.by === 'standing_choice' && resumed)
      throw new StandingChoiceUnavailable();
    const tell = mode.by === 'person';
    let plainRoutinesOf: string | null = null;
    let target: BotRecord | undefined;
    if (!resumed) {
      const archived = await dependencies.readChatArchived(record.proposer);
      if (archived === null)
        throw new BotProposalError('chat_state_unavailable');
      if (archived) {
        const at = tx.now.toISOString();
        await tx.write(
          replaced(tx.records, {
            ...record,
            state: 'expired',
            closedAt: at,
            lastRefusal: { reason: 'chat_archived', at },
          }),
        );
        throw new BotProposalError('expired');
      }
      try {
        ({ target } = await validate(record.change, record.proposer));
      } catch (error) {
        if (error instanceof BotProposalError && refusalReason(error) !== null)
          await tx
            .write(replaced(tx.records, refused(record, error, tx.now, tell)))
            .catch(() => undefined);
        throw error;
      }
      if (mode.by === 'standing_choice') {
        if (!(await mode.covered())) throw new StandingChoiceUnavailable();
        if (record.change.kind === 'instructions')
          plainRoutinesOf = record.change.botId;
      }
      record = {
        ...record,
        acceptStartedAt: tx.now.toISOString(),
        acceptBase: placement && target !== undefined ? target.revision : null,
      };
      await tx.write(replaced(tx.records, record));
    }
    let landed = false;
    const handOver: HandOver = async (write) => {
      if (mode.by === 'person' || landed) return write();
      const value = await admitSave(
        write,
        mode.assertTurnCurrent,
        plainRoutinesOf,
      );
      landed = true;
      return value;
    };
    let result: BotProposalAcceptResult;
    const change: { undo: BotChangeUndo | null } = { undo: null };
    const keepUndo = async (): Promise<void> => {
      const { undo } = change;
      if (target === undefined || undo === null) return;
      const { botId, createdAt: botCreatedAt } = target;
      const { proposalId } = record;
      const isOwn = (entry: BotChangeUndoEntry): boolean =>
        entry.proposalId === proposalId;
      const first = tx.undoEntries.find(isOwn);
      await tx
        .writeUndoEntries([
          ...tx.undoEntries.filter((entry) => !isOwn(entry)),
          {
            proposalId,
            botId,
            botCreatedAt,
            appliedAt: tx.now.toISOString(),
            undo: mergeBotUndo(first?.undo, undo),
          },
        ])
        .catch(() => undefined);
    };
    const rest = (): number | undefined =>
      botProposalSavedPart(record)?.rest.length;
    try {
      result = await apply(
        record,
        resumed,
        async (plan) => {
          record = { ...record, acceptWrite: plan };
          await tx.write(replaced(tx.records, record));
        },
        handOver,
        target,
        async (parts, undo) => {
          change.undo = undo;
          record = {
            ...record,
            saved: [...new Set([...(record.saved ?? []), ...parts])],
          };
          if (rest() === 0) return;
          await tx.write(replaced(tx.records, record)).catch(() => {
            throw new BotProposalError('storage_failed', {
              outcomeUnknown: true,
            });
          });
        },
      );
    } catch (error) {
      if (error instanceof SaveNotAdmitted) {
        await tx.write(replaced(tx.records, initial)).catch(() => undefined);
        throw error;
      }
      const savedMore =
        (record.saved?.length ?? 0) > (initial.saved?.length ?? 0);
      const first = coreFailure(error);
      let failure = first;
      if (
        (savedMore && rest() === 0) ||
        (resumed && refusalReason(failure) === null)
      )
        failure = new BotProposalError('storage_failed', {
          outcomeUnknown: true,
        });
      if (resumed && !failure.outcomeUnknown)
        record = { ...record, saved: record.saved ?? [] };
      const marked = markBrowserProfile(record, first.browserProfile);
      const markChanged = marked !== record;
      record = marked;
      if (!failure.outcomeUnknown || savedMore || markChanged)
        await tx
          .write(
            replaced(
              tx.records,
              failure.outcomeUnknown
                ? record
                : refused(record, failure, tx.now, tell, savedMore),
            ),
          )
          .catch(() => undefined);
      if (savedMore || placement) await keepUndo();
      throw failure;
    }
    const accepted: BotProposalRecord = {
      ...record,
      state: 'accepted',
      closedAt: tx.now.toISOString(),
      acceptWrite: null,
      acceptBase: null,
      saved: undefined,
      result: { botId: result.botId, revision: result.revision },
      lastRefusal: null,
      acceptedBy: mode.by,
    };
    const wakesChat = tell && record.change.kind === 'create';
    const owesBrief =
      wakesChat &&
      record.change.kind === 'create' &&
      record.change.draft.brief !== undefined;
    const answered: BotProposalRecord = owesBrief
      ? { ...accepted, brief: { state: 'pending', settledAt: null } }
      : accepted;
    await tx.write(
      replaced(
        tx.records,
        wakesChat
          ? withNotice(answered, notice('accepted', null, tx.now))
          : answered,
      ),
    );
    if (mode.by === 'standing_choice') await keepUndo();
    else if (initial.saved !== undefined)
      await tx
        .writeUndoEntries(
          tx.undoEntries.filter(
            (entry) => entry.proposalId !== record.proposalId,
          ),
        )
        .catch(() => undefined);
    if (mode.by === 'person' && mode.alwaysAllow && !tx.alwaysAllow)
      await tx.setAlwaysAllow(true, 'card').catch(() => undefined);
    return result;
  }

  return {
    async propose({ proposer, change, requestKey, assertCurrent, signal }) {
      requireEnabled();
      let remoteStopped = false;
      let asyncAssertCurrent = false;
      const stopped = (): boolean => signal?.aborted === true || remoteStopped;
      const assertTurnCurrent = (): void | Promise<void> => {
        const checked = assertCurrent?.();
        if (checked instanceof Promise) {
          asyncAssertCurrent = true;
          return checked.then(
            () => {
              if (stopped()) throw new BotProposalError('turn_stopped');
            },
            (error: unknown) => {
              if (
                error instanceof BotProposalError &&
                error.reason === 'turn_stopped'
              )
                remoteStopped = true;
              throw error;
            },
          );
        }
        if (stopped()) throw new BotProposalError('turn_stopped');
      };
      const fingerprint = sha256(stableStringify(change) ?? 'null');
      const scopedKey =
        requestKey === undefined
          ? null
          : sha256(
              `${proposer.projectId}\0${proposer.worktreeId}\0${proposer.chatId}\0${requestKey}`,
            );
      return dependencies.store.run(async (tx) => {
        const savedPartOf = (
          proposalId: string,
        ): Pick<BotProposalProposeResult, 'savedPart'> => {
          const found = tx.records.find(
            (record) => record.proposalId === proposalId,
          );
          const savedPart = found ? botProposalSavedPart(found) : null;
          return savedPart === null ? {} : { savedPart };
        };
        if (scopedKey !== null) {
          const earlier = tx.records.find(
            (record) => record.requestKey === scopedKey,
          );
          if (earlier !== undefined) {
            if (earlier.fingerprint !== fingerprint)
              throw new BotProposalError('idempotency_conflict');
            return {
              proposalId: earlier.proposalId,
              applied:
                earlier.state === 'accepted' &&
                earlier.acceptedBy === 'standing_choice' &&
                earlier.result !== null
                  ? {
                      proposalId: earlier.proposalId,
                      botId: earlier.result.botId,
                      revision: earlier.result.revision,
                    }
                  : null,
              ...savedPartOf(earlier.proposalId),
            };
          }
        }
        let target: BotRecord | undefined;
        let routine: BotWakeCheckRoutine | undefined;
        try {
          ({ target, routine } = await validate(change, proposer));
        } catch (error) {
          requireEnabled();
          throw error;
        }
        requireEnabled();
        let stored: BotProposalChange;
        if (change.kind !== 'wake_check') stored = change;
        else if (routine === undefined)
          throw new BotProposalError('unknown_routine');
        else
          stored = {
            ...change,
            base: {
              ifCommandSha256: wakeCheckCommandSha256(routine.ifCommand),
              definitionSha256: routine.definitionSha256,
            },
          };
        if (
          change.kind === 'update' &&
          target !== undefined &&
          !isBotPlacementChange(change) &&
          target.revision !== change.expectedRevision
        )
          throw new BotProposalError('revision_conflict', {
            currentRevision: target.revision,
          });
        const open = tx.records.filter((record) => record.state === 'open');
        if (
          open.length >= BOT_PROPOSAL_MAX_OPEN ||
          open.filter((record) => sameChat(record.proposer, proposer)).length >=
            BOT_PROPOSAL_MAX_OPEN_PER_CHAT
        )
          throw new BotProposalError('quota_exceeded');
        await assertTurnCurrent();
        const record: BotProposalRecord = {
          proposalId: dependencies.newProposalId(),
          state: 'open',
          proposer,
          requestKey: scopedKey,
          fingerprint,
          change: stored,
          createdAt: tx.now.toISOString(),
          expiresAt: new Date(
            tx.now.getTime() + BOT_PROPOSAL_TTL_MS,
          ).toISOString(),
          acceptStartedAt: null,
          closedAt: null,
          result: null,
        };
        await tx.write([...tx.records, record]);
        const covered = async (): Promise<boolean> =>
          tx.alwaysAllow &&
          botProposalChangeDecision(await governedChange(stored), {
            alwaysAllow: tx.alwaysAllow,
            unattended: await unattended(proposer),
          }) === 'apply';
        let checkedSinceCovered = false;
        const assertTurnCurrentForAccept = (): void | Promise<void> => {
          checkedSinceCovered = true;
          return assertTurnCurrent();
        };
        const asks = async (): Promise<BotProposalProposeResult> => {
          const card = { proposalId: record.proposalId, applied: null };
          if (
            signal === undefined &&
            !remoteStopped &&
            asyncAssertCurrent &&
            !checkedSinceCovered
          ) {
            try {
              await assertTurnCurrent();
            } catch {}
          }
          if (!stopped()) return card;
          try {
            await tx.write(
              tx.records.filter(
                ({ proposalId }) => proposalId !== record.proposalId,
              ),
            );
          } catch {
            return card;
          }
          throw new BotProposalError('turn_stopped');
        };
        if (!(await covered())) return asks();
        try {
          const applied = await acceptInTx(tx, record, {
            by: 'standing_choice',
            covered,
            assertTurnCurrent: assertTurnCurrentForAccept,
          });
          return { proposalId: record.proposalId, applied };
        } catch (error) {
          return error instanceof SaveNotAdmitted ||
            error instanceof StandingChoiceUnavailable
            ? asks()
            : {
                proposalId: record.proposalId,
                applied: null,
                ...savedPartOf(record.proposalId),
              };
        }
      });
    },

    async get(proposalId) {
      return dependencies.store.run((tx) =>
        Promise.resolve(
          tx.records.find((record) => record.proposalId === proposalId),
        ),
      );
    },

    async accept(proposalId, options = {}) {
      requireEnabled();
      return dependencies.store.run((tx) =>
        acceptInTx(tx, requireOpen(tx.records, proposalId), {
          by: 'person',
          alwaysAllow: options.alwaysAllow === true,
        }),
      );
    },

    async decline(proposalId) {
      requireEnabled();
      await dependencies.store.run(async (tx) => {
        const record = requireOpen(tx.records, proposalId);
        if (record.acceptStartedAt !== null)
          throw new BotProposalError('accept_in_progress');
        await tx.write(
          replaced(
            tx.records,
            withNotice(
              {
                ...record,
                state: 'declined',
                closedAt: tx.now.toISOString(),
              },
              notice('declined', null, tx.now),
            ),
          ),
        );
      });
    },

    async setUp(proposalId) {
      requireEnabled();
      await dependencies.store.run(async (tx) => {
        const earlier = tx.records.find(
          (candidate) => candidate.proposalId === proposalId,
        );
        if (earlier?.change.kind === 'create' && earlier.state === 'accepted')
          return;
        const record = requireOpen(tx.records, proposalId);
        if (record.change.kind !== 'create')
          throw new BotProposalError('invalid_input');
        if (record.acceptStartedAt !== null)
          throw new BotProposalError('accept_in_progress');
        const botId =
          (await dependencies.botCreatedForSetUp?.(proposalId)) ?? null;
        if (botId === null) throw new BotProposalError('unknown_bot');
        const { bot } = await dependencies
          .runtime()
          .query('core.bots.get', { botId }, { caller });
        if (botArchiveLifecycle(bot) !== 'active')
          throw new BotProposalError('unknown_bot');
        await tx.write(
          replaced(tx.records, {
            ...record,
            state: 'accepted',
            closedAt: tx.now.toISOString(),
            acceptWrite: null,
            acceptBase: null,
            saved: undefined,
            result: { botId: bot.botId, revision: bot.revision },
            lastRefusal: null,
            acceptedBy: 'person',
          }),
        );
      });
    },

    async undo(proposalId) {
      requireEnabled();
      await dependencies.store.run(async (tx) => {
        const record = tx.records.find(
          (candidate) => candidate.proposalId === proposalId,
        );
        if (record !== undefined && !botProposalOffersUndo(record))
          throw new BotProposalError('undo_gone');
        const entry = tx.undoEntries.find(
          (candidate) => candidate.proposalId === proposalId,
        );
        if (entry === undefined)
          throw new BotProposalError(
            tx.undoReadable ? 'undo_gone' : 'storage_failed',
          );
        if (entry.undo === null) return;
        if (newerBotChangeOverlaps(tx.undoEntries, entry))
          throw new BotProposalError('undo_changed');
        try {
          const bots = await dependencies.readVisibleBots();
          requireEnabled();
          const bot = bots.find(
            (candidate) =>
              candidate.botId === entry.botId &&
              candidate.createdAt === entry.botCreatedAt,
          );
          if (bot === undefined)
            throw new BotProposalError(
              bots.length === 0 ? 'storage_failed' : 'undo_gone',
            );
          if (
            entry.undo.kind === 'instructions' &&
            botArchiveLifecycle(bot) !== 'active'
          )
            throw new BotProposalError('undo_gone');
          if (entry.undo.kind === 'instructions') {
            await restoreBotInstructions(
              requireInstructions(),
              bot.botId,
              entry.undo,
            );
            await dependencies.onInstructionsChanged?.(bot.botId);
          } else await undoUpdate(proposalId, entry.undo, bot, bots);
        } catch (error) {
          throw undoFailure(error);
        }
        await tx.writeUndoEntries(
          tx.undoEntries.map((candidate) =>
            candidate.proposalId === proposalId
              ? { ...candidate, undo: null }
              : candidate,
          ),
        );
      });
    },

    async undoState(proposalId) {
      const entry = await dependencies.store.run((tx) =>
        Promise.resolve(
          tx.undoEntries.find(
            (candidate) => candidate.proposalId === proposalId,
          ),
        ),
      );
      if (entry === undefined) return null;
      return entry.undo === null ? 'undone' : 'available';
    },

    async offersAlwaysAllow(proposalId) {
      return dependencies.store.run(async (tx) => {
        const record = tx.records.find(
          (candidate) => candidate.proposalId === proposalId,
        );
        return (
          record?.state === 'open' &&
          record.acceptStartedAt === null &&
          !tx.alwaysAllow &&
          tx.alwaysAllowWritable &&
          botProposalChangeOffersAlwaysAllow(
            await governedChange(record.change),
          )
        );
      });
    },

    async alwaysAllowBotChanges() {
      requireEnabled();
      return dependencies.store.run((tx) => Promise.resolve(tx.alwaysAllow));
    },

    async setAlwaysAllowBotChanges(enabled, by = 'settings') {
      requireEnabled();
      await writeBotAlwaysAllow(dependencies.store, enabled, by);
    },
  };
}

export function writeBotAlwaysAllow(
  store: BotProposalStore,
  enabled: boolean,
  by: BotAlwaysAllowWriter,
): Promise<void> {
  return store.run(async (tx) => {
    if (tx.alwaysAllow !== enabled || !tx.alwaysAllowWritable)
      await tx.setAlwaysAllow(enabled, by);
  });
}

export function newBotProposalId(): string {
  return `bot_proposal_${randomUUID()}`;
}

export async function runBotProposalAnswer(
  service: Pick<BotProposalService, 'accept' | 'decline' | 'setUp' | 'undo'>,
  params: Exclude<BotProposalAnswerParams, { answer: 'set_always_allow' }>,
): Promise<BotProposalAnswerResult['error']> {
  try {
    switch (params.answer) {
      case 'accept':
        await service.accept(params.proposalId, {
          alwaysAllow: params.alwaysAllow === true,
        });
        break;
      case 'decline':
        await service.decline(params.proposalId);
        break;
      case 'set_up':
        await service.setUp(params.proposalId);
        break;
      case 'undo':
        await service.undo(params.proposalId);
        break;
    }
    return null;
  } catch (failure) {
    if (!(failure instanceof BotProposalError)) return 'try_again';
    if (failure.outcomeUnknown) return 'outcome_unknown';
    switch (failure.reason) {
      case 'undo_changed':
      case 'undo_gone':
        return failure.reason;
      case 'experiment_off':
      case 'not_found':
        return 'unavailable';
      case 'storage_failed':
      case 'chat_state_unavailable':
      case 'browser_profiles_unavailable':
        return 'try_again';
      case 'invalid_input':
        return params.answer === 'accept' && params.alwaysAllow === true
          ? 'try_again'
          : null;
      default:
        return null;
    }
  }
}
