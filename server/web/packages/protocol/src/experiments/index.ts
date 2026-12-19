import { z } from 'zod';
// Type-only: Node loads this module directly in the Electron mock server.
import type { ClientFeatureFlagKey } from '../feature-flags/index';

export const LABS_EXPERIMENT_AVAILABILITIES = [
  'hidden',
  'offered',
  'on',
] as const;
export type LabsExperimentAvailability =
  (typeof LABS_EXPERIMENT_AVAILABILITIES)[number];
export const LABS_EXPERIMENT_AVAILABILITY_SOURCES = [
  'fixture',
  'live',
  'cache',
  'policy_fallback',
  'registered_fallback',
] as const;
export type LabsExperimentAvailabilitySource =
  (typeof LABS_EXPERIMENT_AVAILABILITY_SOURCES)[number];
export const LABS_EXPERIMENT_HIDDEN = 'hidden';
export const LABS_EXPERIMENT_OFFERED = 'offered';
export const LABS_EXPERIMENT_ON = 'on';
export const EARLY_ACCESS_EXPERIMENT_ID = 'early-access';
export const LOCAL_SANDBOX_EXPERIMENT_ID = 'local-sandbox';
export const BOTS_EXPERIMENT_ID = 'bots';
export const LABS_EXPERIMENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const LABS_EXPERIMENT_CHOICE_LIMIT = 100;
export const LABS_EXPERIMENTS_VERSION_HEADER = 'x-labs-experiments-version';
export const STACKED_NOTIFICATIONS_EXPERIMENT_ID = 'stacked-notifications';
/** Historic extraction IDs retain reserved storage slots, including graduated
 * features. Older clients still read/write these inert preferences. */
export const EXTRACTED_EARLY_ACCESS_EXPERIMENT_IDS: readonly string[] = [
  STACKED_NOTIFICATIONS_EXPERIMENT_ID,
  'sidebar',
  'compact-tool-calls',
  'user-messages',
  'collapsible-prompts',
  'compact-composer',
  'deferred-branch-picker',
  'compact-settings',
  'inset-layout',
  'panel-tabs',
  'activity-card',
  'minimal-layout',
  'panel-layout-controls',
  'archived-chat-tabs',
  'browser-toolbar',
  'browser-warm-views',
  'floating-advisor',
  'short-summaries',
  'comet-spinners',
  'pointer-menus',
  'single-tooltips',
  'loading-spinners',
  'updated-icons',
  'sentence-case-titles',
  'launch-shimmer',
  'usage-indicators',
  'plugin-error-notices',
];

/** Freeze the legacy preference once; explicit extracted choices always win. */
export function migrateExtractedLabsChoices(
  choices: Readonly<Record<string, boolean>>,
): Record<string, boolean> {
  const migrated = { ...choices };
  for (const id of EXTRACTED_EARLY_ACCESS_EXPERIMENT_IDS) {
    if (!Object.prototype.hasOwnProperty.call(migrated, id))
      migrated[id] =
        Object.prototype.hasOwnProperty.call(
          choices,
          EARLY_ACCESS_EXPERIMENT_ID,
        ) && choices[EARLY_ACCESS_EXPERIMENT_ID] === true;
  }
  return migrated;
}
export const labsExperimentIdSchema = z
  .string()
  .regex(LABS_EXPERIMENT_ID_PATTERN);
export const labsExperimentChoiceRequestSchema = z.strictObject({
  experimentId: labsExperimentIdSchema,
  enabled: z.boolean(),
});
export const labsExperimentChoiceBodySchema = z.strictObject({
  enabled: z.boolean(),
});
export const labsExperimentChoicesSchema = z
  .record(labsExperimentIdSchema, z.boolean())
  .refine(
    (choices) =>
      Object.keys(choices).filter(
        (id) => !EXTRACTED_EARLY_ACCESS_EXPERIMENT_IDS.includes(id),
      ).length <= LABS_EXPERIMENT_CHOICE_LIMIT,
  );
export const labsExperimentChoiceResultSchema = z.strictObject({
  experimentId: labsExperimentIdSchema,
  enabled: z.boolean(),
  updatedAt: z.iso.datetime(),
  /** Version-2 PUTs return the complete choice map at the same commit. */
  choices: labsExperimentChoicesSchema.optional(),
});
export const localLabsChoicesFileSchema = z.looseObject({
  version: z.literal(1),
  accounts: z.record(z.string(), labsExperimentChoicesSchema),
  desktop: z
    .looseObject({
      [LOCAL_SANDBOX_EXPERIMENT_ID]: z.boolean().optional(),
      localSandboxAvailability: z
        .enum(LABS_EXPERIMENT_AVAILABILITIES)
        .optional(),
    })
    .optional(),
});
export type LabsExperimentChoiceRequest = z.output<
  typeof labsExperimentChoiceRequestSchema
>;
export type LabsExperimentChoiceResult = z.output<
  typeof labsExperimentChoiceResultSchema
>;

export function isLabsExperimentId(value: unknown): value is string {
  return typeof value === 'string' && LABS_EXPERIMENT_ID_PATTERN.test(value);
}
export function isLabsExperimentAvailability(
  value: unknown,
): value is LabsExperimentAvailability {
  return value === 'hidden' || value === 'offered' || value === 'on';
}
export function parseLabsExperimentAvailability(
  value: unknown,
  fallback: LabsExperimentAvailability,
): LabsExperimentAvailability {
  return isLabsExperimentAvailability(value) ? value : fallback;
}
/**
 * Whether Bots are available (CAN-10543): the only switch is the
 * `canopy-desktop-labs-bots` flag. `offered` and `on` both mean available;
 * `hidden` means off. There is no Labs row and no per-user choice: a stored
 * `bots` choice, on or off, is never read.
 */
export function isBotsAvailable(
  availability: LabsExperimentAvailability,
): boolean {
  return availability !== 'hidden';
}
export function resolveLabsExperiment(input: {
  experimentId?: string;
  availability: LabsExperimentAvailability;
  choice: boolean | null;
  earlyAccessEnabled: boolean;
  requiresEarlyAccess: boolean;
  prerequisiteEnabled?: boolean;
}): { listed: boolean; enabled: boolean } {
  // Bots keep a registry entry so the flag is evaluated and readers find
  // `enabled`, but Labs never lists them.
  if (input.experimentId === BOTS_EXPERIMENT_ID)
    return { listed: false, enabled: isBotsAvailable(input.availability) };
  if (
    input.availability === 'hidden' ||
    (input.requiresEarlyAccess && !input.earlyAccessEnabled)
  )
    return { listed: false, enabled: false };
  return {
    listed: true,
    enabled:
      (input.availability === 'on' &&
      input.experimentId !== LOCAL_SANDBOX_EXPERIMENT_ID
        ? input.choice !== false
        : input.choice === true) && input.prerequisiteEnabled !== false,
  };
}

/** A Labs experiment both apps list, with its Labs row text. */
export interface SharedLabsExperiment {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** The experiment's `CLIENT_FEATURE_FLAGS` key. */
  readonly flagKey: ClientFeatureFlagKey;
}

/**
 * Bots (BOTS-08). No longer a Labs toggle (CAN-10543): `isBotsAvailable`
 * decides from the flag alone, on desktop and for the web Portal's Bots
 * section and Bots list (CAN-8318); the paired computer still applies its
 * own. The row text stays for the registry entry, which Labs never lists.
 */
export const BOTS_EXPERIMENT: SharedLabsExperiment = {
  id: BOTS_EXPERIMENT_ID,
  name: 'Bots',
  description:
    'Create more Bots, each with its own instructions and chats, and pin them to projects.',
  // `CLIENT_FEATURE_FLAGS.canopyDesktopLabsBots.key`.
  flagKey: 'canopy-desktop-labs-bots',
};

/**
 * Experiments web reads but does not list under account Labs. They never make
 * web's Labs navigation visible. Bots, the only one, follows the flag alone
 * (`isBotsAvailable`).
 */
export const WEB_FOLLOWED_LABS_EXPERIMENTS: readonly SharedLabsExperiment[] = [
  BOTS_EXPERIMENT,
];

/**
 * The experiments web lists under account Labs: the ones that change
 * something on web. Desktop lists its whole registry, which includes these.
 */
export const WEB_LABS_EXPERIMENTS: readonly SharedLabsExperiment[] = [];

/** One experiment account Labs lists, as the server resolved it. */
export const accountLabsExperimentSchema = z.strictObject({
  id: labsExperimentIdSchema,
  name: z.string().min(1).max(200),
  description: z.string().min(1).max(2000),
  enabled: z.boolean(),
});
/** `GET` and `PUT /api/account/labs`: the listed experiments, in order. */
export const accountLabsResponseSchema = z.strictObject({
  experiments: z.array(accountLabsExperimentSchema).max(100),
});
export type AccountLabsExperiment = z.output<
  typeof accountLabsExperimentSchema
>;
export type AccountLabsResponse = z.output<typeof accountLabsResponseSchema>;
