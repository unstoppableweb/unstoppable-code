import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { connect, createServer, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createPeerIdentityServices,
  type DaemonIdentity,
  daemonRequirement,
  type DaemonRequirement,
  launcherRequirement,
  peerEvidenceFor,
} from '../peer-identity';
import {
  channelPeer,
  createOwnedChildServices,
  type OwnedChildChannel,
  type OwnedChildLaunch,
} from '../supervision/owned-child';

const darwin = process.platform === 'darwin';
const ROOT = path.resolve(__dirname, '../../../..');
const MODULE = path.resolve(__dirname, '../peer-identity/index.ts');
const ENV = { PATH: '/usr/bin:/bin' };
const NODE = { team: 'HX7739G8FX', identifier: 'node' };
const TEAM = 'ABCDE12345';

let dir = '';
let ownedAddon = '';
let peerAddon = '';
let nodeCdhash = '';
const launches = new Set<OwnedChildLaunch>();
const cleanups = new Set<() => unknown>();

const at = (name: string): string => path.join(dir, name);
const unique = (name: string): string =>
  at(`${name}-${Date.now()}-${Math.random()}`);
const field = (value: unknown, key: string): unknown =>
  Reflect.get(Object(value), key);
const refusal = (run: () => unknown): unknown => {
  try {
    return { allowed: run() };
  } catch (error) {
    return [field(error, 'name'), field(error, 'code')];
  }
};
const refusedWith = (code: string): string[] => ['PeerIdentityError', code];

function cdhash(file: string): string {
  const { stdout, stderr } = spawnSync('/usr/bin/codesign', ['-dvvv', file], {
    encoding: 'utf8',
  });
  return /CDHash=([0-9a-f]{40})/.exec(`${stdout}${stderr}`)?.[1] ?? '';
}

function compile(name: string, source: string): string {
  writeFileSync(at(`${name}.c`), source);
  execFileSync('/usr/bin/clang', ['-o', at(name), at(`${name}.c`)], {
    stdio: 'pipe',
  });
  return at(name);
}

const HOOKS = `
export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context);
  } catch (error) {
    if (!specifier.startsWith('.')) throw error;
    return next(specifier + '.ts', context);
  }
}
export async function load(url, context, next) {
  const loaded = await next(url, context);
  if (!url.endsWith('/peer-identity/index.ts')) return loaded;
  const seam = 'export function launcherRequirementForTests({ team, identifier, cdhash }) {' +
    " return requirement('launcher', team, identifier, cdhashBinding(cdhash)); }";
  return { ...loaded, source: String(loaded.source) + '\\n' + seam + '\\n' };
}`;

const DAEMON = `
import { writeFileSync } from 'node:fs';
const [, , modulePath, nativePath, arg, out] = process.argv;
const spec = JSON.parse(arg);
const peer = await import(modulePath);
const services = peer.createPeerIdentityServices({ os: 'darwin', nativePath });
const encode = (value) => new TextEncoder().encode(JSON.stringify(value) + '\\n');
const code = (run) => { try { run(); return 'allowed'; } catch (error) { return error.code; } };
while (spec.orphan && process.ppid !== 1) await new Promise((r) => setTimeout(r, 10));
const claim = services.claimLauncherChannel();
if (spec.report || !claim.ok) {
  writeFileSync(out, JSON.stringify(claim.ok ? { ok: true } : claim));
  process.exit(0);
}
const { channel } = claim;
async function line() {
  let text = '';
  while (!text.includes('\\n')) {
    const bytes = await channel.read();
    if (bytes === null) return null;
    text += Buffer.from(bytes).toString();
  }
  return text.trim();
}
const required = spec.cdhash ? peer.launcherRequirementForTests(spec) : peer.launcherRequirement(spec);
const daemonSide = peer.daemonRequirement({ ...spec, build: { kind: 'cdhash', cdhash: '0'.repeat(40) } });
const capture = (requirement) => services.captureLauncherEvidence(channel, requirement);
const misuse = [
  code(() => services.claimLauncherChannel()),
  code(() => capture(daemonSide)),
  code(() => capture({ ...required })),
  code(() => services.captureDaemonEvidence(channel, daemonSide)),
];
const early = spec.early ? capture(required) : null;
await channel.write(encode('hello'));
const sent = await line();
const result = early ? code(() => capture(required)) : capture(required);
const held = peer.peerEvidenceFor(channel) ?? null;
const reply = { misuse, early, sent, result, held };
if (out) writeFileSync(out, JSON.stringify(reply));
else {
  await channel.write(encode(reply));
  await line();
}
process.exit(0);
`;

const FDINFO = `#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/proc_info.h>
int main(int argc, char **argv) {
  struct socket_fdinfo info;
  int n = proc_pidfdinfo(atoi(argv[1]), 3, PROC_PIDFDSOCKETINFO, &info, sizeof info);
  puts(n != (int)sizeof info ? "none" : (info.pfi.fi_status & PROC_FP_CLEXEC) ? "private" : "inherited");
  return 0;
}
`;

const MISUSE = [
  'failed_precondition',
  ...Array.from({ length: 3 }, () => 'invalid_argument'),
];
const refused = (reason: string): object => ({ ok: false, reason });

const peers = (): ReturnType<typeof createPeerIdentityServices> =>
  createPeerIdentityServices({ os: 'darwin', nativePath: peerAddon });

const daemonArgs = (spec: object, ...out: string[]): string[] => [
  ...['--import', pathToFileURL(at('register.mjs')).href, at('daemon.mjs')],
  ...[pathToFileURL(MODULE).href, peerAddon],
  ...[JSON.stringify({ ...NODE, buildId: 'b1', ...spec }), ...out],
];

async function launch(
  executable: string,
  args: readonly string[],
): Promise<OwnedChildLaunch> {
  const owned = createOwnedChildServices({
    os: 'darwin',
    nativePath: ownedAddon,
  });
  const request = { executable, args, environment: ENV };
  const launched = await owned.spawnWithChannel(request);
  launches.add(launched);
  return launched;
}
const launchShell = (script: string): Promise<OwnedChildLaunch> =>
  launch('/bin/sh', ['-c', script]);

async function frame(channel: OwnedChildChannel): Promise<string> {
  let text = '';
  while (!text.includes('\n')) {
    const bytes = await channel.read(AbortSignal.timeout(10_000));
    if (bytes === null) break;
    text += Buffer.from(bytes).toString();
  }
  return text.trim();
}
const send = (channel: OwnedChildChannel, value: string): Promise<void> =>
  channel.write(new TextEncoder().encode(`${JSON.stringify(value)}\n`));

async function reported(file: string): Promise<unknown> {
  const deadline = Date.now() + 10_000;
  while (!existsSync(file) || readFileSync(file, 'utf8') === '') {
    if (Date.now() > deadline) throw new Error('no report');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return JSON.parse(readFileSync(file, 'utf8'));
}

const nodeRequirement = (
  change: Partial<DaemonIdentity> = {},
): DaemonRequirement =>
  daemonRequirement({
    ...NODE,
    build: { kind: 'cdhash', cdhash: nodeCdhash },
    ...change,
  });

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'peer-identity-'));
  if (!darwin) return;
  ownedAddon = at('core-owned-child.node');
  peerAddon = at('core-peer-identity.node');
  for (const [script, out] of [
    ['build-owned-child.mjs', ownedAddon],
    ['build-peer-identity.mjs', peerAddon],
  ])
    execFileSync(
      process.execPath,
      [path.join(ROOT, 'scripts', script), '--out', out],
      { stdio: 'pipe' },
    );
  nodeCdhash = cdhash(process.execPath);
  writeFileSync(at('hooks.mjs'), HOOKS);
  writeFileSync(
    at('register.mjs'),
    "import { register } from 'node:module';\nregister('./hooks.mjs', import.meta.url);\n",
  );
  writeFileSync(at('daemon.mjs'), DAEMON);
}, 120_000);

afterEach(async () => {
  for (const { child, channel } of Array.from(launches)) {
    channel.close();
    await child.terminate().catch(() => undefined);
  }
  launches.clear();
  cleanups.forEach((cleanup) => cleanup());
  cleanups.clear();
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('the code signature each side must have', () => {
  const app = { team: TEAM, identifier: 'com.example.app', buildId: 'b-1.2_3' };
  const cdhashBuild = { kind: 'cdhash', cdhash: 'AB'.repeat(20) } as const;
  const signed = `anchor apple generic and certificate leaf[subject.OU] = "${TEAM}" and identifier "com.example.app" and `;

  it('names the team, the program and its exact build', () => {
    expect(launcherRequirement(app).text).toBe(
      `${signed}info[CanopyBuildId] = "b-1.2_3"`,
    );
    const entitlement = {
      kind: 'entitlement',
      key: 'com.example.build',
      value: 'b1',
    } as const;
    expect(daemonRequirement({ ...app, build: entitlement }).text).toBe(
      `${signed}entitlement["com.example.build"] = "b1"`,
    );
    expect(daemonRequirement({ ...app, build: cdhashBuild }).text).toBe(
      `${signed}cdhash H"${'ab'.repeat(20)}"`,
    );
  });

  it('cannot be widened by a malformed part', () => {
    const invalid = refusedWith('invalid_argument');
    for (const change of [
      { team: 'abcde12345' },
      { team: 'ABC' },
      { identifier: 'a" or identifier "b' },
      { identifier: '' },
      { buildId: 'x" or anchor apple "' },
      { buildId: '' },
    ])
      expect(refusal(() => launcherRequirement({ ...app, ...change }))).toEqual(
        invalid,
      );
    for (const build of [
      { kind: 'cdhash', cdhash: 'ab' },
      { kind: 'entitlement', key: 'a"]', value: 'b' },
      { kind: 'entitlement', key: 'a', value: 'b c' },
    ] as const)
      expect(refusal(() => daemonRequirement({ ...app, build }))).toEqual(
        invalid,
      );
  });
});

it.each([
  ['darwin', '/nonexistent/core-peer-identity.node'],
  ['darwin', 'core-peer-identity.node'],
  ['darwin', '/bin/sh'],
] as const)('%s trusts nobody without its helper (%s)', (os, nativePath) => {
  const services = createPeerIdentityServices({ os, nativePath });
  expect(refusal(() => services.claimLauncherChannel())).toEqual(
    refusedWith('capability_unavailable'),
  );
});

it.each(['linux', 'win32'] as const)(
  '%s trusts nobody, even with the macOS helper',
  (os) => {
    const nativePath = peerAddon || '/missing.node';
    const services = createPeerIdentityServices({ os, nativePath });
    expect(refusal(() => services.claimLauncherChannel())).toEqual(
      refusedWith('capability_unavailable'),
    );
  },
);

it.each([
  ['linux', '/missing.node', 'relative'],
  ['win32', 'C:\\missing.node', '/bin/true'],
] as const)(
  '%s starts no program from an unclear path',
  async (os, nativePath, executable) => {
    const owned = createOwnedChildServices({ os, nativePath });
    await expect(
      owned.spawnWithChannel({ executable, args: [], environment: {} }),
    ).rejects.toMatchObject({ code: 'invalid_argument' });
  },
);

(darwin ? describe : describe.skip)('the private app-daemon channel', () => {
  jest.setTimeout(60_000);
  const evidence: unknown = expect.anything();
  const self = { ok: true, evidence };

  it('lets the genuine app and daemon recognise each other, once', async () => {
    expect(nodeCdhash).toMatch(/^[0-9a-f]{40}$/);
    const { child, channel } = await launch(
      process.execPath,
      daemonArgs({ cdhash: nodeCdhash }),
    );
    expect(await frame(channel)).toBe('"hello"');
    const fd = compile('fdinfo', FDINFO);
    expect(execFileSync(fd, [String(child.pid)]).toString()).toBe('private\n');
    const services = peers();
    const genuine = nodeRequirement();
    const launcher = launcherRequirement({ ...NODE, buildId: 'b1' });
    const forgeries: unknown[] = [
      launcher,
      { ...genuine },
      Object.create(genuine),
      new Proxy(genuine, {}),
    ];
    for (const forged of forgeries)
      expect(
        refusal(() =>
          // @ts-expect-error only the module can issue a daemon requirement
          services.captureDaemonEvidence(channel, forged),
        ),
      ).toEqual(refusedWith('invalid_argument'));
    const captured = services.captureDaemonEvidence(channel, genuine);
    expect(captured).toMatchObject({
      ok: true,
      evidence: { role: 'daemon', pid: child.pid },
    });
    expect(peerEvidenceFor(channel)).toBe(field(captured, 'evidence'));
    expect(
      refusal(() => peers().captureDaemonEvidence(channel, genuine)),
    ).toEqual(refusedWith('failed_precondition'));
    await send(channel, 'launcher');
    const reply: unknown = JSON.parse(await frame(channel));
    expect(reply).toMatchObject({ misuse: MISUSE, result: self });
    const held = field(reply, 'held');
    expect(held).toMatchObject({ role: 'launcher', pid: process.pid });
    expect(field(field(reply, 'result'), 'evidence')).toEqual(held);
  });

  it('judges nobody before their first message, and gives no second try', async () => {
    const spec = { cdhash: nodeCdhash, early: true };
    const { channel } = await launch(process.execPath, daemonArgs(spec));
    const services = peers();
    expect(services.captureDaemonEvidence(channel, nodeRequirement())).toEqual(
      refused('no_frame'),
    );
    expect(await frame(channel)).toBe('"hello"');
    expect(
      refusal(() => services.captureDaemonEvidence(channel, nodeRequirement())),
    ).toEqual(refusedWith('failed_precondition'));
    expect(peerEvidenceFor(channel)).toBeUndefined();
    await send(channel, 'go');
    expect(JSON.parse(await frame(channel))).toMatchObject({
      early: refused('no_frame'),
      result: 'failed_precondition',
      held: null,
    });
  });

  it.each<[string, () => Partial<DaemonIdentity>]>([
    [
      'build',
      (): Partial<DaemonIdentity> => ({
        build: { kind: 'cdhash', cdhash: '0'.repeat(40) },
      }),
    ],
    ['team', (): Partial<DaemonIdentity> => ({ team: TEAM })],
    ['program', (): Partial<DaemonIdentity> => ({ identifier: 'nodex' })],
  ])('refuses a daemon from another %s', async (_name, change) => {
    const { channel } = await launch(process.execPath, [
      '-e',
      "require('fs').writeSync(3, 'hello\\n'); setInterval(() => 0, 1000)",
    ]);
    expect(await frame(channel)).toBe('hello');
    expect(
      peers().captureDaemonEvidence(channel, nodeRequirement(change())),
    ).toEqual(refused('requirement_unsatisfied'));
    expect(peerEvidenceFor(channel)).toBeUndefined();
  });

  const HELLO = 'printf "hello\\n" >&3';
  it.each<[string, string, string, ((it: OwnedChildLaunch) => unknown) | null]>(
    [
      [
        'became another program',
        `exec /bin/sh -c '${HELLO}; read x <&3'`,
        'pidversion_changed',
        null,
      ],
      [
        'let another process speak for it',
        `(${HELLO}; read x <&3); :`,
        'pid_mismatch',
        null,
      ],
      ['has ended', HELLO, 'not_running', ({ child }): unknown => child.exited],
      [
        'hung up',
        `${HELLO}; exec 3>&-; /bin/sleep 30`,
        'not_connected',
        ({ channel }): unknown => channel.read(),
      ],
      [
        'was cut off',
        `${HELLO}; /bin/sleep 30`,
        'not_connected',
        ({ channel }): unknown => channel.close(),
      ],
    ],
  )('refuses a daemon that %s', async (_name, script, reason, after) => {
    const launched = await launchShell(script);
    expect(await frame(launched.channel)).toBe('hello');
    await after?.(launched);
    expect(
      peers().captureDaemonEvidence(launched.channel, nodeRequirement()),
    ).toEqual(refused(reason));
  });

  it('notices a program that swaps itself as soon as it runs', async () => {
    const swapper = compile(
      'swapper',
      `#include <unistd.h>
int main(void) { execl("/bin/sh", "sh", "-c", "printf 'hi\\\\n' >&3; read x <&3", (char *)0); return 1; }
`,
    );
    for (let attempt = 0; attempt < 100; attempt++) {
      const { child, channel } = await launch(swapper, []);
      expect(await frame(channel)).toBe('hi');
      expect(channelPeer(channel)).toEqual({
        state: 'refused',
        reason: 'pidversion_changed',
      });
      channel.close();
      await child.terminate();
    }
  });

  it('accepts only channels this app opened', () => {
    const stranger: OwnedChildChannel = {
      read: () => Promise.resolve(null),
      write: () => Promise.resolve(),
      close: () => undefined,
    };
    const launcher = launcherRequirement({ ...NODE, buildId: 'b1' });
    for (const capture of [
      (): unknown => peers().captureDaemonEvidence(stranger, nodeRequirement()),
      (): unknown => peers().captureLauncherEvidence(stranger, launcher),
    ])
      expect(refusal(capture)).toEqual(refusedWith('invalid_argument'));
  });

  it('carries large messages both ways, and ends pending reads when closed', async () => {
    const { channel } = await launchShell('/bin/cat <&3 >&3');
    expect(Reflect.ownKeys(channel).sort()).toEqual(['close', 'read', 'write']);
    const payload = Buffer.from(
      new Uint8Array(200_000).map((_, index) => index % 251),
    );
    const writing = channel.write(payload);
    let received = Buffer.alloc(0);
    while (received.length < payload.length) {
      const bytes = await channel.read(AbortSignal.timeout(10_000));
      if (bytes === null) break;
      received = Buffer.concat([received, bytes]);
    }
    await writing;
    expect(received.equals(payload)).toBe(true);
    const pending = channel.read();
    await expect(channel.read()).rejects.toMatchObject({
      code: 'failed_precondition',
    });
    channel.close();
    await expect(pending).rejects.toMatchObject({ code: 'unavailable' });
  });

  async function claim(
    stdio3: 'pipe' | number | Socket | 'ignore',
    orphan = false,
  ): Promise<unknown> {
    const out = unique('claim');
    const command = [
      process.execPath,
      ...daemonArgs({ report: true, orphan }, out),
    ];
    const script = orphan ? '"$0" "$@" & exit 0' : '"$0" "$@"; exit 0';
    spawn('/bin/sh', ['-c', script, ...command], {
      stdio: ['ignore', 'ignore', 'ignore', stdio3],
      env: ENV,
    });
    return reported(out);
  }

  it('is claimed only from a live app through a private socket', async () => {
    expect(await claim('pipe')).toEqual({ ok: true });
    expect(await claim('pipe', true)).toEqual(refused('reparented'));
    const wrong = refused('wrong_channel_type');
    const file = openSync(at('daemon.mjs'), 'r');
    expect(await claim(file)).toEqual(wrong);
    closeSync(file);
    const short = mkdtempSync('/tmp/pi-');
    cleanups.add(() => rmSync(short, { recursive: true, force: true }));
    const server = createServer((peer) => cleanups.add(() => peer.destroy()));
    cleanups.add(() => server.close());
    const endpoint = path.join(short, 'endpoint.sock');
    await new Promise<void>((resolve) => server.listen(endpoint, resolve));
    const client = connect(endpoint);
    cleanups.add(() => client.destroy());
    await new Promise<void>((resolve) => client.on('connect', resolve));
    expect(await claim(client)).toEqual(wrong);
    expect(await claim('ignore')).toMatchObject({ ok: false });
  });

  const LAUNCHER = `#include <fcntl.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>
extern char **environ;
static int hear(int fd) {
  char c = 0;
  while (c != '\\n') if (read(fd, &c, 1) != 1) return 1;
  return 0;
}
static int speak(int fd, pid_t daemon) {
  int status;
  if (write(fd, "\\"launcher\\"\\n", 11) != 11) return 65;
  waitpid(daemon, &status, 0);
  return 0;
}
int main(int argc, char **argv) {
  if (!strcmp(argv[1], "after")) return speak(atoi(argv[2]), (pid_t)atoi(argv[3]));
  int sv[2];
  char fd[16], pid[16];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) || fcntl(sv[0], F_SETFD, FD_CLOEXEC) ||
      fcntl(sv[1], F_SETFD, FD_CLOEXEC)) return 68;
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_adddup2(&actions, sv[1], 3);
  pid_t daemon;
  if (posix_spawn(&daemon, argv[2], &actions, NULL, argv + 2, environ)) return 69;
  close(sv[1]);
  if (hear(sv[0])) return 70;
  if (strcmp(argv[1], "exec")) return speak(sv[0], daemon);
  snprintf(fd, sizeof fd, "%d", sv[0]);
  snprintf(pid, sizeof pid, "%d", daemon);
  fcntl(sv[0], F_SETFD, 0);
  execl(argv[0], argv[0], "after", fd, pid, (char *)0);
  return 71;
}
`;

  it.each([
    ['is not our build', 'stay', 'requirement_unsatisfied'],
    ['became another program', 'exec', 'pidversion_changed'],
  ])('the daemon refuses an app that %s', async (_name, mode, reason) => {
    const out = unique('launcher');
    const launcher = compile('launcher', LAUNCHER);
    const spec = { identifier: 'launcher' };
    execFileSync(launcher, [mode, process.execPath, ...daemonArgs(spec, out)], {
      env: ENV,
      stdio: 'pipe',
      timeout: 15_000,
    });
    expect(await reported(out)).toMatchObject({
      misuse: MISUSE,
      result: refused(reason),
      held: null,
    });
  });

  it('the daemon refuses an app that is not its parent', async () => {
    const command = [process.execPath, ...daemonArgs({ cdhash: nodeCdhash })];
    const { channel } = await launch('/bin/sh', [
      ...['-c', '"$0" "$@"; exit $?', ...command],
    ]);
    expect(await frame(channel)).toBe('"hello"');
    await send(channel, 'launcher');
    expect(JSON.parse(await frame(channel))).toMatchObject({
      result: refused('pid_mismatch'),
      held: null,
    });
  });

  it.each([
    ['ended but left its channel open', 'reparented'],
    ['closed its channel', 'not_connected'],
  ])('the daemon refuses an app that %s', async (_name, reason) => {
    const out = unique('detached');
    const command = [process.execPath, ...daemonArgs({}, out)];
    const app = spawn('/bin/sh', ['-c', '"$0" "$@" & read x', ...command], {
      stdio: ['pipe', 'ignore', 'ignore', 'pipe'],
      env: ENV,
    });
    cleanups.add(() => app.kill('SIGKILL'));
    const end = app.stdio[3];
    if (!(end instanceof Socket)) throw new Error('no launcher end');
    cleanups.add(() => end.destroy());
    await new Promise((resolve) => end.once('data', resolve));
    if (reason === 'reparented') {
      const exited = new Promise((resolve) => app.on('exit', resolve));
      app.stdin?.end();
      await exited;
      end.write('"launcher"\n');
    } else end.write('"launcher"', () => end.destroy());
    expect(await reported(out)).toMatchObject({ result: refused(reason) });
  });

  it('requires the hardened runtime', async () => {
    const module = { exports: {} };
    process.dlopen(module, peerAddon);
    const check = field(module.exports, 'checkGuest');
    if (typeof check !== 'function') throw new Error('no checkGuest');
    for (const [name, options, expected] of [
      ['plain', [], { state: 'refused', reason: 'runtime_missing' }],
      ['hardened', ['-o', 'runtime'], { state: 'satisfied' }],
    ] as const) {
      const file = compile(
        name,
        `#include <unistd.h>
int main(void) { char c; if (write(3, "hi\\n", 3) != 3) return 9; return (int)read(3, &c, 1); }
`,
      );
      execFileSync('/usr/bin/codesign', ['-f', '-s', '-', ...options, file], {
        stdio: 'pipe',
      });
      const { channel } = await launch(file, []);
      expect(await frame(channel)).toBe('hi');
      const token = field(channelPeer(channel), 'token');
      const required = `cdhash H"${cdhash(file)}"`;
      expect(Reflect.apply(check, module.exports, [token, required])).toEqual(
        expected,
      );
    }
  });

  it('says why an installed program was refused', () => {
    const file = at('status-true');
    const identity = { team: TEAM, identifier: 'status-true' };
    const read = (name = file): unknown =>
      peers().readStaticCdhash(name, identity);
    const codesign = (...args: string[]): Buffer =>
      execFileSync('/usr/bin/codesign', [...args, file], { stdio: 'pipe' });
    copyFileSync('/usr/bin/true', file);
    codesign('--force', '--sign', '-');
    const requirement = refused('requirement');
    expect(read()).toEqual({ ...requirement, status: -67050 });
    codesign('--remove-signature');
    expect(read()).toEqual({ ...requirement, status: -67062 });
    const missing = read(at('absent'));
    expect(missing).toMatchObject(refused('unavailable'));
    expect(field(missing, 'status')).toBeLessThan(0);
  });
});

describe('consumer boundary', () => {
  it('permits only the disabled daemon and Electron main launcher-channel consumers', () => {
    const names = [
      'spawnWithChannel',
      'createPeerIdentityServices',
      'core-peer-identity',
      'channelPeer',
    ];
    function scan(directory: string): string[] {
      return readdirSync(path.join(ROOT, directory), { withFileTypes: true }).flatMap((entry) => {
        if (/^(node_modules|out(-.*)?|dist|coverage|\..*)$/.test(entry.name)) return [];
        const file = directory + '/' + entry.name;
        if (entry.isDirectory()) return scan(file);
        if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(file)) return [];
        const content = readFileSync(path.join(ROOT, file), 'utf8');
        return names.some((name) => content.includes(name)) ? [file] : [];
      });
    }
    const hits = ['apps', 'packages', 'scripts'].flatMap(scan).sort()
      .filter(Boolean)
      .filter((file) => !file.startsWith('packages/core-platform/'))
      .filter(
        (file) =>
          file !== 'apps/core-daemon/src/__tests__/closure-sources.test.ts',
      );
    expect(hits).toEqual([
      'apps/core-daemon/src/main.ts',
      'apps/desktop-app/src/main/canopy-runtime/daemon-seal-worker.ts',
      'apps/desktop-app/src/main/canopy-runtime/migration-channel.ts',
      'scripts/build-peer-identity.mjs',
      'scripts/smoke-signed-daemon-addon.mjs',
    ]);
  });
});
