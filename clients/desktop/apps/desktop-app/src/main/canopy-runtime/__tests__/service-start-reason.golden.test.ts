import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { app } from 'electron';
import {
  attachOrStartCanopyDaemon,
  type CanopySpawnedDaemon,
} from '@canopy/core-client/node';
import type {
  CanopyAuthorityConnection,
  CanopyLeaseClient,
} from '@canopy/core-client';
import {
  hostPlatformOperatingSystem,
  LocalAuthorityIdentityError,
} from '@canopy/core-platform';
import type * as CorePlatform from '@canopy/core-platform';
import type { PlatformOwnedChildServices } from '@canopy/core-runtime';
import { CanopyEndpointRepairRequiredError } from '@canopy/core-runtime/node';
import { BuildStorageStartupRefused } from '@canopy/core-runtime/node/build-storage-startup';
import {
  W5CommitLogStartupTimeoutError,
  W5DataFolderRefusedError,
} from '@canopy/core-runtime/node/w5/commit-log-host';
import { W5MaintenanceRefusedError } from '@canopy/core-runtime/node/w5/maintenance-types';
import {
  CANOPY_DAEMON_EXIT_STARTUP_TIMED_OUT,
  CANOPY_DAEMON_EXIT_USAGE,
  CANOPY_DAEMON_REFUSAL_EXIT_CODES,
} from '@canopy/core-transport/node';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  BACKGROUND_SERVICE_START_REASONS,
  readRemoteBackgroundService,
  SharedBackgroundServiceStatusSchema,
} from '@canopy/protocol/remote-control/shell/background-service';
import { backgroundServiceDiagnostics } from '@canopy/ui-shared/lib/background-service-copy';
import { failureOutcome } from '../../../../../core-daemon/src/process-control';
import {
  AppSetupRequiredError,
  RecordsBackupFailedError,
} from '../../../../../core-daemon/src/service-root-errors';
import { W5DaemonHandoffError } from '../../lib/w5-handoff-store';
import {
  createElectronDaemonConnectionService,
  markUnreachable,
} from '../electron-daemon-connection';
import {
  createElectronDaemonHealth,
  getElectronDaemonHealth,
  type ElectronDaemonHealth,
} from '../electron-daemon-health';
import {
  disposeDaemonStartDiagnostics,
  getDaemonStartDiagnostics,
} from '../electron-daemon-host';
import { startW5FlipHandoff } from '../w5-flip-handoff';
import { runW5FlipHandoff } from '../w5-flip-handoff-sequence';

jest.mock('@canopy/core-platform', () => {
  const actual = jest.requireActual<typeof CorePlatform>(
    '@canopy/core-platform',
  );
  return {
    ...actual,
    hostPlatformOperatingSystem: jest.fn(actual.hostPlatformOperatingSystem),
  };
});
jest.mock('../w5-flip-handoff-sequence', () => ({
  runW5FlipHandoff: jest.fn(),
}));

type Client = CanopyLeaseClient & CanopyAuthorityConnection;
type Exit = Awaited<CanopySpawnedDaemon['exited']>;

const AUTHORITY = 'daemon-auth';
const CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:7',
  authorityId: AUTHORITY,
  interfaceKind: 'desktop',
  grants: [],
};
const LOG_LINE = 'Startup log: background-service.log';

function newHealth(): ElectronDaemonHealth {
  const health = createElectronDaemonHealth({
    warn: () => undefined,
    info: () => undefined,
  });
  health.setConsumerEnabled('files_reads', true);
  return health;
}

function launchFailure(exit: Exit): Promise<Error> {
  return attachOrStartCanopyDaemon<Client>({
    dataRoot: '/data',
    dataRootHash: 'a'.repeat(64),
    runtimeMode: 'dev',
    daemon: { executable: '/app/daemon' },
    platform: 'linux',
    protocolVersions: [1],
    probeIntervalMs: 1,
    ports: {
      supervisor: {
        inspectProcess: () => Promise.resolve(null),
        spawnDaemon: () =>
          Promise.resolve({ pid: 4242, exited: Promise.resolve(exit) }),
        terminateDaemon: () => Promise.resolve(),
      },
      claim: {
        tryAcquire: () => Promise.resolve({ kind: 'acquired', handle: {} }),
        release: () => Promise.resolve('released'),
      },
      descriptor: {
        read: () => Promise.resolve(null),
        readToken: () => Promise.resolve(null),
      },
    },
    attach: () => Promise.reject(new Error('Nothing to attach to.')),
    dispose: () => undefined,
  }).then(
    () => new Error('The service started.'),
    (error: unknown) =>
      error instanceof Error ? error : new Error('Not an error.'),
  );
}

async function failedStart(exit: Exit): Promise<ElectronDaemonHealth> {
  const health = newHealth();
  const owner = new AbortController();
  const error = await launchFailure(exit);
  const service = createElectronDaemonConnectionService<Client>({
    enabled: true,
    authorityId: AUTHORITY,
    onReachability: (event) => health.observe(event),
    attach: () => Promise.reject(error),
  });
  await service.get(CALLER, owner.signal).catch(() => undefined);
  owner.abort();
  await service.dispose();
  return health;
}

const copied = (health: ElectronDaemonHealth): string[] =>
  backgroundServiceDiagnostics({
    status: health.getStatus(),
    place: 'this-computer',
  }).split('\n');

const reasonLines = (lines: readonly string[]): string[] =>
  lines.filter((line) => /^Startup (reason|log):/.test(line));

const SECRETS = {
  home: '/home/mallory-example',
  user: 'mallory-example',
  token: ['ghp', '0123456789abcdefghijABCDEFGHIJ012345'].join('_'),
};
const PRIVATE_TEXT = `${SECRETS.home}/.app/records.json could not be read by ${SECRETS.user} with ${SECRETS.token}`;

const RECOVERY = [
  'platform-unsupported',
  'invalid-request',
  'runtime-unavailable',
  'identity-unprovable',
  'claim-held',
  'claim-ambiguous',
  'endpoint-unavailable',
  'claim-lost',
  'release-uncertain',
  'writer-exit-unconfirmed',
] as const;

const SERVICE_ERRORS: readonly (readonly [string, unknown])[] = [
  [
    'commit_log_timeout',
    new W5CommitLogStartupTimeoutError('open_log', PRIVATE_TEXT),
  ],
  [
    'build_storage_refused',
    new BuildStorageStartupRefused('secure-relocation-required', PRIVATE_TEXT),
  ],
  ['local_identity_error', new LocalAuthorityIdentityError('invalid_root')],
  [
    'endpoint_repair_required',
    new CanopyEndpointRepairRequiredError(PRIVATE_TEXT),
  ],
  [
    'data_folder_scope_mismatch',
    new W5DataFolderRefusedError('scope_mismatch', PRIVATE_TEXT),
  ],
  [
    'data_folder_invalid_evidence',
    new W5DataFolderRefusedError('invalid_evidence', PRIVATE_TEXT),
  ],
  ['app_setup_required', new AppSetupRequiredError('chat_projects')],
  ['records_backup_failed', new RecordsBackupFailedError(PRIVATE_TEXT)],
  ...RECOVERY.map(
    (reason) =>
      [
        `recovery_${reason.replaceAll('-', '_')}`,
        new W5MaintenanceRefusedError(reason),
      ] as const,
  ),
  ['unknown', new Error(PRIVATE_TEXT)],
];

describe('Why the background service did not start (CAN-9905)', () => {
  it.each(SERVICE_ERRORS)(
    'copies %s for that error in the service, and none of its text',
    async (reason, error) => {
      const { code } = failureOutcome(error);
      const lines = copied(await failedStart({ code, signal: null }));

      expect(reasonLines(lines)).toEqual([
        `Startup reason: ${reason}`,
        LOG_LINE,
      ]);
      for (const secret of Object.values(SECRETS))
        expect(lines.join('\n')).not.toContain(secret);
    },
  );

  it('knows a reason for every refusal code, and tests every reason', async () => {
    const usage = copied(
      await failedStart({ code: CANOPY_DAEMON_EXIT_USAGE, signal: null }),
    );
    expect(reasonLines(usage)).toEqual([
      'Startup reason: bad_arguments',
      LOG_LINE,
    ]);
    for (const code of CANOPY_DAEMON_REFUSAL_EXIT_CODES)
      expect(copied(await failedStart({ code, signal: null }))).not.toContain(
        'Startup reason: unknown',
      );
    expect([...BACKGROUND_SERVICE_START_REASONS].sort()).toEqual(
      ['bad_arguments', ...SERVICE_ERRORS.map(([reason]) => reason)].sort(),
    );
  });

  it.each([
    ['an older service, which exits 1', { code: 1, signal: null }],
    [
      'a newer service with a code not on the list',
      { code: 113, signal: null },
    ],
    ['a Windows crash code', { code: 0xc0000005, signal: null }],
    ['a killed service', { code: null, signal: 'SIGKILL' }],
  ])('copies unknown for %s', async (_, exit) => {
    expect(reasonLines(copied(await failedStart(exit)))).toEqual([
      'Startup reason: unknown',
      LOG_LINE,
    ]);
  });

  it('gives a paired device of any version the reason or unknown, never an error', async () => {
    const status = (
      await failedStart({
        code: CANOPY_DAEMON_EXIT_STARTUP_TIMED_OUT,
        signal: null,
      })
    ).getStatus();
    expect(SharedBackgroundServiceStatusSchema.safeParse(status).success).toBe(
      true,
    );
    const seen = (launch: unknown): string[] =>
      reasonLines(
        backgroundServiceDiagnostics({
          status: readRemoteBackgroundService({ ...status, launch }),
          place: 'remote-control',
        }).split('\n'),
      );
    expect(seen(status.launch)).toEqual([
      'Startup reason: commit_log_timeout',
      LOG_LINE,
    ]);
    for (const launch of [
      undefined,
      { exitCode: 'later', reason: PRIVATE_TEXT },
      { exitCode: 113, later: true },
    ])
      expect(seen(launch)).toEqual(['Startup reason: unknown', LOG_LINE]);
  });

  it('adds no line to the report of a service that started', () => {
    const health = newHealth();
    const before = copied(health);
    health.observe({
      kind: 'unreachable',
      reason: 'start_failed',
      launch: {
        refusal: 'exited_before_ready',
        exitCode: CANOPY_DAEMON_EXIT_STARTUP_TIMED_OUT,
      },
    });
    expect(reasonLines(copied(health))).toHaveLength(2);
    health.observe({ kind: 'reached' });

    expect(copied(health).slice(0, -1)).toEqual(before.slice(0, -1));
    expect(health.getStatus()).not.toHaveProperty('launch');
  });

  describe('Restart required', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('says no with the reason while a retry is still due, and yes after the last one', async () => {
      const health = newHealth();
      const launch = {
        refusal: 'exited_before_ready',
        exitCode: CANOPY_DAEMON_EXIT_STARTUP_TIMED_OUT,
      } as const;
      let tries = 0;
      const fail = (): void =>
        health.observe({
          kind: 'unreachable',
          reason: 'start_failed',
          mayPass: true,
          launch: { ...launch },
        });
      health.observe({ kind: 'reached' });
      health.setAutomaticRetry(() => {
        tries += 1;
        fail();
        return Promise.resolve(false);
      });
      fail();
      for (const expected of [0, 1, 2]) {
        expect(tries).toBe(expected);
        expect(copied(health)).toEqual(
          expect.arrayContaining([
            'Restart required: no',
            'Startup reason: commit_log_timeout',
            LOG_LINE,
          ]),
        );
        await jest.runOnlyPendingTimersAsync();
      }

      health.requireRestart('exited_before_ready', launch);
      const last = tries;
      await jest.advanceTimersByTimeAsync(3_600_000);
      expect(tries).toBe(last);
      expect(copied(health)).toEqual(
        expect.arrayContaining([
          'Restart required: yes',
          'Startup reason: commit_log_timeout',
          LOG_LINE,
        ]),
      );
      health.stop();
    });
  });

  it('saves a failed start and its reason on Windows, where the service has no stderr, and copies it after the handoff', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'service-start-reason-'));
    const getPath = jest.spyOn(app, 'getPath').mockReturnValue(directory);
    const getuid = Object.getOwnPropertyDescriptor(process, 'getuid');
    jest.mocked(hostPlatformOperatingSystem).mockReturnValue('win32');
    Object.defineProperty(process, 'getuid', {
      configurable: true,
      value: undefined,
    });
    try {
      const exits = [CANOPY_DAEMON_EXIT_STARTUP_TIMED_OUT, 0xc0000005];
      const children: PlatformOwnedChildServices = {
        spawn: () =>
          Promise.resolve({
            pid: 4242,
            exited: Promise.resolve({
              code: exits.shift() ?? null,
              signal: null,
            }),
            commit: () => undefined,
            terminate: () => Promise.resolve(),
          }),
      };
      const diagnostics = getDaemonStartDiagnostics();
      const request = { executable: 'daemon.exe', args: [], environment: {} };
      for (let start = 0; start < 2; start += 1) {
        const child = await diagnostics?.wrap(children).spawn(request);
        await child?.exited;
      }
      await diagnostics
        ?.wrap({
          spawn: () =>
            Promise.reject(
              Object.assign(new Error('The launcher did not load.'), {
                reason: 'load_failed',
                loadDiagnostic: `${homedir().toUpperCase()}\\app\\addon.node`,
              }),
            ),
        })
        .spawn(request)
        .catch(() => undefined);
      jest.mocked(runW5FlipHandoff).mockRejectedValue(
        new W5DaemonHandoffError(
          'exited_before_ready',
          undefined,
          markUnreachable(
            await launchFailure({
              code: CANOPY_DAEMON_EXIT_STARTUP_TIMED_OUT,
              signal: null,
            }),
            'start_failed',
          ),
          'attach_or_start',
        ),
      );
      await startW5FlipHandoff({ admission: { kind: 'admitted' } });
      await diagnostics?.flush();

      const text = await readFile(
        join(directory, 'background-service.log'),
        'utf8',
      );
      const records = text
        .trim()
        .split('\n')
        .map((line): unknown => JSON.parse(line));
      expect(records).toEqual([
        expect.objectContaining({
          kind: 'attempt',
          os: 'win32',
          exitCode: CANOPY_DAEMON_EXIT_STARTUP_TIMED_OUT,
          startReason: 'commit_log_timeout',
          stderrEnd: 'unavailable',
        }),
        expect.objectContaining({
          kind: 'attempt',
          systemExitCode: 0xc0000005,
          startReason: 'unknown',
        }),
        expect.objectContaining({
          kind: 'attempt',
          nativeStage: 'load_failed',
          loadDiagnostic: '~\\app\\addon.node',
        }),
        expect.objectContaining({
          kind: 'handoff',
          stage: 'attach_or_start',
          refusal: 'exited_before_ready',
          exitCode: CANOPY_DAEMON_EXIT_STARTUP_TIMED_OUT,
        }),
      ]);
      expect(copied(getElectronDaemonHealth())).toEqual([
        'Background service diagnostics (format 2)',
        'Viewed from: this-computer',
        'Service state: unavailable',
        'Reason: start_failed',
        'Try again: idle',
        'Restart required: yes',
        'Startup handoff failure: exited_before_ready',
        'Startup handoff stage: attach_or_start',
        'Startup error kind: unavailable',
        'Startup refusal: exited_before_ready',
        `Startup exit code: ${CANOPY_DAEMON_EXIT_STARTUP_TIMED_OUT}`,
        'Startup reason: commit_log_timeout',
        LOG_LINE,
        'Status sequence: 1',
      ]);
    } finally {
      if (getuid) Object.defineProperty(process, 'getuid', getuid);
      jest
        .mocked(hostPlatformOperatingSystem)
        .mockImplementation(
          jest.requireActual<typeof CorePlatform>('@canopy/core-platform')
            .hostPlatformOperatingSystem,
        );
      getPath.mockRestore();
      disposeDaemonStartDiagnostics();
      getElectronDaemonHealth().stop();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
