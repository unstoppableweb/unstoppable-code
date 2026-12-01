import { createHash, randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import { stableStringify } from '@canopy/protocol/plans';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import {
  BOT_GRANTS,
  type BotRecord,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import {
  BOT_PROPOSAL_MAX_NOTICES,
  BOT_PROPOSAL_REFUSAL_REASONS,
  BotProposalError,
  type BotProposalChange,
  type BotProposalFailure,
  type BotProposalNotice,
  type BotProposalRecord,
  type BotProposalRefusalReason,
  type BotProposalStore,
  type BotProposer,
} from './proposal-store';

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
}

export interface BotProposalAcceptResult {
  proposalId: string;
  botId: BotRecord['botId'];
  revision: number;
}

export interface BotProposalService {
  /** Records a proposal; changes no Bot. */
  propose(input: {
    proposer: BotProposer;
    change: BotProposalChange;
    /** The host's tool call id: a retry of the same call returns its proposal. */
    requestKey?: string;
    /** The caller's Bot-effect admission, re-checked just before the write. */
    assertCurrent?: () => true;
  }): Promise<{ proposalId: string }>;
  get(proposalId: string): Promise<BotProposalRecord | undefined>;
  /** The person's Create or Apply. Never reachable by an agent. */
  accept(proposalId: string): Promise<BotProposalAcceptResult>;
  /** The person's Not now. Never reachable by an agent. */
  decline(proposalId: string): Promise<void>;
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

/** A core refusal is definite; anything else may have written. */
function coreFailure(error: unknown): BotProposalError {
  if (error instanceof BotProposalError) return error;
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
  ): BotProposalRecord {
    const reason = refusalReason(failure);
    const reopened = { ...record, acceptStartedAt: null };
    if (reason === null) return reopened;
    return withNotice(
      { ...reopened, lastRefusal: { reason, at: now.toISOString() } },
      notice('refused', reason, now),
    );
  }

  /** Checks a change against the registry now, as its proposer sees it. */
  async function validate(
    change: BotProposalChange,
    proposer: BotProposer,
  ): Promise<void> {
    const bots = await dependencies.readVisibleBots();
    const target =
      change.kind === 'update'
        ? bots.find((bot) => bot.botId === change.botId)
        : undefined;
    if (change.kind === 'update' && target === undefined)
      throw new BotProposalError('unknown_bot');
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
    if (pins.length === 0) return;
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
  }

  /** The person's save, keyed by the proposal so a retry finds its Bot. */
  async function apply(
    record: BotProposalRecord,
  ): Promise<BotProposalAcceptResult> {
    const runtime = dependencies.runtime();
    const key = (step: string): { idempotencyKey: string } => ({
      idempotencyKey: `bots.proposal:${record.proposalId}:${step}`,
    });
    const change = record.change;
    if (change.kind === 'create') {
      const metadata = key('create');
      const { bot } = await runtime.instruction(
        'core.bots.create',
        { ...change.draft, _meta: metadata },
        { caller: PERSON_CALLER, metadata },
      );
      return {
        proposalId: record.proposalId,
        botId: bot.botId,
        revision: bot.revision,
      };
    }
    const { pins, ...fields } = change.patch;
    let bot: BotRecord | undefined;
    if (Object.values(fields).some((value) => value !== undefined)) {
      const metadata = key('update');
      ({ bot } = await runtime.instruction(
        'core.bots.update',
        {
          botId: change.botId,
          expectedRevision: change.expectedRevision,
          patch: fields,
          _meta: metadata,
        },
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
      const metadata = key('pins');
      ({ bot } = await runtime.instruction(
        'core.bots.pins.set',
        {
          botId: change.botId,
          expectedRevision: bot?.revision ?? change.expectedRevision,
          projectIds,
          _meta: metadata,
        },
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

  return {
    async propose({ proposer, change, requestKey, assertCurrent }) {
      requireEnabled();
      await validate(change, proposer);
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
            return { proposalId: earlier.proposalId };
          }
        }
        const open = tx.records.filter((record) => record.state === 'open');
        if (
          open.length >= BOT_PROPOSAL_MAX_OPEN ||
          open.filter((record) => sameChat(record.proposer, proposer)).length >=
            BOT_PROPOSAL_MAX_OPEN_PER_CHAT
        )
          throw new BotProposalError('quota_exceeded');
        // Checked again at the write: a Bot deleted, Bots turned off or the
        // caller's access lost since the checks above stores nothing and gets
        // the same answer as those checks.
        if (change.kind === 'update') {
          const bots = await dependencies.readVisibleBots();
          requireEnabled();
          if (!bots.some((bot) => bot.botId === change.botId))
            throw new BotProposalError('unknown_bot');
        }
        assertCurrent?.();
        const record: BotProposalRecord = {
          proposalId: dependencies.newProposalId(),
          state: 'open',
          proposer,
          requestKey: scopedKey,
          fingerprint,
          change,
          createdAt: tx.now.toISOString(),
          expiresAt: new Date(
            tx.now.getTime() + BOT_PROPOSAL_TTL_MS,
          ).toISOString(),
          acceptStartedAt: null,
          closedAt: null,
          result: null,
        };
        await tx.write([...tx.records, record]);
        return { proposalId: record.proposalId };
      });
    },

    async get(proposalId) {
      return dependencies.store.run((tx) =>
        Promise.resolve(
          tx.records.find((record) => record.proposalId === proposalId),
        ),
      );
    },

    async accept(proposalId) {
      requireEnabled();
      // Serialized with every other answer, so two accepts never race.
      return dependencies.store.run(async (tx) => {
        let record = requireOpen(tx.records, proposalId);
        // A started accept skips admission: it only finishes that attempt.
        if (record.acceptStartedAt === null) {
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
          try {
            await validate(record.change, record.proposer);
          } catch (error) {
            if (
              error instanceof BotProposalError &&
              refusalReason(error) !== null
            )
              await tx
                .write(replaced(tx.records, refused(record, error, tx.now)))
                .catch(() => undefined);
            throw error;
          }
          record = { ...record, acceptStartedAt: tx.now.toISOString() };
          await tx.write(replaced(tx.records, record));
        }
        let result: BotProposalAcceptResult;
        try {
          result = await apply(record);
        } catch (error) {
          const failure = coreFailure(error);
          // A definite refusal: the proposal is open again. An update that
          // also changes pins may have applied its first write; a retry
          // replays that write by its key and asks again for the pins.
          if (!failure.outcomeUnknown) {
            await tx
              .write(replaced(tx.records, refused(record, failure, tx.now)))
              .catch(() => undefined);
          }
          throw failure;
        }
        await tx.write(
          replaced(
            tx.records,
            withNotice(
              {
                ...record,
                state: 'accepted',
                closedAt: tx.now.toISOString(),
                result: { botId: result.botId, revision: result.revision },
                lastRefusal: null,
              },
              notice('accepted', null, tx.now),
            ),
          ),
        );
        return result;
      });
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
  };
}

export function newBotProposalId(): string {
  return `bot_proposal_${randomUUID()}`;
}

export function newBotProposalNoticeId(): string {
  return `bot-proposal-notice-${randomUUID()}`;
}
