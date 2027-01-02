import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { BotAlwaysAllowSetting } from '@canopy/ui-app/bots';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

export function DesktopBotAlwaysAllowSetting(): JSX.Element {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<'load' | 'save' | null>(null);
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
      readAfterSave.current = true;
    }
    savePending.current = false;
    const readNow = readAfterSave.current && shown.current;
    readAfterSave.current = false;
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
