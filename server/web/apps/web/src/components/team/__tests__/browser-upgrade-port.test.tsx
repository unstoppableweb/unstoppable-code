/** @jest-environment jsdom */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { CanopyClient } from '@canopy/app-core';
import {
  createBrowserUpgradeRecovery,
  createPersonalOrganizationUpgradeStore,
  type PersonalOrganizationUpgradePort,
} from '@canopy/app-state/personal-organization-upgrade';
import type { PersonalProjectOperation } from '@canopy/protocol/organizations';
import {
  useBrowserUpgradePort,
  type ComputerProjectSource,
} from '../browser-upgrade-port';

// The share dialog mounts the port when it opens; its inline team setup
// mounts the store later. A run another tab saves in between binds the port
// to that run's computer, so its reconnect and reads reach it (CAN-6590).

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const accountKey = 'account';
const personalOrganizationId = '30000000-0000-4000-8000-000000000001';
const teamId = '30000000-0000-4000-8000-000000000002';
const promotionOperationId = '30000000-0000-4000-8000-000000000003';
const conversionOperationId = '30000000-0000-4000-8000-000000000004';

const moved: PersonalProjectOperation = {
  operationId: conversionOperationId,
  accountId: accountKey,
  organizationId: teamId,
  desktopSessionId: 'computer-a',
  selection: ['alpha'],
  projects: [
    {
      workspaceId: 'alpha',
      stage: 'complete',
      outcome: 'moved',
      projectId: '30000000-0000-4000-8000-000000000005',
    },
  ],
  updatedAt: new Date().toISOString(),
};

function computerA(): {
  source: ComputerProjectSource;
  query: jest.Mock;
} {
  const query = jest.fn((name: string) =>
    name === 'personalOrganization.operationStatus'
      ? Promise.resolve(moved)
      : Promise.reject(new Error(`unexpected ${name}`)),
  );
  const client = {
    capabilities: { personalProjectConversion: true },
    query,
    command: jest.fn(() => Promise.reject(new Error('unexpected command'))),
  } as unknown as CanopyClient;
  return { source: { client, computerId: 'computer-a', live: true }, query };
}

function saveRun(): void {
  createBrowserUpgradeRecovery(accountKey).write({
    accountKey,
    personalOrganizationId,
    promotionOperationId,
    conversionOperationId,
    name: 'Team',
    selection: ['alpha'],
    inviteEmail: '',
    promotion: {
      promotion: {
        organizationId: teamId,
        name: 'Team',
        personalOrganizationId,
        operationId: promotionOperationId,
        alreadyUpgraded: false,
        warnings: [],
      },
      contextSwitched: true,
      warnings: [],
    },
    invite: null,
    desktopSessionId: 'computer-a',
  });
}

const flush = async (): Promise<void> => {
  for (let tick = 0; tick < 10; tick += 1)
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
};

afterEach(() => {
  localStorage.clear();
});

test('binds the inline setup to a run another tab saved after the dialog opened', async () => {
  const ports: PersonalOrganizationUpgradePort[] = [];
  function Probe({
    computer,
  }: {
    readonly computer: ComputerProjectSource | null;
  }): null {
    ports.push(
      useBrowserUpgradePort(accountKey, computer, personalOrganizationId),
    );
    return null;
  }
  const host = document.createElement('div');
  const root = createRoot(host);
  // The share dialog opens with no saved run and no computer attached.
  act(() => root.render(<Probe computer={null} />));
  const port = ports.at(-1);
  if (!port) throw new Error('no port');

  // Another tab saves a run that moves projects on computer-a.
  saveRun();

  // Inline setup starts: the dialog copies the port into its store.
  const store = createPersonalOrganizationUpgradeStore({
    port: { ...port, isCurrent: () => true },
    accountKey,
    personalOrganizationId,
    recovery: createBrowserUpgradeRecovery(accountKey),
    maxPolls: 0,
  });
  await act(() => store.getState().restore());
  expect(port.canBringProjects).toBe(true);
  expect(store.getState().conversionFailure?.code).toBe('offline');

  // computer-a connects: the run is read from it.
  const a = computerA();
  act(() => root.render(<Probe computer={a.source} />));
  await flush();
  expect(a.query).toHaveBeenCalledWith('personalOrganization.operationStatus', {
    operationId: conversionOperationId,
    acknowledgeTerminal: undefined,
  });
  expect(store.getState().conversionFailure).toBeNull();
  expect(store.getState().operation?.projects[0]?.outcome).toBe('moved');
  store.getState().dispose();
  act(() => root.unmount());
});

test('a convert that fails while the link drops still offers Retry, and the return reads its saved id', async () => {
  saveRun();
  let rejectConvert: (error: Error) => void = () => undefined;
  // The restore read finds nothing recorded; the read after the return finds the move.
  const statuses: Array<PersonalProjectOperation | null> = [null, moved];
  const query = jest.fn((name: string) =>
    name === 'personalOrganization.operationStatus'
      ? Promise.resolve(statuses.shift() ?? null)
      : Promise.reject(new Error(`unexpected ${name}`)),
  );
  const command = jest.fn((name: string) =>
    name === 'personalOrganization.convertProjects'
      ? new Promise((_resolve, reject) => {
          rejectConvert = reject;
        })
      : Promise.reject(new Error(`unexpected ${name}`)),
  );
  const client = {
    capabilities: { personalProjectConversion: true },
    query,
    command,
  } as unknown as CanopyClient;
  const source = (live: boolean): ComputerProjectSource => ({
    client,
    computerId: 'computer-a',
    live,
  });
  const ports: PersonalOrganizationUpgradePort[] = [];
  function Probe({ live }: { readonly live: boolean }): null {
    ports.push(
      useBrowserUpgradePort(accountKey, source(live), personalOrganizationId),
    );
    return null;
  }
  const host = document.createElement('div');
  const root = createRoot(host);
  act(() => root.render(<Probe live />));
  const port = ports.at(-1);
  if (!port) throw new Error('no port');
  const store = createPersonalOrganizationUpgradeStore({
    port: { ...port, isCurrent: () => true },
    accountKey,
    personalOrganizationId,
    recovery: createBrowserUpgradeRecovery(accountKey),
    maxPolls: 0,
  });
  await act(() => store.getState().restore());
  await flush();
  expect(store.getState().conversionFailure).not.toBeNull();

  void store.getState().retryProjects(['alpha']);
  await flush();
  expect(command).toHaveBeenCalledWith(
    'personalOrganization.convertProjects',
    expect.objectContaining({ operationId: conversionOperationId }),
  );
  expect(store.getState().phase).toBe('converting');

  // The link drops while the request is in flight, and the request fails.
  act(() => root.render(<Probe live={false} />));
  await act(async () => rejectConvert(new Error('connection lost')));
  await flush();
  expect(store.getState().conversionFailure).not.toBeNull();
  expect(store.getState().phase).toBe('partial');

  // The link returns: the run is read again under its saved id.
  act(() => root.render(<Probe live />));
  await flush();
  expect(query).toHaveBeenLastCalledWith(
    'personalOrganization.operationStatus',
    { operationId: conversionOperationId, acknowledgeTerminal: undefined },
  );
  expect(store.getState().conversionFailure).toBeNull();
  expect(store.getState().operation?.projects[0]?.outcome).toBe('moved');
  store.getState().dispose();
  act(() => root.unmount());
});
