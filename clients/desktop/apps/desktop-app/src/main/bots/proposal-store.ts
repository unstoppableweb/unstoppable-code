import { readFile, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { isStorageOutcomeUnknownError } from '@canopy/core-runtime/storage';
import { BotIdSchema } from '@canopy/protocol/canopy-core';
import {
  botProposalDraftSchema,
  botProposalPatchSchema,
} from '@canopy/agent-actions/families/bots/actions';
import { BOT_PROPOSAL_REFUSAL_REASONS } from '@canopy/desktop-shared/lib/bot-proposals';
import { writeFileAtomically } from '../lib/atomic-file';

/**
 * Bot proposals (CAN-8128): changes an agent proposed with bots.propose that
 * the person accepts or declines. One main-owned JSON file beside the Bot
 * registry, written atomically by this store alone, serialized in process.
 */
const PROPOSALS_VERSION = 1;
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

const BotProposalChangeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('create'), draft: botProposalDraftSchema }),
  z.strictObject({
    kind: z.literal('update'),
    botId: BotIdSchema,
    expectedRevision: z.number().int().nonnegative(),
    patch: botProposalPatchSchema,
  }),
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

const BotProposalFileSchema = z.strictObject({
  version: z.literal(PROPOSALS_VERSION),
  proposals: z.array(BotProposalRecordSchema),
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
export type BotProposalRecord = z.output<typeof BotProposalRecordSchema>;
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
  | 'storage_failed';

export class BotProposalError extends Error {
  /** True when a Bot or proposal write may have landed before it failed. */
  readonly outcomeUnknown: boolean;

  constructor(
    readonly reason: BotProposalFailure,
    options: { readonly outcomeUnknown?: boolean } = {},
  ) {
    super(reason);
    this.name = 'BotProposalError';
    this.outcomeUnknown = options.outcomeUnknown ?? false;
  }
}

export interface BotProposalTransaction {
  /** Current proposals, with lapsed ones already marked expired. */
  readonly records: readonly BotProposalRecord[];
  readonly now: Date;
  /** Durably replaces every proposal; refused while Bots are off. */
  write(next: readonly BotProposalRecord[]): Promise<void>;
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
        loaded = true;
        readOnly = null;
        return;
      }
      records = [];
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
    if (typeof version === 'number' && version > PROPOSALS_VERSION) {
      records = [];
      readOnly = 'permanent';
      log('Bot proposals use a newer version', new Error(String(version)));
      return;
    }
    const parsed = BotProposalFileSchema.safeParse(decoded);
    if (parsed.success) {
      records = parsed.data.proposals;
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
      records = [];
      loaded = true;
      readOnly = null;
    } catch (error) {
      records = [];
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
          now,
          async write(next): Promise<void> {
            requireEnabled();
            if (readOnly !== null) throw new BotProposalError('storage_failed');
            const contents = `${JSON.stringify(
              { version: PROPOSALS_VERSION, proposals: next },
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
