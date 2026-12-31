import { z } from 'zod';
import { BOT_ACTION_CLASS_IDS } from '../bot-decisions';
import {
  BOT_MODES,
  BotModeSchema,
  isBotModeAbove,
  type BotMode,
} from './bot-mode';

export const BOT_MODE_STEP_BLOCK_REASONS = [
  'needs_approval',
  'blocked',
  'unclassified',
  'mode_unavailable',
] as const;
export type BotModeStepBlockReason =
  (typeof BOT_MODE_STEP_BLOCK_REASONS)[number];

export function isBotModeStepBlockReason(
  value: string,
): value is BotModeStepBlockReason {
  return BOT_MODE_STEP_BLOCK_REASONS.some((reason) => reason === value);
}

export const BOT_MODE_STEP_ACTION_CLASSES = [
  ...BOT_ACTION_CLASS_IDS,
  'unclassified',
] as const;
export type BotModeStepActionClass =
  (typeof BOT_MODE_STEP_ACTION_CLASSES)[number];

export const BotModeStepBlockSchema = z.strictObject({
  reason: z.enum(BOT_MODE_STEP_BLOCK_REASONS),
  mode: BotModeSchema.nullable(),
  botId: z.string().min(1).max(256).nullable(),
  actionClass: z.enum(BOT_MODE_STEP_ACTION_CLASSES),
});
export type BotModeStepBlock = z.infer<typeof BotModeStepBlockSchema>;

export function parseBotModeStepBlock(
  value: unknown,
): BotModeStepBlock | undefined {
  const parsed = BotModeStepBlockSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export const BOT_MODE_RUN_FACTS_STEPS_MAX = 50;

export interface BotModeRunStep {
  readonly name: string;
  readonly actionClass: BotModeStepActionClass;
  readonly requiredMode: BotMode;
}

export interface BotModeRunFacts {
  readonly bots: readonly string[];
  readonly steps: readonly BotModeRunStep[];
  readonly checkedAtRun: number;
  readonly wholeRunCheckedAtRun?: true;
}

export type BotModeReadiness =
  | { readonly kind: 'ready' }
  | {
      readonly kind: 'checked-at-run';
      readonly count: number;
      readonly botId: string;
      readonly whole: boolean;
    }
  | {
      readonly kind: 'needs-mode';
      readonly botId: string;
      readonly mode: BotMode;
      readonly requiredMode: BotMode;
      readonly steps: readonly BotModeRunStep[];
      readonly checkedAtRun: number;
    }
  | { readonly kind: 'unknown' };

export function botModeReadiness(
  facts: BotModeRunFacts | undefined,
  modeOf: (botId: string) => BotMode | undefined,
): BotModeReadiness {
  if (facts === undefined || facts.bots.length === 0) return { kind: 'ready' };
  let lowest: { botId: string; mode: BotMode } | null = null;
  for (const botId of facts.bots) {
    const mode = modeOf(botId);
    if (mode === undefined) return { kind: 'unknown' };
    if (lowest === null || isBotModeAbove(lowest.mode, mode))
      lowest = { botId, mode };
  }
  if (lowest === null) return { kind: 'ready' };
  const { botId, mode } = lowest;
  const steps = facts.steps.filter((step) =>
    isBotModeAbove(step.requiredMode, mode),
  );
  if (steps.length > 0)
    return {
      kind: 'needs-mode',
      botId,
      mode,
      requiredMode: steps.reduce<BotMode>(
        (highest, step) =>
          isBotModeAbove(step.requiredMode, highest)
            ? step.requiredMode
            : highest,
        BOT_MODES[0],
      ),
      steps,
      checkedAtRun: facts.checkedAtRun,
    };
  if (facts.checkedAtRun > 0 || facts.wholeRunCheckedAtRun === true)
    return {
      kind: 'checked-at-run',
      count: facts.checkedAtRun,
      botId,
      whole: facts.wholeRunCheckedAtRun === true,
    };
  return { kind: 'ready' };
}
