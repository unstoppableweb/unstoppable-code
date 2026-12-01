import { useEffect, type JSX } from 'react';
import { ErrorBanner, SettingsSelect } from '@canopy/ui-shared/components';
import {
  ensureLabsExperimentsSubscription,
  setLabsExperimentChoice,
  useLabsExperimentsStore,
} from '@/stores/labsExperimentsStore';
import { SettingsRow } from './SettingsLayout';

const LABEL = 'Sidebar';

type SidebarStyle = 'default' | 'advanced';

/** Each style's name, and a sentence that says what its rows show. */
const SIDEBAR_STYLE_COPY: Readonly<
  Record<SidebarStyle, { readonly label: string; readonly description: string }>
> = {
  default: {
    label: 'Default',
    description: 'Compact rows with chat titles, status and activity ages.',
  },
  advanced: {
    label: 'Advanced',
    description: 'Fuller rows with branch and pull request details.',
  },
};

const SIDEBAR_STYLES: readonly SidebarStyle[] = ['default', 'advanced'];

/**
 * Settings › Appearance › Sidebar: the `sidebar` Labs experiment as one
 * dropdown. Default is the experiment on (its compact rows) and Advanced is
 * it off (the fuller rows). The account's Labs service stays its writer, so
 * the choice follows the account. Hidden while main does not list the
 * experiment.
 */
export function SidebarStyleSettingsRow(): JSX.Element | null {
  const snapshot = useLabsExperimentsStore((state) => state.snapshot);
  const pending = useLabsExperimentsStore((state) => state.pending);
  const error = useLabsExperimentsStore((state) => state.errors.sidebar);
  useEffect(() => {
    ensureLabsExperimentsSubscription();
  }, []);
  const entry = snapshot?.experiments.find(
    (experiment) => experiment.id === 'sidebar',
  );
  if (snapshot?.ready && entry && !entry.listed) return null;
  const saving = Object.prototype.hasOwnProperty.call(pending, 'sidebar');
  const compact = saving ? pending.sidebar === true : entry?.enabled === true;
  const ready =
    snapshot?.ready === true && snapshot.choicesReady && entry !== undefined;
  const style: SidebarStyle = compact ? 'default' : 'advanced';
  return (
    <SettingsRow
      label={LABEL}
      description={ready ? SIDEBAR_STYLE_COPY[style].description : undefined}
      dataTestId="settings-sidebar-style-row"
      control={
        <SettingsSelect<SidebarStyle>
          aria-label={LABEL}
          value={ready ? style : null}
          disabled={!ready || saving}
          busy={!ready || saving}
          onValueChange={(next) => {
            void setLabsExperimentChoice('sidebar', next === 'default');
          }}
          data-testid="settings-sidebar-style-select"
          options={SIDEBAR_STYLES.map((option) => ({
            value: option,
            label: SIDEBAR_STYLE_COPY[option].label,
            testId: `settings-sidebar-style-${option}`,
          }))}
        />
      }
    >
      <ErrorBanner
        errorSource="sidebar-style-settings-row"
        error={error}
        className=""
      />
    </SettingsRow>
  );
}
