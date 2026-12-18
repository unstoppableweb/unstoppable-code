import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import { normalizeSlackInterestText } from './interest-profile';

/*
 * `core.slack.interestBlockList.*` (CAN-9910): the Slack interest terms the
 * person removed (CAN-9803, CAN-9847), kept on this computer so they never
 * sync again. The core daemon is the one writer of
 * `slack-interest-block-list.json`; Electron main reads and adds through
 * these operations only. Device-private: never add them to a cloud, Portal or
 * telemetry contract.
 */

/** Issued only to the launching desktop's own peer. */
export const CORE_SLACK_INTEREST_BLOCK_LIST_GRANTS = {
  read: 'core.slack.interestBlockList.read',
  write: 'core.slack.interestBlockList.write',
} as const;

/**
 * The most removed terms kept. Past it a removal is refused, never an
 * earlier one dropped: a profile holds at most 300 terms per sync.
 */
export const SLACK_INTEREST_BLOCK_LIST_MAX = 10_000;

/**
 * The longest key the file stores (`blocked`), as every version 2 reader
 * parses it; an add whose key would be longer is refused.
 */
export const SLACK_INTEREST_BLOCK_LIST_STORED_KEY_MAX = 1_024;

/**
 * The longest key a read answers: a stored raw text normalized again, which
 * NFKC can expand up to eighteen times.
 */
export const SLACK_INTEREST_BLOCK_LIST_KEY_MAX = 32_768;

/** How the block list names an agent: `orchestrator` or `bot:<botId>`. */
export const SlackInterestBlockListAgentSchema = z.string().min(1).max(256);

/**
 * The block list's key for an agent's label and a text, normalized now: the
 * desktop's profile build and the daemon's file read key terms alike.
 */
export function slackInterestBlockListKey(agent: string, text: string): string {
  return `${agent}\u0000${normalizeSlackInterestText(text)}`;
}

/** A raw removed text, normalized again on every read. */
export const SlackInterestBlockListTextSchema = z.string().min(1).max(1_024);

/**
 * The block list file (`slack-interest-block-list.json`), as the daemon reads
 * it: version 1 holds only `blocked` keys; version 2 adds each removal's
 * agent and raw text. A newer version is read but never written.
 */
export const SlackInterestBlockListFileSchema = z.object({
  version: z.number().int(),
  blocked: z.array(
    z.string().min(1).max(SLACK_INTEREST_BLOCK_LIST_STORED_KEY_MAX),
  ),
  removed: z
    .array(
      z.object({
        agent: SlackInterestBlockListAgentSchema,
        text: SlackInterestBlockListTextSchema,
      }),
    )
    .optional()
    .default([]),
});
export type SlackInterestBlockListFile = z.output<
  typeof SlackInterestBlockListFileSchema
>;

/**
 * `read`: every key the file blocks, its stored keys and its raw texts
 * normalized now. `unreadable`: nothing may be shared or removed until it is
 * readable again.
 */
export const CoreSlackInterestBlockListReadResultSchema = z.discriminatedUnion(
  'state',
  [
    z.strictObject({
      state: z.literal('read'),
      keys: z
        .array(z.string().min(1).max(SLACK_INTEREST_BLOCK_LIST_KEY_MAX))
        .max(2 * SLACK_INTEREST_BLOCK_LIST_MAX),
    }),
    z.strictObject({ state: z.literal('unreadable') }),
  ],
);
export type CoreSlackInterestBlockListReadResult = z.output<
  typeof CoreSlackInterestBlockListReadResultSchema
>;

export const CoreSlackInterestBlockListAddParamsSchema = z.strictObject({
  agent: SlackInterestBlockListAgentSchema,
  text: SlackInterestBlockListTextSchema,
});
export type CoreSlackInterestBlockListAddParams = z.output<
  typeof CoreSlackInterestBlockListAddParamsSchema
>;

/** `unchanged`: the term was already blocked; nothing was written. */
export const CoreSlackInterestBlockListAddResultSchema = z.strictObject({
  outcome: z.enum(['added', 'unchanged']),
});
export type CoreSlackInterestBlockListAddResult = z.output<
  typeof CoreSlackInterestBlockListAddResultSchema
>;

/** Why an add was refused before anything was written. */
export const SLACK_INTEREST_BLOCK_LIST_ERROR_CODES = {
  newer: 'core.slack.interestBlockList.newer',
  unreadable: 'core.slack.interestBlockList.unreadable',
  full: 'core.slack.interestBlockList.full',
} as const;

const common = {
  plane: 'core',
  domain: 'slack',
  version: 1,
  placement: 'core-only',
  // Adding a blocked key again changes nothing, so a retry lands the same state.
  idempotency: 'inherent',
  error: inherentOperationErrorSchema([
    SLACK_INTEREST_BLOCK_LIST_ERROR_CODES.newer,
    SLACK_INTEREST_BLOCK_LIST_ERROR_CODES.unreadable,
    SLACK_INTEREST_BLOCK_LIST_ERROR_CODES.full,
  ]),
} as const;

export const CORE_SLACK_INTEREST_BLOCK_LIST_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.slack.interestBlockList.read': defineCanopyQuery({
      ...common,
      requiredGrants: [CORE_SLACK_INTEREST_BLOCK_LIST_GRANTS.read],
      params: z.strictObject({}),
      result: CoreSlackInterestBlockListReadResultSchema,
    }),
  });

export const CORE_SLACK_INTEREST_BLOCK_LIST_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.slack.interestBlockList.add': defineCanopyInstruction({
      ...common,
      requiredGrants: [CORE_SLACK_INTEREST_BLOCK_LIST_GRANTS.write],
      params: CoreSlackInterestBlockListAddParamsSchema,
      result: CoreSlackInterestBlockListAddResultSchema,
    }),
  });
