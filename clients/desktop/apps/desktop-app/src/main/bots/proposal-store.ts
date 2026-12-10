import { readFile, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { isStorageOutcomeUnknownError } from '@canopy/core-runtime/storage';
import { BotIdSchema } from '@canopy/protocol/canopy-core';
import {
  botInstructionsEditSchema,
  botProposalDraftSchema,
  botProposalPatchSchema,
  botWakeCheckAutomationIdSchema,
  botWakeCheckCommandSchema,
} from '@canopy/agent-actions/families/bots/actions';
import {
  BOT_PROPOSAL_REFUSAL_REASONS,
  BOT_PROPOSAL_STANDING_SCOPES,
} from '@canopy/desktop-shared/lib/bot-proposals';
import { writeFileAtomically } from '../lib/atomic-file';

/**
 * Bot proposals (CAN-8128): changes an agent proposed with bots.propose that
 * the person accepts or declines. One main-owned JSON file beside the Bot
 * registry, written atomically by this store alone, serialized in process.
 */
const PROPOSALS_VERSION = 1;
/**
 * Rule V (CAN-9816): a file holding a kind of change older builds don't
 * know (a wake check) is written under this version, so those builds take
 * their newer-version path and keep the file intact instead of setting it
 * aside. Both versions are read; a file without such a change stays at 1.
 */
const PROPOSALS_WAKE_CHECK_VERSION = 2;
/** Closed proposals are kept this long, for idempotent answers. */
const CLOSED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CLOSED_PROPOSALS = 200;

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const timestamp = z.iso.datetime({ offset: true });

export const BotProposalIdSchema = z
  .string()
  .regex(
    /^bot_proposal_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );

export {
  BOT_PROPOSAL_REFUSAL_REASONS,
  type BotProposalRefusalReason,
} from '@canopy/desktop-shared/lib/bot-proposals';

/** Outcome notices one proposal may owe its chat; repeats are not recorded. */
export const BOT_PROPOSAL_MAX_NOTICES = 8;

/** Also the chat message ID the notice is delivered under. */
export const BotProposalNoticeIdSchema = z
  .string()
  .regex(
    /^bot-proposal-notice-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );

/** The calling agent and chat, captured by the host, never by the caller. */
const BotProposerSchema = z.strictObject({
  kind: z.enum(['project_agent', 'app_advisor']),
  projectId: z.string().min(1),
  worktreeId: z.string().min(1),
  chatId: z.string().min(1),
});

/**
 * CAN-9816: a wake check (the routine's If Command) a Bot proposed for one
 * of its own routines, as stored and as the person approves it. `ifCommand`
 * is the proposed check verbatim, null to remove it; it passed the secret
 * screen (rule S). `base` is the routine as the host read it when the
 * proposal was made, never from the agent: a digest of its check then (null
 * when it had none), never the check itself, and a digest of its definition
 * without the check. The accept writes only while both still hold.
 * Exported for shared Bots, which carry and re-screen the same shape.
 */
export const BotWakeCheckChangeSchema = z.strictObject({
  kind: z.literal('wake_check'),
  botId: BotIdSchema,
  automationId: botWakeCheckAutomationIdSchema,
  ifCommand: botWakeCheckCommandSchema.nullable(),
  base: z.strictObject({
    ifCommandSha256: hex64.nullable(),
    definitionSha256: hex64,
  }),
});
export type BotWakeCheckChange = z.output<typeof BotWakeCheckChangeSchema>;
/** A wake check as proposed, before the host reads the routine's base. */
export type BotWakeCheckRequest = Omit<BotWakeCheckChange, 'base'>;

const BotProposalChangeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('create'), draft: botProposalDraftSchema }),
  z.strictObject({
    kind: z.literal('update'),
    botId: BotIdSchema,
    expectedRevision: z.number().int().nonnegative(),
    patch: botProposalPatchSchema,
  }),
  /** CAN-8696: an instructions change a person didn't ask for directly. */
  z.strictObject({
    kind: z.literal('instructions'),
    botId: BotIdSchema,
    edit: botInstructionsEditSchema,
  }),
  BotWakeCheckChangeSchema,
]);

const BotProposalRecordSchema = z.strictObject({
  proposalId: BotProposalIdSchema,
  state: z.enum(['open', 'accepted', 'declined', 'expired']),
  proposer: BotProposerSchema,
  /** SHA-256 of the calling chat and its tool call, when the host had one. */
  requestKey: hex64.nullable(),
  fingerprint: hex64,
  change: BotProposalChangeSchema,
  createdAt: timestamp,
  expiresAt: timestamp,
  /** Set while an accept may have written the Bot; it then ignores expiry. */
  acceptStartedAt: timestamp.nullable(),
  /**
   * CAN-8696: what an instructions accept is about to write, by digest, kept
   * just before the write. A resumed accept finishes when the saved text is
   * its result and applies the edit only when the text is still what it read.
   */
  acceptWrite: z
    .strictObject({ beforeSha256: hex64, afterSha256: hex64 })
    .nullable()
    .optional(),
  /**
   * CAN-8702: the Bot revision a pins and sidebar accept writes against,
   * read when the accept starts and kept before its first write, so a
   * resumed accept replays the same writes. Cleared with `acceptStartedAt`.
   */
  acceptBase: z.number().int().nonnegative().nullable().optional(),
  /**
   * CAN-8702: who applied an accepted proposal. `standing_choice`: it
   * applied at once because the person chose not to be asked again about
   * this kind of change to this Bot. Absent on older records: the person.
   */
  acceptedBy: z.enum(['person', 'standing_choice']).optional(),
  closedAt: timestamp.nullable(),
  result: z
    .strictObject({ botId: BotIdSchema, revision: z.number().int() })
    .nullable(),
  /**
   * CAN-8133: the last definite refusal of the person's accept, so a reopened
   * card shows why. Optional: files written before it still parse.
   */
  lastRefusal: z
    .strictObject({
      reason: z.enum(BOT_PROPOSAL_REFUSAL_REASONS),
      at: timestamp,
    })
    .nullable()
    .optional(),
  /**
   * CAN-8133: outcomes owed to the proposing chat, each told once. Written
   * with the answer it reports; `deliveredAt` is set after the chat holds it.
   */
  notices: z
    .array(
      z.strictObject({
        noticeId: BotProposalNoticeIdSchema,
        outcome: z.enum(['accepted', 'declined', 'refused']),
        reason: z.enum(BOT_PROPOSAL_REFUSAL_REASONS).nullable(),
        createdAt: timestamp,
        deliveredAt: timestamp.nullable(),
        /** True when the chat could not take it (gone or read-only). */
        skipped: z.boolean().optional(),
      }),
    )
    .max(BOT_PROPOSAL_MAX_NOTICES)
    .optional(),
});

/**
 * Bots whose proposals of one kind apply without a card (CAN-8702,
 * CAN-8925). Only the person's own Apply with "Don't ask again" checked adds
 * one; Bot settings removes it. `botCreatedAt` ties it to that Bot, so a Bot
 * made later under the same ID never inherits it.
 */
export const BOT_PROPOSAL_MAX_AUTO_APPLY = 500;

const BotProposalAutoApplySchema = z.strictObject({
  botId: BotIdSchema,
  botCreatedAt: timestamp,
  grantedAt: timestamp,
  /** The proposal whose Apply turned it on. */
  proposalId: BotProposalIdSchema,
  /**
   * CAN-8925: the kind of change it covers. Absent on entries written
   * before it: pins and sidebar placement, the only kind CAN-8702 had.
   */
  scope: z.enum(BOT_PROPOSAL_STANDING_SCOPES).optional(),
});

const BotProposalFileSchema = z.strictObject({
  version: z.union([
    z.literal(PROPOSALS_VERSION),
    z.literal(PROPOSALS_WAKE_CHECK_VERSION),
  ]),
  proposals: z.array(BotProposalRecordSchema),
  /** Optional: files written before CAN-8702 still parse. */
  autoApply: z
    .array(BotProposalAutoApplySchema)
    .max(BOT_PROPOSAL_MAX_AUTO_APPLY)
    .optional(),
});

/** Narrows an agent's parsed change to the registry's ID types. */
export function parseBotProposalChange(
  value: unknown,
): BotProposalChange | null {
  const parsed = BotProposalChangeSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export type BotProposer = z.output<typeof BotProposerSchema>;
export type BotProposalChange = z.output<typeof BotProposalChangeSchema>;
/**
 * A change as an agent proposes it: a wake check before the host adds the
 * routine's base (CAN-9816); every other kind as it is stored.
 */
export type BotProposalChangeRequest =
  | Exclude<BotProposalChange, { kind: 'wake_check' }>
  | BotWakeCheckRequest;
export type BotProposalRecord = z.output<typeof BotProposalRecordSchema>;
export type BotProposalAutoApply = z.output<typeof BotProposalAutoApplySchema>;
export type BotProposalNotice = NonNullable<
  BotProposalRecord['notices']
>[number];

export type BotProposalFailure =
  | 'experiment_off'
  | 'not_found'
  | 'accepted'
  | 'declined'
  | 'expired'
  | 'accept_in_progress'
  | 'quota_exceeded'
  | 'idempotency_conflict'
  | 'chat_state_unavailable'
  | 'unknown_bot'
  | 'name_conflict'
  | 'invalid_input'
  | 'unknown_project'
  | 'default_bot_protected'
  | 'revision_conflict'
  | 'instructions_changed'
  | 'instructions_too_long'
  | 'unknown_routine'
  | 'not_own_routine'
  | 'routine_changed'
  | 'wake_check_secret'
  /** Rule D: invisible or bidirectional characters in the command. */
  | 'wake_check_invisible'
  /** Rule V′: empty or only whitespace; only null removes a check. */
  | 'wake_check_blank'
  | 'wake_check_too_long'
  | 'wake_check_unchanged'
  | 'storage_failed';

export class BotProposalError extends Error {
  /** True when a Bot or proposal write may have landed before it failed. */
  readonly outcomeUnknown: boolean;
  /** A `revision_conflict` at propose time: the Bot's revision now (CAN-8702). */
  readonly currentRevision: number | null;

  constructor(
    readonly reason: BotProposalFailure,
    options: {
      readonly outcomeUnknown?: boolean;
      readonly currentRevision?: number;
    } = {},
  ) {
    super(reason);
    this.name = 'BotProposalError';
    this.outcomeUnknown = options.outcomeUnknown ?? false;
    this.currentRevision = options.currentRevision ?? null;
  }
}

export interface BotProposalTransaction {
  /** Current proposals, with lapsed ones already marked expired. */
  readonly records: readonly BotProposalRecord[];
  /** Bots whose pin and sidebar proposals apply without a card (CAN-8702). */
  readonly autoApply: readonly BotProposalAutoApply[];
  readonly now: Date;
  /**
   * Durably replaces every proposal, and the auto-apply list when given
   * (otherwise it stays as it is); refused while Bots are off.
   */
  write(
    next: readonly BotProposalRecord[],
    autoApply?: readonly BotProposalAutoApply[],
  ): Promise<void>;
}

export interface BotProposalStore {
  /** Runs `operation` alone: no other read or write of the file interleaves. */
  run<T>(operation: (tx: BotProposalTransaction) => Promise<T>): Promise<T>;
}

export interface BotProposalStoreDependencies {
  filePath: string;
  now: () => Date;
  isEnabled: () => boolean;
  log: (message: string, error: unknown) => void;
  readFile?: (filePath: string) => Promise<string>;
  rename?: (oldPath: string, newPath: string) => Promise<void>;
  writeAtomically?: (filePath: string, contents: string) => Promise<void>;
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? error.code
    : undefined;
}

/**
 * Lapses open proposals past their expiry (unless an accept already started)
 * and drops closed ones older than the retention window, newest kept.
 */
function normalize(
  records: readonly BotProposalRecord[],
  now: Date,
): BotProposalRecord[] {
  const nowMs = now.getTime();
  const swept = records.map((record) =>
    record.state === 'open' &&
    record.acceptStartedAt === null &&
    Date.parse(record.expiresAt) <= nowMs
      ? { ...record, state: 'expired' as const, closedAt: record.expiresAt }
      : record,
  );
  const closed = swept
    .filter(
      (record) =>
        record.state !== 'open' &&
        Date.parse(record.closedAt ?? record.createdAt) >=
          nowMs - CLOSED_RETENTION_MS,
    )
    .slice(-MAX_CLOSED_PROPOSALS);
  const kept = new Set(closed.map((record) => record.proposalId));
  return swept.filter(
    (record) => record.state === 'open' || kept.has(record.proposalId),
  );
}

export function createBotProposalStore(
  dependencies: BotProposalStoreDependencies,
): BotProposalStore {
  const read =
    dependencies.readFile ??
    ((filePath: string): Promise<string> => readFile(filePath, 'utf8'));
  const move =
    dependencies.rename ??
    ((oldPath: string, newPath: string): Promise<void> =>
      rename(oldPath, newPath));
  const atomicWrite =
    dependencies.writeAtomically ??
    ((filePath: string, contents: string): Promise<void> =>
      writeFileAtomically(filePath, contents, { mode: 0o600, durable: true }));

  let records: BotProposalRecord[] = [];
  let autoApply: BotProposalAutoApply[] = [];
  let loaded = false;
  // 'retry': unreadable now, reread next time. 'permanent': a newer version.
  let readOnly: 'retry' | 'permanent' | null = null;
  let queue: Promise<void> = Promise.resolve();

  function log(message: string, error: unknown): void {
    try {
      dependencies.log(message, error);
    } catch {
      // Logging must not change whether a write is safe.
    }
  }

  function requireEnabled(): void {
    let enabled: boolean;
    try {
      enabled = dependencies.isEnabled();
    } catch (error) {
      log('Could not evaluate the Bot experiment', error);
      throw new BotProposalError('storage_failed');
    }
    if (!enabled) throw new BotProposalError('experiment_off');
  }

  async function load(): Promise<void> {
    if (readOnly === 'permanent' || (loaded && readOnly === null)) return;
    let contents: string;
    try {
      contents = await read(dependencies.filePath);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        records = [];
        autoApply = [];
        loaded = true;
        readOnly = null;
        return;
      }
      records = [];
      autoApply = [];
      readOnly = 'retry';
      log('Could not read Bot proposals', error);
      return;
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(contents);
    } catch {
      decoded = undefined;
    }
    const version: unknown =
      typeof decoded === 'object' && decoded !== null && 'version' in decoded
        ? decoded.version
        : undefined;
    if (typeof version === 'number' && version > PROPOSALS_WAKE_CHECK_VERSION) {
      records = [];
      autoApply = [];
      readOnly = 'permanent';
      log('Bot proposals use a newer version', new Error(String(version)));
      return;
    }
    const parsed = BotProposalFileSchema.safeParse(decoded);
    if (parsed.success) {
      records = parsed.data.proposals;
      autoApply = parsed.data.autoApply ?? [];
      loaded = true;
      readOnly = null;
      return;
    }
    // A corrupt file is set aside; proposals are disposable, Bots are not.
    try {
      const quarantine = join(
        dirname(dependencies.filePath),
        `bot-proposals.corrupt-${dependencies.now().getTime()}.json`,
      );
      await move(dependencies.filePath, quarantine);
      log('Set aside corrupt Bot proposals', parsed.error);
      // The auto-apply choices go with it: the person is asked again.
      records = [];
      autoApply = [];
      loaded = true;
      readOnly = null;
    } catch (error) {
      records = [];
      autoApply = [];
      readOnly = 'retry';
      log('Could not set aside corrupt Bot proposals', error);
    }
  }

  return {
    run<T>(operation: (tx: BotProposalTransaction) => Promise<T>): Promise<T> {
      const attempt = async (): Promise<T> => {
        requireEnabled();
        await load();
        const now = dependencies.now();
        const current = normalize(records, now);
        let view: readonly BotProposalRecord[] = current;
        const tx: BotProposalTransaction = {
          get records(): readonly BotProposalRecord[] {
            return view;
          },
          get autoApply(): readonly BotProposalAutoApply[] {
            return autoApply;
          },
          now,
          async write(next, nextAutoApply): Promise<void> {
            requireEnabled();
            if (readOnly !== null) throw new BotProposalError('storage_failed');
            const keptAutoApply = [...(nextAutoApply ?? autoApply)];
            if (keptAutoApply.length > BOT_PROPOSAL_MAX_AUTO_APPLY)
              throw new BotProposalError('quota_exceeded');
            const contents = `${JSON.stringify(
              {
                version: next.some(
                  (record) => record.change.kind === 'wake_check',
                )
                  ? PROPOSALS_WAKE_CHECK_VERSION
                  : PROPOSALS_VERSION,
                proposals: next,
                ...(keptAutoApply.length > 0
                  ? { autoApply: keptAutoApply }
                  : {}),
              },
              null,
              2,
            )}\n`;
            try {
              await atomicWrite(dependencies.filePath, contents);
            } catch (error) {
              // Reread before the next operation: the rename may have landed.
              loaded = false;
              log('Could not durably write Bot proposals', error);
              throw new BotProposalError('storage_failed', {
                outcomeUnknown: isStorageOutcomeUnknownError(error),
              });
            }
            records = [...next];
            autoApply = keptAutoApply;
            view = records;
          },
        };
        return operation(tx);
      };
      const result = queue.then(attempt, attempt);
      queue = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  };
}
