import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants, readFileSync, type BigIntStats } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  open,
  rm,
  stat,
  writeFile,
  type FileReadResult,
} from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join, resolve, win32 as win32Path } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CoreOpenCodeAccountSnapshotSchema,
  type CoreOpenCodeAccountSnapshot,
  type CoreOpenCodeModelEntry,
} from '@canopy/protocol/canopy-core';
import { isSyntacticallyValidModelId } from '@canopy/protocol/models';
import { openCodeAccountMetadataSchema } from '@canopy/protocol/remote-control/shell';
import { isThinkingLevel } from '@canopy/protocol/thinking';
import {
  applyDaemonGuardedChildEnv,
  createDaemonEgressPolicy,
  type DaemonEgressPolicy,
} from './egress-policy';

/*
 * Daemon-side pinned OpenCode runtime verification and ACP model/account
 * discovery probe (CAN-9909). Self-contained on Node built-ins plus
 * `@canopy/protocol` so `apps/core-daemon` stays free of new
 * `@canopy/desktop-shared` or `@canopy/execution-engine` closure additions.
 */

export interface OpenCodePinnedArtifact {
  readonly version: string;
  readonly url: string;
  readonly integrity: string;
  readonly archiveBytes: number;
  readonly executableSha256: string;
}

interface OpenCodePinnedManifest {
  readonly version?: unknown;
  readonly artifacts?: Readonly<Record<string, unknown>>;
}

declare const __CANOPY_OPENCODE_CLI__: OpenCodePinnedManifest | undefined;

const OPENCODE_RUNTIME_DIR_NAME = 'opencode-runtime';
const MAX_EXECUTABLE_BYTES = 600 * 1024 * 1024;
const READ_CHUNK_BYTES = 1024 * 1024;
const MAX_AUTH_BYTES = 1024 * 1024;
const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_HOOK_REQUEST_BYTES = 64 * 1024;
const MAX_METADATA_BYTES = 64 * 1024 * 1024;
const MAX_ACP_LINE_BYTES = 8 * 1024 * 1024;
const ACP_INITIALIZE_TIMEOUT_MS = 30_000;
const ACP_REQUEST_TIMEOUT_MS = 60_000;
const ACP_DELETE_TIMEOUT_MS = 10_000;
const METADATA_FETCH_TIMEOUT_MS = 15_000;
const MODEL_PREFIX = 'opencode:';

const SUPPORTED_PLATFORMS: ReadonlySet<string> = new Set([
  'darwin',
  'linux',
  'win32',
]);
const SUPPORTED_ARCHS: ReadonlySet<string> = new Set(['arm64', 'x64']);

const REFUSED_ENVIRONMENT_NAMES: ReadonlySet<string> = new Set([
  'NODE_OPTIONS',
  'NODE_PATH',
  'BASH_ENV',
  'ENV',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'BUN_OPTIONS',
  'BUN_CONFIG_PRELOAD',
  'ELECTRON_RUN_AS_NODE',
]);

const SCRATCH_RM_RETRY_CODES: ReadonlySet<string> = new Set([
  'EBUSY',
  'EPERM',
  'ENOTEMPTY',
  'EACCES',
  'EMFILE',
]);

let cachedManifest:
  | {
      version: string;
      artifacts: Readonly<Record<string, OpenCodePinnedArtifact>>;
    }
  | undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === 'string'
    ? error.code
    : undefined;
}

function isSafeRuntimePathSegment(value: string): boolean {
  return (
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value) &&
    !value.endsWith('.') &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)
  );
}

function parseManifest(raw: unknown): {
  version: string;
  artifacts: Readonly<Record<string, OpenCodePinnedArtifact>>;
} {
  if (
    !isRecord(raw) ||
    typeof raw.version !== 'string' ||
    !/^\d+\.\d+\.\d+$/.test(raw.version) ||
    !isRecord(raw.artifacts)
  ) {
    throw new Error('OpenCode runtime metadata is missing.');
  }
  const version = raw.version;
  const artifacts: Record<string, OpenCodePinnedArtifact> = {};
  for (const [key, entry] of Object.entries(raw.artifacts)) {
    if (
      isRecord(entry) &&
      typeof entry.url === 'string' &&
      typeof entry.integrity === 'string' &&
      typeof entry.archiveBytes === 'number' &&
      typeof entry.executableSha256 === 'string'
    ) {
      artifacts[key] = {
        version,
        url: entry.url,
        integrity: entry.integrity,
        archiveBytes: entry.archiveBytes,
        executableSha256: entry.executableSha256,
      };
    }
  }
  return { version, artifacts };
}

function loadOpenCodeManifest(): {
  version: string;
  artifacts: Readonly<Record<string, OpenCodePinnedArtifact>>;
} {
  if (cachedManifest !== undefined) return cachedManifest;
  if (typeof __CANOPY_OPENCODE_CLI__ !== 'undefined') {
    cachedManifest = parseManifest(__CANOPY_OPENCODE_CLI__);
    return cachedManifest;
  }
  const baseDir =
    typeof __dirname === 'string' ? __dirname : import.meta.dirname;
  const manifestPath = resolve(baseDir, '../../..', 'package.json');
  const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const entry = isRecord(parsed) ? parsed['opencode-cli'] : undefined;
  cachedManifest = parseManifest(entry);
  return cachedManifest;
}

export function resolveOpenCodePinnedArtifact(
  os: PlatformOperatingSystem,
  arch: string,
): OpenCodePinnedArtifact | undefined {
  if (!SUPPORTED_PLATFORMS.has(os) || !SUPPORTED_ARCHS.has(arch)) {
    return undefined;
  }
  const manifest = loadOpenCodeManifest();
  return manifest.artifacts[`${os}-${arch}`];
}

function executableNameFor(
  os: PlatformOperatingSystem,
): 'opencode' | 'opencode.exe' {
  return os === 'win32' ? 'opencode.exe' : 'opencode';
}

interface ExecutableIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

function sameFile(a: ExecutableIdentity, b: ExecutableIdentity): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

/**
 * Check the open file and the named executable across the streaming hash.
 * Mirrors `@canopy/desktop-shared/node/managed-runtime/verification`.
 */
export async function verifyPinnedOpenCodeExecutable(
  file: string,
  expectedSha256: string,
  os: PlatformOperatingSystem,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const failed = (): Error =>
    new Error(
      'OpenCode runtime verification failed. Reconnect OpenCode in Settings.',
    );
  const info = await lstat(file, { bigint: true });
  if (
    !info.isFile() ||
    info.size > MAX_EXECUTABLE_BYTES ||
    !/^[a-f0-9]{64}$/.test(expectedSha256)
  ) {
    throw failed();
  }
  if (os !== 'win32') await access(file, constants.X_OK);
  const openFlags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);
  const handle = await open(file, openFlags);
  let reading: Promise<FileReadResult<Buffer>> | undefined;
  try {
    const opened: BigIntStats = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameFile(opened, info)) throw failed();
    const hash = createHash('sha256');
    const buffers = [
      Buffer.allocUnsafe(READ_CHUNK_BYTES),
      Buffer.allocUnsafe(READ_CHUNK_BYTES),
    ];
    let current = 0;
    let bytes = 0;
    reading = handle.read(buffers[current], 0, READ_CHUNK_BYTES, 0);
    for (;;) {
      const { bytesRead } = await reading;
      signal.throwIfAborted();
      if (bytesRead === 0) break;
      bytes += bytesRead;
      if (bytes > MAX_EXECUTABLE_BYTES) {
        throw new Error('OpenCode runtime exceeds its size limit.');
      }
      const chunk = buffers[current].subarray(0, bytesRead);
      current = 1 - current;
      reading = handle.read(buffers[current], 0, READ_CHUNK_BYTES, bytes);
      hash.update(chunk);
    }
    const after = await handle.stat({ bigint: true });
    const named = await lstat(file, { bigint: true });
    if (
      BigInt(bytes) !== opened.size ||
      !sameFile(after, opened) ||
      !named.isFile() ||
      !sameFile(named, opened) ||
      hash.digest('hex') !== expectedSha256
    ) {
      throw failed();
    }
  } finally {
    await reading?.catch(() => undefined);
    await handle.close();
  }
  signal.throwIfAborted();
}

function userHome(
  env: Readonly<Record<string, string | undefined>>,
  os: PlatformOperatingSystem,
): string {
  return (os === 'win32' ? env.USERPROFILE : env.HOME) || homedir();
}

function openCodeNativeDataDir(
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  os: PlatformOperatingSystem,
): string {
  const home = userHome(env, os);
  return resolve(
    cwd,
    env.XDG_DATA_HOME || join(home, '.local', 'share'),
    'opencode',
  );
}

function openCodeNativeDatabase(
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  os: PlatformOperatingSystem,
): string {
  return join(openCodeNativeDataDir(env, cwd, os), 'opencode.db');
}

async function pathExists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    (error: unknown) => {
      if (errorCode(error) === 'ENOENT') return false;
      throw new Error('OpenCode configuration could not be checked.');
    },
  );
}

async function assertSystemConfigSafe(
  env: Readonly<Record<string, string | undefined>>,
  os: PlatformOperatingSystem,
): Promise<void> {
  const paths =
    os === 'darwin'
      ? [
          '/Library/Application Support/opencode',
          '/Library/Managed Preferences/ai.opencode.managed.plist',
          join(
            '/Library/Managed Preferences',
            userInfo().username,
            'ai.opencode.managed.plist',
          ),
        ]
      : [
          os === 'win32'
            ? join(env.ProgramData || 'C:\\ProgramData', 'opencode')
            : '/etc/opencode',
        ];
  for (const file of paths) {
    if (await pathExists(file)) {
      throw new Error(
        'OpenCode system configuration cannot be isolated. Managed system plugins are not supported.',
      );
    }
  }
}

function validateAuthJson(source: string): void {
  if (Buffer.byteLength(source) > MAX_AUTH_BYTES) {
    throw new Error('OpenCode provider credentials are too large.');
  }
  let auth: unknown;
  try {
    auth = JSON.parse(source);
  } catch {
    throw new Error('OpenCode provider credentials contain invalid JSON.');
  }
  if (!isRecord(auth)) {
    throw new Error('OpenCode provider credentials contain invalid JSON.');
  }
  if (
    Object.values(auth).some(
      (value) => isRecord(value) && value.type === 'wellknown',
    )
  ) {
    throw new Error(
      'OpenCode remote configuration is not supported. Use a provider sign-in or API key.',
    );
  }
}

async function assertAuthConfigSafe(
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  os: PlatformOperatingSystem,
): Promise<void> {
  const dbFile = openCodeNativeDatabase(env, cwd, os);
  if (await pathExists(dbFile)) {
    try {
      const db = new DatabaseSync(dbFile, { readOnly: true });
      try {
        if (
          db
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kv'",
            )
            .get()
        ) {
          const row = db
            .prepare(
              "SELECT substr(value, 1, 1048577) AS value FROM kv WHERE key = 'wellknown:sources'",
            )
            .get();
          if (row) {
            if (
              typeof row.value !== 'string' ||
              Buffer.byteLength(row.value) > MAX_AUTH_BYTES
            ) {
              throw new Error('Invalid sources');
            }
            const sources: unknown = JSON.parse(row.value);
            if (!Array.isArray(sources) || sources.length) {
              throw new Error('Remote sources');
            }
          }
        }
      } finally {
        db.close();
      }
    } catch {
      throw new Error(
        'OpenCode remote configuration could not be excluded. Use a provider sign-in or API key without remote configuration.',
      );
    }
  }
  if (env.OPENCODE_AUTH_CONTENT) validateAuthJson(env.OPENCODE_AUTH_CONTENT);
  const authFile = join(openCodeNativeDataDir(env, cwd, os), 'auth.json');
  const handle = await open(
    authFile,
    constants.O_RDONLY | (constants.O_NONBLOCK ?? 0),
  ).catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw new Error('OpenCode provider credentials could not be read.');
  });
  if (!handle) return;
  let source: string;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_AUTH_BYTES) {
      throw new Error('OpenCode provider credentials could not be read.');
    }
    const buffer = Buffer.alloc(MAX_AUTH_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_AUTH_BYTES) {
      throw new Error('OpenCode provider credentials are too large.');
    }
    source = buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
  validateAuthJson(source);
}

/**
 * Strips `//` line comments, `/* ... *\/` block comments, and trailing commas
 * outside JSON strings, then parses with `JSON.parse`.
 */
export function parseJsoncDocument(source: string): unknown {
  let stripped = '';
  let inString = false;
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (inString) {
      stripped += ch;
      if (ch === '\\' && i + 1 < source.length) {
        stripped += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      stripped += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n' && source[i] !== '\r') {
        i += 1;
      }
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      let closed = false;
      while (i + 1 < source.length) {
        if (source[i] === '*' && source[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        throw new Error('OpenCode provider settings contain invalid JSON.');
      }
      continue;
    }
    stripped += ch;
    i += 1;
  }

  // Remove trailing commas before `}` or `]` outside strings.
  let cleaned = '';
  inString = false;
  i = 0;
  while (i < stripped.length) {
    const ch = stripped[i];
    if (inString) {
      cleaned += ch;
      if (ch === '\\' && i + 1 < stripped.length) {
        cleaned += stripped[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      i += 1;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (
        j < stripped.length &&
        (stripped[j] === ' ' ||
          stripped[j] === '\t' ||
          stripped[j] === '\n' ||
          stripped[j] === '\r')
      ) {
        j += 1;
      }
      if (stripped[j] === '}' || stripped[j] === ']') {
        i += 1;
        continue;
      }
    }
    cleaned += ch;
    i += 1;
  }
  return JSON.parse(cleaned);
}

function normalizeConfigReferences(
  value: unknown,
  directory: string,
  home: string,
  depth = 0,
): unknown {
  if (depth > 64) {
    throw new Error('OpenCode provider settings are too deeply nested.');
  }
  if (typeof value === 'string') {
    return value.replace(
      /\{file:([^}]+)\}/g,
      (_match: string, file: string) =>
        `{file:${file.startsWith('~/') ? join(home, file.slice(2)) : resolve(directory, file)}}`,
    );
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      normalizeConfigReferences(item, directory, home, depth + 1),
    );
  }
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      normalizeConfigReferences(item, directory, home, depth + 1),
    ]),
  );
}

function mergeProviderSettings(previous: unknown, next: unknown): unknown {
  if (!isRecord(previous) || !isRecord(next)) return next;
  return Object.fromEntries(
    Array.from(new Set([...Object.keys(previous), ...Object.keys(next)])).map(
      (key) => [
        key,
        Object.prototype.hasOwnProperty.call(next, key)
          ? mergeProviderSettings(previous[key], next[key])
          : previous[key],
      ],
    ),
  );
}

async function readProviderConfig(
  env: Readonly<Record<string, string | undefined>>,
  os: PlatformOperatingSystem,
): Promise<Record<string, unknown>> {
  const home = userHome(env, os);
  const directory = join(
    env.XDG_CONFIG_HOME || join(home, '.config'),
    'opencode',
  );
  const result: Record<string, unknown> = {};
  for (const file of [
    join(directory, 'config.json'),
    join(directory, 'opencode.json'),
    join(directory, 'opencode.jsonc'),
  ]) {
    let source: string;
    try {
      const handle = await open(
        file,
        constants.O_RDONLY | (constants.O_NONBLOCK ?? 0),
      );
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > MAX_CONFIG_BYTES)
          throw new Error('Invalid settings file.');
        source = await handle.readFile('utf8');
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (errorCode(error) === 'ENOENT') continue;
      throw new Error('OpenCode provider settings could not be read.');
    }
    if (Buffer.byteLength(source) > MAX_CONFIG_BYTES) {
      throw new Error('OpenCode provider settings are too large.');
    }
    let parsed: unknown;
    try {
      parsed = parseJsoncDocument(source);
    } catch {
      throw new Error('OpenCode provider settings contain invalid JSON.');
    }
    if (!isRecord(parsed)) {
      throw new Error('OpenCode provider settings contain invalid JSON.');
    }
    for (const key of [
      'provider',
      'providers',
      'enabled_providers',
      'disabled_providers',
      'model',
      'small_model',
    ]) {
      if (!Object.prototype.hasOwnProperty.call(parsed, key)) continue;
      const normalized = normalizeConfigReferences(
        parsed[key],
        directory,
        home,
      );
      result[key] =
        key === 'provider' || key === 'providers'
          ? mergeProviderSettings(result[key], normalized)
          : normalized;
    }
    if (Array.isArray(parsed.policies)) {
      const entries: unknown[] = parsed.policies;
      const policies = entries.filter(
        (entry): entry is Record<string, unknown> =>
          isRecord(entry) && entry.action === 'provider.use',
      );
      const previous: unknown[] = Array.isArray(result.policies)
        ? result.policies
        : [];
      if (policies.length) result.policies = [...previous, ...policies];
    }
  }
  return result;
}

async function resolveProviderConfig(
  config: Record<string, unknown>,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  os: PlatformOperatingSystem,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const home = userHome(env, os);
  const files = new Map<string, string>();
  let bytes = 0;
  let fileBytes = 0;
  let nodes = 0;
  const bound = (value: string): string => {
    bytes += Buffer.byteLength(value);
    if (bytes > MAX_CONFIG_BYTES) {
      throw new Error('OpenCode provider settings are too large.');
    }
    return value;
  };
  const load = async (file: string): Promise<string> => {
    const target = file.startsWith('~/')
      ? join(home, file.slice(2))
      : resolve(cwd, file);
    const cached = files.get(target);
    if (cached !== undefined) return cached;
    try {
      const handle = await open(
        target,
        constants.O_RDONLY | (constants.O_NONBLOCK ?? 0),
      );
      try {
        if (!(await handle.stat()).isFile()) {
          throw new Error('Expected a file.');
        }
        const chunks: Buffer[] = [];
        for await (const chunk of handle.createReadStream({
          signal,
          highWaterMark: 64 * 1024,
          autoClose: false,
        })) {
          if (!Buffer.isBuffer(chunk)) throw new Error('Expected file bytes.');
          fileBytes += chunk.byteLength;
          if (fileBytes > MAX_CONFIG_BYTES) {
            throw new Error('Files are too large.');
          }
          chunks.push(chunk);
        }
        const value = Buffer.concat(chunks).toString('utf8').trim();
        files.set(target, value);
        return value;
      } finally {
        await handle.close();
      }
    } catch {
      signal.throwIfAborted();
      throw new Error(
        'OpenCode provider settings contain an unreadable file reference.',
      );
    }
  };
  const expandText = async (value: string): Promise<string> => {
    const expanded = value.replace(
      /\{env:([^}]+)\}/g,
      (_match: string, key: string) =>
        Object.prototype.hasOwnProperty.call(env, key) ? (env[key] ?? '') : '',
    );
    const parts: string[] = [];
    let cursor = 0;
    for (const match of Array.from(expanded.matchAll(/\{file:([^}]+)\}/g))) {
      signal.throwIfAborted();
      const target = match[1];
      if (target === undefined) continue;
      parts.push(
        bound(expanded.slice(cursor, match.index)),
        bound(await load(target)),
      );
      cursor = match.index + match[0].length;
    }
    parts.push(bound(expanded.slice(cursor)));
    return parts.join('');
  };
  const visit = async (value: unknown, depth: number): Promise<unknown> => {
    signal.throwIfAborted();
    if (depth > 64 || ++nodes > 10_000) {
      throw new Error('OpenCode provider settings are too deeply nested.');
    }
    if (typeof value === 'string') return expandText(value);
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (const item of value) out.push(await visit(item, depth + 1));
      return out;
    }
    if (!isRecord(value)) return value;
    const entries: [string, unknown][] = [];
    for (const [key, item] of Object.entries(value)) {
      entries.push([await expandText(key), await visit(item, depth + 1)]);
    }
    return Object.fromEntries(entries);
  };
  const resolved = await visit(config, 0);
  if (!isRecord(resolved)) {
    throw new Error('OpenCode provider settings are invalid.');
  }
  if (Buffer.byteLength(JSON.stringify(resolved)) > MAX_CONFIG_BYTES) {
    throw new Error('OpenCode provider settings are too large.');
  }
  return resolved;
}

function serializeRuntimeConfig(config: Record<string, unknown>): string {
  return JSON.stringify(config).replace(/\{(?=(?:env|file):)/g, '\\u007b');
}

function toOpenCodeModelId(raw: string): string {
  if (!isSyntacticallyValidModelId(raw) || !/^[^/]+\/.+$/.test(raw)) {
    throw new Error('Invalid OpenCode model.');
  }
  const id = `${MODEL_PREFIX}${encodeURIComponent(raw)}`;
  if (!isSyntacticallyValidModelId(id)) {
    throw new Error('Invalid OpenCode model.');
  }
  return id;
}

export function parseOpenCodeModelsFromConfig(
  value: unknown,
): CoreOpenCodeModelEntry[] {
  if (!Array.isArray(value)) {
    throw new Error('OpenCode models are unavailable.');
  }
  const options: unknown[] = value;
  const model: unknown = options.find(
    (item) => isRecord(item) && item.id === 'model',
  );
  if (
    !isRecord(model) ||
    model.type !== 'select' ||
    !Array.isArray(model.options)
  ) {
    throw new Error('OpenCode did not advertise a model selector.');
  }
  const choices: unknown[] = model.options.flatMap((entry): unknown[] =>
    isRecord(entry) && Array.isArray(entry.options) ? entry.options : [entry],
  );
  if (choices.length > 5_000) {
    throw new Error('OpenCode model catalog is too large.');
  }
  const seen = new Set<string>();
  return choices.map((choice): CoreOpenCodeModelEntry => {
    if (
      !isRecord(choice) ||
      typeof choice.value !== 'string' ||
      typeof choice.name !== 'string'
    ) {
      throw new Error('Invalid OpenCode model metadata.');
    }
    const id = toOpenCodeModelId(choice.value);
    const label = choice.name.trim();
    if (
      !label ||
      label.length > 256 ||
      Array.from(label).some(
        (character) =>
          character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
      ) ||
      seen.has(id)
    ) {
      throw new Error('Invalid OpenCode model metadata.');
    }
    seen.add(id);
    return {
      id,
      rawModelId: choice.value,
      label,
      supportsVision: false,
      supportedThinkingLevels: [],
    };
  });
}

export function enrichOpenCodeModelEntries(
  entries: readonly CoreOpenCodeModelEntry[],
  value: unknown,
): CoreOpenCodeModelEntry[] {
  const models = new Map<string, Record<string, unknown>>();
  if (Array.isArray(value)) {
    for (const model of value) {
      if (
        isRecord(model) &&
        typeof model.providerID === 'string' &&
        typeof model.id === 'string'
      ) {
        models.set(`${model.providerID}/${model.id}`, model);
      }
    }
  }
  for (const provider of isRecord(value) && Array.isArray(value.all)
    ? value.all
    : []) {
    if (
      !isRecord(provider) ||
      typeof provider.id !== 'string' ||
      !isRecord(provider.models)
    ) {
      continue;
    }
    for (const [id, model] of Object.entries(provider.models)) {
      if (isRecord(model)) models.set(`${provider.id}/${id}`, model);
    }
  }
  return entries.map((entry) => {
    const model = models.get(entry.rawModelId);
    if (!model) return entry;
    const context = isRecord(model.limit) ? model.limit.context : undefined;
    const input = isRecord(model.capabilities)
      ? model.capabilities.input
      : undefined;
    const variants = Array.isArray(model.variants)
      ? model.variants.flatMap((variant) =>
          isRecord(variant) && isThinkingLevel(variant.id) ? [variant.id] : [],
        )
      : isRecord(model.variants)
        ? Object.keys(model.variants).filter(isThinkingLevel)
        : [];
    return {
      ...entry,
      ...(typeof context === 'number' &&
      Number.isSafeInteger(context) &&
      context > 0
        ? { contextWindow: context }
        : {}),
      supportsVision: Array.isArray(input)
        ? input.includes('image')
        : isRecord(input) && input.image === true,
      supportedThinkingLevels: variants,
    };
  });
}

function unavailableAccounts(): CoreOpenCodeAccountSnapshot {
  return {
    status: 'unavailable',
    updatedAt: new Date().toISOString(),
    providers: [],
  };
}

function buildDiscoveryPluginSource(
  url: string,
  token: string,
  shellEnvironment: Readonly<Record<string, string | undefined>>,
  allowExternalUsageFetch: boolean,
): string {
  const shellRoots = [
    'XDG_CONFIG_HOME',
    'XDG_STATE_HOME',
    'XDG_CACHE_HOME',
  ].map((key) => [key, shellEnvironment[key] ?? null]);
  return `
import { createServer } from 'node:http';
const endpoint = ${JSON.stringify(url)};
const authorization = ${JSON.stringify(`Bearer ${token}`)};
const shellRoots = ${JSON.stringify(shellRoots)};
const allowExternalUsageFetch = ${JSON.stringify(allowExternalUsageFetch)};
async function decide(payload) {
  const response = await fetch(endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error('The host approval service is unavailable.');
  const result = await response.json();
  if (result.permission !== 'allow') throw new Error(result.agent_message || 'The host denied this tool.');
  return result;
}
const nativeList = value => Array.isArray(value) ? value : value.data;
const sameConnection = (left, right) => left == null && right == null || !!left && !!right &&
  left.type === right.type && (left.type === 'env' ? left.name === right.name : left.id === right.id && left.method === right.method);
function supportsGoUsage(provider, integrationId) {
  return provider.id === 'opencode-go' && integrationId === 'opencode-go' &&
    typeof provider.settings?.baseURL === 'string' &&
    provider.settings.baseURL.replace(/\\/$/, '') === 'https://opencode.ai/zen/go/v1';
}
async function accountUsage(ctx, provider, integrationId, connection) {
  if (!allowExternalUsageFetch) return { status: 'unavailable' };
  if (!supportsGoUsage(provider, integrationId)) return { status: 'unsupported' };
  if (!connection) return { status: 'not-selected' };
  if (connection.status?.status === 'needs_auth') return { status: 'sign-in-required' };
  if (connection.type !== 'env' && connection.method !== 'key') return { status: 'unsupported' };
  const stillSelected = async () => {
    const current = nativeList(await ctx.provider.list()).find(value => value.id === provider.id);
    return current && supportsGoUsage(current, current.integrationID ?? current.id) &&
      sameConnection(connection, await ctx.integration.connection.active(integrationId));
  };
  try {
    const credential = await ctx.integration.connection.resolve(connection);
    if (credential?.type !== 'key' || typeof credential.key !== 'string' || !credential.key)
      return { status: 'unavailable' };
    if (!await stillSelected()) return { status: 'unavailable' };
    const response = await fetch('https://opencode.ai/zen/go/v1/usage', {
      headers: { authorization: 'Bearer ' + credential.key },
      redirect: 'error', signal: AbortSignal.timeout(3000),
    });
    if (!await stillSelected()) { await response.body?.cancel(); return { status: 'unavailable' }; }
    if (response.status === 401) { await response.body?.cancel(); return { status: 'sign-in-required' }; }
    if (!response.ok) { await response.body?.cancel(); return { status: 'unavailable' }; }
    if (!response.body) return { status: 'unavailable' };
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > 16 * 1024) throw new Error('Usage response too large.');
      chunks.push(Buffer.from(chunk));
    }
    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const windows = ['rolling', 'weekly', 'monthly'].map(id => {
      const window = result?.usage?.[id];
      if (!window || !['ok', 'rate-limited'].includes(window.status) ||
          typeof window.percent !== 'number' || !Number.isFinite(window.percent) || window.percent < 0 ||
          typeof window.resetsAt !== 'string' || !Number.isFinite(Date.parse(window.resetsAt)))
        throw new Error('Invalid usage response.');
      const percent = window.status === 'rate-limited' ? 100 : Math.min(window.percent, 100);
      return { id, percent, resetsAt: new Date(window.resetsAt).toISOString() };
    });
    if (!await stillSelected()) return { status: 'unavailable' };
    return { status: 'ready', plan: 'OpenCode Go', checkedAt: new Date().toISOString(), windows };
  } catch { return { status: 'unavailable' }; }
}
async function accountMetadata(ctx) {
  const list = nativeList;
  const label = (value) => typeof value === 'string' ? value.slice(0, 320) : '';
  const [providerResult, integrationResult] = await Promise.all([
    ctx.provider.list(), ctx.integration.list(),
  ]);
  const integrations = new Map(list(integrationResult).map(value => [value.id, value]));
  const providers = list(providerResult);
  if (providers.length > 50) throw new Error('Too many providers.');
  const integrationId = provider => provider.integrationID ?? provider.id;
  const accountCount = providers.reduce((total, provider) => total + (integrations.get(integrationId(provider))?.connections.length ?? 0), 0);
  if (accountCount > 200) throw new Error('Too many accounts.');
  const integrationIds = [...new Set(providers.map(integrationId))].filter(id => integrations.has(id));
  const selected = new Map(await Promise.all(integrationIds.map(async id =>
    [id, await ctx.integration.connection.active(id)]
  )));
  const usage = new Map(await Promise.all(providers.map(async provider => [provider.id,
    await accountUsage(ctx, provider, integrationId(provider), selected.get(integrationId(provider))),
  ])));
  for (const id of integrationIds) {
    if (!sameConnection(selected.get(id), await ctx.integration.connection.active(id)))
      throw new Error('OpenCode account changed during refresh.');
  }
  return { providers: providers.map(provider => {
    const active = selected.get(integrationId(provider));
    const connections = integrations.get(integrationId(provider))?.connections ?? [];
    if (connections.length > 50) throw new Error('Too many accounts.');
    return {
      id: label(provider.id), name: label(provider.name),
      accounts: connections.map(connection => ({
        label: label(connection.type === 'env' ? connection.name : connection.label),
        method: connection.type === 'env' ? 'env' : connection.method,
        selected: !!active && active.type === connection.type &&
          (connection.type === 'env' ? active.name === connection.name : active.id === connection.id),
        needsSignIn: connection.status?.status === 'needs_auth',
        usage: active && active.type === connection.type &&
          (connection.type === 'env' ? active.name === connection.name : active.id === connection.id)
          ? usage.get(provider.id) : { status: supportsGoUsage(provider, integrationId(provider)) &&
            (connection.type === 'env' || connection.method === 'key') ? 'not-selected' : 'unsupported' },
      })),
    };
  }) };
}
export default {
  id: 'canopy.host-approval',
  async setup(ctx) {
    await ctx.shell.hook('create.before', (event) => {
      for (const [key, value] of shellRoots) event.env[key] = value === null ? undefined : value;
    });
    await ctx.agent.transform((editor) => {
      for (const agent of editor.list()) editor.update(agent.id, (draft) => {
        draft.permissions = [
          { action: '*', resource: '*', effect: 'ask' },
          ...['execute', 'subagent', 'question', 'plan_enter', 'plan_exit'].map(action => ({ action, resource: '*', effect: 'deny' })),
        ];
      });
    });
    await ctx.tool.hook('execute.before', async () => {
      await decide({ kind: 'tool' });
      throw new Error('Discovery does not run tools.');
    });
    const server = createServer(async (request, response) => {
      if (request.headers.authorization !== authorization) {
        response.writeHead(401).end();
        return;
      }
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (request.method !== 'GET') { response.writeHead(405).end(); return; }
        let result;
        if (url.pathname === '/models') result = await ctx.model.list();
        else if (url.pathname === '/accounts') result = await accountMetadata(ctx);
        else { response.writeHead(404).end(); return; }
        const body = JSON.stringify(result);
        if (Buffer.byteLength(body) > 64 * 1024 * 1024) throw new Error('Metadata exceeds the size limit.');
        response.writeHead(200, { 'content-type': 'application/json' }).end(body);
      } catch { response.writeHead(503).end(); }
    });
    const close = async () => {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    };
    try {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      await decide({ kind: 'ready', serverUrl: 'http://127.0.0.1:' + server.address().port });
      return close;
    } catch (error) { await close(); throw error; }
  },
};
`;
}

interface DiscoveryHookTransport {
  readonly url: string;
  readonly token: string;
  readonly isReady: () => boolean;
  readonly serverUrl: () => string | undefined;
  readonly close: () => Promise<void>;
}

async function createDiscoveryHookTransport(): Promise<DiscoveryHookTransport> {
  const token = randomBytes(32).toString('hex');
  const expectedAuth = Buffer.from(`Bearer ${token}`);
  let ready = false;
  let serverUrl: string | undefined;

  const respond = (
    res: ServerResponse,
    status: number,
    permission: 'allow' | 'deny',
  ): void => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    });
    res.end(
      JSON.stringify(
        permission === 'allow'
          ? { permission: 'allow' }
          : {
              permission: 'deny',
              agent_message:
                'The host rejected this operation. Do not retry it through another tool.',
            },
      ),
    );
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const auth = Buffer.from(req.headers.authorization ?? '');
    if (
      req.method !== 'POST' ||
      req.url !== '/hook' ||
      req.headers.origin !== undefined ||
      auth.length !== expectedAuth.length ||
      !timingSafeEqual(auth, expectedAuth)
    ) {
      respond(res, 403, 'deny');
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let rejected = false;
    req.on('data', (chunk: Buffer) => {
      if (rejected) return;
      bytes += chunk.length;
      if (bytes > MAX_HOOK_REQUEST_BYTES) {
        rejected = true;
        respond(res, 413, 'deny');
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (rejected) return;
      try {
        const payload: unknown = JSON.parse(
          Buffer.concat(chunks).toString('utf8'),
        );
        if (
          !ready &&
          isRecord(payload) &&
          payload.kind === 'ready' &&
          typeof payload.serverUrl === 'string' &&
          /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(payload.serverUrl)
        ) {
          serverUrl = payload.serverUrl;
          ready = true;
          respond(res, 200, 'allow');
          return;
        }
      } catch {
        // Deny malformed payloads.
      }
      respond(res, 200, 'deny');
    });
    req.on('error', () => {
      if (!rejected) respond(res, 400, 'deny');
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Could not bind OpenCode approval hook server.');
  }
  const url = `http://127.0.0.1:${address.port}/hook`;
  return {
    url,
    token,
    isReady: () => ready,
    serverUrl: () => serverUrl,
    close: async (): Promise<void> => {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections();
      });
    },
  };
}

async function readMetadataJson(
  base: string,
  pathname: string,
  token: string,
  signal: AbortSignal,
): Promise<unknown> {
  const url = new URL(base);
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    !url.port ||
    url.username ||
    url.password ||
    url.pathname !== '/'
  ) {
    throw new Error('OpenCode returned an invalid local endpoint.');
  }
  const response = await fetch(new URL(pathname, url), {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.any([
      signal,
      AbortSignal.timeout(METADATA_FETCH_TIMEOUT_MS),
    ]),
    redirect: 'error',
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('OpenCode local metadata is unavailable.');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_METADATA_BYTES) {
        throw new Error('OpenCode local metadata exceeds the size limit.');
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    await reader.cancel();
  }
}

function resolveWindowsTaskkillPath(
  environment: Readonly<Record<string, string | undefined>>,
): string {
  const systemRoot =
    environment.SystemRoot ?? environment.SYSTEMROOT ?? 'C:\\Windows';
  return win32Path.join(systemRoot, 'System32', 'taskkill.exe');
}

function terminateChildTree(
  pid: number | undefined,
  os: PlatformOperatingSystem,
  signal: NodeJS.Signals,
  environment: Readonly<Record<string, string | undefined>>,
): void {
  if (!pid || pid <= 0) return;
  if (os === 'win32') {
    try {
      const killer = spawn(
        resolveWindowsTaskkillPath(environment),
        ['/pid', String(pid), '/T', '/F'],
        { windowsHide: true, stdio: 'ignore' },
      );
      killer.once('error', () => {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already exited.
        }
      });
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already exited.
    }
  }
}

async function stopChildProcess(
  child: ChildProcess,
  os: PlatformOperatingSystem,
  environment: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  const killGroup = (): void => {
    if (os === 'win32') {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
      return;
    }
    // A descendant can outlive a closed stdio pipe or the group leader.
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* Group already gone. */
    }
  };
  if (child.exitCode !== null || child.signalCode !== null) {
    killGroup();
    return;
  }
  const closed = new Promise<void>((resolveClose) => {
    child.once('exit', () => resolveClose());
  });
  terminateChildTree(child.pid, os, 'SIGTERM', environment);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      closed,
      new Promise<void>((done) => {
        timer = setTimeout(done, 1_500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    killGroup();
  }
  await closed;
}

async function cleanupScratchDirectory(dir: string): Promise<void> {
  const delays = [25, 50, 100, 200, 400];
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = errorCode(error);
      const waitMs = delays[attempt];
      if (waitMs === undefined || !code || !SCRATCH_RM_RETRY_CODES.has(code)) {
        throw new Error('OpenCode discovery profile cleanup failed.');
      }
      await new Promise<void>((resolveWait) => {
        setTimeout(resolveWait, waitMs);
      });
    }
  }
}

function buildBaseChildEnv(
  environment: Readonly<Record<string, string | undefined>>,
  egressPolicy: DaemonEgressPolicy,
): NodeJS.ProcessEnv {
  const filtered: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) continue;
    const name = key.toUpperCase();
    if (
      REFUSED_ENVIRONMENT_NAMES.has(name) ||
      /^(CANOPY_|DYLD_|ELECTRON_|NODE_|BUN_|npm_config_)/i.test(name) ||
      (name.startsWith('OPENCODE_') &&
        ![
          'OPENCODE_AUTH_CONTENT',
          'OPENCODE_API_KEY',
          'OPENCODE_GO_API_KEY',
        ].includes(name))
    )
      continue;
    filtered[key] = value;
  }
  return applyDaemonGuardedChildEnv(filtered, egressPolicy);
}

interface AcpSessionClient {
  request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown>;
  close(): void;
}

function createAcpSessionClient(child: ChildProcess): AcpSessionClient {
  const { stdin, stdout } = child;
  if (!stdin || !stdout) {
    throw new Error('The OpenCode ACP child has no stdio pipes.');
  }
  let nextId = 1;
  let closed = false;
  let failure: Error | undefined;
  const pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  const failAll = (error: Error): void => {
    if (closed) return;
    closed = true;
    failure = error;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };

  const writeLine = (payload: Record<string, unknown>): void => {
    if (closed || stdin.destroyed || !stdin.writable) return;
    stdin.write(`${JSON.stringify(payload)}\n`);
  };

  const rl = createInterface({ input: stdout, crlfDelay: Infinity });
  stdin.on('error', () => failAll(new Error('OpenCode ACP input closed.')));
  rl.on('error', () => failAll(new Error('OpenCode ACP output closed.')));
  rl.on('line', (line: string) => {
    if (closed) return;
    if (Buffer.byteLength(line) > MAX_ACP_LINE_BYTES) {
      failAll(new Error('OpenCode ACP message exceeded size limit.'));
      return;
    }
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: unknown;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!isRecord(message)) return;
    // Respond to agent-initiated permission requests with cancelled (deny-all).
    if (
      typeof message.method === 'string' &&
      (typeof message.id === 'number' || typeof message.id === 'string')
    ) {
      if (message.method === 'session/request_permission') {
        writeLine({
          jsonrpc: '2.0',
          id: message.id,
          result: { outcome: { outcome: 'cancelled' } },
        });
      } else {
        writeLine({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: 'Method not supported' },
        });
      }
      return;
    }
    if (typeof message.id === 'number') {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (isRecord(message.error)) {
        entry.reject(new Error('OpenCode ACP request failed.'));
      } else {
        entry.resolve(message.result);
      }
    }
  });

  child.once('error', (error) => failAll(error));
  child.once('exit', () =>
    failAll(new Error('OpenCode ACP connection closed.')),
  );

  return {
    request(
      method: string,
      params: Record<string, unknown>,
      timeoutMs: number,
    ): Promise<unknown> {
      if (closed) {
        return Promise.reject(
          failure ?? new Error('OpenCode ACP connection closed.'),
        );
      }
      const id = nextId++;
      return new Promise<unknown>((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectPromise(new Error(`OpenCode ACP ${method} timed out.`));
        }, timeoutMs);
        timer.unref?.();
        pending.set(id, {
          resolve: resolvePromise,
          reject: rejectPromise,
          timer,
        });
        writeLine({ jsonrpc: '2.0', id, method, params });
      });
    },
    close(): void {
      rl.close();
      failAll(new Error('OpenCode ACP connection closed.'));
      if (!stdin.destroyed) stdin.end();
    },
  };
}

export interface OpenCodeModelsProbeResult {
  readonly models: CoreOpenCodeModelEntry[];
  readonly accounts: CoreOpenCodeAccountSnapshot;
}

/**
 * Verifies the installed pinned OpenCode runtime under `<dataRoot>/opencode-runtime/<version>`,
 * checks system and auth config safety, launches an isolated ACP process with
 * a deny-all approval hook, discovers models and account metadata, deletes the
 * temporary ACP session, and cleans up all child processes and scratch files.
 */
interface OpenCodeProbeOptions {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly arch: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly egressPolicy?: DaemonEgressPolicy;
  readonly signal: AbortSignal;
}

export async function probeOpenCodeModels(
  options: OpenCodeProbeOptions,
): Promise<OpenCodeModelsProbeResult> {
  options.signal.throwIfAborted();
  const artifact = resolveOpenCodePinnedArtifact(options.os, options.arch);
  if (!artifact) {
    throw new Error('OpenCode is not available on this device.');
  }
  return probeInstalledOpenCodeModels(options, artifact);
}

// Only the compiled manifest supplies this pin in production. No caller-supplied
// command, path or digest is part of the wire operation.
export async function probeInstalledOpenCodeModels(
  options: OpenCodeProbeOptions,
  artifact: Pick<OpenCodePinnedArtifact, 'version' | 'executableSha256'>,
): Promise<OpenCodeModelsProbeResult> {
  const executableName = executableNameFor(options.os);
  if (
    !isSafeRuntimePathSegment(artifact.version) ||
    !isSafeRuntimePathSegment(executableName)
  ) {
    throw new Error('Invalid OpenCode runtime metadata.');
  }
  const versionDir = join(
    options.dataRoot,
    OPENCODE_RUNTIME_DIR_NAME,
    artifact.version,
  );
  const executable = join(versionDir, executableName);
  let installed = false;
  try {
    installed =
      (await lstat(versionDir)).isDirectory() &&
      (await lstat(executable)).isFile();
  } catch {
    installed = false;
  }
  if (!installed) {
    throw new Error('Connect OpenCode in Settings to install its runtime.');
  }
  const egressPolicy = options.egressPolicy ?? createDaemonEgressPolicy();
  const baseEnv = buildBaseChildEnv(options.environment, egressPolicy);
  const scratchDir = await mkdtemp(
    join(tmpdir(), 'canopy-opencode-discovery-'),
  );
  const cwd = join(scratchDir, 'cwd');
  const privateDir = join(scratchDir, 'private');
  const pluginDir = join(privateDir, 'host-approval');
  let hook: DiscoveryHookTransport | undefined;
  let child: ChildProcess | undefined;
  let acp: AcpSessionClient | undefined;
  try {
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    await mkdir(pluginDir, { recursive: true, mode: 0o700 });
    await assertAuthConfigSafe(baseEnv, cwd, options.os);
    await assertSystemConfigSafe(baseEnv, options.os);
    options.signal.throwIfAborted();

    const rawProviderConfig = await readProviderConfig(baseEnv, options.os);
    const providerConfig = await resolveProviderConfig(
      rawProviderConfig,
      baseEnv,
      cwd,
      options.os,
      options.signal,
    );
    options.signal.throwIfAborted();

    hook = await createDiscoveryHookTransport();
    await writeFile(join(pluginDir, 'package.json'), '{"type":"module"}', {
      mode: 0o600,
    });
    await writeFile(
      join(pluginDir, 'index.js'),
      buildDiscoveryPluginSource(
        hook.url,
        hook.token,
        baseEnv,
        egressPolicy.profile === 'default',
      ),
      { mode: 0o600 },
    );
    options.signal.throwIfAborted();

    const childEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      OPENCODE_CONFIG: '',
      OPENCODE_CONFIG_DIR: privateDir,
      OPENCODE_TEST_MANAGED_CONFIG_DIR: privateDir,
      OPENCODE_DB: openCodeNativeDatabase(baseEnv, cwd, options.os),
      OPENCODE_TEST_HOME: privateDir,
      XDG_CONFIG_HOME: privateDir,
      XDG_STATE_HOME: join(scratchDir, 'state'),
      XDG_CACHE_HOME: join(scratchDir, 'cache'),
      OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
      OPENCODE_CONFIG_PROJECT_DISABLE: 'true',
      OPENCODE_DISABLE_AUTOUPDATE: 'true',
      OPENCODE_DISABLE_EXTERNAL_SKILLS: 'true',
      OPENCODE_DISABLE_CLAUDE_CODE: 'true',
      OPENCODE_DISABLE_LSP_DOWNLOAD: 'true',
      OPENCODE_FILEWATCHER_DISABLE: 'true',
      OPENCODE_CONFIG_CONTENT: serializeRuntimeConfig({
        ...providerConfig,
        $schema: 'https://opencode.ai/config.json',
        update: 'disable',
        share: 'disabled',
        lsp: false,
        formatter: false,
        skills: { paths: [] },
        plugins: [pathToFileURL(pluginDir).href],
        permissions: [
          { action: '*', resource: '*', effect: 'ask' },
          ...['execute', 'subagent', 'question', 'plan_enter', 'plan_exit'].map(
            (action) => ({
              action,
              resource: '*',
              effect: 'deny',
            }),
          ),
        ],
      }),
    };

    await verifyPinnedOpenCodeExecutable(
      executable,
      artifact.executableSha256,
      options.os,
      options.signal,
    );
    child = spawn(executable, ['acp'], {
      cwd,
      env: childEnv,
      detached: options.os !== 'win32',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stderr?.resume();
    acp = createAcpSessionClient(child);

    // Before session/new starts, caller abort tears down startup immediately.
    // Once session/new starts, allow bounded session/delete so a temporary
    // session is never stranded in opencode.db.
    const abortStartup = (): void => {
      acp?.close();
    };
    options.signal.addEventListener('abort', abortStartup, { once: true });
    if (options.signal.aborted) abortStartup();

    let initResult: unknown;
    try {
      initResult = await acp.request(
        'initialize',
        {
          protocolVersion: 1,
          clientInfo: { name: 'canopy', version: '1' },
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        },
        ACP_INITIALIZE_TIMEOUT_MS,
      );
    } finally {
      options.signal.removeEventListener('abort', abortStartup);
    }
    if (!isRecord(initResult) || initResult.protocolVersion !== 1) {
      throw new Error('OpenCode ACP initialization failed.');
    }
    const supportsDelete =
      isRecord(initResult.agentCapabilities) &&
      isRecord(initResult.agentCapabilities.sessionCapabilities) &&
      isRecord(initResult.agentCapabilities.sessionCapabilities.delete);

    if (!supportsDelete) {
      throw new Error('OpenCode cannot delete discovery sessions.');
    }
    let sessionId: string | undefined;
    let models: CoreOpenCodeModelEntry[];
    let accounts: CoreOpenCodeAccountSnapshot = unavailableAccounts();
    let discoveryFailed = false;
    try {
      options.signal.throwIfAborted();
      const sessionResult = await acp.request(
        'session/new',
        { cwd, mcpServers: [] },
        ACP_REQUEST_TIMEOUT_MS,
      );
      if (
        !isRecord(sessionResult) ||
        typeof sessionResult.sessionId !== 'string' ||
        !sessionResult.sessionId
      ) {
        throw new Error('OpenCode did not return a discovery session.');
      }
      sessionId = sessionResult.sessionId;
      options.signal.throwIfAborted();
      const metadataBase = hook.serverUrl();
      if (!hook.isReady() || !metadataBase) {
        throw new Error(
          'OpenCode did not load the host approval policy. Reconnect in Settings.',
        );
      }
      const modelsMetadata = await readMetadataJson(
        metadataBase,
        '/models',
        hook.token,
        options.signal,
      );
      models = enrichOpenCodeModelEntries(
        parseOpenCodeModelsFromConfig(sessionResult.configOptions ?? []),
        modelsMetadata,
      );
      const accountsMetadata = await readMetadataJson(
        metadataBase,
        '/accounts',
        hook.token,
        options.signal,
      ).catch(() => undefined);
      const parsedAccounts =
        openCodeAccountMetadataSchema.safeParse(accountsMetadata);
      if (parsedAccounts.success) {
        accounts = CoreOpenCodeAccountSnapshotSchema.parse({
          status: 'ready',
          updatedAt: new Date().toISOString(),
          providers: parsedAccounts.data.providers,
        });
      }
    } catch (error) {
      discoveryFailed = true;
      throw error;
    } finally {
      if (sessionId) {
        if (discoveryFailed) {
          await acp
            .request('session/delete', { sessionId }, ACP_DELETE_TIMEOUT_MS)
            .catch(() => undefined);
        } else {
          await acp.request(
            'session/delete',
            { sessionId },
            ACP_DELETE_TIMEOUT_MS,
          );
        }
      }
    }
    options.signal.throwIfAborted();
    return { models, accounts };
  } finally {
    try {
      acp?.close();
      if (child) await stopChildProcess(child, options.os, baseEnv);
    } finally {
      try {
        await hook?.close();
      } finally {
        await cleanupScratchDirectory(scratchDir);
      }
    }
  }
}
