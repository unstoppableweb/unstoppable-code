import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

export const TERMINAL_GEOMETRY_OPTIONS = {
  fontFamily:
    'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
  fontSize: 13,
  scrollback: 5000,
} as const;

export function createTerminalHostContainer(doc: Document): HTMLDivElement {
  const container = doc.createElement('div');
  container.className = `${REPLAY_BLOCK_CLASS} canopy-terminal-host h-full w-full`;
  container.style.height = '100%';
  container.style.width = '100%';
  return container;
}
