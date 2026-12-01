/** @jest-environment jsdom */
// New Task's starter-prompts resolver keeps one identity when the page's web
// core connection arrives after its first render (CAN-6093): the connection
// is published from an effect, and a new resolver would rerun New Task's
// prompts read after the first screen's streamed read was already taken,
// sending a REST settings GET on load. Each resolve still uses the newest
// connection.
const mockResolve = jest.fn();
jest.mock('@/lib/cloud-client/cloud-workspace-settings', () => ({
  readCloudWorkspaceSettings: (...args: unknown[]) => mockResolve(...args),
  readSeededBlueprint: jest.fn(),
}));

import { act, type JSX } from 'react';
import { createRoot } from 'react-dom/client';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { useWorkspaceStarterPromptsResolver } from '../workspace-starter-prompts';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type Resolver = ReturnType<typeof useWorkspaceStarterPromptsResolver>;
const seen: Resolver[] = [];

function Probe({
  webCore,
}: {
  webCore: WebCoreConnection | null;
}): JSX.Element {
  seen.push(useWorkspaceStarterPromptsResolver('canopy', webCore));
  return <></>;
}

it('keeps one resolver as the connection arrives, and resolves over the newest one', async () => {
  mockResolve.mockResolvedValue({ ok: false, status: 404, body: null });
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(<Probe webCore={null} />));
  // Only `invoker` is read, and only by the mocked reader.
  const connection = { label: 'connected' } as unknown as WebCoreConnection;
  await act(async () => root.render(<Probe webCore={connection} />));
  expect(seen.length).toBeGreaterThanOrEqual(2);
  expect(new Set(seen).size).toBe(1);
  await act(async () => {
    await seen[seen.length - 1]?.('cloud:ws:ws-1');
  });
  expect(mockResolve).toHaveBeenCalledWith('ws-1', undefined, connection);
  await act(async () => root.unmount());
});
