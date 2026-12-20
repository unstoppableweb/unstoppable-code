import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useEffect, useRef, useState } from 'react';

// Only an explicit folder choice changes the saved default. Opening Browse
// must not pin today's application default or overwrite a member's choice.
export function useOrgCloneDestination(
  enabled: boolean,
  initial?: string,
): {
  destination: string;
  busy: boolean;
  error: string;
  chooseDestination: () => Promise<void>;
} {
  const [destination, setDestination] = useState(initial ?? '');
  const [loading, setLoading] = useState(!initial);
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);

  useEffect(() => {
    if (!enabled || initial) return;
    let active = true;
    setLoading(true);
    async function load(): Promise<void> {
      try {
        const preferences = await window.api.loadPreferences();
        if (!active) return;
        if (preferences.__error) {
          setError('Choose a folder to continue.');
          return;
        }
        const folder =
          preferences.orgProjectDefaultDestinationRoot ||
          (await window.api.getDefaultCloneDirectory());
        if (active) setDestination(folder);
      } catch (cause) {
        reportClientAppError(cause, { surface: 'inline' });
        if (active) setError('Choose a folder to continue.');
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return (): void => {
      active = false;
    };
  }, [enabled, initial]);

  async function chooseDestination(): Promise<void> {
    if (pending.current || loading) return;
    pending.current = true;
    setChoosing(true);
    try {
      const result = await window.api.browseForCloneDirectory();
      if (result.canceled || !result.directoryPath) return;
      await window.api.savePreferences({
        orgProjectDefaultDestinationRoot: result.directoryPath,
      });
      setDestination(result.directoryPath);
      setError('');
    } catch (cause) {
      reportClientAppError(cause, { surface: 'inline' });
      setError('Couldn’t change the clone folder.');
    } finally {
      pending.current = false;
      setChoosing(false);
    }
  }

  return {
    destination,
    chooseDestination,
    error,
    busy: (enabled && loading) || choosing,
  };
}
