import type {
  LabsExperimentAvailability,
  LabsExperimentAvailabilitySource,
} from '@canopy/protocol/experiments';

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
