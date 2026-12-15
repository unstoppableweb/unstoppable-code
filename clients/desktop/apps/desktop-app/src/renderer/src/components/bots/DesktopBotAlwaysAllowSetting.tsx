import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { BotAlwaysAllowSetting } from '@canopy/ui-app/bots';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

/**
 * Always allow Bot changes (CAN-9953), read from main and changed there. A
 * proposal card or another window can change it too, so it is read again
 * when this window gets focus. The switch shows only what main read back,
 * and a save beats a read that overlaps it: an earlier read is dropped, and
 * none starts until the save is answered. Settings hides its pages without
 * unmounting them, so a save answered meanwhile shows on the way back.
 */
export function DesktopBotAlwaysAllowSetting(): JSX.Element {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<'load' | 'save' | null>(null);
  // A read that a later read, a save or hiding overtook says nothing new.
  const latestRead = useRef(0);
  const savePending = useRef(false);
  const readAfterSave = useRef(false);
  const shown = useRef(false);

  const read = useCallback(async (): Promise<void> => {
    if (savePending.current) {
      readAfterSave.current = true;
      return;
    }
    const turn = ++latestRead.current;
    const view = await window.api.bots
      .loadAlwaysAllow()
      .catch((error: unknown) => {
        reportClientAppError(error);
        return null;
      });
    if (turn !== latestRead.current) return;
    setEnabled(view === null ? null : view.enabled);
    setFailed((current) => {
      if (view === null) return 'load';
      return current === 'load' ? null : current;
    });
    setSaving(false);
  }, []);

  useEffect(() => {
    const refresh = (): void => void read();
    shown.current = true;
    refresh();
    window.addEventListener('focus', refresh);
    return (): void => {
      window.removeEventListener('focus', refresh);
      shown.current = false;
      latestRead.current += 1;
    };
  }, [read]);

  const save = async (next: boolean): Promise<void> => {
    if (savePending.current) return;
    savePending.current = true;
    latestRead.current += 1;
    setSaving(true);
    setFailed(null);
    try {
      const saved = await window.api.bots.saveSettings({
        kind: 'always_allow',
        enabled: next,
      });
      if (saved.kind === 'always_allow') setEnabled(saved.enabled);
    } catch (error) {
      reportClientAppError(error);
      setFailed('save');
      // The change may have been saved: show what main has.
      readAfterSave.current = true;
    }
    savePending.current = false;
    const readNow = readAfterSave.current && shown.current;
    readAfterSave.current = false;
    // That read ends the saving state, so the old value takes no click.
    if (readNow) void read();
    else setSaving(false);
  };

  return (
    <BotAlwaysAllowSetting
      enabled={enabled}
      saving={saving}
      failed={failed}
      onChange={(next) => void save(next)}
    />
  );
}
