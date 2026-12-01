import { useEffect, useState } from 'react';
import { useNavigationStore } from '@/stores/navigationStore';

/**
 * Whether the dialog a Settings row opens is showing (a provider's settings,
 * a kind's instructions). A Settings search result for one of `targets`
 * (test ids of controls inside the dialog) opens it, so the search can
 * scroll to the control.
 *
 * Call it where the dialog is rendered. A row that can be mounted again
 * while its dialog is open (a provider changing lists on Settings, Providers)
 * leaves both to its page, or the dialog closes with the row.
 */
export function useSettingsRowDialog(targets?: readonly string[]): {
  readonly open: boolean;
  readonly show: () => void;
  readonly hide: () => void;
} {
  const [open, setOpen] = useState(false);
  const scrollTarget = useNavigationStore(
    (state) => state.settingsScrollTarget,
  );
  const targeted =
    scrollTarget !== null &&
    scrollTarget !== undefined &&
    targets?.includes(scrollTarget) === true;
  useEffect(() => {
    if (targeted) setOpen(true);
  }, [targeted]);
  return {
    open,
    show: (): void => setOpen(true),
    hide: (): void => setOpen(false),
  };
}
