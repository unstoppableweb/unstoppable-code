/**
 * Why a workflow step a Bot started did not run (CAN-10162 R5): the Bot
 * mode gate's structured answer, carried from the gate through the owner
 * protocol onto the stored step result, so every surface (a run, a toast, a
 * schedule) reads the reason without parsing the refusal's text. It never
 * carries step input. Pure: no I/O.
 *
 * It also holds the preflight's facts about a schedule (`BotModeRunFacts`):
 * the lowest mode each known step needs and the Bots a run carries, which a
 * surface reads against each Bot's current mode. The gate decides the same
 * steps the same way when they run.
 */
import { z } from 'zod';
import { BOT_ACTION_CLASS_IDS } from '../bot-decisions';
import {
  BOT_MODES,
  BotModeSchema,
  isBotModeAbove,
  type BotMode,
} from './bot-mode';

/**
 * - `needs_approval`: the mode asks the person first, and a step running in
 *   the background has no one to ask.
 * - `blocked`: the mode never allows this kind of step.
 * - `unclassified`: a step the gate doesn't know, allowed only on Autopilot.
 * - `mode_unavailable`: a Bot's mode couldn't be read, so only reads ran.
 */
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
  /** The mode that decided; null when it couldn't be read. */
  mode: BotModeSchema.nullable(),
  /**
   * The Bot whose current mode decided: the lowest of the run's Bots. Null
   * when no one Bot did (the set couldn't be read, or a mode couldn't).
   */
  botId: z.string().min(1).max(256).nullable(),
  actionClass: z.enum(BOT_MODE_STEP_ACTION_CLASSES),
});
export type BotModeStepBlock = z.infer<typeof BotModeStepBlockSchema>;

/** A stored block as read: a garbled value is no block (a genuine error). */
export function parseBotModeStepBlock(
  value: unknown,
): BotModeStepBlock | undefined {
  const parsed = BotModeStepBlockSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** The most steps one schedule's facts name. */
export const BOT_MODE_RUN_FACTS_STEPS_MAX = 50;

/** One step known before a run, with the lowest mode that lets it run alone. */
export interface BotModeRunStep {
  /** The step's name as the workflow shows it, else its id. */
  readonly name: string;
  readonly actionClass: BotModeStepActionClass;
  readonly requiredMode: BotMode;
}

/**
 * What the preflight knows about a schedule's runs before they start: the
 * Bots whose modes limit them, now, and the steps whose class is known from
 * the workflow alone. A nested workflow, or an action that only resolves
 * when the run starts, is `checkedAtRun`: the gate decides it then.
 */
export interface BotModeRunFacts {
  /** The Bots a run carries; empty means nothing limits it. */
  readonly bots: readonly string[];
  /** The known steps below Autopilot that need more than Read-only. */
  readonly steps: readonly BotModeRunStep[];
  /**
   * Steps whose class only the run itself can decide.
   */
  readonly checkedAtRun: number;
  /**
   * Nothing about its steps is known before it runs: its definition
   * couldn't be read, or it is a repository or shared workflow, which
   * resolves only when the run starts.
   */
  readonly wholeRunCheckedAtRun?: true;
}

export type BotModeReadiness =
  /** Nothing limits it, or every known step runs at the Bots' modes now. */
  | { readonly kind: 'ready' }
  /**
   * Known steps run, but some are decided only when the run starts, by the
   * mode of `botId`, the lowest of the run's Bots now.
   */
  | {
      readonly kind: 'checked-at-run';
      readonly count: number;
      readonly botId: string;
      /** Every step is decided then, not only some. */
      readonly whole: boolean;
    }
  /** These steps can't run unattended at the lowest Bot's mode now. */
  | {
      readonly kind: 'needs-mode';
      readonly botId: string;
      readonly mode: BotMode;
      readonly requiredMode: BotMode;
      readonly steps: readonly BotModeRunStep[];
      readonly checkedAtRun: number;
    }
  /** A Bot's mode isn't known yet (still reading, or the read failed). */
  | { readonly kind: 'unknown' };

/**
 * Whether `facts`' runs can go ahead unattended when each Bot is on
 * `modeOf(botId)` (`undefined` while unknown). The lowest Bot decides, as
 * the gate takes the lowest current mode of every Bot in the run's set.
 */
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
