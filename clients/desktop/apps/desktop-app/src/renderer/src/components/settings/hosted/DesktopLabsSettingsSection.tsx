import { type JSX, type ReactNode, useEffect, useMemo } from 'react';
import type {
  LabsExperimentRowView,
  LabsExperimentsSectionLayout,
} from '@canopy/ui-shared/components';
import {
  LabsSettingsPortProvider,
  LabsSettingsSection,
  type LabsSettingsPort,
} from '@canopy/ui-app/settings/labs';
import { EARLY_ACCESS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  LABS_EXPERIMENTS,
  PROMPT_STASH_EXPERIMENT_ID,
} from '@canopy/desktop-shared/lib/labs-experiments';
import { formatAcceleratorForDisplay } from '@canopy/protocol/shortcuts';
import { rendererShortcutPlatform } from '@/lib/globalFocusShortcut';
import { usePromptStashShortcut } from '@/lib/promptStashShortcut';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import {
  ensureLabsExperimentsSubscription,
  setLabsExperimentChoice,
  useLabsExperimentsStore,
} from '@/stores/labsExperimentsStore';
import { SettingsGroup, SettingsRow, SettingsSection } from '../SettingsLayout';
import { listedLabsExperiments } from './labs-experiment-listing';

const LAYOUT: LabsExperimentsSectionLayout = {
  Section: SettingsSection,
  Group: SettingsGroup,
  Row: SettingsRow,
};

function handleToggle(experimentId: string, enabled: boolean): void {
  void setLabsExperimentChoice(experimentId, enabled);
}

function descriptionOf(
  entry: { readonly id: string; readonly description: string },
  stashChord: string | null,
): string {
  if (entry.id !== PROMPT_STASH_EXPERIMENT_ID || stashChord === null)
    return entry.description;
  const keys = formatAcceleratorForDisplay(
    stashChord,
    rendererShortcutPlatform(),
  );
  return `Park a chat's draft with ${keys} and bring it back later, several per chat.`;
}

interface DesktopLabsSettingsSectionProps {
  readonly trailingRows?: ReactNode;
}

export function DesktopLabsSettingsSection({
  trailingRows,
}: DesktopLabsSettingsSectionProps): JSX.Element {
  const snapshot = useLabsExperimentsStore((state) => state.snapshot);
  const pending = useLabsExperimentsStore((state) => state.pending);
  const errors = useLabsExperimentsStore((state) => state.errors);
  const featureFlags = useFeatureFlagsStore((state) => state.snapshot);
  const stashChord = usePromptStashShortcut();

  useEffect(() => {
    ensureLabsExperimentsSubscription();
  }, []);

  const rows = useMemo((): LabsExperimentRowView[] => {
    if (!snapshot?.ready) {
      return LABS_EXPERIMENTS.filter((entry) => {
        const flag = Object.values(CLIENT_FEATURE_FLAGS).find(
          (candidate) => candidate.key === entry.flagKey,
        );
        return (
          entry.id !== EARLY_ACCESS_EXPERIMENT_ID &&
          entry.id !== 'sidebar' &&
          entry.pages.length === 0 &&
          flag?.launchDarklyEnabledUnavailableValue !== 'hidden'
        );
      }).map((entry) => ({
        id: entry.id,
        name: entry.name,
        description: descriptionOf(entry, stashChord),
        checked: false,
        disabled: true,
        group: 'pages',
      }));
    }
    const listed = listedLabsExperiments(snapshot);
    return [
      ...listed.filter((entry) => entry.id === EARLY_ACCESS_EXPERIMENT_ID),
      ...listed.filter((entry) => entry.id !== EARLY_ACCESS_EXPERIMENT_ID),
    ].map((entry) => {
      const blocked = entry.blockedBy !== undefined;
      const hasPendingChoice = Object.prototype.hasOwnProperty.call(
        pending,
        entry.id,
      );
      return {
        id: entry.id,
        name: entry.name,
        description: descriptionOf(entry, stashChord),
        checked: blocked
          ? false
          : hasPendingChoice
            ? (pending[entry.id] ?? entry.enabled)
            : entry.enabled,
        disabled: blocked || hasPendingChoice,
        disabledReason: blocked ? entry.requiresExperimentReason : undefined,
        group:
          entry.id === EARLY_ACCESS_EXPERIMENT_ID || entry.requiresEarlyAccess
            ? 'early-access'
            : 'pages',
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `featureFlags` is the invalidation key for the flag gates
  }, [snapshot, pending, featureFlags, stashChord]);

  const error =
    Object.entries(errors).find(([id]) => id !== 'sidebar')?.[1] ?? null;

  const port = useMemo(
    (): LabsSettingsPort => ({
      rows,
      error,
      onToggle: handleToggle,
      layout: LAYOUT,
      trailingRows,
    }),
    [rows, error, trailingRows],
  );

  return (
    <LabsSettingsPortProvider value={port}>
      <LabsSettingsSection />
    </LabsSettingsPortProvider>
  );
}
