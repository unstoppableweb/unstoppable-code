import type { PreferencesData } from '@canopy/desktop-shared/types';

export function hasClaudeWorkerTerminalMode(
  prefs: Pick<
    PreferencesData,
    'canopyBackgroundProcessesMode' | 'pipelinesMode'
  >,
): boolean {
  return (
    prefs.canopyBackgroundProcessesMode === 'terminal' ||
    prefs.pipelinesMode === 'terminal'
  );
}
