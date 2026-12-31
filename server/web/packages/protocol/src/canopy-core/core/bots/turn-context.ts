import { z } from 'zod';
import { canopyJsonValueSchemaWithin } from '../../errors';
import { servedRevisionGated } from '../../served-revision-gate';
import { BotTurnOriginsSchema } from './approvals';

const IdSchema = z.string().min(1).max(512);
const PROMPT_MAX = 262_144;

export const BOT_TURN_AGENTS = [
  'claude',
  'codex',
  'cursor',
  'opencode',
  'copilot',
] as const;
export type BotTurnAgent = (typeof BOT_TURN_AGENTS)[number];
export const BOT_TURN_AGENTS_CONTEXT_REVISION = 2 as const;
export const COPILOT_BOT_CONTEXT_REVISION = 3 as const;

export function namesFirstBotAgents(
  agent: BotTurnAgent,
): agent is 'claude' | 'codex' {
  return agent === 'claude' || agent === 'codex';
}

export function botContextRevision(agent: BotTurnAgent): 1 | 2 | 3 {
  if (namesFirstBotAgents(agent)) return 1;
  return agent === 'copilot'
    ? COPILOT_BOT_CONTEXT_REVISION
    : BOT_TURN_AGENTS_CONTEXT_REVISION;
}

const OLDER_APP_GOLDEN =
  'apps/core-daemon/src/__tests__/bot-turn-launch-suite.ts :: asks an app that knows only the first two agents about no other Bot';
const LATER_BOT_AGENT = {
  revision: BOT_TURN_AGENTS_CONTEXT_REVISION,
  golden: OLDER_APP_GOLDEN,
};

export const BotTurnContextRequestSchema = z.strictObject({
  chat: z.strictObject({
    projectId: IdSchema,
    worktreeId: IdSchema,
    chatId: IdSchema,
  }),
  messageId: IdSchema,
  harness: servedRevisionGated(z.enum(BOT_TURN_AGENTS), {
    cursor: LATER_BOT_AGENT,
    opencode: LATER_BOT_AGENT,
    copilot: {
      revision: COPILOT_BOT_CONTEXT_REVISION,
      golden:
        'apps/core-daemon/src/__tests__/copilot-turns-suite.ts :: asks an app that knows no Copilot Bots for no Copilot Bot instructions',
    },
  }),
  model: z.string().min(1).max(512),
  providerSessionId: IdSchema.nullable(),
  startedByPerson: z.boolean(),
  ambient: z.boolean(),
  origins: BotTurnOriginsSchema,
  userText: z.string().max(PROMPT_MAX),
});

const JoinKeySchema = z.string().min(1).max(128).nullable();

export const BotTurnJoinRequestSchema = z.strictObject({
  joins: z.literal(true),
  chat: BotTurnContextRequestSchema.shape.chat,
  harness: BotTurnContextRequestSchema.shape.harness,
});

export const BotTurnJoinSchema = z.strictObject({ joinKey: JoinKeySchema });

export const BotTurnToolDefinitionSchema = z.strictObject({
  key: z.string().min(1).max(128),
  name: z.string().min(1).max(128),
  description: z.string().max(65_536),
  inputSchema: canopyJsonValueSchemaWithin(524_288),
});
export type BotTurnToolDefinition = z.output<
  typeof BotTurnToolDefinitionSchema
>;

export const BotTurnRefusalSchema = z.strictObject({
  refusal: z.string().min(1).max(4_096),
});

export const BotTurnContextSchema = z.strictObject({
  systemPromptAppend: z.string().min(1).max(PROMPT_MAX),
  globalInstructionsBlock: z.string().max(PROMPT_MAX).nullable(),
  turnBlock: z.string().max(PROMPT_MAX).nullable(),
  guidance: z.string().max(PROMPT_MAX).nullable(),
  memory: z.string().max(PROMPT_MAX).nullable(),
  tools: z.array(BotTurnToolDefinitionSchema).max(64),
  joinKey: JoinKeySchema,
});

export type BotTurnContextRequest = z.output<
  typeof BotTurnContextRequestSchema
>;
export type BotTurnContext = z.output<typeof BotTurnContextSchema>;
export type BotTurnJoinRequest = z.output<typeof BotTurnJoinRequestSchema>;
export type BotTurnRefusal = z.output<typeof BotTurnRefusalSchema>;
