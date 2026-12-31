import { spawn, type ChildProcess } from 'node:child_process';
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import type {
  AccountProxyLocalPhase,
  AccountProxyLocalRuntime,
  AccountProxyRoutingStrategy,
} from '@canopy/protocol/preferences';
import {
  closeLocalAccountProxyLaunchKeys,
  mintLocalAccountProxyLaunchKeys,
  type LocalAccountProxyLaunchKeys,
  type MintedLocalAccountProxyKeys,
} from './local-launch-keys';
import type { AccountProxyRuntimeArtifact } from './runtime-metadata';

const STARTUP_TIMEOUT_MS = 20_000;
const HEALTH_POLL_MS = 250;
const SHUTDOWN_TIMEOUT_MS = 5_000;
const OUTPUT_TAIL_CHARS = 4_000;
const MODEL_CATALOG_URL =
  'https://raw.githubusercontent.com/router-for-me/models/refs/heads/main/models.json';

export interface LocalAccountProxyLaunch {
  readonly preferredPort: number | null;
  readonly routingStrategy: AccountProxyRoutingStrategy | null;
}

export class LocalAccountProxyError extends Error {
  constructor(
    readonly code: 'local-unsupported' | 'local-failed',
    message: string,
  ) {
    super(message);
    this.name = 'LocalAccountProxyError';
  }
}

export class LocalAccountProxyInUseError extends LocalAccountProxyError {
  constructor() {
    super(
      'local-failed',
      'The account proxy is in use by a run in the background. Start it again when that run has finished.',
    );
  }
}

export type LocalAccountProxyOwner = 'desktop' | 'daemon';

interface ProcessRecord {
  readonly owner: LocalAccountProxyOwner | 'unknown';
  readonly pid: number;
  readonly port: number;
  readonly config: string;
}

export interface LocalAccountProxyInstaller {
  isInstalled(): Promise<boolean>;
  verify(signal: AbortSignal): Promise<string>;
  install(
    signal: AbortSignal,
    progress: (
      step: 'downloading' | 'verifying' | 'installing',
      percent?: number,
    ) => void,
  ): Promise<string>;
}

export type LocalAccountProxyClaimPurpose = 'start' | 'clear';

export interface LocalAccountProxyHost {
  readonly owner: LocalAccountProxyOwner;
  readonly claim: (
    purpose: LocalAccountProxyClaimPurpose,
  ) => Promise<(() => Promise<void>) | null>;
  readonly fetch: typeof fetch;
  readonly directory: () => string;
  readonly artifact: () => AccountProxyRuntimeArtifact | undefined;
  readonly installer: (
    artifact: AccountProxyRuntimeArtifact,
  ) => LocalAccountProxyInstaller;
  readonly allowsModelCatalog: () => boolean;
  readonly hashManagementKey: (key: string) => Promise<string>;
  readonly commandLine: (
    pid: number,
    signal?: AbortSignal,
  ) => Promise<string | null>;
  readonly ownsListener: (pid: number, port: number) => Promise<boolean>;
  readonly reservePort: (port: number) => () => void;
  readonly registerProcess: (pid: number) => () => void;
}

let host!: LocalAccountProxyHost;

let claim: (() => Promise<void>) | null = null;

export function bindLocalAccountProxyHost(next: LocalAccountProxyHost): void {
  if (child || claim) throw new Error('The account proxy is already running.');
  host = next;
}

async function takeClaim(
  purpose: LocalAccountProxyClaimPurpose,
): Promise<boolean> {
  claim ??= await host.claim(purpose);
  return claim !== null;
}

async function dropClaim(): Promise<void> {
  const release = claim;
  claim = null;
  await release?.().catch(() => undefined);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
}

let phase: Exclude<AccountProxyLocalPhase, 'unsupported' | 'not-installed'> =
  'stopped';
let installProgress: AccountProxyLocalRuntime['install'] = null;
let runningPort: number | null = null;
let failureMessage: string | null = null;
let child: ChildProcess | null = null;
let childConfig: string | null = null;
let outputTail = '';
let installed: boolean | null = null;
let launchKeys: LocalAccountProxyLaunchKeys | null = null;
let startAbort: AbortController | null = null;
let shuttingDown = false;
let stopRequests = 0;
let queue: Promise<unknown> = Promise.resolve();
const listeners = new Set<() => void>();

function changed(): void {
  listeners.forEach((listener) => {
    try {
      listener();
    } catch {}
  });
}

export function onLocalAccountProxyChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function paths(): {
  root: string;
  configPrefix: string;
  auths: string;
  record: string;
  legacyKey: string;
} {
  const root = host.directory();
  return {
    root,
    configPrefix: join(root, 'config'),
    auths: join(root, 'auths'),
    record: join(root, 'process.json'),
    legacyKey: join(root, 'key.json'),
  };
}

export async function getLocalAccountProxyRuntime(
  startWithApp: boolean,
): Promise<AccountProxyLocalRuntime> {
  const artifact = host.artifact();
  if (!artifact) {
    return {
      phase: 'unsupported',
      version: null,
      install: null,
      port: null,
      startWithApp,
      message: null,
    };
  }
  if (installed === null && phase === 'stopped') {
    installed = await host
      .installer(artifact)
      .isInstalled()
      .catch(() => false);
  }
  return {
    phase: phase === 'stopped' && !installed ? 'not-installed' : phase,
    version: artifact.version,
    install: phase === 'installing' ? installProgress : null,
    port: phase === 'running' ? runningPort : null,
    startWithApp,
    message: phase === 'error' ? failureMessage : null,
  };
}

export function getLocalAccountProxyPort(): number | null {
  return phase === 'running' ? runningPort : null;
}

export function getLocalAccountProxyLaunch(): {
  readonly port: number;
  readonly keys: LocalAccountProxyLaunchKeys;
} | null {
  if (phase !== 'running' || runningPort === null || !launchKeys) return null;
  return { port: runningPort, keys: launchKeys };
}

export function clearLocalAccountProxyLeftovers(): Promise<void> {
  return serialize(async () => {
    const used = await stat(paths().root).catch(() => null);
    if (child || !used || !(await takeClaim('clear'))) return;
    try {
      const leftovers = await stopOrphans();
      if (!leftovers.blocked) await removeLeftoverConfigs(leftovers.keep);
    } finally {
      await dropClaim();
    }
  });
}

function serialize<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task);
  queue = next.catch(() => undefined);
  return next;
}

function cancelled(signal: AbortSignal): boolean {
  return signal.aborted || shuttingDown;
}

class LocalAccountProxyCancelled extends LocalAccountProxyError {
  constructor() {
    super('local-failed', 'The account proxy start was cancelled.');
  }
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function parseRecord(text: string): ProcessRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    'pid' in value &&
    typeof value.pid === 'number' &&
    Number.isSafeInteger(value.pid) &&
    value.pid > 0 &&
    'port' in value &&
    typeof value.port === 'number'
  ) {
    const config =
      'config' in value &&
      typeof value.config === 'string' &&
      value.config.startsWith(paths().configPrefix)
        ? value.config
        : `${paths().configPrefix}.yaml`;
    const owner = 'owner' in value ? value.owner : 'desktop';
    return {
      owner: owner === 'desktop' || owner === 'daemon' ? owner : 'unknown',
      pid: value.pid,
      port: value.port,
      config,
    };
  }
  return null;
}

async function readRecord(file: string): Promise<ProcessRecord | null> {
  return readFile(file, 'utf8').then(parseRecord, () => null);
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? error.code
    : undefined;
}

function isMissingFileError(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function readRecordForLookup(
  file: string,
): Promise<ProcessRecord | null> {
  try {
    return parseRecord(await readFile(file, 'utf8'));
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

async function writeConfig(
  launch: LocalAccountProxyLaunch,
  port: number,
  minted: MintedLocalAccountProxyKeys,
  config: string,
): Promise<void> {
  const { auths, root } = paths();
  const secretHash = await host.hashManagementKey(minted.managementKey);
  const body = [
    '# Written by the app on every start and removed when the proxy stops.',
    'config-version: 8',
    ...(host.allowsModelCatalog()
      ? ['models:', `  catalog: ${yamlString(MODEL_CATALOG_URL)}`]
      : []),
    'server:',
    `  host: ${yamlString('127.0.0.1')}`,
    `  port: ${String(port)}`,
    '  discovery:',
    '    enabled: false',
    'management:',
    '  allow-remote: false',
    `  secret-key: ${yamlString(secretHash)}`,
    '  disable-control-panel: true',
    'access:',
    '  api-keys:',
    `    - ${yamlString(minted.clientKey)}`,
    'routing:',
    ...(launch.routingStrategy
      ? [`  strategy: ${yamlString(launch.routingStrategy)}`]
      : []),
    '  session-affinity: true',
    '  session-affinity-subagents: true',
    '  force-model-prefix: false',
    'oauth:',
    `  auth-dir: ${yamlString(auths)}`,
    'observability:',
    '  usage:',
    '    usage-statistics-enabled: false',
    'plugins:',
    '  enabled: false',
    '',
  ].join('\n');
  await mkdir(root, { recursive: true, mode: 0o700 });
  await mkdir(auths, { recursive: true, mode: 0o700 });
  await writeFile(config, body, { mode: 0o600, flag: 'wx' });
}

function launchConfigPath(minted: MintedLocalAccountProxyKeys): string {
  return `${paths().configPrefix}-${minted.keys.epoch}.yaml`;
}

async function removeLaunchConfig(config: string | null): Promise<void> {
  if (config) await rm(config, { force: true });
}

async function removeLeftoverConfigs(keep: ReadonlySet<string>): Promise<void> {
  const { root, legacyKey } = paths();
  const names = await readdir(root).catch((): string[] => []);
  await Promise.all(
    names
      .filter((name) => /^config(-[0-9a-f-]+)?\.yaml$/.test(name))
      .map((name) => join(root, name))
      .filter((config) => !keep.has(config))
      .map((config) => rm(config, { force: true })),
  );
  await rm(legacyKey, { force: true });
}

function closeLaunchKeys(): void {
  if (launchKeys) closeLocalAccountProxyLaunchKeys(launchKeys);
  launchKeys = null;
}

function redactKeys(text: string, minted: MintedLocalAccountProxyKeys): string {
  return text
    .split(minted.clientKey)
    .join('[redacted]')
    .split(minted.managementKey)
    .join('[redacted]');
}

const PORT_RANGE = { min: 20_000, max: 60_999 } as const;
const PORT_PICK_ATTEMPTS = 20;
const BIND_ATTEMPTS = 3;

function isPortInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    const done = (inUse: boolean): void => {
      socket.destroy();
      resolve(inUse);
    };
    socket.setTimeout(500, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', (error: NodeJS.ErrnoException) =>
      done(error.code !== 'ECONNREFUSED'),
    );
  });
}

function randomPort(): number {
  return (
    PORT_RANGE.min +
    Math.floor(Math.random() * (PORT_RANGE.max - PORT_RANGE.min + 1))
  );
}

async function freePort(): Promise<number> {
  for (let attempt = 0; attempt < PORT_PICK_ATTEMPTS; attempt++) {
    const port = randomPort();
    if (!(await isPortInUse(port))) return port;
  }
  throw new LocalAccountProxyError(
    'local-failed',
    'No free port was found for the account proxy.',
  );
}

export function pickLocalAccountProxyPort(): Promise<number> {
  return freePort();
}

async function choosePort(preferred: number | null): Promise<number> {
  if (preferred !== null && !(await isPortInUse(preferred))) return preferred;
  return freePort();
}

async function isHealthy(port: number): Promise<boolean> {
  try {
    const response = await host.fetch(
      `http://127.0.0.1:${String(port)}/healthz`,
      {
        signal: AbortSignal.timeout(2_000),
      },
    );
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !isProcessAlive(pid);
}

async function stopOrphan(
  record: ProcessRecord,
): Promise<'gone' | 'unconfirmed'> {
  if (!isProcessAlive(record.pid)) return 'gone';
  const commandLine = await host.commandLine(record.pid);
  if (commandLine === null) return 'unconfirmed';
  if (!commandLine.includes(paths().configPrefix)) return 'gone';
  if (
    host.owner === 'daemon' &&
    (record.config === undefined || !commandLine.includes(record.config))
  )
    return 'unconfirmed';
  try {
    process.kill(record.pid, 'SIGTERM');
  } catch {
    return isProcessAlive(record.pid) ? 'unconfirmed' : 'gone';
  }
  if (await waitForExit(record.pid, SHUTDOWN_TIMEOUT_MS)) return 'gone';
  try {
    process.kill(record.pid, 'SIGKILL');
  } catch {}
  return (await waitForExit(record.pid, SHUTDOWN_TIMEOUT_MS))
    ? 'gone'
    : 'unconfirmed';
}

async function hasExited(record: ProcessRecord): Promise<boolean> {
  if (!isProcessAlive(record.pid)) return true;
  const commandLine = await host.commandLine(record.pid);
  return commandLine !== null && !commandLine.includes(paths().configPrefix);
}

async function orphanRecordFiles(): Promise<string[]> {
  const { root } = paths();
  const names = await readdir(root).catch((): string[] => []);
  return names
    .filter((name) => /^orphan-\d+\.json$/.test(name))
    .map((name) => join(root, name));
}

async function recordFiles(): Promise<string[]> {
  return [paths().record, ...(await orphanRecordFiles())];
}

async function recordSnapshot(signal?: AbortSignal): Promise<ProcessRecord[]> {
  const { root, record } = paths();
  const abandoned = (): boolean => signal?.aborted === true;
  const before = await readRecordForLookup(record);
  if (abandoned()) return [];
  const names = await readdir(root).catch((error: unknown) => {
    if (isMissingFileError(error)) return [];
    throw error;
  });
  if (abandoned()) return [];
  const reads = await Promise.allSettled(
    names
      .filter((name) => /^orphan-\d+\.json$/.test(name))
      .map((name) => readRecordForLookup(join(root, name))),
  );
  const orphans: Array<ProcessRecord | null> = [];
  for (const read of reads) {
    if (read.status === 'rejected')
      throw new Error('An account proxy record could not be read.');
    orphans.push(read.value);
  }
  if (abandoned()) return [];
  const after = await readRecordForLookup(record);
  const found = new Map<string, ProcessRecord>();
  for (const entry of [before, ...orphans, after])
    if (entry) found.set(`${String(entry.pid)}:${String(entry.port)}`, entry);
  return Array.from(found.values());
}

async function recordedProxies(
  signal?: AbortSignal,
): Promise<{ pids: number[]; ports: number[] }> {
  const records = await recordSnapshot(signal);
  const pids: number[] = [];
  const ports: number[] = [];
  const abandoned = (): boolean => signal?.aborted === true;
  for (const found of records) {
    if (abandoned()) break;
    if (!isProcessAlive(found.pid)) continue;
    const commandLine = await host.commandLine(found.pid, signal);
    if (abandoned()) break;
    if (commandLine === null) {
      ports.push(found.port);
    } else if (commandLine.includes(paths().configPrefix)) {
      pids.push(found.pid);
      ports.push(found.port);
    }
  }
  return { pids, ports };
}

export async function recordedLocalAccountProxyPids(
  signal?: AbortSignal,
): Promise<number[]> {
  return (await recordedProxies(signal)).pids;
}

export async function recordedLocalAccountProxyPorts(
  signal?: AbortSignal,
): Promise<number[]> {
  return (await recordedProxies(signal)).ports;
}

async function stopOrphans(): Promise<{
  readonly keep: ReadonlySet<string>;
  readonly blocked: boolean;
}> {
  const { root, record } = paths();
  const files = await recordFiles();
  const keep = new Set<string>();
  let foreign = false;
  for (const file of files) {
    const found = await readRecord(file);
    if (!found) {
      await rm(file, { force: true }).catch(() => undefined);
      continue;
    }
    if (found.owner !== host.owner) {
      if (await hasExited(found))
        await rm(file, { force: true }).catch(() => undefined);
      else foreign = true;
      continue;
    }
    if ((await stopOrphan(found)) === 'gone') {
      await rm(file, { force: true }).catch(() => undefined);
      continue;
    }
    keep.add(found.config);
    if (file === record) {
      await rename(file, join(root, `orphan-${String(found.pid)}.json`)).catch(
        () => undefined,
      );
    }
  }
  return {
    keep,
    blocked: foreign || (host.owner === 'daemon' && keep.size > 0),
  };
}

function proxyEnvironment(): NodeJS.ProcessEnv {
  const allowed = [
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'SystemRoot',
    'SYSTEMROOT',
    'windir',
    'TEMP',
    'TMP',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'TZ',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const name of allowed) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

async function terminate(target: ChildProcess): Promise<void> {
  if (target.exitCode !== null || target.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      target.kill('SIGKILL');
      resolve();
    }, SHUTDOWN_TIMEOUT_MS);
    target.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    target.kill('SIGTERM');
  });
}

async function startNow(
  launch: LocalAccountProxyLaunch,
  stopsBefore: number,
): Promise<number> {
  if (shuttingDown || stopRequests !== stopsBefore) {
    throw new LocalAccountProxyCancelled();
  }
  const artifact = host.artifact();
  if (!artifact) {
    throw new LocalAccountProxyError(
      'local-unsupported',
      'The account proxy is not available for this device.',
    );
  }
  if (child && phase === 'running' && runningPort !== null) return runningPort;
  const abort = new AbortController();
  startAbort = abort;
  failureMessage = null;
  const runtime = host.installer(artifact);
  if (!(await takeClaim('start'))) throw new LocalAccountProxyInUseError();
  let executable: string;
  try {
    if (await runtime.isInstalled()) {
      executable = await runtime.verify(
        AbortSignal.any([abort.signal, AbortSignal.timeout(60_000)]),
      );
    } else {
      phase = 'installing';
      installProgress = { step: 'downloading', percent: 0 };
      changed();
      executable = await runtime.install(
        AbortSignal.any([abort.signal, AbortSignal.timeout(10 * 60_000)]),
        (step, percent) => {
          installProgress = { step, percent: percent ?? null };
          changed();
        },
      );
    }
    installed = true;
  } catch (error) {
    if (cancelled(abort.signal)) throw new LocalAccountProxyCancelled();
    throw new LocalAccountProxyError(
      'local-failed',
      error instanceof Error ? error.message : 'The download failed.',
    );
  }
  if (cancelled(abort.signal)) throw new LocalAccountProxyCancelled();
  phase = 'starting';
  installProgress = null;
  changed();
  const leftovers = await stopOrphans();
  if (leftovers.blocked) throw new LocalAccountProxyInUseError();
  await removeLeftoverConfigs(leftovers.keep).catch(() => undefined);
  let port = await choosePort(launch.preferredPort);
  for (let attempt = 1; ; attempt++) {
    if (cancelled(abort.signal)) throw new LocalAccountProxyCancelled();
    const outcome = await launchOnce(executable, launch, port, abort.signal);
    if (outcome.ok) return port;
    if (cancelled(abort.signal)) throw new LocalAccountProxyCancelled();
    if (!outcome.portTaken || attempt >= BIND_ATTEMPTS) {
      throw new LocalAccountProxyError(
        'local-failed',
        `The account proxy did not start: ${outcome.reason}.${
          outcome.output ? ` ${outcome.output}` : ''
        }`,
      );
    }
    port = await freePort();
  }
}

type LaunchOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly output: string;
      readonly portTaken: boolean;
    };

async function launchOnce(
  executable: string,
  launch: LocalAccountProxyLaunch,
  port: number,
  signal: AbortSignal,
): Promise<LaunchOutcome> {
  const minted = mintLocalAccountProxyLaunchKeys();
  const config = launchConfigPath(minted);
  const releasePort = host.reservePort(port);
  try {
    await writeConfig(launch, port, minted, config);
  } catch (error) {
    releasePort();
    closeLocalAccountProxyLaunchKeys(minted.keys);
    await removeLaunchConfig(config).catch(() => undefined);
    throw error;
  }
  outputTail = '';
  const started = spawn(executable, ['--config', config, '--local-model'], {
    cwd: paths().root,
    env: proxyEnvironment(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const forgetProcess =
    started.pid === undefined ? null : host.registerProcess(started.pid);
  const released = (): void => {
    releasePort();
    forgetProcess?.();
  };
  child = started;
  childConfig = config;
  const exit: { reason: string | null } = { reason: null };
  const keepTail = (chunk: Buffer | string): void => {
    outputTail = `${outputTail}${String(chunk)}`.slice(-OUTPUT_TAIL_CHARS);
  };
  started.stdout?.on('data', keepTail);
  started.stderr?.on('data', keepTail);
  started.once('error', (error) => {
    exit.reason = error.message;
    if (started.pid === undefined) released();
  });
  started.once('exit', (code, signal) => {
    released();
    exit.reason = signal ? `signal ${signal}` : `code ${String(code)}`;
    closeLocalAccountProxyLaunchKeys(minted.keys);
    if (launchKeys === minted.keys) launchKeys = null;
    if (child !== started) return;
    child = null;
    childConfig = null;
    runningPort = null;
    if (phase === 'running') {
      phase = 'error';
      failureMessage = `The account proxy stopped (${exit.reason}).`;
      changed();
      void serialize(() => removeLaunchConfig(config)).catch(() => undefined);
    }
    void rm(paths().record, { force: true }).catch(() => undefined);
  });
  if (started.pid !== undefined) {
    try {
      await writeFile(
        paths().record,
        JSON.stringify({
          owner: host.owner,
          pid: started.pid,
          port,
          config,
        } satisfies ProcessRecord),
        { mode: 0o600 },
      );
    } catch (error) {
      if (child === started) child = null;
      if (childConfig === config) childConfig = null;
      await terminate(started);
      closeLocalAccountProxyLaunchKeys(minted.keys);
      await removeLaunchConfig(config).catch(() => undefined);
      throw error;
    }
  }
  let foreignListener = false;
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (exit.reason !== null || cancelled(signal)) break;
    const healthy = await isHealthy(port);
    if (child !== started || exit.reason !== null || cancelled(signal)) break;
    if (healthy) {
      if (
        started.pid === undefined ||
        !(await host.ownsListener(started.pid, port))
      ) {
        foreignListener = true;
        break;
      }
      if (child !== started || exit.reason !== null || cancelled(signal)) {
        break;
      }
      phase = 'running';
      runningPort = port;
      launchKeys = minted.keys;
      changed();
      return { ok: true };
    }
    await new Promise((resolve) => setTimeout(resolve, HEALTH_POLL_MS));
  }
  if (child === started) {
    child = null;
    await terminate(started);
    await rm(paths().record, { force: true }).catch(() => undefined);
  }
  if (childConfig === config) childConfig = null;
  closeLocalAccountProxyLaunchKeys(minted.keys);
  await removeLaunchConfig(config).catch(() => undefined);
  const output = redactKeys(
    outputTail.trim().split('\n').slice(-1)[0] ?? '',
    minted,
  );
  return {
    ok: false,
    reason: foreignListener
      ? 'another program answered on its port'
      : exit.reason !== null
        ? `it exited (${exit.reason})`
        : 'it did not answer in time',
    output,
    portTaken:
      foreignListener ||
      /address already in use|only one usage of each socket address/i.test(
        outputTail,
      ),
  };
}

export function startLocalAccountProxy(
  launch: LocalAccountProxyLaunch,
): Promise<number> {
  const stopsBefore = stopRequests;
  return serialize(async () => {
    try {
      return await startNow(launch, stopsBefore);
    } catch (error) {
      if (!child) await dropClaim();
      installProgress = null;
      if (error instanceof LocalAccountProxyCancelled) {
        phase = 'stopped';
        failureMessage = null;
        changed();
        throw error;
      }
      phase = 'error';
      failureMessage =
        error instanceof Error ? error.message : 'The account proxy failed.';
      changed();
      throw error instanceof LocalAccountProxyError
        ? error
        : new LocalAccountProxyError('local-failed', failureMessage);
    } finally {
      startAbort = null;
    }
  });
}

export function isLocalAccountProxyStarting(): boolean {
  return startAbort !== null;
}

export function stopLocalAccountProxy(): Promise<void> {
  stopRequests += 1;
  startAbort?.abort();
  return serialize(async () => {
    const target = child;
    const config = childConfig;
    child = null;
    childConfig = null;
    runningPort = null;
    closeLaunchKeys();
    if (target) {
      await terminate(target);
      await rm(paths().record, { force: true }).catch(() => undefined);
    }
    await removeLaunchConfig(config).catch(() => undefined);
    await dropClaim();
    phase = 'stopped';
    failureMessage = null;
    installProgress = null;
    changed();
  });
}

export async function shutdownLocalAccountProxy(): Promise<void> {
  shuttingDown = true;
  const pendingStart = startAbort;
  if (!child && !pendingStart) return dropClaim();
  pendingStart?.abort();
  if (pendingStart) {
    await Promise.race([
      queue,
      new Promise((resolve) => setTimeout(resolve, SHUTDOWN_TIMEOUT_MS)),
    ]);
  }
  const target = child;
  const config = childConfig;
  child = null;
  childConfig = null;
  runningPort = null;
  closeLaunchKeys();
  phase = 'stopped';
  changed();
  if (target) {
    await terminate(target);
    await rm(paths().record, { force: true }).catch(() => undefined);
  }
  await removeLaunchConfig(config).catch(() => undefined);
  await dropClaim();
}
