import type {
  LabsExperimentAvailability,
  LabsExperimentAvailabilitySource,
} from '@canopy/protocol/experiments';

/**
 * One Labs registry entry as core-runtime evaluates it (CAN-9905). The
 * desktop registry (`@canopy/desktop-shared/lib/labs-experiments`) is
 * assignable to it; core-daemon injects it and its validator.
 */
export interface LabsRegistryEntry {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly pages: readonly string[];
  readonly sidebarKeys: readonly string[];
  readonly flagKey: string;
  readonly requiresEarlyAccess: boolean;
  readonly requiresExperiment?: string;
  readonly requiresExperimentReason?: string;
  readonly fixtureAvailability?: LabsExperimentAvailability;
}

/** A registry entry with its evaluated state, as the snapshot carries it. */
// A type alias (not an interface) so it meets the protocol schema's open
// experiment record.
export type LabsExperimentState = Omit<
  LabsRegistryEntry,
  'pages' | 'sidebarKeys'
> & {
  pages: string[];
  sidebarKeys: string[];
  availability: LabsExperimentAvailability;
  availabilitySource: LabsExperimentAvailabilitySource;
  choice: boolean | null;
  listed: boolean;
  enabled: boolean;
  blockedBy?: string;
};

/** The snapshot `core.featureFlag.labs.*` serves (LabsExperimentsSnapshotSchema). */
export interface LabsSnapshot {
  generation: number;
  revision: number;
  scope: string;
  ready: boolean;
  choicesReady: boolean;
  earlyAccessEnabled: boolean;
  updatedAt: string;
  sandboxWritePending?: true;
  experiments: LabsExperimentState[];
}
