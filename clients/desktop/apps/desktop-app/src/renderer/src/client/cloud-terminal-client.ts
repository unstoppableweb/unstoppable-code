import type { TerminalClient } from '@canopy/app-core';
import {
  createDurableTerminalClient,
  createScopedTerminalClient,
} from '@canopy/app-state/core-cowork';
import { createRelayCoreCoworkInvoker } from '@/cloud-chats/relay-invoker';
import { getTerminalPanelBindings } from '@/lib/panels/terminal-panel-activation';
import { makeWorktreePanelKey } from '@/stores/panelLayoutStore';
import { webCorePanelLayouts } from '@/lib/panels/panel-layout-storage';
import { createCloudTerminalRecordStore } from './cloud-terminal-records';
import { isWebCoreScope, webCoreLocalId } from '@/lib/chat-authority';

const MAX_CLOUD_TERMINALS = 4;
const KILL_DRAIN_MS = 5_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function savedTerminalBindings(layout: unknown, depth = 0): string[] {
  if (depth > 32) return [];
  if (Array.isArray(layout))
    return layout.flatMap((item) => savedTerminalBindings(item, depth + 1));
  if (!isRecord(layout)) return [];
  const { instance } = layout;
  const own =
    layout.kind === 'terminal' &&
    isRecord(instance) &&
    typeof instance.terminalId === 'string'
      ? [instance.terminalId]
      : [];
  return [
    ...own,
    ...Object.values(layout).flatMap((value) =>
      savedTerminalBindings(value, depth + 1),
    ),
  ];
}

export function createDesktopCloudTerminalClient(local: TerminalClient): {
  readonly client: TerminalClient;
  readonly dispose: () => void;
} {
  const lifetime = new AbortController();
  const connection = {
    invoker: createRelayCoreCoworkInvoker(window.canopyCore),
    signal: lifetime.signal,
  };
  const cloud = createDurableTerminalClient({
    connection: () => (lifetime.signal.aborted ? undefined : connection),
    chatIdOf: webCoreLocalId,
    maxTerminals: MAX_CLOUD_TERMINALS,
    records: createCloudTerminalRecordStore(),
    boundTerminalIds: (projectId, worktreeId) => [
      ...new Set([
        ...getTerminalPanelBindings(
          makeWorktreePanelKey(projectId, worktreeId),
        ),
        ...savedTerminalBindings(
          webCorePanelLayouts.loadLayout({ projectId, worktreeId }).layout,
        ),
      ]),
    ],
  });
  return {
    client: createScopedTerminalClient({
      local,
      cloud,
      isCloudScope: isWebCoreScope,
    }),
    dispose: (): void => {
      cloud.dispose();
      setTimeout(() => lifetime.abort(), KILL_DRAIN_MS);
    },
  };
}
