/**
 * Bot modes (CAN-10150): how much a Bot does on its own. This module is the
 * one shared contract (CAN-10151): the ids in order, the parser that reads a
 * stored value, `capMode`, the validation of an organization's settings, and
 * the one resolver of a Bot's effective mode.
 * Every slice (org policy, enforcement, instructions, UI) imports it.
 * Pure: no I/O.
 */
import { z } from 'zod';
import type { WorkspaceContext } from '../workspace-context';

/** The modes, lowest to highest. */
export const BOT_MODES = [
  'read-only',
  'asks-first',
  'decides-small-things',
  'autopilot',
] as const;

export type BotMode = (typeof BOT_MODES)[number];

export const BOT_MODE_LABELS: Readonly<Record<BotMode, string>> = {
  'read-only': 'Read-only',
  'asks-first': 'Asks first',
  'decides-small-things': 'Decides small things',
  autopilot: 'Autopilot',
};

/** The mode when nothing is set: today's built-in behaviour. */
export const BOT_MODE_DEFAULT: BotMode = 'decides-small-things';

/** Accepts exactly one of {@link BOT_MODES}; for write requests. */
export const BotModeSchema = z.enum(BOT_MODES);

/**
 * A stored mode as read: one of {@link BOT_MODES}, else `undefined` ("not
 * set"). An unknown or garbled value never reads as a mode.
 */
export function parseBotMode(value: unknown): BotMode | undefined {
  return BOT_MODES.find((mode) => mode === value);
}

/**
 * Whether a preferences save carries a `defaultBotMode` that is not a mode.
 * The preferences merge refuses such a save whole (CAN-10151); one without
 * the key passes. The default can be changed, never cleared: `undefined` and
 * `null` are not modes.
 */
export function hasInvalidDefaultBotMode(patch: object): boolean {
  return (
    Object.prototype.hasOwnProperty.call(patch, 'defaultBotMode') &&
    parseBotMode(Reflect.get(patch, 'defaultBotMode')) === undefined
  );
}

function botModeRank(mode: BotMode): number {
  return BOT_MODES.indexOf(mode);
}

/** Whether `mode` is above `max` in the order of {@link BOT_MODES}. */
export function isBotModeAbove(mode: BotMode, max: BotMode): boolean {
  return botModeRank(mode) > botModeRank(max);
}

/** The lower of `mode` and `max`; `mode` when there is no maximum. */
export function capMode(
  mode: BotMode,
  max: BotMode | null | undefined,
): BotMode {
  return max !== null && max !== undefined && isBotModeAbove(mode, max)
    ? max
    : mode;
}

/**
 * An organization's Bot mode settings (CAN-10152), validated: "Default mode
 * for Bots in the organization" and "Highest mode members can use". `null` is
 * not set. Build it only through {@link orgBotModePolicyFromConfig}.
 */
export interface OrgBotModePolicy {
  readonly defaultMode: BotMode | null;
  readonly maxMode: BotMode | null;
}

/**
 * Read an organization's Bot mode settings from its stored or received
 * configuration (`botDefaultMode` / `botMaxMode`), validating both.
 *
 * An unknown default reads as not set. An unknown maximum reads as the
 * lowest mode: a maximum read as "not set" would allow autopilot, so a value
 * this client can't understand (garbled, or a mode from a newer server)
 * limits members to the lowest mode instead.
 */
export function orgBotModePolicyFromConfig(config: {
  botDefaultMode?: unknown;
  botMaxMode?: unknown;
}): OrgBotModePolicy {
  const maxMode =
    config.botMaxMode === undefined || config.botMaxMode === null
      ? null
      : (parseBotMode(config.botMaxMode) ?? BOT_MODES[0]);
  return { defaultMode: parseBotMode(config.botDefaultMode) ?? null, maxMode };
}

/**
 * The policy assumed in an organization whose settings could not be read
 * (offline, signed out, a failed request): no organization default, and a
 * maximum of {@link BOT_MODE_DEFAULT}. An unknown policy never lets a Bot
 * reach a mode above today's built-in behaviour, such as autopilot; it does
 * not claim the organization's real maximum, which may be lower.
 */
export const UNKNOWN_ORG_BOT_MODE_POLICY: OrgBotModePolicy = {
  defaultMode: null,
  maxMode: BOT_MODE_DEFAULT,
};

export type BotModeSource =
  | 'bot'
  | 'personal-default'
  | 'org-default'
  | 'built-in';

export interface EffectiveBotMode {
  readonly mode: BotMode;
  /** Where the mode before any cap came from. */
  readonly source: BotModeSource;
  /**
   * True only when the organization's maximum lowered the mode. That
   * includes {@link UNKNOWN_ORG_BOT_MODE_POLICY}'s maximum when the real
   * policy could not be read.
   */
  readonly cappedByOrg: boolean;
  /**
   * The organization's maximum as read (the unknown policy's maximum when
   * it could not be read); null in Personal context or when the
   * organization sets none. Mode exceptions read it (CAN-10157 S6d).
   */
  readonly orgMaxMode: BotMode | null;
}

export interface BotModeResolverInput {
  /** The workspace context the Bot works in: scope follows it. */
  readonly context: WorkspaceContext;
  /** The Bot's own override as stored; anything but a mode is "use default". */
  readonly botMode: unknown;
  /** The person's default as stored. */
  readonly personalDefault: unknown;
  /**
   * The policy of `context`'s organization; one with nothing set has both
   * fields `null`. `undefined`, or a policy that could not be read, is
   * {@link UNKNOWN_ORG_BOT_MODE_POLICY}. Ignored in Personal context.
   */
  readonly orgPolicy: OrgBotModePolicy | undefined;
}

/**
 * The one place a Bot's effective mode is decided (CAN-10151): the Bot's
 * override, else (in an organization) the organization's default, else the
 * person's default, else {@link BOT_MODE_DEFAULT}; then, in an organization,
 * capped by its maximum. Every stored input is parsed here, so a garbled
 * value reads as not set, except an organization's maximum, which reads as
 * the lowest mode ({@link orgBotModePolicyFromConfig}). A value that is not
 * set falls through to the next source, which may be a higher mode.
 */
export function resolveBotMode(input: BotModeResolverInput): EffectiveBotMode {
  // Validated again: the type alone does not stop a policy that skipped
  // `orgBotModePolicyFromConfig`, such as one received over IPC.
  const received = input.orgPolicy ?? UNKNOWN_ORG_BOT_MODE_POLICY;
  const policy =
    input.context.kind === 'organization'
      ? orgBotModePolicyFromConfig({
          botDefaultMode: received.defaultMode,
          botMaxMode: received.maxMode,
        })
      : undefined;
  const botMode = parseBotMode(input.botMode);
  const orgDefault = policy?.defaultMode ?? undefined;
  const personalDefault = parseBotMode(input.personalDefault);
  const [chosen, source]: readonly [BotMode, BotModeSource] =
    botMode !== undefined
      ? [botMode, 'bot']
      : orgDefault !== undefined
        ? [orgDefault, 'org-default']
        : personalDefault !== undefined
          ? [personalDefault, 'personal-default']
          : [BOT_MODE_DEFAULT, 'built-in'];
  const mode = capMode(chosen, policy?.maxMode);
  return {
    mode,
    source,
    cappedByOrg: mode !== chosen,
    orgMaxMode: policy?.maxMode ?? null,
  };
}
