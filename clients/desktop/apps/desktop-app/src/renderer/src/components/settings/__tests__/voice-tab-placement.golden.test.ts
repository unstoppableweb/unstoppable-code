/** @jest-environment jsdom */
/**
 * The Voice tab's place in Settings (CAN-8467). With voice features on, a
 * Voice tab joins the App group and Dictation lives there; with them off
 * there is no Voice tab, a request for it opens Shortcuts, and Dictation
 * stays on Shortcuts. Settings search offers each row on the tab that
 * shows it.
 */
import { getVisibleNavItems } from '../SettingsNav';
import { resolveSettingsSection } from '../settings-section-resolution';
import { APP_SEARCH_ENTRIES } from '../catalog/search-app';
import type { SettingsSearchFacts } from '../catalog/types';

const keys = (voiceEnabled: boolean, hostedLayout: boolean): string[] =>
  getVisibleNavItems('darwin', true, true, false, true, {
    hostedLayout,
    voiceEnabled,
  }).map((item) => item.key);

describe('the Voice tab', () => {
  it.each([false, true])(
    'shows in the App group only while voice features are on (hosted layout %s)',
    (hosted) => {
      expect(keys(false, hosted)).not.toContain('voice');
      const on = keys(true, hosted);
      expect(on).toContain('voice');
      if (hosted) {
        // The hosted App group: Appearance, then Voice.
        expect(on.indexOf('voice')).toBe(on.indexOf('display') + 1);
      }
    },
  );

  it('holds Dictation while voice is on; Shortcuts holds it while voice is off', () => {
    expect(
      resolveSettingsSection('dictation', 'darwin', { voiceEnabled: true }),
    ).toBe('voice');
    expect(
      resolveSettingsSection('dictation', 'darwin', { voiceEnabled: false }),
    ).toBe('dictation');
    expect(
      resolveSettingsSection('voice', 'darwin', { voiceEnabled: false }),
    ).toBe('shortcuts');
    expect(
      resolveSettingsSection('voice', 'win32', { voiceEnabled: true }),
    ).toBe('voice');
    // Where dictation does not run, its request still falls back.
    expect(
      resolveSettingsSection('dictation', 'win32', { voiceEnabled: true }),
    ).toBe('canopy');
  });

  it('search offers Dictation and the voice rows on the tab that shows them', () => {
    const offered = (voice: boolean): { id: string; tabId: string }[] =>
      APP_SEARCH_ENTRIES.filter(
        (entry) =>
          entry.shown?.({ dictation: true, voice } as SettingsSearchFacts) ??
          true,
      ).map(({ id, tabId }) => ({ id, tabId }));
    expect(offered(false)).toContainEqual({
      id: 'general-dictation',
      tabId: 'shortcuts',
    });
    expect(offered(false).some((entry) => entry.tabId === 'voice')).toBe(false);
    const on = offered(true);
    expect(on).not.toContainEqual({
      id: 'general-dictation',
      tabId: 'shortcuts',
    });
    expect(on).toEqual(
      expect.arrayContaining([
        { id: 'voice-dictation', tabId: 'voice' },
        { id: 'voice-picker', tabId: 'voice' },
        { id: 'voice-speed', tabId: 'voice' },
        { id: 'voice-models', tabId: 'voice' },
      ]),
    );
  });
});
