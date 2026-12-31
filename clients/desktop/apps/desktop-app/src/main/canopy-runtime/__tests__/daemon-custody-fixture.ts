import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgentHostRequestBroker,
  type RecordedWorkOwnership,
} from '@canopy/core-runtime/node/agent/host-requests';
import type { CloudAccountAuthorityRead } from '@canopy/core-runtime/node/cloud-account/authority';
import { readCloudAccountRecord } from '@canopy/core-runtime/node/cloud-account/record';
import { DEFAULT_PREFERENCES } from '@canopy/core-runtime/node/preferences/domain';
import type { CoreProviderAuthStatus } from '@canopy/protocol/canopy-core';
import type { PreferencesData } from '@canopy/protocol/preferences';
import {
  createDaemonHelperHost,
  type DaemonHelperHost,
} from '../../../../../core-daemon/src/agent-helper-runs';
import { createDaemonSelfCustody } from '../../../../../core-daemon/src/agent-self-custody';

export const CUSTODY_LOGIN_CANARY = 'sk-ant-canary-login';
export const CUSTODY_KEY_CANARY = 'sk-ant-canary-key';

const SIGNED_IN: CoreProviderAuthStatus = {
  authenticated: true,
  accountLabel: null,
  detail: null,
  error: null,
  accountKind: 'subscription',
};

export function custodyAccount(): CloudAccountAuthorityRead {
  const at = '2026-12-21T12:00:00.000Z';
  const record = readCloudAccountRecord({
    apiKey: 'cloud-key',
    authMode: 'oauth',
    credentialSource: 'oauth_desktop',
    account: {
      id: 'account-1',
      name: 'A',
      email: 'a@example.com',
      role: 'ADMIN',
    },
    organizations: [],
    personalOrganizationId: '33333333-3333-4333-8333-333333333333',
    enforcedSettings: [],
    createdAt: at,
    updatedAt: at,
  });
  if (!record) throw new Error('The test account is malformed.');
  return {
    kind: 'ok',
    record,
    credentialGeneration: 1,
    sessionExpired: false,
    provenance: {
      credentialGeneration: 1,
      credential: 'accepted',
      membership: true,
      policy: true,
    },
  };
}

export interface DaemonCustodyOptions {
  readonly preferences?: Partial<PreferencesData> | 'unreadable';
  readonly environment?: Readonly<Record<string, string>>;
  readonly status?: Partial<CoreProviderAuthStatus>;
  readonly owner?: RecordedWorkOwnership;
  readonly account?: CloudAccountAuthorityRead;
}

export interface DaemonCustodyHost {
  readonly daemon: DaemonHelperHost;
  readonly broker: AgentHostRequestBroker;
  readonly root: string;
  readonly signOutOfClaude: () => Promise<void>;
  readonly changeAccount: (next: CloudAccountAuthorityRead) => void;
}

export function useDaemonCustody(): (
  options?: DaemonCustodyOptions,
) => DaemonCustodyHost {
  let root = '';
  const open: DaemonCustodyHost[] = [];

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'daemon-custody-')));
    await mkdir(join(root, '.claude'), { mode: 0o700 });
    await mkdir(join(root, 'secure'), { mode: 0o700 });
    await writeFile(
      join(root, '.claude', '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: CUSTODY_LOGIN_CANARY,
          refreshToken: CUSTODY_LOGIN_CANARY,
        },
      }),
      { mode: 0o600 },
    );
  });

  afterEach(async () => {
    for (const { daemon, broker } of open.splice(0)) {
      broker.close();
      await daemon.close();
    }
    await rm(root, { recursive: true, force: true });
  });

  return (options = {}) => {
    const home = root;
    const listeners = new Set<() => void>();
    let account: CloudAccountAuthorityRead = options.account ?? {
      kind: 'inactive',
    };
    const { preferences } = options;
    const readPreferences = (): Promise<PreferencesData | undefined> =>
      Promise.resolve(
        preferences === 'unreadable'
          ? undefined
          : { ...DEFAULT_PREFERENCES, ...preferences },
      );
    const selfCustody = createDaemonSelfCustody(
      {
        os: 'linux',
        dataRoot: home,
        secureDataRoot: join(home, 'secure'),
        environment: () => ({ HOME: home, ...options.environment }),
        deviceGatewayOnlyMode: {
          read: () => Promise.resolve(false),
          generation: () => 0,
        },
        readPreferences,
        cloudAccount: () => ({
          read: (): Promise<CloudAccountAuthorityRead> =>
            Promise.resolve(account),
          onAccountChanged: (listener: () => void): (() => void) => {
            listeners.add(listener);
            return () => void listeners.delete(listener);
          },
        }),
        workOwnership: () =>
          Promise.resolve(options.owner ?? { kind: 'personal' }),
        claudeStatus: {
          probe: () => Promise.resolve({ ...SIGNED_IN, ...options.status }),
        },
        userEnvironmentInjector: {
          prime: () => Promise.resolve(),
          inject: () => ({}),
        },
      },
      { readPreferences },
    );
    const host: DaemonCustodyHost = {
      daemon: createDaemonHelperHost({
        operations: {} as never,
        systemOwnerId: 'local',
        selfCustody,
      }),
      broker: new AgentHostRequestBroker({
        selfCustody: selfCustody.handlers,
      }),
      root: home,
      signOutOfClaude: () => rm(join(home, '.claude', '.credentials.json')),
      changeAccount: (next) => {
        account = next;
        for (const listener of [...listeners]) listener();
      },
    };
    open.push(host);
    return host;
  };
}
