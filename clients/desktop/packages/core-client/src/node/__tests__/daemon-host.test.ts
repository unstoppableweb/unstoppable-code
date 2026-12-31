import { execFileSync } from 'node:child_process';
import nodeCrypto, { createHash, randomUUID } from 'node:crypto';
import { existsSync, promises as fsModule } from 'node:fs';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, win32 } from 'node:path';
import {
  createPlatformEndpointServices,
  createOwnedChildServices,
  createPlatformServices,
  WINDOWS_PROCESS_FILE,
} from '@canopy/core-platform';
import {
  createCanopyDaemonServerProof,
  createCanopyDesktopPeerProof,
  deriveVaultSeedKey,
  openVaultFamilySeed,
} from '@canopy/core-transport';
import { CanopyClientError } from '../../errors';
import {
  createCanopyDaemonHostLaunch,
  createDaemonOwnerCredential,
  type CanopyDaemonHostLaunch,
  type CanopyDaemonHostLaunchOptions,
  type CanopyDaemonMigrationLaunch,
  type CanopyOwnedDaemonChildren,
} from '../index';

// Real files; native child ownership exists on Darwin, Linux and Windows.
// Windows uses the prebuilt addon (CANOPY_OWNED_CHILD_ADDON, else the
// build:owned-child default) and the identity helper: a loaded addon stays
// mapped, so it is never built into a deleted temp directory.
const windows = process.platform === 'win32';
const os =
  process.platform === 'darwin' ? 'darwin' : windows ? 'win32' : 'linux';
const ROOT = resolve(__dirname, '../../../../..');
const HELPER = join(ROOT, '.cache/bin/win32-x64', WINDOWS_PROCESS_FILE);
const native = createPlatformServices(
  os,
  createPlatformEndpointServices(os),
  windows ? { windowsProcessPath: HELPER } : {},
);
const signal = new AbortController().signal;
const SECRET = 'a'.repeat(64);
const node = process.execPath;
let nativePath = '';
let nativeDirectory = '';
let root = '';
let runtime = '';
let endpoint: { kind: 'socket' | 'pipe'; path: string } = {
  kind: 'socket',
  path: '',
};

/** The prebuilt Windows addon, building the default output only when absent. */
function windowsAddon(): string {
  const configured = process.env.CANOPY_OWNED_CHILD_ADDON;
  const addon = configured
    ? resolve(ROOT, configured)
    : join(ROOT, '.cache/native-owned-child/win32-x64/core-owned-child.node');
  if (!existsSync(addon)) {
    if (configured) throw new Error(`Missing owned-child addon ${addon}`);
    execFileSync(
      process.execPath,
      [join(ROOT, 'scripts/build-owned-child.mjs')],
      {
        cwd: ROOT,
        windowsHide: true,
      },
    );
  }
  if (!existsSync(HELPER))
    execFileSync(
      process.execPath,
      [join(ROOT, 'scripts/build-windows-process-identity.mjs')],
      { cwd: ROOT, windowsHide: true },
    );
  return addon;
}

/** The start identity of a live process, for exit checks that survive PID reuse. */
async function identityOf(pid: number): Promise<string> {
  const observed = await native.supervision.inspectProcess({ pid });
  if (observed.state !== 'running')
    throw new Error(`process ${pid} is ${observed.state}`);
  return observed.startIdentity;
}

/** Gone: no process, or another one, under the PID; polls up to `ms`. */
async function goneWithin(
  pid: number,
  startIdentity: string,
  ms = 5_000,
): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    const observed = await native.supervision.inspectProcess({ pid });
    if (
      observed.state === 'absent' ||
      (observed.state === 'running' && observed.startIdentity !== startIdentity)
    )
      return true;
    if (Date.now() > deadline) return false;
    await new Promise((done) => setTimeout(done, 50));
  }
}

/** Polls for a PID file a fixture writes once it is ready. */
async function pidFrom(file: string, ms = 20_000): Promise<number> {
  const deadline = Date.now() + ms;
  for (;;) {
    const pid = Number(await fs.readFile(file, 'utf8').catch(() => ''));
    if (Number.isSafeInteger(pid) && pid > 0) return pid;
    if (Date.now() > deadline) throw new Error(`no PID in ${file}`);
    await new Promise((done) => setTimeout(done, 25));
  }
}

/**
 * Root source spawning a detached Node leaf. libuv's kill-on-close job takes
 * only attached children, so the leaf sits in the owned job alone and outlives
 * its parent: only owned-job cleanup ends it. It writes its PID once its stop
 * watch runs and ends itself on the stop file or after a minute.
 */
const detachedLeaf = (pidFile: string, stopFile: string): string => {
  const leaf = `const fs=require('fs');setInterval(()=>{if(fs.existsSync(${JSON.stringify(stopFile)}))process.exit(0)},25);setTimeout(()=>process.exit(70),60000);fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid))`;
  return `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(leaf)}],{stdio:'ignore',detached:true,windowsHide:true});`;
};

const host = (
  overrides: Partial<CanopyDaemonHostLaunchOptions> = {},
): CanopyDaemonHostLaunch =>
  createCanopyDaemonHostLaunch({
    dataRoot: root,
    runtimeMode: 'dev',
    executable: node,
    platform: os,
    supervision: native.supervision,
    ownedChildren: createOwnedChildServices({ os, nativePath }),
    environmentSource: { ...process.env, SENTINEL_SECRET: 'env-leak' },
    prepareRuntime: async () => {
      await fs.mkdir(runtime, { recursive: true, mode: 0o700 });
    },
    expectedEndpoint: endpoint,
    verifyPrivateFile: () => Promise.resolve(),
    ...overrides,
  });

const publish = async (
  fields: object = {},
): Promise<{ raw: object; tokenRef: string }> => {
  await fs.mkdir(runtime, { recursive: true, mode: 0o700 });
  const tokenRef = join(runtime, `core-${randomUUID()}.token`);
  await fs.writeFile(tokenRef, SECRET, { mode: 0o600 });
  const raw = { version: 1, pid: 1, endpoint, tokenRef, ...fields };
  await fs.writeFile(join(runtime, 'core.json'), JSON.stringify(raw));
  return { raw, tokenRef };
};

describe('daemon host', () => {
  beforeAll(async () => {
    if (windows) {
      nativePath = windowsAddon();
      return;
    }
    nativeDirectory = await fs.realpath(
      await fs.mkdtemp(join(tmpdir(), 'daemon-host-native-')),
    );
    nativePath = join(nativeDirectory, 'core-owned-child.node');
    execFileSync(process.execPath, [
      resolve('scripts/build-owned-child.mjs'),
      '--out',
      nativePath,
    ]);
  }, 600_000);
  afterAll(async () => {
    if (nativeDirectory)
      await fs.rm(nativeDirectory, { recursive: true, force: true });
  });
  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'daemon-host-')));
    runtime = join(root, 'runtime');
    endpoint = windows
      ? { kind: 'pipe', path: `\\\\.\\pipe\\daemon-host-${randomUUID()}` }
      : { kind: 'socket', path: join(runtime, 'core.sock') };
  });
  afterEach(() =>
    fs.rm(root, { recursive: true, force: true, maxRetries: 10 }),
  );
  // Directory links need no privilege on Windows as junctions.
  const directoryLink = windows ? 'junction' : 'dir';

  it('passes the W5 host switch and pre-spawn step to every launch, and neither by default', () => {
    const beforeSpawn = {
      timeoutMs: 60_000,
      run: (): Promise<void> => Promise.resolve(),
    };
    const launch = host({ w5Host: true, beforeSpawn });
    expect(launch.daemon).toEqual({ executable: node, w5Host: true });
    expect(launch.beforeSpawn).toBe(beforeSpawn);
    const plain = host();
    expect(plain.daemon).toEqual({ executable: node });
    expect(plain).not.toHaveProperty('beforeSpawn');
    expect(host({ w5Host: false }).daemon).toEqual({ executable: node });
    // A trusted spawn request changes neither root binding nor discovery ports.
    expect(launch.dataRootHash).toBe(plain.dataRootHash);
    expect(launch.dataRoot).toBe(plain.dataRoot);
  });

  it('prepares the runtime before reading, and reports only absence as null', async () => {
    const { dataRootHash, ports } = host();
    expect(dataRootHash).toBe(createHash('sha256').update(root).digest('hex'));
    await expect(ports.descriptor.read(signal)).resolves.toBeNull();
    const { raw, tokenRef } = await publish();
    await expect(ports.descriptor.read(signal)).resolves.toEqual(raw);
    await expect(ports.descriptor.readToken(tokenRef, signal)).resolves.toBe(
      SECRET,
    );
  });

  // CAN-8192: a stopping daemon unlinks its token before its descriptor.
  it('reads an absent token as null, and keeps failing a malformed, foreign or churning one', async () => {
    const { descriptor } = host().ports;
    const { tokenRef } = await publish();
    await fs.rm(tokenRef);
    await expect(descriptor.readToken(tokenRef, signal)).resolves.toBeNull();
    // Unlinked while the permission check runs: absent, not exposed.
    await fs.writeFile(tokenRef, SECRET, { mode: 0o600 });
    const unlinking = host({
      verifyPrivateFile: async (file) => {
        await fs.rm(file);
        throw new Error('gone');
      },
    }).ports.descriptor;
    await expect(unlinking.readToken(tokenRef, signal)).resolves.toBeNull();
    const failure = (pending: Promise<string | null>): Promise<string> =>
      pending.then(
        (value) => `resolved ${String(value)}`,
        (error: unknown) =>
          error instanceof CanopyClientError
            ? `${error.payload.kind}: ${error.payload.message}`
            : String(error),
      );
    const failures: string[] = [];
    await fs.writeFile(tokenRef, 'not-a-token', { mode: 0o600 });
    failures.push(await failure(descriptor.readToken(tokenRef, signal)));
    failures.push(
      await failure(
        descriptor.readToken(join(root, `core-${randomUUID()}.token`), signal),
      ),
    );
    // Replaced on every observation: churn is never absence.
    let replacements = 0;
    const churning = host({
      verifyPrivateFile: async (file) => {
        replacements += 1;
        await fs.writeFile(`${file}.next`, SECRET, { mode: 0o600 });
        await fs.rename(`${file}.next`, file);
        throw new Error('replaced');
      },
    }).ports.descriptor;
    failures.push(await failure(churning.readToken(tokenRef, signal)));
    expect(replacements).toBe(3);
    expect(failures).toEqual([
      'failed_precondition: Core token is missing or malformed.',
      'failed_precondition: Core token reference is foreign.',
      'failed_precondition: Core runtime file changed during read.',
    ]);
  });

  it('fails closed on symlinked, foreign, or unverifiable references without deleting them', async () => {
    const { descriptor } = host().ports;
    const valid = await publish();
    const elsewhere = join(root, 'elsewhere.json');
    await fs.rename(join(runtime, 'core.json'), elsewhere);
    await fs.symlink(elsewhere, join(runtime, 'core.json'));
    const linkedToken = join(runtime, `core-${randomUUID()}.token`);
    await fs.symlink(valid.tokenRef, linkedToken);
    const rejected = await Promise.allSettled([
      descriptor.read(signal),
      descriptor.readToken(linkedToken, signal),
      descriptor.readToken(join(root, `core-${randomUUID()}.token`), signal),
    ]);
    for (const fields of [
      { endpoint: { kind: 'socket', path: join(root, 'other.sock') } },
      { tokenRef: join(root, `core-${randomUUID()}.token`) },
      { tokenRef: join(runtime, 'core-not-a-uuid.token') },
    ]) {
      await fs.rm(join(runtime, 'core.json'));
      await publish(fields);
      rejected.push(...(await Promise.allSettled([descriptor.read(signal)])));
    }
    const insecure = host({
      verifyPrivateFile: () => Promise.reject(new Error('insecure')),
    }).ports.descriptor;
    rejected.push(
      ...(await Promise.allSettled([
        insecure.read(signal),
        insecure.readToken(valid.tokenRef, signal),
      ])),
    );
    for (const result of rejected) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected')
        expect(result.reason).toBeInstanceOf(CanopyClientError);
    }
    await expect(fs.readFile(elsewhere, 'utf8')).resolves.toBe(
      JSON.stringify(valid.raw),
    );
    await expect(fs.readFile(valid.tokenRef, 'utf8')).resolves.toBe(SECRET);
  });

  it('maps inspection to start identity and fails typed when unverifiable', async () => {
    const self = host().ports.supervisor.inspectProcess(process.pid, signal);
    expect(typeof (await self)?.startIdentity).toBe('string');
    const supervision = {
      ...native.supervision,
      inspectProcess: (): Promise<{ state: 'unverifiable'; reason: string }> =>
        Promise.resolve({ state: 'unverifiable' as const, reason: '/secret' }),
    };
    const failure = host({ supervision }).ports.supervisor.inspectProcess(
      process.pid,
      signal,
    );
    await expect(failure).rejects.toThrow(CanopyClientError);
    await expect(failure).rejects.not.toThrow('/secret');
  });

  it.each(['before', 'during'])(
    'rejects runtime replacement %s a token read without leaking the replacement token',
    async (when) => {
      const { tokenRef } = await publish();
      const replacement = join(root, 'replacement');
      await fs.mkdir(replacement, { mode: 0o700 });
      await fs.writeFile(
        join(replacement, tokenRef.slice(runtime.length + 1)),
        'b'.repeat(64),
        { mode: 0o600 },
      );
      const swap = async (): Promise<void> => {
        await fs.rename(runtime, join(root, 'original-runtime'));
        await fs.symlink(replacement, runtime, directoryLink);
      };
      const { descriptor } = host({
        verifyPrivateFile: async (file) => {
          if (when === 'during' && file === tokenRef) await swap();
        },
      }).ports;
      await descriptor.read(signal);
      if (when === 'before') await swap();
      await expect(
        descriptor.readToken(tokenRef, signal),
      ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
      await expect(
        fs.readFile(
          join(root, 'original-runtime', tokenRef.slice(runtime.length + 1)),
          'utf8',
        ),
      ).resolves.toBe(SECRET);
    },
  );

  const verifyStorageOverrideEnvironment = async (): Promise<void> => {
    for (const runtimeMode of ['prod', 'rc', 'dev'] as const) {
      const data = join(root, 'custom data');
      const secure = join(root, 'custom secrets');
      const out = join(root, 'environment.json');
      const script = `process.chdir(process.argv[2]);require('fs').writeFileSync(process.argv[1],JSON.stringify({environment:process.env,data:process.env.CANOPY_DATA_DIR&&require('path').resolve(process.env.CANOPY_DATA_DIR),secure:process.env.CANOPY_SECURE_DATA_DIR&&require('path').resolve(process.env.CANOPY_SECURE_DATA_DIR)}))`;
      const overrideCases: Readonly<Record<string, string | undefined>>[] = [
        { CANOPY_DATA_DIR: ` ${data} ` },
        { CANOPY_SECURE_DATA_DIR: ` ${secure} ` },
        { CANOPY_DATA_DIR: data, CANOPY_SECURE_DATA_DIR: secure },
        {
          CANOPY_DATA_DIR: relative(process.cwd(), data),
          CANOPY_SECURE_DATA_DIR: relative(process.cwd(), secure),
        },
        { canopy_data_dir: data, CaNoPy_SeCuRe_DaTa_DiR: secure },
        { CANOPY_DATA_DIR: data, canopy_data_dir: data },
        { CANOPY_DATA_DIR: data, CANOPY_SECURE_DATA_DIR: '  ' },
        { CANOPY_DATA_DIR: '  ', CANOPY_SECURE_DATA_DIR: secure },
        { CANOPY_DATA_DIR: '', CANOPY_SECURE_DATA_DIR: '' },
        { CANOPY_DATA_DIR: ' \t ', CANOPY_SECURE_DATA_DIR: ' \t ' },
        {},
      ];
      for (const overrides of overrideCases) {
        const environmentSource = {
          ...(windows
            ? {
                SystemRoot: process.env.SystemRoot,
                USERPROFILE: root,
                APPDATA: root,
              }
            : { HOME: root }),
          ...overrides,
          SENTINEL_SECRET: 'env-leak',
          NODE_OPTIONS: '--invalid-option',
        };
        const { supervisor } = host({ runtimeMode, environmentSource }).ports;
        const child = await supervisor.spawnDaemon({
          executable: node,
          args: ['-e', script, out, root],
          signal,
        });
        try {
          await expect(child.exited).resolves.toEqual({
            code: 0,
            signal: null,
          });
          const received: unknown = JSON.parse(await fs.readFile(out, 'utf8'));
          expect(received).toMatchObject({
            environment: windows ? { USERPROFILE: root } : { HOME: root },
          });
          for (const name of [
            'CANOPY_DATA_DIR',
            'CANOPY_SECURE_DATA_DIR',
          ] as const) {
            const value = Object.entries(overrides)
              .find(
                ([key]) => (windows ? key.toUpperCase() : key) === name,
              )?.[1]
              ?.trim();
            if (value) {
              expect(received).toHaveProperty(
                ['environment', name],
                resolve(value),
              );
              expect(received).toHaveProperty(
                name === 'CANOPY_DATA_DIR' ? 'data' : 'secure',
                resolve(value),
              );
            } else expect(received).not.toHaveProperty(['environment', name]);
          }
          for (const name of [
            'canopy_data_dir',
            'CaNoPy_SeCuRe_DaTa_DiR',
            'SENTINEL_SECRET',
            'NODE_OPTIONS',
          ])
            expect(received).not.toHaveProperty(['environment', name]);
        } finally {
          await supervisor.terminateDaemon(child, signal);
        }
      }
    }
  };

  // Darwin and Linux share these native cases; Windows registers its own
  // variants (below), so no OS reports another's cases as skipped.
  const posixIt = windows ? undefined : it;

  posixIt?.(
    'hands the claim over stdin, never argv or env, and forwards only allowed storage overrides',
    async () => {
      await verifyStorageOverrideEnvironment();
      const out = join(root, 'child.txt');
      const script = `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>require('fs').writeFileSync(process.argv[1],[s,process.env.CANOPY_DAEMON_CLAIM_HANDOFF??'-',JSON.stringify([process.argv,process.env])].join('\\n')))`;
      const handle = { claimId: 'bearer-claim-secret', dataRoot: root };
      const { supervisor } = host().ports;
      const run = async (claimHandle?: object): Promise<string[]> => {
        const command = { executable: node, args: ['-e', script, out], signal };
        const child = await supervisor.spawnDaemon({ ...command, claimHandle });
        await expect(child.exited).resolves.toEqual({ code: 0, signal: null });
        await supervisor.terminateDaemon(child, signal);
        return (await fs.readFile(out, 'utf8')).split('\n');
      };
      const [stdin = '', marker, visible] = await run(handle);
      const received: unknown = JSON.parse(stdin);
      expect(received).toEqual(handle);
      expect(marker).toBe('stdin-v1');
      expect(visible).not.toContain('bearer-claim-secret');
      expect(visible).not.toContain('env-leak');
      expect((await run()).slice(0, 2)).toEqual(['', '-']);
    },
    30_000,
  );

  it('forwards explicit storage overrides and validated CODEX_HOME through the daemon environment filter', async () => {
    const out = join(root, 'storage-environment.json');
    const overrides = {
      CANOPY_DATA_DIR: root,
      CANOPY_SECURE_DATA_DIR: join(root, 'custom-secure'),
    };
    const { supervisor } = host({
      environmentSource: {
        ...process.env,
        ...overrides,
        SENTINEL_SECRET: 'must-not-leak',
      },
    }).ports;
    const script = `require('node:fs').writeFileSync(process.argv[1], JSON.stringify(process.env));`;
    const child = await supervisor.spawnDaemon({
      executable: node,
      args: ['-e', script, out],
      signal,
    });
    try {
      // Existing child-lifecycle helper waits for the actual emitted file.
      await child.exited;
      const environment: unknown = JSON.parse(await fs.readFile(out, 'utf8'));
      expect(environment).toMatchObject(overrides);
      expect(environment).not.toHaveProperty('SENTINEL_SECRET');
    } finally {
      await supervisor.terminateDaemon(child, signal);
    }

    const customCodex = join(root, 'custom codex');
    const codexOut = join(root, 'codex-env.json');
    const cases: Array<{
      name: string;
      overrides: Readonly<Record<string, string | undefined>>;
      expected: string | undefined;
    }> = [
      {
        name: 'trimmed absolute CODEX_HOME',
        overrides: { CODEX_HOME: ` ${customCodex} ` },
        expected: resolve(customCodex),
      },
      {
        name: 'relative CODEX_HOME resolved against launcher cwd',
        overrides: { CODEX_HOME: relative(process.cwd(), customCodex) },
        expected: resolve(customCodex),
      },
      {
        name: 'blank CODEX_HOME omitted',
        overrides: { CODEX_HOME: '  \t ' },
        expected: undefined,
      },
      {
        name: 'control character CODEX_HOME omitted without failing spawn',
        overrides: { CODEX_HOME: `${customCodex}\nbad` },
        expected: undefined,
      },
      {
        name: 'lowercase codex_home respected only on win32',
        overrides: { codex_home: customCodex },
        expected: windows ? resolve(customCodex) : undefined,
      },
      {
        name: 'conflicting win32 case variants omitted without failing spawn',
        overrides: {
          CODEX_HOME: customCodex,
          codex_home: join(root, 'other-codex'),
        },
        expected: windows ? undefined : resolve(customCodex),
      },
    ];
    for (const testCase of cases) {
      const { supervisor: codexSupervisor } = host({
        environmentSource: {
          ...(windows
            ? {
                SystemRoot: process.env.SystemRoot,
                USERPROFILE: root,
                APPDATA: root,
              }
            : { HOME: root }),
          ...testCase.overrides,
          SENTINEL_SECRET: 'must-not-leak',
        },
      }).ports;
      const codexChild = await codexSupervisor.spawnDaemon({
        executable: node,
        args: ['-e', script, codexOut],
        signal,
      });
      try {
        await expect(codexChild.exited).resolves.toEqual({
          code: 0,
          signal: null,
        });
        const environment: unknown = JSON.parse(
          await fs.readFile(codexOut, 'utf8'),
        );
        if (testCase.expected === undefined) {
          expect(environment).not.toHaveProperty('CODEX_HOME');
        } else {
          expect(environment).toHaveProperty('CODEX_HOME', testCase.expected);
        }
        expect(environment).not.toHaveProperty('codex_home');
        expect(environment).not.toHaveProperty('SENTINEL_SECRET');
      } finally {
        await codexSupervisor.terminateDaemon(codexChild, signal);
      }
    }

    // CAN-9912: CLAUDE_CONFIG_DIR follows the same validated forwarding contract.
    const customClaude = join(root, 'custom claude');
    const claudeOut = join(root, 'claude-env.json');
    const claudeCases: Array<{
      name: string;
      overrides: Readonly<Record<string, string | undefined>>;
      expected: string | undefined;
    }> = [
      {
        name: 'trimmed absolute CLAUDE_CONFIG_DIR',
        overrides: { CLAUDE_CONFIG_DIR: ` ${customClaude} ` },
        expected: resolve(customClaude),
      },
      {
        name: 'relative CLAUDE_CONFIG_DIR resolved against launcher cwd',
        overrides: { CLAUDE_CONFIG_DIR: relative(process.cwd(), customClaude) },
        expected: resolve(customClaude),
      },
      {
        name: 'control character CLAUDE_CONFIG_DIR omitted without failing spawn',
        overrides: { CLAUDE_CONFIG_DIR: `${customClaude}\nbad` },
        expected: undefined,
      },
    ];
    for (const testCase of claudeCases) {
      const { supervisor: claudeSupervisor } = host({
        environmentSource: {
          ...(windows
            ? {
                SystemRoot: process.env.SystemRoot,
                USERPROFILE: root,
                APPDATA: root,
              }
            : { HOME: root, USER: 'tester', LOGNAME: 'tester' }),
          ...testCase.overrides,
          SENTINEL_SECRET: 'must-not-leak',
        },
      }).ports;
      const claudeChild = await claudeSupervisor.spawnDaemon({
        executable: node,
        args: ['-e', script, claudeOut],
        signal,
      });
      try {
        await expect(claudeChild.exited).resolves.toEqual({
          code: 0,
          signal: null,
        });
        const environment: unknown = JSON.parse(
          await fs.readFile(claudeOut, 'utf8'),
        );
        if (testCase.expected === undefined) {
          expect(environment).not.toHaveProperty('CLAUDE_CONFIG_DIR');
        } else {
          expect(environment).toHaveProperty(
            'CLAUDE_CONFIG_DIR',
            testCase.expected,
          );
        }
        // CAN-10794: Claude Code's macOS Keychain account is $USER.
        if (!windows)
          expect(environment).toMatchObject({
            USER: 'tester',
            LOGNAME: 'tester',
          });
        expect(environment).not.toHaveProperty('SENTINEL_SECRET');
      } finally {
        await claudeSupervisor.terminateDaemon(claudeChild, signal);
      }
    }

    // CAN-9912 L6: the external project presence probe also reads the T3 Code
    // home and the OpenCode database, so both follow the same contract.
    const storeOut = join(root, 'provider-store-env.json');
    const customT3 = join(root, 'custom t3');
    const customOpenCode = join(root, 'custom opencode', 'opencode.db');
    for (const testCase of [
      {
        overrides: {
          T3CODE_HOME: ` ${customT3} `,
          OPENCODE_DB: relative(process.cwd(), customOpenCode),
        },
        expected: {
          T3CODE_HOME: resolve(customT3),
          OPENCODE_DB: resolve(customOpenCode),
        },
      },
      {
        overrides: {
          T3CODE_HOME: `${customT3}\nbad`,
          OPENCODE_DB: '  ',
        },
        expected: { T3CODE_HOME: undefined, OPENCODE_DB: undefined },
      },
    ]) {
      const { supervisor: storeSupervisor } = host({
        environmentSource: {
          ...(windows
            ? {
                SystemRoot: process.env.SystemRoot,
                USERPROFILE: root,
                APPDATA: root,
              }
            : { HOME: root }),
          ...testCase.overrides,
          SENTINEL_SECRET: 'must-not-leak',
        },
      }).ports;
      const storeChild = await storeSupervisor.spawnDaemon({
        executable: node,
        args: ['-e', script, storeOut],
        signal,
      });
      try {
        await expect(storeChild.exited).resolves.toEqual({
          code: 0,
          signal: null,
        });
        const environment: unknown = JSON.parse(
          await fs.readFile(storeOut, 'utf8'),
        );
        for (const [key, value] of Object.entries(testCase.expected)) {
          if (value === undefined) expect(environment).not.toHaveProperty(key);
          else expect(environment).toHaveProperty(key, value);
        }
        expect(environment).not.toHaveProperty('SENTINEL_SECRET');
      } finally {
        await storeSupervisor.terminateDaemon(storeChild, signal);
      }
    }

    // CAN-9912: development Claude overrides reach the daemon only in dev,
    // only as absolute paths, and never as a bare CLAUDE_BINARY_PATH. Every
    // <BRAND>_CLAUDE_BINARY_PATH passes; the daemon applies its brand order.
    const overrideOut = join(root, 'claude-override-env.json');
    const absoluteClaude = resolve(root, 'bin', 'claude');
    for (const runtimeMode of ['dev', 'prod'] as const) {
      const { supervisor: overrideSupervisor } = host({
        runtimeMode,
        environmentSource: {
          ...(windows
            ? {
                SystemRoot: process.env.SystemRoot,
                USERPROFILE: root,
                APPDATA: root,
              }
            : { HOME: root }),
          CANOPY_CLAUDE_BINARY_PATH: absoluteClaude,
          OTHER_BRAND_CLAUDE_BINARY_PATH: absoluteClaude,
          UNSTOPPABLE_CODE_CLAUDE_BINARY_PATH: 'relative/claude',
          CLAUDE_BINARY_PATH: absoluteClaude,
          CLAUDE_CODE_EXECUTABLE: absoluteClaude,
          SENTINEL_SECRET: 'must-not-leak',
        },
      }).ports;
      const overrideChild = await overrideSupervisor.spawnDaemon({
        executable: node,
        args: ['-e', script, overrideOut],
        signal,
      });
      try {
        await expect(overrideChild.exited).resolves.toEqual({
          code: 0,
          signal: null,
        });
        const environment: unknown = JSON.parse(
          await fs.readFile(overrideOut, 'utf8'),
        );
        for (const key of [
          'CANOPY_CLAUDE_BINARY_PATH',
          'OTHER_BRAND_CLAUDE_BINARY_PATH',
          'CLAUDE_CODE_EXECUTABLE',
        ]) {
          if (runtimeMode === 'dev')
            expect(environment).toHaveProperty(key, absoluteClaude);
          else expect(environment).not.toHaveProperty(key);
        }
        expect(environment).not.toHaveProperty(
          'UNSTOPPABLE_CODE_CLAUDE_BINARY_PATH',
        );
        expect(environment).not.toHaveProperty('CLAUDE_BINARY_PATH');
        expect(environment).not.toHaveProperty('SENTINEL_SECRET');
      } finally {
        await overrideSupervisor.terminateDaemon(overrideChild, signal);
      }
    }

    // CAN-9909: forward proxy env vars and branded speech-model dev override URLs;
    // preserve control-bearing proxy URLs as a fail-closed invalid sentinel.
    const speechOut = join(root, 'env-speech.json');
    // CAN-9909: the brand's Cursor home relocation reaches the daemon under
    // the upper-case name it reads: case variants fold on Windows only, and
    // disagreeing variants or control characters are omitted. The value is
    // resolved verbatim, never trimmed, as chat discovery reads it.
    const cursorHome = join(root, 'cursor home');
    const { supervisor: speechSupervisor } = host({
      environmentSource: {
        ...(windows
          ? {
              SystemRoot: process.env.SystemRoot,
              USERPROFILE: root,
              APPDATA: root,
              Https_Proxy: 'http://proxy.internal:3128',
              Canopy_Cursor_User_Home: `${cursorHome} `,
              OTHER_CURSOR_USER_HOME: join(root, 'a'),
              Other_Cursor_User_Home: join(root, 'b'),
              // Variants that differ only in surrounding whitespace disagree.
              SPACED_CURSOR_USER_HOME: join(root, 'c'),
              Spaced_Cursor_User_Home: ` ${join(root, 'c')}`,
            }
          : {
              HOME: root,
              HTTPS_PROXY: 'http://proxy.internal:3128',
              CANOPY_CURSOR_USER_HOME: `${cursorHome} `,
              other_cursor_user_home: join(root, 'a'),
            }),
        BAD_CURSOR_USER_HOME: `${cursorHome}\nbad`,
        // A trailing control character omits it too, never trimmed away.
        TRAILING_CURSOR_USER_HOME: `${cursorHome}\n`,
        NO_PROXY: 'localhost\t127.0.0.1',
        ALL_PROXY: 'http://all-proxy.internal:8080',
        HTTP_PROXY: '\n',
        CANOPY_DEV_SPEECH_MODEL_BASE_URL: 'file:///tmp/dev-models',
        SENTINEL_SECRET: 'must-not-leak',
      },
    }).ports;
    const speechChild = await speechSupervisor.spawnDaemon({
      executable: node,
      args: ['-e', script, speechOut],
      signal,
    });
    try {
      await expect(speechChild.exited).resolves.toEqual({
        code: 0,
        signal: null,
      });
      const environment: unknown = JSON.parse(
        await fs.readFile(speechOut, 'utf8'),
      );
      expect(environment).toHaveProperty(
        'HTTPS_PROXY',
        'http://proxy.internal:3128',
      );
      expect(environment).toHaveProperty('NO_PROXY', 'localhost\t127.0.0.1');
      expect(environment).toHaveProperty(
        'ALL_PROXY',
        'http://all-proxy.internal:8080',
      );
      expect(environment).toHaveProperty(
        'CANOPY_DEV_SPEECH_MODEL_BASE_URL',
        'file:///tmp/dev-models',
      );
      expect(environment).toHaveProperty(
        'HTTP_PROXY',
        'invalid://control-char-in-proxy-env',
      );
      expect(environment).toHaveProperty(
        'CANOPY_CURSOR_USER_HOME',
        resolve(`${cursorHome} `),
      );
      expect(environment).not.toHaveProperty('OTHER_CURSOR_USER_HOME');
      expect(environment).not.toHaveProperty('Other_Cursor_User_Home');
      expect(environment).not.toHaveProperty('other_cursor_user_home');
      expect(environment).not.toHaveProperty('BAD_CURSOR_USER_HOME');
      expect(environment).not.toHaveProperty('TRAILING_CURSOR_USER_HOME');
      expect(environment).not.toHaveProperty('SPACED_CURSOR_USER_HOME');
      expect(environment).not.toHaveProperty('SENTINEL_SECRET');
    } finally {
      await speechSupervisor.terminateDaemon(speechChild, signal);
    }

    // CAN-9909: the provider homes the launcher resolved reach the daemon
    // exactly, over anything forwarded from the environment, so both read
    // the same folders (on Windows the child otherwise gets no HOME).
    // CODEX_HOME and the Cursor home are forwarded verbatim, control
    // characters included, so the daemon never reads another folder; a
    // blank one is omitted along with what was forwarded under its name. An
    // absent codexHome leaves the environment's CODEX_HOME as forwarded.
    const mainHome = join(root, 'main home');
    const homesBase = windows
      ? { SystemRoot: process.env.SystemRoot, USERPROFILE: root, APPDATA: root }
      : { HOME: root };
    for (const testCase of [
      {
        homes: {
          home: mainHome,
          codexHome: join(mainHome, '.codex'),
          cursorUserHome: {
            name: 'CANOPY_CURSOR_USER_HOME',
            value: `${cursorHome} `,
          },
        },
        expected: {
          HOME: resolve(mainHome),
          CODEX_HOME: resolve(join(mainHome, '.codex')),
          CANOPY_CURSOR_USER_HOME: resolve(`${cursorHome} `),
        },
      },
      {
        homes: {
          codexHome: '  ',
          cursorUserHome: {
            name: 'CANOPY_CURSOR_USER_HOME',
            value: `${cursorHome}\n`,
          },
        },
        expected: {
          HOME: windows ? undefined : root,
          CODEX_HOME: undefined,
          CANOPY_CURSOR_USER_HOME: resolve(`${cursorHome}\n`),
        },
      },
      {
        homes: {
          home: mainHome,
          cursorUserHome: { name: 'CANOPY_CURSOR_USER_HOME', value: '  ' },
        },
        expected: {
          HOME: resolve(mainHome),
          CODEX_HOME: resolve(join(root, 'other codex')),
          CANOPY_CURSOR_USER_HOME: undefined,
        },
      },
    ]) {
      const homesOut = join(root, 'env-homes.json');
      const { supervisor: homesSupervisor } = host({
        environmentSource: {
          ...homesBase,
          CODEX_HOME: join(root, 'other codex'),
          CANOPY_CURSOR_USER_HOME: join(root, 'other cursor'),
        },
        providerHomes: testCase.homes,
      }).ports;
      const homesChild = await homesSupervisor.spawnDaemon({
        executable: node,
        args: ['-e', script, homesOut],
        signal,
      });
      try {
        await expect(homesChild.exited).resolves.toEqual({
          code: 0,
          signal: null,
        });
        const environment: unknown = JSON.parse(
          await fs.readFile(homesOut, 'utf8'),
        );
        for (const [key, value] of Object.entries(testCase.expected)) {
          if (value === undefined) expect(environment).not.toHaveProperty(key);
          else expect(environment).toHaveProperty(key, value);
        }
      } finally {
        await homesSupervisor.terminateDaemon(homesChild, signal);
      }
    }
    // A Cursor home name that is not a relocation variable is a defect.
    await expect(
      host({
        environmentSource: homesBase,
        providerHomes: {
          codexHome: join(mainHome, '.codex'),
          cursorUserHome: { name: 'PATH', value: mainHome },
        },
      }).ports.supervisor.spawnDaemon({
        executable: node,
        args: ['-e', script, join(root, 'env-bad.json')],
        signal,
      }),
    ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });

    // CAN-9911 (M8): forward only validated GITHUB_TOKEN and GH_TOKEN.
    const runTokenEnv = async (
      overrides: Record<string, string | undefined>,
      name: string,
    ): Promise<Record<string, string>> => {
      const out = join(root, `${name}.json`);
      const { supervisor: tokenSupervisor } = host({
        environmentSource: { ...homesBase, ...overrides },
      }).ports;
      const tokenChild = await tokenSupervisor.spawnDaemon({
        executable: node,
        args: ['-e', script, out],
        signal,
      });
      try {
        await expect(tokenChild.exited).resolves.toEqual({
          code: 0,
          signal: null,
        });
        return JSON.parse(await fs.readFile(out, 'utf8')) as Record<
          string,
          string
        >;
      } finally {
        await tokenSupervisor.terminateDaemon(tokenChild, signal);
      }
    };
    const validTokens = await runTokenEnv(
      {
        GITHUB_TOKEN: 'ghp_valid_123',
        GH_TOKEN: 'gho_valid_456',
        GH_ENTERPRISE_TOKEN: 'ghe_drop',
        OPENAI_API_KEY: 'sk_drop',
      },
      'gh-valid',
    );
    expect(validTokens).toMatchObject({
      GITHUB_TOKEN: 'ghp_valid_123',
      GH_TOKEN: 'gho_valid_456',
    });
    expect(validTokens).not.toHaveProperty('GH_ENTERPRISE_TOKEN');
    expect(validTokens).not.toHaveProperty('OPENAI_API_KEY');
    const badTokens = await runTokenEnv(
      { GITHUB_TOKEN: 'bad\ntoken', GH_TOKEN: 'has space' },
      'gh-bad',
    );
    expect(badTokens).not.toHaveProperty('GITHUB_TOKEN');
    expect(badTokens).not.toHaveProperty('GH_TOKEN');
  });

  it('rejects before any child exists for missing or foreign executables and oversized handles', async () => {
    const missing = join(
      root,
      windows ? 'missing-daemon.exe' : 'missing-daemon',
    );
    const command = { executable: node, args: [], signal };
    const { supervisor } = host({ executable: missing }).ports;
    await expect(
      supervisor.spawnDaemon({ ...command, executable: missing }),
    ).rejects.toMatchObject({
      payload: { kind: 'failed_precondition' },
    });
    await expect(supervisor.spawnDaemon(command)).rejects.toThrow(
      CanopyClientError,
    );
    await expect(
      host().ports.supervisor.spawnDaemon({
        ...command,
        claimHandle: { padding: 'x'.repeat(4096) },
      }),
    ).rejects.toThrow(CanopyClientError);
  });

  posixIt?.(
    'stops a child whose startup is cancelled after spawn resolves',
    async () => {
      const controller = new AbortController();
      const { supervisor } = host().ports;
      const child = await supervisor.spawnDaemon({
        executable: node,
        args: ['-e', 'setInterval(()=>{},1000)'],
        signal: controller.signal,
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        controller.abort();
        await expect(
          Promise.race([
            child.exited,
            new Promise((_, reject) => {
              timer = setTimeout(
                () => reject(new Error('cancelled child survived')),
                4000,
              );
            }),
          ]),
        ).resolves.toMatchObject({ signal: 'SIGKILL' });
      } finally {
        clearTimeout(timer);
        await supervisor.terminateDaemon(child, new AbortController().signal);
      }
    },
  );

  posixIt?.each([
    ['obeys', 'setInterval(()=>{},1e3)'],
    ['ignores', ''],
  ])(
    'stops the owned tree when the root %s TERM and a grandchild ignores it, within a bound',
    async (_label, rootTail) => {
      const pidFile = join(root, 'grandchild.pid');
      const ignoreTerm = `process.on('SIGTERM',()=>{});setInterval(()=>{},1e3);`;
      // The grandchild reports its PID only once its TERM handler is installed.
      const grandchild = `${ignoreTerm}require('fs').writeFileSync(process.argv[1],String(process.pid))`;
      const script = `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(grandchild)},process.argv[1]],{stdio:'ignore'});${rootTail || ignoreTerm}`;
      const { supervisor } = host().ports;
      const args = ['-e', script, pidFile];
      const child = await supervisor.spawnDaemon({
        executable: node,
        args,
        signal,
      });
      let pid = 0;
      while (!pid)
        pid = Number(await fs.readFile(pidFile, 'utf8').catch(() => 0));
      const started = performance.now();
      await supervisor.terminateDaemon(child, signal);
      await child.exited;
      expect(performance.now() - started).toBeLessThan(5_000);
      // Inspection reports an unreaped zombie as absent: a container's
      // non-reaping PID 1 may keep the orphaned grandchild as one on Linux.
      const alive = async (): Promise<boolean> =>
        (await native.supervision.inspectProcess({ pid })).state !== 'absent';
      for (let i = 0; i < 50 && (await alive()); i++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await alive()).toBe(false);
    },
  );

  // Extended, not split: the native contract legs pin this file's test count.
  it('rejects a forged child before touching unrelated process ownership, and retains only an owned child on request', async () => {
    const supervisor = host().ports.supervisor;
    const unrelated = {
      pid: process.pid,
      exited: Promise.resolve({ code: 0, signal: null }),
    };
    await expect(
      supervisor.terminateDaemon(unrelated, signal),
    ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
    expect(() => supervisor.commitDaemon?.(unrelated, signal)).toThrow(
      CanopyClientError,
    );
    // CAN-9855: only a host that asks keeps a still-starting child.
    expect('retainDaemon' in supervisor).toBe(false);
    expect('retainedDaemon' in supervisor).toBe(false);
    const retaining = host({
      retainStartingDaemon: true,
      retainedDaemonMaxAgeMs: 60_000,
    }).ports.supervisor;
    expect(() => retaining.retainDaemon?.(unrelated)).toThrow(
      CanopyClientError,
    );
    expect(retaining.retainedDaemon?.()).toBeUndefined();
    // A kept child outlives its launch's abort until stopped; one at a time.
    const launch = new AbortController();
    const kept = await retaining.spawnDaemon({
      executable: node,
      args: ['-e', 'setInterval(()=>{},1e3)'],
      signal: launch.signal,
    });
    const released: string[] = [];
    try {
      retaining.retainDaemon?.(kept, () => {
        released.push('kept');
        return Promise.resolve();
      });
      expect(retaining.retainedDaemon?.()).toEqual({
        daemon: kept,
        expired: false,
      });
      launch.abort();
      await new Promise((settle) => setTimeout(settle, 300));
      await expect(
        native.supervision.inspectProcess({ pid: kept.pid }),
      ).resolves.toMatchObject({ state: 'running' });
      // Its stop is confirmed, so the claim it was spawned with is freed.
      await retaining.terminateDaemon(kept, signal);
      expect(retaining.retainedDaemon?.()).toBeUndefined();
      expect(released).toEqual(['kept']);
    } finally {
      await retaining.terminateDaemon(kept, signal);
    }
    // One that exits on its own is no longer offered and frees its claim;
    // past the bound, one is offered as expired.
    const aging = host({
      retainStartingDaemon: true,
      retainedDaemonMaxAgeMs: 1,
    }).ports.supervisor;
    const exiting = await aging.spawnDaemon({
      executable: node,
      args: ['-e', 'setTimeout(()=>{},300)'],
      signal,
    });
    try {
      aging.retainDaemon?.(exiting, () => {
        released.push('exited');
        return Promise.resolve();
      });
      await new Promise((settle) => setTimeout(settle, 20));
      expect(aging.retainedDaemon?.()?.expired).toBe(true);
      expect(() =>
        aging.retainDaemon?.({ pid: process.pid, exited: exiting.exited }),
      ).toThrow(CanopyClientError);
      await exiting.exited;
      for (let i = 0; i < 50 && aging.retainedDaemon?.(); i++)
        await new Promise((settle) => setTimeout(settle, 20));
      expect(aging.retainedDaemon?.()).toBeUndefined();
      expect(released).toEqual(['kept', 'exited']);
    } finally {
      await aging.terminateDaemon(exiting, signal);
    }
    // A committed child is never kept again; it is reaped once it exits.
    const committed = await aging.spawnDaemon({
      executable: node,
      args: ['-e', 'setTimeout(()=>{},200)'],
      signal,
    });
    aging.commitDaemon?.(committed, signal);
    expect(() => aging.retainDaemon?.(committed)).toThrow(CanopyClientError);
    expect(aging.retainedDaemon?.()).toBeUndefined();
    await committed.exited;
  });

  it('preserves a typed native ownership limitation without falling back to Node spawn', async () => {
    const supervisor = host({
      ownedChildren: {
        spawn: () =>
          Promise.reject(
            Object.assign(new Error('private backend detail'), {
              code: 'capability_unavailable',
            }),
          ),
      },
    }).ports.supervisor;
    await expect(
      supervisor.spawnDaemon({ executable: node, args: [], signal }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'capability_unavailable',
        message: 'Core child ownership is unavailable.',
      },
    });
  });

  it('reports an unconfirmed partial spawn without allowing claim release', async () => {
    const supervisor = host({
      ownedChildren: {
        spawn: () =>
          Promise.reject(
            Object.assign(new Error('private native detail'), {
              code: 'unavailable',
            }),
          ),
      },
    }).ports.supervisor;
    await expect(
      supervisor.spawnDaemon({ executable: node, args: [], signal }),
    ).rejects.toMatchObject({
      cleanupUnconfirmed: true,
      payload: { kind: 'unavailable', message: 'Core cleanup failed.' },
    });
  });

  posixIt?.(
    'cleans a native root that exits before its handle is delivered to the host',
    async () => {
      const pidFile = join(root, 'delayed-child.pid');
      const stopFile = join(root, 'private-stop');
      const code = `setInterval(()=>{if(require('fs').existsSync(${JSON.stringify(stopFile)}))process.exit(0)},25);process.on('SIGTERM',()=>{});process.send('ready')`;
      const script = `const c=require('child_process').spawn(process.execPath,['-e',${JSON.stringify(code)}],{stdio:['ignore','ignore','ignore','ipc']});c.once('message',()=>{require('fs').writeFileSync(${JSON.stringify(pidFile)},String(c.pid));process.exit(17)});`;
      const services = createOwnedChildServices({ os, nativePath });
      const supervisor = host({
        ownedChildren: {
          spawn: async (request) => {
            const child = await services.spawn(request);
            await child.exited;
            return child;
          },
        },
      }).ports.supervisor;
      const child = await supervisor.spawnDaemon({
        executable: node,
        args: ['-e', script],
        signal,
      });
      const descendant = Number(await fs.readFile(pidFile, 'utf8'));
      try {
        expect(() => supervisor.commitDaemon?.(child, signal)).toThrow();
        await supervisor.terminateDaemon(child, signal);
        await supervisor.terminateDaemon(child, signal);
        await expect(
          native.supervision.inspectProcess({ pid: child.pid }),
        ).resolves.toEqual({ state: 'absent' });
        await expect(
          native.supervision.inspectProcess({ pid: descendant }),
        ).resolves.toEqual({ state: 'absent' });
      } finally {
        await fs.writeFile(stopFile, '');
        await supervisor.terminateDaemon(child, signal);
      }
    },
  );
  // One case, not two: the native contract legs pin this file's test count.
  it('hands only private per-launch secrets on stdin: the migration bearer, and the owner secret on Windows too', async () => {
    const child = {
      pid: 123,
      exited: new Promise<{ code: number | null; signal: string | null }>(
        () => undefined,
      ),
      commit: jest.fn(),
      terminate: jest.fn(() => Promise.resolve()),
    };
    const spawn = jest.fn<
      ReturnType<CanopyDaemonMigrationLaunch['spawn']>,
      Parameters<CanopyDaemonMigrationLaunch['spawn']>
    >(() => Promise.resolve(child));
    const ordinarySpawn = jest.fn(() => Promise.resolve(child));
    const launch = host({
      ownedChildren: { spawn: ordinarySpawn },
      migration: { spawn },
    });
    expect(launch.daemon.migrationChannel).toBe(true);
    const claimHandle = { opaque: 'private-claim' };
    const daemon = await launch.ports.supervisor.spawnDaemon({
      executable: node,
      args: ['--migration-channel'],
      claimHandle,
      signal,
    });
    expect(ordinarySpawn).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(daemon.migrationChannel).toBe(true);
    const [request, auth, forwardedSignal] = spawn.mock.calls[0];
    expect(forwardedSignal).toBe(signal);
    expect(auth.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(auth.dataRootHash).toBe(launch.dataRootHash);
    expect(request.environment.CANOPY_DAEMON_CLAIM_HANDOFF).toBe(
      'stdin-migration-v1',
    );
    expect(JSON.parse(request.stdin ?? '')).toEqual({
      claim: claimHandle,
      auth,
    });
    expect(JSON.stringify(request.args)).not.toContain(auth.secret);
    expect(JSON.stringify(request.environment)).not.toContain(auth.secret);
    await launch.ports.supervisor.terminateDaemon(daemon, signal);

    // CAN-5865 Unit A: the launcher hardens before any per-launch secret, and
    // a declined or failed hardening is an ordinary owned spawn.
    const order: string[] = [];
    // Each mint is named by its bytes, so the migration secret is told apart
    // from the owner secret that rotation draws from the same source.
    const { randomBytes } = nodeCrypto;
    const mint = jest
      .spyOn(nodeCrypto, 'randomBytes')
      .mockImplementation((size: number) => {
        const bytes = randomBytes(size);
        order.push(`mint:${bytes.toString('hex')}`);
        return bytes;
      });
    const hardenedCredential = createDaemonOwnerCredential();
    const rotate = hardenedCredential.rotate.bind(hardenedCredential);
    jest.spyOn(hardenedCredential, 'rotate').mockImplementation(() => {
      order.push('rotate');
      return rotate();
    });
    // Recorded on settlement, so a mint started while hardening is still
    // pending lands ahead of it.
    const hardenLauncher = jest.fn(async (given: AbortSignal) => {
      expect(given).toBe(signal);
      await Promise.resolve();
      order.push('hardened');
      return true;
    });
    spawn.mockImplementation(() => {
      order.push('spawn');
      return Promise.resolve(child);
    });
    const hardened = host({
      ownedChildren: { spawn: ordinarySpawn },
      migration: { spawn, hardenLauncher },
      ownerCredential: hardenedCredential,
    });
    const hardenedDaemon = await hardened.ports.supervisor.spawnDaemon({
      executable: node,
      args: ['--migration-channel'],
      claimHandle,
      signal,
    });
    expect(spawn).toHaveBeenCalledTimes(2);
    const [hardenedRequest, hardenedAuth] = spawn.mock.calls[1];
    const hardenedHandoff: unknown = JSON.parse(hardenedRequest.stdin ?? '');
    const hardenedOwnerSecret = String(
      Reflect.get(
        Object(Reflect.get(Object(hardenedHandoff), 'owner')),
        'secret',
      ),
    );
    expect(order).toEqual([
      'hardened',
      `mint:${hardenedAuth.secret}`,
      'rotate',
      `mint:${hardenedOwnerSecret}`,
      'spawn',
    ]);
    expect(hardenedDaemon.migrationChannel).toBe(true);
    expect(hardenedRequest.args).toEqual(['--migration-channel']);
    await hardened.ports.supervisor.terminateDaemon(hardenedDaemon, signal);
    const declinedSpawn = jest.fn<
      ReturnType<CanopyOwnedDaemonChildren['spawn']>,
      Parameters<CanopyOwnedDaemonChildren['spawn']>
    >(() => Promise.resolve(child));
    for (const decline of [
      (): Promise<boolean> => Promise.resolve(false),
      (): Promise<boolean> => Promise.reject(new Error('readback refused')),
    ]) {
      const declined = host({
        ownedChildren: { spawn: declinedSpawn },
        migration: { spawn, hardenLauncher: decline },
      });
      expect(declined.daemon.migrationChannel).toBe(true);
      const plain = await declined.ports.supervisor.spawnDaemon({
        executable: node,
        args: ['--migration-channel', '--keep'],
        claimHandle,
        signal,
      });
      const calls = declinedSpawn.mock.calls;
      const plainRequest = calls[calls.length - 1]?.[0];
      expect(plainRequest?.args).toEqual(['--keep']);
      // The launcher reports the role from this, so a fallback is no launcher.
      expect(plain.migrationChannel).toBeUndefined();
      expect(plainRequest?.stdin).toBe(JSON.stringify(claimHandle));
      expect(plainRequest?.environment.CANOPY_DAEMON_CLAIM_HANDOFF).toBe(
        'stdin-v1',
      );
      await declined.ports.supervisor.terminateDaemon(plain, signal);
    }
    expect(declinedSpawn).toHaveBeenCalledTimes(2);
    expect(spawn).toHaveBeenCalledTimes(2);
    // Nothing was minted for a launch that was not hardened.
    expect(mint).toHaveBeenCalledTimes(2);
    mint.mockRestore();
    // Cancellation during hardening spawns nothing.
    const cancel = new AbortController();
    const reason = new Error('launch cancelled');
    const cancelled = host({
      ownedChildren: { spawn: declinedSpawn },
      migration: {
        spawn,
        hardenLauncher: () => {
          cancel.abort(reason);
          return Promise.reject(new Error('hardening interrupted'));
        },
      },
    });
    await expect(
      cancelled.ports.supervisor.spawnDaemon({
        executable: node,
        args: ['--migration-channel'],
        signal: cancel.signal,
      }),
    ).rejects.toBe(reason);
    expect(declinedSpawn).toHaveBeenCalledTimes(2);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(ordinarySpawn).not.toHaveBeenCalled();

    // CAN-5771 D19: a Windows launch hands its owner secret and its own
    // identity over stdin (stdin-owner-v2), with its startup claim when it
    // holds one (CAN-10274), and presents the desktop peer proof only once
    // that spawn is recorded.
    const ownerCredential = createDaemonOwnerCredential();
    const ownedSpawn = jest.fn<
      ReturnType<CanopyOwnedDaemonChildren['spawn']>,
      Parameters<CanopyOwnedDaemonChildren['spawn']>
    >(() => Promise.resolve(child));
    // Off Windows, the win32 runtime path is read as this host's runtime.
    const windowsRuntime = win32.join(root, 'runtime');
    const onHost = (target: unknown): unknown =>
      target === windowsRuntime ? runtime : target;
    const { lstat, realpath } = fsModule;
    const lstatSpy = jest
      .spyOn(fsModule, 'lstat')
      .mockImplementation((target, ...rest) =>
        lstat(String(onHost(target)), ...rest),
      );
    const realpathSpy = jest
      .spyOn(fsModule, 'realpath')
      .mockImplementation(async (target, ...rest) =>
        target === windowsRuntime
          ? windowsRuntime
          : realpath(String(target), ...rest),
      );
    const windowsLaunch = host({
      platform: 'win32',
      ownedChildren: { spawn: ownedSpawn },
      ownerCredential,
      ownerHandover: {
        process: { pid: 4242, startIdentity: 'win32-launcher-start' },
      },
    });
    const { dataRootHash } = windowsLaunch;
    expect(ownerCredential.peerProof(dataRootHash)).toBeUndefined();
    expect(ownerCredential.spawnedPid()).toBeNull();
    // CAN-5865 L10: no origin, so no server identity, before any spawn.
    expect(ownerCredential.origin()).toBeNull();
    expect(ownerCredential.spawnServerIdentity(dataRootHash)).toBeUndefined();
    // CAN-10274: the claim token rides the owner payload on stdin only.
    const windowsClaim = { claimId: 'bearer-claim-secret' };
    const claimed = await windowsLaunch.ports.supervisor.spawnDaemon({
      executable: node,
      args: [],
      claimHandle: windowsClaim,
      signal,
    });
    expect(ownedSpawn).toHaveBeenCalledTimes(1);
    const [claimedRequest] = ownedSpawn.mock.calls[0];
    expect(claimedRequest.environment.CANOPY_DAEMON_CLAIM_HANDOFF).toBe(
      'stdin-owner-v2',
    );
    const claimedHandoff: unknown = JSON.parse(claimedRequest.stdin ?? '');
    const claimedSecret = String(
      Reflect.get(
        Object(Reflect.get(Object(claimedHandoff), 'owner')),
        'secret',
      ),
    );
    expect(claimedSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(claimedHandoff).toEqual({
      claim: windowsClaim,
      owner: {
        secret: claimedSecret,
        pid: 4242,
        startIdentity: 'win32-launcher-start',
      },
    });
    expect(JSON.stringify(claimedRequest.args)).not.toContain(
      'bearer-claim-secret',
    );
    expect(JSON.stringify(claimedRequest.environment)).not.toContain(
      'bearer-claim-secret',
    );
    // The spawn's server identity; the next spawn's rotation retires it.
    expect(ownerCredential.origin()).toBe('spawn');
    const claimedIdentity = ownerCredential.spawnServerIdentity(dataRootHash);
    if (!claimedIdentity) throw new Error('Expected a spawn server identity.');
    await windowsLaunch.ports.supervisor.terminateDaemon(claimed, signal);
    ownedSpawn.mockClear();
    // A declined Windows migration is a plain spawn, claim included.
    const declinedWindows = host({
      platform: 'win32',
      ownedChildren: { spawn: ownedSpawn },
      migration: { spawn, hardenLauncher: () => Promise.resolve(false) },
    });
    const declinedPlain = await declinedWindows.ports.supervisor.spawnDaemon({
      executable: node,
      args: ['--migration-channel'],
      claimHandle: windowsClaim,
      signal,
    });
    expect(ownedSpawn).toHaveBeenCalledTimes(1);
    const [declinedRequest] = ownedSpawn.mock.calls[0];
    expect(declinedRequest.args).toEqual([]);
    expect(declinedPlain.migrationChannel).toBeUndefined();
    expect(declinedRequest.stdin).toBe(JSON.stringify(windowsClaim));
    expect(declinedRequest.environment.CANOPY_DAEMON_CLAIM_HANDOFF).toBe(
      'stdin-v1',
    );
    expect(spawn).toHaveBeenCalledTimes(2);
    await declinedWindows.ports.supervisor.terminateDaemon(
      declinedPlain,
      signal,
    );
    ownedSpawn.mockClear();
    // A launch without a claim port (the CAN-10258 lease) still sends null.
    const owned = await windowsLaunch.ports.supervisor.spawnDaemon({
      executable: node,
      args: [],
      signal,
    });
    expect(ownedSpawn).toHaveBeenCalledTimes(1);
    const [ownedRequest] = ownedSpawn.mock.calls[0];
    expect(ownedRequest.environment.CANOPY_DAEMON_CLAIM_HANDOFF).toBe(
      'stdin-owner-v2',
    );
    const handoff: unknown = JSON.parse(ownedRequest.stdin ?? '');
    const ownerSecret = String(
      Reflect.get(Object(Reflect.get(Object(handoff), 'owner')), 'secret'),
    );
    expect(ownerSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(handoff).toEqual({
      claim: null,
      owner: {
        secret: ownerSecret,
        pid: 4242,
        startIdentity: 'win32-launcher-start',
      },
    });
    expect(JSON.stringify(ownedRequest.args)).not.toContain(ownerSecret);
    expect(JSON.stringify(ownedRequest.environment)).not.toContain(ownerSecret);
    expect(ownerCredential.spawnedPid()).toBe(child.pid);
    expect(ownerCredential.peerProof(dataRootHash)?.('connection-1')).toBe(
      createCanopyDesktopPeerProof(
        Buffer.from(ownerSecret, 'hex'),
        'connection-1',
        dataRootHash,
      ),
    );
    // CAN-5865 L10: the spawn origin proves and seals over this spawn's
    // secret only; a rotation or a takeover retires every captured identity.
    const retired = 'The daemon spawn secret is no longer current.';
    expect(() => claimedIdentity.challenge()).toThrow(retired);
    expect(ownerCredential.origin()).toBe('spawn');
    const spawnIdentity = ownerCredential.spawnServerIdentity(dataRootHash);
    if (!spawnIdentity) throw new Error('Expected a spawn server identity.');
    const spawnSecret = Buffer.from(ownerSecret, 'hex');
    const challenge = spawnIdentity.challenge();
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(spawnIdentity.challenge()).not.toBe(challenge);
    const serverProof = createCanopyDaemonServerProof(
      spawnSecret,
      'connection-1',
      dataRootHash,
      challenge,
    );
    expect(spawnIdentity.verify('connection-1', challenge, serverProof)).toBe(
      true,
    );
    expect(spawnIdentity.verify('connection-2', challenge, serverProof)).toBe(
      false,
    );
    expect(
      spawnIdentity.verify(
        'connection-1',
        challenge,
        createCanopyDesktopPeerProof(spawnSecret, 'connection-1', dataRootHash),
      ),
    ).toBe(false);
    const family = 'remote-control-device-key.mirror';
    const generation = 'd'.repeat(64);
    const material = Buffer.from('device-key-pkcs8');
    const sealed = await spawnIdentity.seal(family, generation, material);
    expect(
      openVaultFamilySeed({
        key: await deriveVaultSeedKey(spawnSecret, dataRootHash, family),
        family,
        generation,
        envelope: sealed,
      }),
    ).toEqual(material);
    // Booleans only, so a failure never prints the secret.
    expect(
      JSON.stringify(spawnIdentity).includes(ownerSecret) ||
        sealed.includes(ownerSecret) ||
        sealed.includes(material.toString('base64url')),
    ).toBe(false);
    expect(() => JSON.stringify(ownerCredential)).toThrow(
      'A daemon owner credential is not serializable.',
    );
    // A takeover: the adopted daemon's pid is recorded too, but the origin
    // is handover, so a reopened desktop never proves or seals.
    ownerCredential.candidate();
    ownerCredential.adoptCandidate({ pid: 5151 });
    expect(ownerCredential.spawnedPid()).toBe(5151);
    expect(ownerCredential.origin()).toBe('handover');
    expect(ownerCredential.spawnServerIdentity(dataRootHash)).toBeUndefined();
    expect(() => spawnIdentity.challenge()).toThrow(retired);
    expect(() =>
      spawnIdentity.verify('connection-1', challenge, serverProof),
    ).toThrow(retired);
    await expect(
      spawnIdentity.seal(family, generation, material),
    ).rejects.toThrow(retired);
    // A new spawn's rotation restores the spawn origin, unrecorded until spawned.
    ownerCredential.rotate();
    expect(ownerCredential.origin()).toBe('spawn');
    expect(ownerCredential.spawnServerIdentity(dataRootHash)).toBeUndefined();
    // A seal that a rotation overtakes mid-derivation is retired too.
    ownerCredential.recordSpawn({ pid: child.pid });
    const overtaken = ownerCredential.spawnServerIdentity(dataRootHash);
    if (!overtaken) throw new Error('Expected a spawn server identity.');
    const sealing = overtaken.seal(family, generation, material);
    ownerCredential.rotate();
    await expect(sealing).rejects.toThrow(retired);
    await windowsLaunch.ports.supervisor.terminateDaemon(owned, signal);
    lstatSpy.mockRestore();
    realpathSpy.mockRestore();
  });

  // Windows variants of the Darwin native cases. Each descendant is detached,
  // so libuv's kill-on-close job cannot end it and hide a regression.
  const windowsIt = windows ? it : undefined;

  // CAN-10274: the CLI host's Windows path, through the native stdin pipe.
  windowsIt?.(
    'hands the claim over stdin on Windows, never argv or env, and forwards only allowed storage overrides',
    async () => {
      await verifyStorageOverrideEnvironment();
      const out = join(root, 'child.txt');
      const script = `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>require('fs').writeFileSync(process.argv[1],[s,process.env.CANOPY_DAEMON_CLAIM_HANDOFF??'-',JSON.stringify([process.argv,process.env])].join('\\n')))`;
      // A Windows data root's backslashes double under JSON escaping.
      const handle = { claimId: 'bearer-claim-secret', dataRoot: root };
      const { supervisor } = host().ports;
      const run = async (claimHandle?: object): Promise<string[]> => {
        const command = { executable: node, args: ['-e', script, out], signal };
        const child = await supervisor.spawnDaemon({ ...command, claimHandle });
        await expect(child.exited).resolves.toEqual({ code: 0, signal: null });
        await supervisor.terminateDaemon(child, signal);
        return (await fs.readFile(out, 'utf8')).split('\n');
      };
      const [stdin = '', marker, visible] = await run(handle);
      expect(stdin).toBe(JSON.stringify(handle));
      expect(marker).toBe('stdin-v1');
      expect(visible).not.toContain('bearer-claim-secret');
      expect(visible).not.toContain('env-leak');
      expect((await run()).slice(0, 2)).toEqual(['', '-']);
    },
    30_000,
  );

  windowsIt?.(
    'stops a cancelled child and its detached descendant after spawn resolves',
    async () => {
      const pidFile = join(root, 'leaf.pid');
      const stopFile = join(root, 'leaf.stop');
      const controller = new AbortController();
      const { supervisor } = host().ports;
      const child = await supervisor.spawnDaemon({
        executable: node,
        args: [
          '-e',
          `${detachedLeaf(pidFile, stopFile)}setInterval(()=>{},1e3)`,
        ],
        signal: controller.signal,
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const leaf = await pidFrom(pidFile);
        const leafIdentity = await identityOf(leaf);
        controller.abort();
        await expect(
          Promise.race([
            child.exited,
            new Promise((_, reject) => {
              timer = setTimeout(
                () => reject(new Error('cancelled child survived')),
                4000,
              );
            }),
          ]),
        ).resolves.toEqual({ code: null, signal: 'SIGKILL' });
        expect(await goneWithin(leaf, leafIdentity)).toBe(true);
      } finally {
        clearTimeout(timer);
        await fs.writeFile(stopFile, '');
        await supervisor.terminateDaemon(child, new AbortController().signal);
      }
    },
    30_000,
  );

  windowsIt?.(
    'stops the owned tree, including a detached grandchild, within a bound',
    async () => {
      const pidFile = join(root, 'grandchild.pid');
      const stopFile = join(root, 'grandchild.stop');
      const { supervisor } = host().ports;
      const child = await supervisor.spawnDaemon({
        executable: node,
        args: [
          '-e',
          `${detachedLeaf(pidFile, stopFile)}setInterval(()=>{},1e3)`,
        ],
        signal,
      });
      try {
        const grandchild = await pidFrom(pidFile);
        const identity = await identityOf(grandchild);
        const started = performance.now();
        await supervisor.terminateDaemon(child, signal);
        await expect(child.exited).resolves.toEqual({
          code: null,
          signal: 'SIGKILL',
        });
        expect(performance.now() - started).toBeLessThan(5_000);
        expect(await goneWithin(grandchild, identity)).toBe(true);
      } finally {
        await fs.writeFile(stopFile, '');
      }
    },
    30_000,
  );

  windowsIt?.(
    'cleans the detached descendant of a native root that exits before its handle is delivered',
    async () => {
      const pidFile = join(root, 'delayed-leaf.pid');
      const stopFile = join(root, 'private-stop');
      // The root exits once its leaf has reported, leaving the leaf behind.
      const script = `${detachedLeaf(pidFile, stopFile)}setInterval(()=>{if(require('fs').existsSync(${JSON.stringify(pidFile)}))process.exit(17)},25);`;
      const services = createOwnedChildServices({ os, nativePath });
      const supervisor = host({
        ownedChildren: {
          spawn: async (request) => {
            const child = await services.spawn(request);
            await child.exited;
            return child;
          },
        },
      }).ports.supervisor;
      const child = await supervisor.spawnDaemon({
        executable: node,
        args: ['-e', script],
        signal,
      });
      try {
        const leaf = await pidFrom(pidFile);
        const identity = await identityOf(leaf);
        expect(() => supervisor.commitDaemon?.(child, signal)).toThrow();
        await supervisor.terminateDaemon(child, signal);
        await supervisor.terminateDaemon(child, signal);
        expect(await goneWithin(leaf, identity)).toBe(true);
      } finally {
        await fs.writeFile(stopFile, '');
        await supervisor.terminateDaemon(child, signal);
      }
    },
    30_000,
  );

  windowsIt?.(
    'maps a job-assignment failure to a typed start failure without a Node spawn fallback (mapping, not induced)',
    async () => {
      // The addon reports a root it could not place in its job as a failed
      // start (ERR_OWNED_CHILD_SPAWN); no hook can make the kernel refuse.
      const spawn = jest.fn(() =>
        Promise.reject(
          Object.assign(new Error('private native detail'), {
            code: 'failed_precondition',
          }),
        ),
      );
      const supervisor = host({ ownedChildren: { spawn } }).ports.supervisor;
      const failure = supervisor.spawnDaemon({
        executable: node,
        args: [],
        signal,
      });
      await expect(failure).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          message: 'Core executable could not be started.',
        },
      });
      await expect(failure).rejects.not.toHaveProperty('cleanupUnconfirmed');
      expect(spawn).toHaveBeenCalledTimes(1);
    },
  );
});
