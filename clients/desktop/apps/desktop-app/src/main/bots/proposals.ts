import { createHash, randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import { stableStringify } from '@canopy/protocol/plans';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { BOT_INSTRUCTIONS_MAX_LENGTH } from '@canopy/agent-actions/families/bots/actions';
import type { BotProposalStandingScope } from '@canopy/desktop-shared/lib/bot-proposals';
import {
  BOT_GRANTS,
  type BotRecord,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import {
  applyBotInstructionsEdit,
  BotInstructionsChangeError,
  saveBotInstructionsEdit,
  type BotInstructionsIo,
  type BotInstructionsWritePlan,
} from './instructions-change';
import {
  BOT_PROPOSAL_MAX_NOTICES,
  BOT_PROPOSAL_REFUSAL_REASONS,
  BotProposalError,
  type BotProposalAutoApply,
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
import { screenWakeCheckCommand } from '@canopy/protocol/bot-wake-check';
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

/**
 * Accepting acts as the person: the same principal as their own Bot settings
 * saves, so the registry's validation, revision fences and receipts apply.
 */
const PERSON_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-bot-proposals',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [BOT_GRANTS.read, BOT_GRANTS.write],
};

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
  runtime: () => Pick<DesktopCanopyDispatcher, 'instruction' | 'query'>;
  /** IDs for outcome notices owed to the chat (CAN-8133). */
  newNoticeId?: () => string;
  /**
   * The Bot instructions I/O of the settings editor (CAN-8696). Absent,
   * proposals that change instructions are refused.
   */
  instructions?: BotInstructionsIo;
  /**
   * Main's routines, for a Bot's wake check proposals (CAN-9816). Absent,
   * wake check proposals are refused.
   */
  wakeChecks?: BotWakeCheckIo;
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

/**
 * The one rule for "Don't ask again" (CAN-8702): the default Bot never takes
 * a standing choice. Its settings can't turn one off and it is never
 * recreated, so a choice for it could never be taken back. Every save and
 * every lookup of the choice goes through this.
 */
export function botMayHoldStandingChoice(botId: string): boolean {
  return botId !== APP_ADVISOR_BOT_ID;
}

/**
 * The kind of change a "Don't ask again" choice would cover (CAN-8925):
 * an instructions change, a pins and sidebar change, or a change of only
 * the name, description and avatar. A new Bot, and an update mixing
 * placement with other fields, have none and always ask.
 */
export function botProposalStandingScope(
  change: BotProposalChange,
): BotProposalStandingScope | null {
  if (change.kind === 'instructions') return 'instructions';
  if (change.kind !== 'update') return null;
  if (isBotPlacementChange(change)) return 'placement';
  const { name, description, glyph, ...others } = change.patch;
  return Object.values(others).every((value) => value === undefined) &&
    (name !== undefined || description !== undefined || glyph !== undefined)
    ? 'details'
    : null;
}

/** An entry's kind; entries from before CAN-8925 covered placement only. */
function entryScope(entry: BotProposalAutoApply): BotProposalStandingScope {
  return entry.scope ?? 'placement';
}

/** The change's Bot and kind, when a standing choice may cover it. */
function standingChoiceTarget(
  change: BotProposalChange,
): { botId: string; scope: BotProposalStandingScope } | null {
  const scope = botProposalStandingScope(change);
  return scope !== null &&
    change.kind !== 'create' &&
    botMayHoldStandingChoice(change.botId)
    ? { botId: change.botId, scope }
    : null;
}

/**
 * The person's choice for this kind of change to this Bot, when it is still
 * the Bot it was for.
 */
function standingChoiceFor(
  autoApply: readonly BotProposalAutoApply[],
  bot: BotRecord | undefined,
  scope: BotProposalStandingScope | null,
): BotProposalAutoApply | undefined {
  if (
    scope === null ||
    bot === undefined ||
    !botMayHoldStandingChoice(bot.botId)
  )
    return undefined;
  return autoApply.find(
    (entry) =>
      entry.botId === bot.botId &&
      entry.botCreatedAt === bot.createdAt &&
      entryScope(entry) === scope,
  );
}

/** The standing choice no longer covers this proposal; its card waits. */
class StandingChoiceUnavailable extends Error {
  constructor() {
    super('standing_choice_unavailable');
    this.name = 'StandingChoiceUnavailable';
  }
}

/** How an accept was asked for. */
type AcceptMode =
  /** The person's Apply; `dontAskAgain` only with a change of one scope. */
  | { by: 'person'; dontAskAgain: boolean }
  /**
   * At once, under the person's standing choice for this kind of change to
   * this Bot (CAN-8702, CAN-8925).
   */
  | { by: 'standing_choice'; assertCurrent?: () => true };

export interface BotProposalProposeResult {
  proposalId: string;
  /**
   * Set when the proposal applied at once under the person's standing
   * choice for this kind of change to this Bot (CAN-8702, CAN-8925); null
   * when its card waits for them.
   */
  applied: BotProposalAcceptResult | null;
}

export interface BotProposalService {
  /** Records a proposal; changes no Bot. */
  propose(input: {
    proposer: BotProposer;
    change: BotProposalChangeRequest;
    /** The host's tool call id: a retry of the same call returns its proposal. */
    requestKey?: string;
    /** The caller's Bot-effect admission, re-checked just before the write. */
    assertCurrent?: () => true;
  }): Promise<BotProposalProposeResult>;
  get(proposalId: string): Promise<BotProposalRecord | undefined>;
  /**
   * The person's Create or Apply. Never reachable by an agent.
   * `dontAskAgain` (CAN-8702, CAN-8925): the card's checkbox, allowed only
   * for a change of one standing scope (never a new Bot); once the change
   * applies, later proposals of that kind for this Bot apply without a card.
   */
  accept(
    proposalId: string,
    options?: { dontAskAgain?: boolean },
  ): Promise<BotProposalAcceptResult>;
  /** The person's Not now. Never reachable by an agent. */
  decline(proposalId: string): Promise<void>;
  /**
   * Whether this Bot's proposals of this kind (pins and sidebar unless
   * named) apply without a card.
   */
  readAutoApply(
    botId: BotRecord['botId'],
    scope?: BotProposalStandingScope,
  ): Promise<boolean>;
  /**
   * Bot settings' Ask again: later proposals of this kind (every kind when
   * none is named) for this Bot get a card. Takes effect for every proposal
   * not yet applied. Never reachable by an agent.
   */
  revokeAutoApply(
    botId: BotRecord['botId'],
    scope?: BotProposalStandingScope,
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
 * one before it is not told twice, and a proposal owes at most a few.
 */
function withNotice(
  record: BotProposalRecord,
  notice: BotProposalNotice,
): BotProposalRecord {
  const notices = record.notices ?? [];
  const last = notices[notices.length - 1];
  if (
    notices.length >= BOT_PROPOSAL_MAX_NOTICES ||
    (notice.outcome === 'refused' &&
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
    return tell ? withNotice(kept, notice('refused', reason, now)) : kept;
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
      const normalized = name.toLowerCase();
      if (
        bots.some(
          (bot) =>
            bot.botId !== target?.botId &&
            bot.name.toLowerCase() === normalized,
        )
      )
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
   */
  async function apply(
    record: BotProposalRecord,
    resumed: boolean,
    keepWrite: (plan: BotInstructionsWritePlan) => Promise<void>,
  ): Promise<BotProposalAcceptResult> {
    const runtime = dependencies.runtime();
    // CAN-8702: a step's key covers every parameter it sends, so an attempt
    // that asks for something else (a newer base revision, a pin list over
    // pins changed meanwhile) never meets an earlier attempt's receipt and
    // its key_reused refusal. Each keyed write also checks a revision or has
    // fixed parameters, so a new key never writes twice.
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
          { caller: PERSON_CALLER },
        );
        if (botArchiveLifecycle(bot) !== 'active')
          throw new BotProposalError('unknown_bot');
        admitted.bot = bot;
      });
      if (outcome !== 'applied' && outcome !== 'already_applied')
        throw new BotProposalError(outcome);
      // A write that reports an outcome ran its admission first.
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
      await saveBotInstructionsEdit(
        requireInstructions(),
        change.botId,
        change.edit,
        {
          beforeWrite: keepWrite,
          // No kept plan: the earlier attempt stopped before any write.
          interrupted: resumed ? (record.acceptWrite ?? null) : null,
        },
      );
      const { bot } = await runtime.query(
        'core.bots.get',
        { botId: change.botId },
        { caller: PERSON_CALLER },
      );
      return {
        proposalId: record.proposalId,
        botId: bot.botId,
        revision: bot.revision,
      };
    }
    if (change.kind === 'create') {
      const { instructions, ...draft } = change.draft;
      const metadata = key('create', draft);
      const { bot } = await runtime.instruction(
        'core.bots.create',
        { ...draft, _meta: metadata },
        { caller: PERSON_CALLER, metadata },
      );
      if (instructions !== undefined) {
        // The New Bot dialog's write: the create above replays by its key,
        // and instructions already saved are not written again.
        const io = requireInstructions();
        const current = await io.read(bot.botId);
        if (current.content !== instructions)
          await io.save(bot.botId, {
            content: instructions,
            revision: current.revision,
          });
      }
      return {
        proposalId: record.proposalId,
        botId: bot.botId,
        revision: bot.revision,
      };
    }
    const { pins, ...fields } = change.patch;
    // CAN-8702: a pins and sidebar change writes over the revision read when
    // the accept started, kept on the record so a resumed accept replays the
    // same writes; any other change writes only over the revision proposed.
    const acceptBase =
      isBotPlacementChange(change) &&
      record.acceptBase !== undefined &&
      record.acceptBase !== null
        ? record.acceptBase
        : null;
    const baseRevision = acceptBase ?? change.expectedRevision;
    let bot: BotRecord | undefined;
    if (Object.values(fields).some((value) => value !== undefined)) {
      // A later accept of a pins and sidebar change, after this write landed
      // and the pins write was refused, starts over a newer revision, so its
      // key differs and it writes again. The write sets absolute sidebar
      // values, so applying it again is safe.
      const update = {
        botId: change.botId,
        expectedRevision: baseRevision,
        patch: fields,
      };
      const metadata = key('update', update);
      ({ bot } = await runtime.instruction(
        'core.bots.update',
        { ...update, _meta: metadata },
        { caller: PERSON_CALLER, metadata },
      ));
    }
    if (pins !== undefined) {
      // Set operations over the live pins, so a retry asks for the same list.
      const current =
        bot ??
        (
          await runtime.query(
            'core.bots.get',
            { botId: change.botId },
            { caller: PERSON_CALLER },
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
      ({ bot } = await runtime.instruction(
        'core.bots.pins.set',
        { ...pinsSet, _meta: metadata },
        { caller: PERSON_CALLER, metadata },
      ));
    }
    if (bot === undefined) throw new BotProposalError('invalid_input');
    return {
      proposalId: record.proposalId,
      botId: bot.botId,
      revision: bot.revision,
    };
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
   * Accepts one open proposal inside the store's transaction, so no other
   * answer, accept or Bot settings change to the standing choice interleaves.
   */
  async function acceptInTx(
    tx: BotProposalTransaction,
    initial: BotProposalRecord,
    mode: AcceptMode,
  ): Promise<BotProposalAcceptResult> {
    let record = initial;
    const resumed = record.acceptStartedAt !== null;
    const placement = isBotPlacementChange(record.change);
    const standing = standingChoiceTarget(record.change);
    // Refused before anything is read or written: the checkbox covers only
    // a change of one standing scope to a Bot other than the default one
    // (never a new Bot), and the standing choice nothing else.
    if (mode.by === 'person' && mode.dontAskAgain && standing === null)
      throw new BotProposalError('invalid_input');
    if (mode.by === 'standing_choice' && (resumed || standing === null))
      throw new StandingChoiceUnavailable();
    const tell = mode.by === 'person';
    // A started accept skips admission: it only finishes that attempt.
    if (!resumed) {
      const archived = await dependencies.readChatArchived(record.proposer);
      if (archived === null)
        throw new BotProposalError('chat_state_unavailable');
      if (archived) {
        const at = tx.now.toISOString();
        // No notice: nobody reads an archived chat (CAN-8133).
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
      let target: BotRecord | undefined;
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
        // CAN-8702: checked again just before the first write, inside the
        // transaction that Bot settings' Ask again also runs in, against
        // the Bot as it is now: a choice turned off, or one for an earlier
        // Bot under this ID, leaves the card for the person.
        if (
          standingChoiceFor(tx.autoApply, target, standing?.scope ?? null) ===
          undefined
        )
          throw new StandingChoiceUnavailable();
        mode.assertCurrent?.();
      }
      record = {
        ...record,
        acceptStartedAt: tx.now.toISOString(),
        acceptBase: placement && target !== undefined ? target.revision : null,
      };
      await tx.write(replaced(tx.records, record));
    }
    let result: BotProposalAcceptResult;
    try {
      result = await apply(record, resumed, async (plan) => {
        record = { ...record, acceptWrite: plan };
        await tx.write(replaced(tx.records, record));
      });
    } catch (error) {
      const failure = coreFailure(error);
      // A definite refusal: the proposal is open again. An update that
      // also changes pins may have applied its first write. Apply again is
      // fresh work but checks no revision of its own: a name, description
      // or avatar change replays that write by its key (the same base
      // revision), and the registry checks each write's revision, so only a
      // Bot changed by someone else refuses it. A pins and sidebar change
      // starts over the live revision instead. Each step's key covers its
      // parameters, so no attempt meets another's receipt.
      if (!failure.outcomeUnknown) {
        await tx
          .write(replaced(tx.records, refused(record, failure, tx.now, tell)))
          .catch(() => undefined);
      }
      throw failure;
    }
    const accepted: BotProposalRecord = {
      ...record,
      state: 'accepted',
      closedAt: tx.now.toISOString(),
      acceptWrite: null,
      acceptBase: null,
      result: { botId: result.botId, revision: result.revision },
      lastRefusal: null,
      acceptedBy: mode.by,
    };
    let autoApply: BotProposalAutoApply[] | undefined;
    if (mode.by === 'person' && mode.dontAskAgain && standing !== null) {
      // The choice is for this kind of change to the Bot just changed, as it
      // is now; a Bot deleted meanwhile gets none. Entries for Bots gone are
      // dropped with it.
      let bots: BotRecord[] = [];
      try {
        bots = await dependencies.readVisibleBots();
      } catch {
        bots = [];
      }
      const bot = bots.find((candidate) => candidate.botId === result.botId);
      // Entries no lookup honors (the default Bot's) are dropped as well.
      if (bot !== undefined && botMayHoldStandingChoice(bot.botId))
        autoApply = [
          ...tx.autoApply.filter(
            (entry) =>
              // This Bot's other kinds stay while it is the same Bot.
              (entry.botId !== bot.botId
                ? bots.some((candidate) => candidate.botId === entry.botId)
                : entry.botCreatedAt === bot.createdAt &&
                  entryScope(entry) !== standing.scope) &&
              botMayHoldStandingChoice(entry.botId),
          ),
          {
            botId: bot.botId,
            botCreatedAt: bot.createdAt,
            grantedAt: tx.now.toISOString(),
            proposalId: record.proposalId,
            scope: standing.scope,
          },
        ];
    }
    // A person's Apply of a new Bot is told to the chat, so it can offer the
    // Bot's first job (CAN-8700). An applied edit owes no notice: the card
    // already shows it applied, and a notice would start a turn with
    // nothing to do (CAN-8935). One applied under their standing choice
    // returns to the proposing call instead. Refusals still tell the chat.
    const wakesChat = tell && record.change.kind === 'create';
    await tx.write(
      replaced(
        tx.records,
        wakesChat
          ? withNotice(accepted, notice('accepted', null, tx.now))
          : accepted,
      ),
      autoApply,
    );
    return result;
  }

  return {
    async propose({ proposer, change, requestKey, assertCurrent }) {
      requireEnabled();
      const fingerprint = sha256(stableStringify(change) ?? 'null');
      const scopedKey =
        requestKey === undefined
          ? null
          : sha256(
              `${proposer.projectId}\0${proposer.worktreeId}\0${proposer.chatId}\0${requestKey}`,
            );
      return dependencies.store.run(async (tx) => {
        if (scopedKey !== null) {
          const earlier = tx.records.find(
            (record) => record.requestKey === scopedKey,
          );
          if (earlier !== undefined) {
            if (earlier.fingerprint !== fingerprint)
              throw new BotProposalError('idempotency_conflict');
            // A retried call hears what happened to its proposal.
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
            };
          }
        }
        // CAN-8702: only fresh work is checked against the Bots as they are
        // now, at the write: a Bot deleted, Bots turned off or the caller's
        // access lost since the call began stores nothing.
        let target: BotRecord | undefined;
        let routine: BotWakeCheckRoutine | undefined;
        try {
          ({ target, routine } = await validate(change, proposer));
        } catch (error) {
          // Bots turned off during the reads hide every Bot: say so instead.
          requireEnabled();
          throw error;
        }
        requireEnabled();
        // CAN-9816: a wake check keeps the routine as it was read here; the
        // accept writes only while it is still so.
        let stored: BotProposalChange;
        if (change.kind !== 'wake_check') stored = change;
        else if (routine === undefined)
          throw new BotProposalError('unknown_routine');
        else
          stored = {
            ...change,
            // Rule S: a digest of the check it replaces, never its text.
            base: {
              ifCommandSha256: wakeCheckCommandSha256(routine.ifCommand),
              definitionSha256: routine.definitionSha256,
            },
          };
        // A name, description or avatar change applies only to the Bot its
        // proposer read; a stale revision is refused now, with the current
        // one, so the agent can read the Bot again and propose in the same
        // turn. A pins and sidebar change applies over the Bot as it is.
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
        assertCurrent?.();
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
        // CAN-8702, CAN-8925: a change of a kind the person chose not to be
        // asked about for this Bot applies now, through the same accept and
        // admission as their Apply; anything that stops it leaves the card
        // for them. A new Bot never applies on its own.
        if (
          standingChoiceFor(
            tx.autoApply,
            target,
            botProposalStandingScope(stored),
          ) === undefined
        )
          return { proposalId: record.proposalId, applied: null };
        try {
          const applied = await acceptInTx(tx, record, {
            by: 'standing_choice',
            ...(assertCurrent === undefined ? {} : { assertCurrent }),
          });
          return { proposalId: record.proposalId, applied };
        } catch {
          return { proposalId: record.proposalId, applied: null };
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
      // Serialized with every other answer, so two accepts never race.
      return dependencies.store.run((tx) =>
        acceptInTx(tx, requireOpen(tx.records, proposalId), {
          by: 'person',
          dontAskAgain: options.dontAskAgain === true,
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

    async readAutoApply(botId, scope = 'placement') {
      requireEnabled();
      const entries = await dependencies.store.run((tx) =>
        Promise.resolve(tx.autoApply.filter((entry) => entry.botId === botId)),
      );
      if (entries.length === 0) return false;
      const bot = (await dependencies.readVisibleBots()).find(
        (candidate) => candidate.botId === botId,
      );
      return standingChoiceFor(entries, bot, scope) !== undefined;
    },

    async revokeAutoApply(botId, scope) {
      requireEnabled();
      // Without a scope every kind for this Bot is turned off.
      const revoked = (entry: BotProposalAutoApply): boolean =>
        entry.botId === botId &&
        (scope === undefined || entryScope(entry) === scope);
      await dependencies.store.run(async (tx) => {
        if (!tx.autoApply.some(revoked)) return;
        await tx.write(
          tx.records,
          tx.autoApply.filter((entry) => !revoked(entry)),
        );
      });
    },
  };
}

export function newBotProposalId(): string {
  return `bot_proposal_${randomUUID()}`;
}

export function newBotProposalNoticeId(): string {
  return `bot-proposal-notice-${randomUUID()}`;
}
