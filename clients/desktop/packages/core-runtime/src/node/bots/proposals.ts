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
  wakeCheckCommandSha256,
  wakeCheckWriteOutcome,
  type BotWakeCheckIo,
  type BotWakeCheckRoutine,
} from './wake-check';

/** A proposal lapses this long after it was made. */
export const BOT_PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * Open proposals one chat may hold. A person answers a handful of cards in a
 * conversation; more is an agent looping, and each one is a card to answer.
 */
export const BOT_PROPOSAL_MAX_OPEN_PER_CHAT = 5;
/** Open proposals across every chat, so many chats cannot fill the file. */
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

/** Narrow dispatcher surface a Bot proposal accept needs from core.bots.*. */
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

/** Registry refusals an accept passes on as they are. */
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
  /** Every live Bot while Bots are on (the registry's visibility read). */
  readVisibleBots: () => Promise<BotRecord[]>;
  /** Projects the proposer may discover; pins may name only these. */
  proposerProjectIds: (proposer: BotProposer) => Promise<ReadonlySet<string>>;
  /** Whether the proposing chat is archived; null when it can't be read. */
  readChatArchived: (proposer: BotProposer) => Promise<boolean | null>;
  runtime: () => BotProposalRuntime;
  /** Authority ID used on person-caller metadata; defaults to local-desktop. */
  authorityId?: string;
  /** IDs for outcome notices owed to the chat (CAN-8133). */
  newNoticeId?: () => string;
  /**
   * CAN-10626: the Bot the registry saved under this proposal's New Bot
   * setup key (`botProposalSetUpRegistryKey`), or null. Absent, a set-up
   * answer is refused.
   */
  botCreatedForSetUp?: (
    proposalId: string,
  ) => Promise<BotRecord['botId'] | null>;
  /**
   * The Bot instructions I/O of the settings editor (CAN-8696). Absent,
   * proposals that change instructions are refused.
   */
  instructions?: BotInstructionsIo;
  /**
   * Routines, for a Bot's wake check proposals (CAN-9816). Absent,
   * wake check proposals are refused.
   */
  wakeChecks?: BotWakeCheckIo;
  /**
   * Notified after an instructions proposal (or create with instructions)
   * completes, including interrupted-write recovery, so live sessions refresh.
   */
  onInstructionsChanged?: (botId: BotRecord['botId']) => void | Promise<void>;
  /**
   * CAN-9953: whether the proposing turn is a routine run or a watcher
   * follow-up. Nothing such a turn proposes applies without a card. Absent,
   * Always allow fails closed and asks.
   */
  isUnattendedTurn?: (proposer: BotProposer) => Promise<boolean>;
  /**
   * CAN-9953: whether the Bot owns a routine whose action a card-free change
   * may not steer; null when it can't be read. Absent, instructions ask.
   */
  botRunsElevatedRoutine?: (
    botId: BotRecord['botId'],
  ) => Promise<boolean | null>;
  /**
   * CAN-9960: runs `save` only while the Bot owns no such routine, and lets
   * no routine change in until it has ended. A host that holds the routines
   * from another process passes `stillHeld`, asked as the write is handed
   * over. Absent, instructions ask.
   */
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

/**
 * Whether a change only moves an existing Bot: its pins or its sidebar
 * placement (CAN-8702). Such a change applies over the Bot as it is when
 * the person clicks Apply, may apply without a card once the person chose
 * so, and needs no revision match. Any other field, including one added
 * later, keeps the revision check and the card.
 */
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

/** Always allow no longer covers this proposal; its card waits. */
class StandingChoiceUnavailable extends Error {
  constructor() {
    super('standing_choice_unavailable');
    this.name = 'StandingChoiceUnavailable';
  }
}

/**
 * CAN-9960: a card-free change was not handed over to be saved, because its
 * turn was stopped, its caller lost access or the permission it relied on no
 * longer holds. Thrown only before its first write: nothing was saved.
 */
class SaveNotAdmitted extends Error {
  constructor() {
    super('save_not_admitted');
    this.name = 'SaveNotAdmitted';
  }
}

/** Hands a change's write over; see `acceptInTx`. */
type HandOver = <T>(write: () => Promise<T>) => Promise<T>;

/** How an accept was asked for. */
type AcceptMode =
  /**
   * The person's Apply; `alwaysAllow` only for a change the rule allows
   * (CAN-9953).
   */
  | { by: 'person'; alwaysAllow: boolean }
  /**
   * At once, under the person's Always allow (CAN-9953).
   * `covered` is asked again just before the accept starts, and
   * `assertTurnCurrent` (CAN-9960: not stopped, access kept) as the change
   * is handed over to be saved.
   */
  | {
      by: 'standing_choice';
      covered: () => Promise<boolean>;
      assertTurnCurrent: () => void | Promise<void>;
    };

export interface BotProposalProposeResult {
  proposalId: string;
  /**
   * Set when the proposal applied at once under the person's Always allow
   * (CAN-9953); null when its card waits for them.
   */
  applied: BotProposalAcceptResult | null;
  /** CAN-9969: what was saved when only part of it could be applied so. */
  savedPart?: BotProposalSavedPart;
}

export interface BotProposalService {
  /** Records a proposal; changes no Bot. */
  propose(input: {
    proposer: BotProposer;
    change: BotProposalChangeRequest;
    /** The host's tool call id: a retry of the same call returns its proposal. */
    requestKey?: string;
    /** The caller's Bot-effect admission, re-checked just before the write. */
    assertCurrent?: () => true | Promise<true>;
    /**
     * CAN-9960: aborted once the proposing turn is stopped. A stopped turn
     * records no proposal and saves no change: `turn_stopped`. A change
     * already handed over to be saved is finished and reported.
     */
    signal?: AbortSignal;
  }): Promise<BotProposalProposeResult>;
  get(proposalId: string): Promise<BotProposalRecord | undefined>;
  /**
   * The person's Create or Apply. Never reachable by an agent.
   * `alwaysAllow` (CAN-9953): the card's Always allow, refused for a change
   * the rule doesn't allow; once the change applied, the switch is on.
   */
  accept(
    proposalId: string,
    options?: { alwaysAllow?: boolean },
  ): Promise<BotProposalAcceptResult>;
  /** The person's Not now. Never reachable by an agent. */
  decline(proposalId: string): Promise<void>;
  /**
   * CAN-10626: the person set an open create proposal up in the New Bot
   * setup. Closes it as accepted by the person with the Bot the registry
   * saved under the proposal's own create key (`botCreatedForSetUp`), never
   * one the caller names, writing nothing else: no Bot write, notice or
   * brief. A proposal closed already does nothing; one with no Bot under its
   * key is refused `unknown_bot` and stays open. Never reachable by an agent.
   */
  setUp(proposalId: string): Promise<void>;
  /**
   * CAN-9953: the person's Undo on a change that applied without a card, or
   * on the saved part of one they then closed (CAN-9969).
   * Restores what it replaced, or refuses and writes nothing: `undo_changed`
   * when something it changed was edited since, `undo_gone` when it can no
   * longer be undone. Undone already, it does nothing. Never reachable by an
   * agent.
   */
  undo(proposalId: string): Promise<void>;
  /** Whether Undo is offered for a change, or already done; null for none. */
  undoState(proposalId: string): Promise<'available' | 'undone' | null>;
  /**
   * CAN-9953: whether the card of an open proposal offers Always allow: the
   * rule allows its change, and the switch is off and can be turned on.
   */
  offersAlwaysAllow(proposalId: string): Promise<boolean>;
  /** CAN-9953: the person's Always allow Bot changes switch. */
  alwaysAllowBotChanges(): Promise<boolean>;
  /**
   * CAN-9953: sets the switch, by Settings unless a card is named. Takes
   * effect for the next decision; open cards stay cards. Never reachable by
   * an agent.
   */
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

/**
 * A proposal with one more outcome owed to its chat. A refusal repeating the
 * one before it is not told twice, unless it saved part of the change
 * (CAN-9969), and a proposal owes at most a few.
 */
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

/** An instructions edit that can't apply as written is a definite refusal. */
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

/** A core refusal is definite; anything else may have written. */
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
  const newNoticeId = dependencies.newNoticeId ?? newBotProposalNoticeId;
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
      noticeId: newNoticeId(),
      outcome,
      reason,
      createdAt: now.toISOString(),
      deliveredAt: null,
    };
  }

  /**
   * The proposal after a definite refusal: open, with the reason kept for
   * its card and told to its chat. Other failures leave it as it was.
   */
  function refused(
    record: BotProposalRecord,
    failure: BotProposalError,
    now: Date,
    /** False when no person answered: the agent hears it from its call. */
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

  /** CAN-9953: an unreadable turn counts as nobody watching. */
  async function unattended(proposer: BotProposer): Promise<boolean> {
    if (dependencies.isUnattendedTurn === undefined) return true;
    try {
      return await dependencies.isUnattendedTurn(proposer);
    } catch {
      return true;
    }
  }

  /** CAN-9953: what the Always allow rule sees of a stored change. */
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

  function requireWakeChecks(): BotWakeCheckIo {
    if (dependencies.wakeChecks === undefined)
      throw new BotProposalError('invalid_input');
    return dependencies.wakeChecks;
  }

  /**
   * CAN-9816: a wake check is proposed by the Bot's own chat, for a routine
   * this computer runs that is the Bot's, with no secret in the command.
   * A fresh proposal must change the check; an accept also needs the routine
   * as the proposal read it.
   */
  async function checkWakeCheck(
    change: Extract<
      BotProposalChangeRequest | BotProposalChange,
      { kind: 'wake_check' }
    >,
    proposer: BotProposer,
  ): Promise<BotWakeCheckRoutine> {
    if (botIdForProjectId(proposer.projectId) !== change.botId)
      throw new BotProposalError('not_own_routine');
    // Rules S‴ and D at propose: the one screen, before the routine is
    // read. An accept screens inside `wakeCheckWriteOutcome` (rule W), so
    // a check that already landed still finishes.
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

  /**
   * Checks a change against the registry now, as its proposer sees it, and
   * returns the Bot it changes (undefined for a create). It reads live Bot
   * state, so it runs only for fresh work: a retried propose or accept is
   * decided from what was stored first (CAN-8702).
   */
  async function validate(
    change: BotProposalChangeRequest | BotProposalChange,
    proposer: BotProposer,
  ): Promise<{
    target: BotRecord | undefined;
    /** The routine a wake check changes, as read now (CAN-9816). */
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
    if (change.kind === 'instructions') {
      // The edit must apply to the instructions as they are now.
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
      // The registry's rule (CAN-10062), so "Orchestrator" is refused here.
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

  /**
   * The person's save, keyed by the proposal so a retry finds its Bot.
   * `resumed`: an earlier accept of this proposal may have saved already.
   * `keepWrite` stores an instructions write's plan before it is made, so a
   * resumed accept compares the saved text with that plan.
   * `handOver` makes every Bot write, each with nothing to wait for between
   * its check and the write (CAN-9960). `landed` hears of each saved part
   * before the next write starts (CAN-9969), with what the change has
   * replaced so far on `target`, the Bot as it was read for the first write
   * (CAN-9953).
   */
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
      // Never card-free, so there is nothing to hand over (CAN-9960).
      // Rule A′ (CAN-9816): the write's own queue admits the Apply, on the
      // first attempt and every retry, before the routine is read, with the
      // full Bots gate every answer uses: Bots still on (`requireEnabled`,
      // which core.bots.get alone doesn't check: with Bots off it still
      // returns App Advisor), the Bot still there and active. The result
      // names the revision that admission saw. The routine and the command
      // (rule W: screened again, retries included) are checked again.
      // A holder: the admission below sets it inside the write's queue.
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
      // CAN-9952: the brief is sent after the accept, never to the registry,
      // so the create and its key stay what they were without one.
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
    /** What the change replaced, once `after` is saved. */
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
      // CAN-10694: the registry drops pins outside the Bot's scope. Undo
      // records what it kept, and brings back only what this proposal
      // removed, never a pin the registry dropped.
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

  /**
   * Restores what an update replaced (CAN-9953), as the person. Pins go
   * first: only that write can be refused for a project that is gone, and a
   * refusal must leave the Bot as it is. Each write's key covers every
   * parameter, so none meets an earlier attempt's receipt.
   */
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
      // The pins are back already, so this is never "can't be undone".
      if (plan.projectIds !== null)
        throw new BotProposalError('storage_failed');
      throw error;
    }
  }

  /** What a failed undo tells the person; anything unclear is tried again. */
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

  /**
   * CAN-9960: the one check a card-free change passes to be saved. It hands
   * `write` over only while the turn is current, with no wait in between.
   * `plainRoutinesOf` names the Bot that must own no elevated routine until
   * the write ends. The check never repeats the Always allow decision: the
   * routines' queue must not wait for this store, whose holder waits for it.
   */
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
      // The write's own failure is passed on; its outcome may be unknown.
      if (handed.over) throw error;
    }
    throw new SaveNotAdmitted();
  }

  /**
   * Accepts one open proposal inside the store's transaction, so no other
   * answer, accept or change to the Always allow switch interleaves.
   */
  async function acceptInTx(
    tx: BotProposalTransaction,
    initial: BotProposalRecord,
    mode: AcceptMode,
  ): Promise<BotProposalAcceptResult> {
    let record = initial;
    const resumed = record.acceptStartedAt !== null;
    const placement = isBotPlacementChange(record.change);
    // CAN-9953: Always allow only for a change the rule allows; refused
    // before anything is written.
    if (
      mode.by === 'person' &&
      mode.alwaysAllow &&
      !botProposalChangeOffersAlwaysAllow(await governedChange(record.change))
    )
      throw new BotProposalError('invalid_input');
    if (mode.by === 'standing_choice' && resumed)
      throw new StandingChoiceUnavailable();
    const tell = mode.by === 'person';
    // Set when only Always allow's rule covers a change it allows because
    // the Bot owns no elevated routine (CAN-9960).
    let plainRoutinesOf: string | null = null;
    let target: BotRecord | undefined;
    // A started accept skips admission: it only finishes that attempt.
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
        // CAN-9953: checked again just before the first write, inside the
        // transaction the Always allow switch is also written in.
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
    // CAN-9960: a card-free change is admitted at its first write. Once one
    // has landed the rest follow, so a Stop never leaves half a change; a
    // save that lost a race wrote nothing, so its retry is admitted again.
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
    /** Keeps what the person can take back; without it there is no Undo. */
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
    /** CAN-9969: the parts that landed so far, in this try or an earlier one. */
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
          // Kept before the next write, so whatever stops that one, the
          // record says this one landed.
          await tx.write(replaced(tx.records, record)).catch(() => {
            throw new BotProposalError('storage_failed', {
              outcomeUnknown: true,
            });
          });
        },
      );
    } catch (error) {
      if (error instanceof SaveNotAdmitted) {
        // Nothing was saved: the proposal is as it was before this attempt.
        await tx.write(replaced(tx.records, initial)).catch(() => undefined);
        throw error;
      }
      const savedMore =
        (record.saved?.length ?? 0) > (initial.saved?.length ?? 0);
      let failure = coreFailure(error);
      // CAN-9969: not a refusal when everything landed, nor when a resumed
      // accept failed for a reason that says nothing about its first try.
      if (
        (savedMore && rest() === 0) ||
        (resumed && refusalReason(failure) === null)
      )
        failure = new BotProposalError('storage_failed', {
          outcomeUnknown: true,
        });
      // Refused before any write answered: the first try may have landed.
      if (resumed && !failure.outcomeUnknown)
        record = { ...record, saved: record.saved ?? [] };
      if (!failure.outcomeUnknown || savedMore)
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
      // A later try of a name, description or avatar only replays the first
      // one's receipt, so it replaced nothing.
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
    // CAN-9952: a new Bot's brief is owed to its Primary chat in the same
    // write; the follow-up flush sends it before the notice tells the chat.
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
    // CAN-9953: a change nobody was asked about can be undone from its line.
    // The change stays applied, without Undo, if this write fails (the store
    // logs it).
    if (mode.by === 'standing_choice') await keepUndo();
    else if (initial.saved !== undefined)
      // The person applied all of it, so its saved part has no Undo left.
      await tx
        .writeUndoEntries(
          tx.undoEntries.filter(
            (entry) => entry.proposalId !== record.proposalId,
          ),
        )
        .catch(() => undefined);
    // CAN-9953: the person's Always allow on an offered card turns the
    // switch on once its change applied. The change stays applied if that
    // write fails (the store logs it); the switch stays off, so the next
    // change asks again.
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
        /** CAN-9969: what its record says was saved, for the agent's result. */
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
        // CAN-9953: a change the person chose not to be asked about applies
        // now, through the same accept and admission as their Apply; anything
        // that stops it leaves the card for them.
        const covered = async (): Promise<boolean> =>
          tx.alwaysAllow &&
          botProposalChangeDecision(await governedChange(stored), {
            alwaysAllow: tx.alwaysAllow,
            unattended: await unattended(proposer),
          }) === 'apply';
        // Nothing was saved, so the card waits for the person. A stopped
        // turn (CAN-9960) leaves no card either, unless it can't be removed:
        // then the chat hears of it, so the person can still answer it.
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
            } catch (error) {
              if (
                !(
                  error instanceof BotProposalError &&
                  error.reason === 'turn_stopped'
                )
              ) {
                // Non-stop admission errors (e.g. advisor_access_disabled)
                // keep the recorded card open for the person.
              }
            }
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
        // Closed already (a retry after a lost reply, or Apply): the view
        // names its Bot.
        if (earlier?.change.kind === 'create' && earlier.state === 'accepted')
          return;
        const record = requireOpen(tx.records, proposalId);
        if (record.change.kind !== 'create')
          throw new BotProposalError('invalid_input');
        if (record.acceptStartedAt !== null)
          throw new BotProposalError('accept_in_progress');
        // The one Bot of this proposal is what the registry saved under its
        // key (R-B6b), never what a caller remembers.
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
      // Serialized with every accept, so none interleaves with its writes.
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
          // Bots turned off during the read hide every Bot.
          requireEnabled();
          const bot = bots.find(
            (candidate) =>
              candidate.botId === entry.botId &&
              candidate.createdAt === entry.botCreatedAt,
          );
          // There is always a default Bot, so an empty list is a failed read.
          if (bot === undefined)
            throw new BotProposalError(
              bots.length === 0 ? 'storage_failed' : 'undo_gone',
            );
          // An archived Bot's home isn't written.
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
        // If this write fails the next Undo finds everything restored and
        // only marks it.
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

/** Sets the switch; one already set that way is not written again. */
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

export function newBotProposalNoticeId(): string {
  return `bot-proposal-notice-${randomUUID()}`;
}

/**
 * Runs the person's answer and returns its failure as the card shows it;
 * null when it went through or the proposal's own view says why it didn't.
 * The daemon and Electron's fallback both answer through this.
 */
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
        return 'try_again';
      case 'invalid_input':
        // The rule no longer allows the change, so nothing was saved and the
        // card read again offers only Apply.
        return params.answer === 'accept' && params.alwaysAllow === true
          ? 'try_again'
          : null;
      default:
        return null;
    }
  }
}
