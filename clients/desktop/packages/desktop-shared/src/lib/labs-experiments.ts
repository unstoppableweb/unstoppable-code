import { z } from 'zod';
import {
  CUSTOMIZE_DISCOVERY_EXPERIMENT,
  STEER_BY_DEFAULT_EXPERIMENT,
  EARLY_ACCESS_EXPERIMENT_ID,
  LOCAL_SANDBOX_EXPERIMENT_ID,
  ORCHESTRATOR_PAGE_EXPERIMENT_ID,
  BOTS_EXPERIMENT_ID,
  isLabsExperimentId,
  isLabsExperimentAvailability,
  LABS_EXPERIMENT_AVAILABILITIES,
  LABS_EXPERIMENT_AVAILABILITY_SOURCES,
  labsExperimentIdSchema,
  resolveLabsExperiment,
} from '@canopy/protocol/experiments';
import {
  CLIENT_FEATURE_FLAGS,
  isLabsExperimentFlagKey,
} from '@canopy/protocol/feature-flags';
import { SIDEBAR_NAV_ITEM_KEYS } from '@canopy/protocol/sidebar';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol/ui-labels';
import { NAVIGATION_PAGE_MAP, type NavigationPage } from '../types';

export interface LabsExperiment {
  id: string;
  name: string;
  description: string;
  pages: readonly NavigationPage[];
  sidebarKeys: readonly string[];
  flagKey: string;
  /** When true the experiment is listed and enabled only while Early access is on. */
  requiresEarlyAccess: boolean;
  requiresExperiment?: string;
  requiresExperimentReason?: string;
  fixtureAvailability?: (typeof LABS_EXPERIMENT_AVAILABILITIES)[number];
}

export const LABS_EXPERIMENTS: readonly LabsExperiment[] = [
  {
    id: EARLY_ACCESS_EXPERIMENT_ID,
    name: 'Early access',
    description:
      'Turn on features that are still being built. They may be unfinished or change without notice.',
    pages: [],
    sidebarKeys: [],
    flagKey: CLIENT_FEATURE_FLAGS.canopyDesktopLabsEarlyAccess.key,
    requiresEarlyAccess: false,
  },
  {
    id: LOCAL_SANDBOX_EXPERIMENT_ID,
    name: 'Local sandbox',
    description:
      'Save your Local sandbox preference. This setting does not restrict local agents yet.',
    pages: [],
    sidebarKeys: [],
    flagKey: CLIENT_FEATURE_FLAGS.canopyDesktopLabsLocalSandbox.key,
    requiresEarlyAccess: false,
  },

  {
    id: 'sidebar',
    name: 'Sidebar',
    description:
      'Use compact sidebar rows, focused status indicators, chat titles and activity ages.',
    pages: [],
    sidebarKeys: [],
    flagKey: CLIENT_FEATURE_FLAGS.canopyDesktopLabsSidebar.key,
    requiresEarlyAccess: false,
  },

  {
    // Desktop only, so not in WEB_LABS_EXPERIMENTS. Portal follows the
    // account's choice (WEB_FOLLOWED_LABS_EXPERIMENTS) as the Bots
    // prerequisite (CAN-8318).
    id: ORCHESTRATOR_PAGE_EXPERIMENT_ID,
    name: 'Orchestrator page',
    description: `Open the ${ORCHESTRATOR_LABEL} as a page beside the sidebar, like other chats, with its chats under its sidebar row.`,
    pages: [],
    sidebarKeys: [],
    flagKey: CLIENT_FEATURE_FLAGS.canopyDesktopLabsOrchestratorPage.key,
    requiresEarlyAccess: false,
  },
  {
    // Listed on desktop only, so not in WEB_LABS_EXPERIMENTS. Portal follows
    // the account's choice (WEB_FOLLOWED_LABS_EXPERIMENTS) for its Bots
    // section and Bots list (CAN-8318).
    id: BOTS_EXPERIMENT_ID,
    name: 'Bots',
    description: `Create more Bots like the ${ORCHESTRATOR_LABEL}, each with its own instructions and chats, and pin them to projects.`,
    // The Bots list (BOTS-08). The Bots section is not a nav key.
    pages: ['bots'],
    sidebarKeys: [],
    flagKey: CLIENT_FEATURE_FLAGS.canopyDesktopLabsBots.key,
    requiresEarlyAccess: false,
    requiresExperiment: ORCHESTRATOR_PAGE_EXPERIMENT_ID,
    requiresExperimentReason: `Turn on ${ORCHESTRATOR_LABEL} page to use Bots.`,
  },

  {
    id: 'overview-page',
    name: 'Overview',
    description: 'Every project and worktree at a glance.',
    pages: ['overview'],
    sidebarKeys: ['overview'],
    flagKey: CLIENT_FEATURE_FLAGS.canopyDesktopLabsOverviewPage.key,
    requiresEarlyAccess: false,
  },
  {
    id: 'kanban-page',
    name: 'Kanban',
    description: 'A board of your worktrees.',
    pages: ['kanban'],
    sidebarKeys: ['kanban'],
    flagKey: CLIENT_FEATURE_FLAGS.canopyDesktopLabsKanbanPage.key,
    requiresEarlyAccess: false,
  },
  {
    id: 'statistics-page',
    name: 'Statistics',
    description: 'Token, cost and tool charts from this computer.',
    pages: ['statistics'],
    sidebarKeys: ['statistics'],
    flagKey: CLIENT_FEATURE_FLAGS.canopyDesktopLabsStatisticsPage.key,
    requiresEarlyAccess: false,
  },
  {
    id: 'audit-trail-page',
    // Matches the sidebar row label for `audit`.
    name: 'Audit trail',
    description: 'A log of what agents did.',
    pages: ['audit'],
    sidebarKeys: ['audit'],
    flagKey: CLIENT_FEATURE_FLAGS.canopyDesktopLabsAuditTrailPage.key,
    requiresEarlyAccess: false,
  },
  {
    // Portal follows the account's choice (WEB_FOLLOWED_LABS_EXPERIMENTS)
    // without listing it in web Labs.
    id: CUSTOMIZE_DISCOVERY_EXPERIMENT.id,
    name: CUSTOMIZE_DISCOVERY_EXPERIMENT.name,
    description: CUSTOMIZE_DISCOVERY_EXPERIMENT.description,
    pages: [],
    sidebarKeys: [],
    flagKey: CLIENT_FEATURE_FLAGS.canopyDesktopLabsCustomizeDiscovery.key,
    requiresEarlyAccess: false,
  },
  {
    // Portal follows the account's choice (WEB_FOLLOWED_LABS_EXPERIMENTS)
    // without listing it in web Labs.
    id: STEER_BY_DEFAULT_EXPERIMENT.id,
    name: STEER_BY_DEFAULT_EXPERIMENT.name,
    description: STEER_BY_DEFAULT_EXPERIMENT.description,
    pages: [],
    sidebarKeys: [],
    flagKey: CLIENT_FEATURE_FLAGS.canopyDesktopLabsSteerByDefault.key,
    requiresEarlyAccess: false,
  },
];

export function validateLabsExperiments(
  entries: readonly LabsExperiment[],
  allowFixtures = false,
): void {
  const ids = new Set<string>();
  const flags = new Set<string>();
  const pages = new Set<string>();
  const keys = new Set<string>();
  for (const entry of entries) {
    if (
      !isLabsExperimentId(entry.id) ||
      ids.has(entry.id) ||
      flags.has(entry.flagKey) ||
      !entry.name.trim() ||
      !entry.description.trim()
    )
      throw new Error('Invalid or duplicate experiment metadata.');
    ids.add(entry.id);
    flags.add(entry.flagKey);
    const flag = Object.values(CLIENT_FEATURE_FLAGS).find(
      (flag) => flag.key === entry.flagKey,
    );
    if (entry.fixtureAvailability !== undefined) {
      if (
        !allowFixtures ||
        !isLabsExperimentAvailability(entry.fixtureAvailability)
      )
        throw new Error('Invalid fixture availability.');
    } else if (
      !flag ||
      // Main and preload validate a flag's values as availabilities only
      // when it is in `LABS_EXPERIMENT_FLAG_KEYS`.
      !isLabsExperimentFlagKey(entry.flagKey) ||
      !isLabsExperimentAvailability(flag.launchDarklyDisabledDefaultValue) ||
      !isLabsExperimentAvailability(flag.launchDarklyEnabledUnavailableValue)
    )
      throw new Error('Invalid experiment flag defaults.');
    if (
      entry.id === EARLY_ACCESS_EXPERIMENT_ID &&
      (entry.pages.length || entry.sidebarKeys.length)
    )
      throw new Error('Early access cannot own navigation.');
    if (entry.id === EARLY_ACCESS_EXPERIMENT_ID && entry.requiresEarlyAccess)
      throw new Error('Early access cannot require itself.');
    for (const page of entry.pages) {
      if (
        !Object.prototype.hasOwnProperty.call(NAVIGATION_PAGE_MAP, page) ||
        pages.has(page)
      )
        throw new Error('Invalid or duplicate experiment page.');
      pages.add(page);
    }
    for (const key of entry.sidebarKeys) {
      if (!SIDEBAR_NAV_ITEM_KEYS.includes(key) || keys.has(key))
        throw new Error('Invalid or duplicate experiment sidebar key.');
      keys.add(key);
    }
  }
  for (const entry of entries) {
    const requiresExperiment = entry.requiresExperiment;
    const reason = entry.requiresExperimentReason;
    if (
      (requiresExperiment === undefined) !== (reason === undefined) ||
      (reason !== undefined && !reason.trim())
    )
      throw new Error('Invalid experiment prerequisite.');
    if (requiresExperiment === undefined) continue;
    if (
      requiresExperiment === entry.id ||
      !ids.has(requiresExperiment) ||
      entry.id === EARLY_ACCESS_EXPERIMENT_ID
    )
      throw new Error('Invalid experiment prerequisite.');
    const target = entries.find(
      (candidate) => candidate.id === requiresExperiment,
    );
    if (target?.requiresExperiment !== undefined)
      throw new Error('Experiment prerequisites must be single-level.');
  }
}
validateLabsExperiments(LABS_EXPERIMENTS);
export function findLabsExperimentForPage(
  page: NavigationPage,
  entries: readonly LabsExperiment[] = LABS_EXPERIMENTS,
): LabsExperiment | undefined {
  return entries.find((entry) => entry.pages.includes(page));
}

const experimentMetadataSchema = z.strictObject({
  id: labsExperimentIdSchema,
  name: z.string().min(1).max(200),
  description: z.string().min(1).max(2000),
  pages: z.array(
    z.custom<NavigationPage>(
      (value) =>
        typeof value === 'string' &&
        Object.prototype.hasOwnProperty.call(NAVIGATION_PAGE_MAP, value),
    ),
  ),
  sidebarKeys: z.array(
    z.string().refine((key) => SIDEBAR_NAV_ITEM_KEYS.includes(key)),
  ),
  flagKey: z.string().min(1).max(200),
  requiresEarlyAccess: z.boolean(),
  requiresExperiment: labsExperimentIdSchema.optional(),
  requiresExperimentReason: z.string().min(1).max(500).optional(),
  fixtureAvailability: z.enum(LABS_EXPERIMENT_AVAILABILITIES).optional(),
});
export const labsExperimentsSnapshotSchema = z
  .strictObject({
    generation: z.number().int().nonnegative(),
    revision: z.number().int().nonnegative(),
    scope: z.string(),
    ready: z.boolean(),
    choicesReady: z.boolean(),
    earlyAccessEnabled: z.boolean(),
    updatedAt: z.iso.datetime(),
    experiments: z
      .array(
        experimentMetadataSchema.extend({
          availability: z.enum(LABS_EXPERIMENT_AVAILABILITIES),
          // Older snapshots lack provenance; main always emits it now.
          availabilitySource: z
            .enum(LABS_EXPERIMENT_AVAILABILITY_SOURCES)
            .optional(),
          choice: z.boolean().nullable(),
          listed: z.boolean(),
          enabled: z.boolean(),
          blockedBy: labsExperimentIdSchema.optional(),
        }),
      )
      .max(100),
  })
  .superRefine((snapshot, context): void => {
    try {
      validateLabsExperiments(snapshot.experiments, true);
    } catch {
      context.addIssue({
        code: 'custom',
        message: 'Invalid experiment registry.',
      });
    }
    const early = snapshot.experiments.find(
      (entry) => entry.id === EARLY_ACCESS_EXPERIMENT_ID,
    );
    if (!early || snapshot.earlyAccessEnabled !== early.enabled)
      context.addIssue({
        code: 'custom',
        message: 'Invalid Early access projection.',
      });
    for (const entry of snapshot.experiments) {
      const prerequisiteEnabled =
        entry.requiresExperiment === undefined ||
        snapshot.experiments.find(
          (candidate) => candidate.id === entry.requiresExperiment,
        )?.enabled === true;
      const blockedBy =
        entry.requiresExperiment !== undefined && !prerequisiteEnabled;
      const hasBlockedBy = Object.prototype.hasOwnProperty.call(
        entry,
        'blockedBy',
      );
      if (
        (blockedBy && entry.blockedBy !== entry.requiresExperiment) ||
        (!blockedBy && hasBlockedBy)
      )
        context.addIssue({
          code: 'custom',
          message: 'Invalid experiment prerequisite state.',
        });
      const resolved = snapshot.ready
        ? resolveLabsExperiment({
            experimentId: entry.id,
            availability: entry.availability,
            choice: entry.choice,
            earlyAccessEnabled: snapshot.earlyAccessEnabled,
            requiresEarlyAccess: entry.requiresEarlyAccess,
            prerequisiteEnabled,
          })
        : { listed: false, enabled: false };
      if (
        entry.listed !== resolved.listed ||
        entry.enabled !== resolved.enabled
      )
        context.addIssue({
          code: 'custom',
          message: 'Invalid effective experiment state.',
        });
    }
  });
export type LabsExperimentsSnapshot = z.output<
  typeof labsExperimentsSnapshotSchema
>;
export function hiddenLabsSidebarKeys(
  snapshot: LabsExperimentsSnapshot | null,
  entries: readonly LabsExperiment[] = LABS_EXPERIMENTS,
): string[] {
  return entries
    .filter(
      (entry) =>
        !snapshot?.ready ||
        !snapshot.experiments.find((state) => state.id === entry.id)?.enabled,
    )
    .flatMap((entry) => [...entry.sidebarKeys]);
}

/**
 * Every sidebar key an experiment in `entries` owns, once each, in registry
 * order. The sidebar marks these rows with the Labs marker. Enabled state does
 * not matter: a key whose experiment is off is hidden and never renders, and a
 * key whose experiment leaves the registry stops being owned.
 */
export function labsOwnedSidebarKeys(
  entries: readonly LabsExperiment[] = LABS_EXPERIMENTS,
): string[] {
  return Array.from(
    new Set(entries.flatMap((entry) => [...entry.sidebarKeys])),
  );
}
export function parseLabsExperimentFixtures(value: unknown): LabsExperiment[] {
  const entries = z
    .array(
      experimentMetadataSchema.extend({
        // Fixtures predate independent experiments, so they stay gated by
        // Early access unless they opt out.
        requiresEarlyAccess: z.boolean().default(true),
        fixtureAvailability: z.enum(LABS_EXPERIMENT_AVAILABILITIES),
      }),
    )
    // Registry plus fixtures must fit the snapshot's 100-entry cap.
    .max(100 - LABS_EXPERIMENTS.length)
    .parse(value);
  validateLabsExperiments([...LABS_EXPERIMENTS, ...entries], true);
  return entries;
}
