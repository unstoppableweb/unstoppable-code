import { z } from 'zod';

import {
  BotDecisionAnswerSchema,
  BotDecisionIdSchema,
  BotDecisionsListParamsSchema,
  BotDecisionsReadArtifactParamsSchema,
  type BotDecisionArtifactFormat,
  type BotDecisionView,
} from '../canopy-core/core/bots/decisions';
import { BotIdSchema } from '../canopy-core/core/bots/record';

export const MOBILE_BOT_DECISION_CHANNELS = {
  list: 'bots:decisions:list',
  answer: 'bots:decisions:answer',
  readArtifact: 'bots:decisions:read-artifact',
} as const;

export const RemoteBotDecisionsListRequestSchema = BotDecisionsListParamsSchema;
export type RemoteBotDecisionsListRequest = z.output<
  typeof RemoteBotDecisionsListRequestSchema
>;

export const RemoteBotDecisionsAnswerRequestSchema = z.strictObject({
  botId: BotIdSchema,
  decisionId: BotDecisionIdSchema,
  expectedRevision: z.int().min(1),
  requestKey: z.uuid(),
  answer: BotDecisionAnswerSchema,
});
export type RemoteBotDecisionsAnswerRequest = z.output<
  typeof RemoteBotDecisionsAnswerRequestSchema
>;

export const RemoteBotDecisionsReadArtifactRequestSchema =
  BotDecisionsReadArtifactParamsSchema;
export type RemoteBotDecisionsReadArtifactRequest = z.output<
  typeof RemoteBotDecisionsReadArtifactRequestSchema
>;

export type RemoteBotDecisionsListReply =
  | { readonly kind: 'ok'; readonly decisions: readonly BotDecisionView[] }
  | { readonly kind: 'off' }
  | { readonly kind: 'unavailable' };

export type RemoteBotDecisionsAnswerReply =
  | {
      readonly kind: 'ok';
      readonly decision: BotDecisionView;
      readonly delivery: 'delivered' | 'pending' | 'undeliverable';
    }
  | {
      readonly kind: 'refused';
      readonly reason:
        | 'revision_conflict'
        | 'decision_not_found'
        | 'not_open'
        | 'invalid_answer'
        | 'request_key_reused';
      readonly decision: BotDecisionView | null;
    }
  | { readonly kind: 'off' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'outcome_unknown' };

export type RemoteBotDecisionsReadArtifactReply =
  | {
      readonly kind: 'ok';
      readonly format: BotDecisionArtifactFormat;
      readonly content: string;
    }
  | {
      readonly kind: 'unreadable';
      readonly reason: 'not_found' | 'too_large' | 'unsupported';
    }
  | { readonly kind: 'off' }
  | { readonly kind: 'unavailable' };

const MOBILE_REQUESTS: ReadonlyMap<string, z.ZodType> = new Map<
  string,
  z.ZodType
>([
  [MOBILE_BOT_DECISION_CHANNELS.list, RemoteBotDecisionsListRequestSchema],
  [MOBILE_BOT_DECISION_CHANNELS.answer, RemoteBotDecisionsAnswerRequestSchema],
  [
    MOBILE_BOT_DECISION_CHANNELS.readArtifact,
    RemoteBotDecisionsReadArtifactRequestSchema,
  ],
]);

export function isBotDecisionChannel(channel: string): boolean {
  return MOBILE_REQUESTS.has(channel);
}

export function mobileBotDecisionArgsAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  const schema = MOBILE_REQUESTS.get(channel);
  return (
    schema !== undefined &&
    args.length === 1 &&
    schema.safeParse(args[0]).success
  );
}
