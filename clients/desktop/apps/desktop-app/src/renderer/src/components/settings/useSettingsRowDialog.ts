import { useEffect, useState } from 'react';
import { useNavigationStore } from '@/stores/navigationStore';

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
