import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { claudeChildHome } from '@canopy/core-platform/claude-place';
import {
  untilCallAborted,
  type PlatformOperatingSystem,
  type PlatformSecureFileServices,
} from '@canopy/core-runtime';
import { claudeCodeCredentialsKeychainService } from '@canopy/core-runtime/node/agent/provider-auth';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  currentOsUsername,
  execClaudeTool,
  MAC_SECURITY_COMMAND,
  readMacKeychainSecret,
  readWindowsClaudeLogin,
  type DaemonClaudeExecFile,
} from './provider-auth-claude-status';

export interface ClaudeLoginFacts {
  readonly digest: string;
  readonly expiresAt: number | undefined;
  readonly refreshable: boolean;
  readonly refreshExpiresAt: number | undefined;
}

export type ClaudeStoredLogin =
  | { readonly kind: 'login'; readonly facts: ClaudeLoginFacts }
  | { readonly kind: 'signed_out' | 'use_file' | 'not_in_file' }
  | {
      readonly kind: 'unchecked';
      readonly reason:
        | 'locked'
        | 'not_trusted'
        | 'not_private'
        | 'too_large'
        | 'unknown_format'
        | 'unreadable';
    };

export interface DaemonClaudeSignInStore {
  read(signal: AbortSignal): Promise<ClaudeStoredLogin>;
}

export interface DaemonClaudeSignInStoreOptions {
  readonly os: PlatformOperatingSystem;
  readonly environment: () => Readonly<Record<string, string | undefined>>;
  readonly secureFiles: Pick<PlatformSecureFileServices, 'permissions'>;
  readonly execFile?: DaemonClaudeExecFile;
  readonly now?: () => number;
}

type Unchecked = Extract<ClaudeStoredLogin, { kind: 'unchecked' }>;

const unchecked = (reason: Unchecked['reason']): Unchecked => ({
  kind: 'unchecked',
  reason,
});

const filled = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';

const expiryOf = (value: unknown): number | undefined =>
  value === undefined || value === null
    ? undefined
    : typeof value === 'number'
      ? value
      : Number.NaN;

export function claudeLoginFacts(oauth: unknown): ClaudeLoginFacts | undefined {
  if (!isRecord(oauth) || !filled(oauth.accessToken)) return undefined;
  return {
    digest: createHash('sha256').update(JSON.stringify(oauth)).digest('hex'),
    expiresAt: expiryOf(oauth.expiresAt),
    refreshable: filled(oauth.refreshToken),
    refreshExpiresAt: expiryOf(oauth.refreshTokenExpiresAt),
  };
}

export function claudeLoginState(
  { expiresAt, refreshable, refreshExpiresAt }: ClaudeLoginFacts,
  now: number,
): 'live' | 'expired' | 'malformed' {
  if (expiresAt === undefined) return 'live';
  if (!Number.isFinite(expiresAt)) return 'malformed';
  if (expiresAt > now) return 'live';
  if (!refreshable) return 'expired';
  if (refreshExpiresAt === undefined) return 'live';
  if (!Number.isFinite(refreshExpiresAt)) return 'malformed';
  return refreshExpiresAt > now ? 'live' : 'expired';
}

function parseStored(text: string): ClaudeLoginFacts | 'none' | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) return undefined;
    return claudeLoginFacts(parsed.claudeAiOauth) ?? 'none';
  } catch {
    return undefined;
  }
}

const KEYCHAIN_LOOK_MS = 5_000;
const KEYCHAIN_SETTLE_MS = 2_000;
const READ_TRIES = 3;
const FILE_RETRY_MS = 100;
export const CLAUDE_LOGIN_FILE_MAX_BYTES = 16 * 1024 * 1024;
const OTHER_CLAUDE_ENTRIES = ['Claude Code', 'Claude Code-device-keys'];

export const MAC_KEYCHAIN_SCRIPT = String.raw`
ObjC.import('Foundation');
ObjC.import('Security');
const P = 'void *';
const bind = (name, ret, args) => ObjC.bindFunction(name, [ret, args]);
bind('SecKeychainSetUserInteractionAllowed', 'int', ['unsigned char']);
bind('SecKeychainGetStatus', 'int', [P, P]);
bind('SecKeychainFindGenericPassword', 'int', [P, 'unsigned int', P, 'unsigned int', P, P, P, P]);
bind('SecKeychainItemCopyKeychain', 'int', [P, P]);
bind('SecKeychainItemCopyAccess', 'int', [P, P]);
bind('SecAccessCopySelectedACLList', 'int', [P, 'int', P]);
bind('SecACLCopyContents', 'int', [P, P, P, P]);
bind('SecTrustedApplicationValidateWithPath', 'int', [P, P]);
bind('CFArrayGetCount', 'long', [P]);
bind('CFArrayGetValueAtIndex', P, [P, 'long']);
bind('CFStringGetLength', 'long', [P]);
bind('CFStringGetCString', 'unsigned char', [P, P, 'long', 'unsigned int']);
const NOT_FOUND = -25300, UNLOCKED = 1, DECRYPT = 24, PARTITION = 0x10002, UTF8 = 0x08000100;
const TOOL_PARTITION = '3c737472696e673e6170706c652d746f6f6c3a3c2f737472696e673e';
const must = (ok, what) => { if (!ok) throw new Error(what); };
const isNull = (p) => Ref.equals(p, null);
const text = (value) => {
  const data = $.NSMutableData.dataWithData($(value).dataUsingEncoding(4));
  const length = Number(data.length);
  data.increaseLengthBy(1);
  return { data, length };
};
const copied = (call, what) => {
  const out = Ref(P);
  must(call(out) === 0 && !isNull(out[0]), what);
  return out[0];
};
const isOpen = (keychain) => {
  const status = Ref('int');
  must($.SecKeychainGetStatus(keychain, status) === 0, 'status');
  return (status[0] & UNLOCKED) !== 0;
};
const contentsFor = (access, tag) => {
  const list = copied((out) => $.SecAccessCopySelectedACLList(access, tag, out), 'list');
  const contents = [];
  for (let index = 0; index < Number($.CFArrayGetCount(list)); index++) {
    const apps = Ref(P), description = Ref(P), prompt = Ref('int');
    const acl = $.CFArrayGetValueAtIndex(list, index);
    must($.SecACLCopyContents(acl, apps, description, prompt) === 0, 'contents');
    contents.push({ apps: apps[0], description: description[0] });
  }
  return contents;
};
const security = text('/usr/bin/security');
const namesSecurity = ({ apps }) => {
  if (isNull(apps)) return true;
  for (let index = 0; index < Number($.CFArrayGetCount(apps)); index++) {
    const app = $.CFArrayGetValueAtIndex(apps, index);
    if ($.SecTrustedApplicationValidateWithPath(app, security.data.mutableBytes) === 0) return true;
  }
  return false;
};
const holdsPartition = ({ description }) => {
  if (isNull(description)) return false;
  const length = Number($.CFStringGetLength(description));
  must(length > 0 && length < 65536, 'length');
  const data = $.NSMutableData.dataWithLength(length + 1);
  if (Number($.CFStringGetCString(description, data.mutableBytes, length + 1, UTF8)) !== 1) return false;
  const read = $.NSString.alloc.initWithDataEncoding(data.subdataWithRange($.NSMakeRange(0, length)), 4);
  return String(ObjC.unwrap(read)).toLowerCase().includes(TOOL_PARTITION);
};
function look(account, service) {
  const found = Ref(P);
  const code = $.SecKeychainFindGenericPassword(
    $(), service.length, service.data.mutableBytes,
    account.length, account.data.mutableBytes, $(), $(), found);
  if (code === NOT_FOUND) return 'absent';
  must(code === 0 && !isNull(found[0]), 'find');
  if (!isOpen(copied((out) => $.SecKeychainItemCopyKeychain(found[0], out), 'keychain'))) return 'locked';
  const access = copied((out) => $.SecKeychainItemCopyAccess(found[0], out), 'access');
  const readers = contentsFor(access, DECRYPT);
  return readers.length > 0 && readers.every(namesSecurity) && contentsFor(access, PARTITION).some(holdsPartition)
    ? 'trusted'
    : 'untrusted';
}
function run([account, ...services]) {
  must($.SecKeychainSetUserInteractionAllowed(0) === 0, 'interaction');
  if (!isOpen($())) return JSON.stringify(['locked']);
  const name = text(account);
  return JSON.stringify(services.map((service) => look(name, text(service))));
}
`;

const KEYCHAIN_ANSWERS = ['absent', 'locked', 'trusted', 'untrusted'] as const;
type KeychainAnswer = (typeof KEYCHAIN_ANSWERS)[number];
const isKeychainAnswer = (value: unknown): value is KeychainAnswer =>
  KEYCHAIN_ANSWERS.some((answer) => answer === value);

function changedAtOf(attributes: string): number | undefined {
  const found =
    /"mdat"<timedate>=.*?"(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z/.exec(
      attributes,
    );
  if (!found) return undefined;
  const [year, month, day, hour, minute, second] = found.slice(1).map(Number);
  if (year === undefined || month === undefined) return undefined;
  const at = Date.UTC(year, month - 1, day, hour, minute, second);
  return Number.isFinite(at) ? at : undefined;
}

function decodeKeychainSecret(stdout: string): string {
  const text = stdout.trim();
  return /^(?:[0-9a-f]{2})+$/i.test(text)
    ? Buffer.from(text, 'hex').toString('utf8')
    : text;
}

function macKeychainStore(
  options: DaemonClaudeSignInStoreOptions,
): () => Promise<ClaudeStoredLogin> {
  const exec = options.execFile ?? execClaudeTool;
  const now = options.now ?? Date.now;
  let seen:
    | { readonly marker: string; readonly facts: ClaudeLoginFacts | 'none' }
    | undefined;
  const storedAs = (facts: ClaudeLoginFacts | 'none'): ClaudeStoredLogin =>
    facts === 'none' ? { kind: 'signed_out' } : { kind: 'login', facts };

  return async () => {
    const { HOME, USER } = options.environment();
    const env: NodeJS.ProcessEnv = {
      LC_ALL: 'C',
      ...(HOME !== undefined && { HOME }),
      ...(USER !== undefined && { USER }),
    };
    const username = currentOsUsername(env) ?? '';
    const account = /^[a-zA-Z0-9._-]+$/.test(username)
      ? username
      : 'claude-code-user';
    const service = claudeCodeCredentialsKeychainService({});
    const entries = [service, ...OTHER_CLAUDE_ENTRIES];
    const refusalNow = async (): Promise<ClaudeStoredLogin | undefined> => {
      const { stdout } = await exec(
        '/usr/bin/osascript',
        ['-l', 'JavaScript', '-e', MAC_KEYCHAIN_SCRIPT, account, ...entries],
        { timeout: KEYCHAIN_LOOK_MS, env, windowsHide: false },
      );
      const answers: unknown = JSON.parse(stdout);
      if (!Array.isArray(answers) || !answers.every(isKeychainAnswer))
        return unchecked('unreadable');
      if (answers.includes('locked')) return unchecked('locked');
      if (answers.length !== entries.length) return unchecked('unreadable');
      if (answers.includes('untrusted')) return unchecked('not_trusted');
      return answers[0] === 'absent' ? { kind: 'use_file' } : undefined;
    };
    const look = async (): Promise<{ marker: string; changedAt: number }> => {
      const { stdout } = await exec(
        MAC_SECURITY_COMMAND,
        ['find-generic-password', '-a', account, '-s', service],
        { timeout: KEYCHAIN_LOOK_MS, env, windowsHide: false },
      );
      const changedAt = changedAtOf(stdout);
      if (changedAt === undefined) throw new Error('No modification date.');
      return {
        marker: createHash('sha256').update(stdout).digest('hex'),
        changedAt,
      };
    };
    for (let tries = 0; tries < READ_TRIES; tries += 1) {
      const refusal = await refusalNow();
      if (refusal) return refusal;
      const { marker, changedAt } = await look();
      if (seen?.marker === marker) return storedAs(seen.facts);
      const age = now() - changedAt;
      if (age < KEYCHAIN_SETTLE_MS) {
        await delay(KEYCHAIN_SETTLE_MS - Math.max(age, 0));
        continue;
      }
      const secret = await readMacKeychainSecret(exec, env, account, service);
      const facts = parseStored(decodeKeychainSecret(secret));
      if ((await look()).marker !== marker) continue;
      if (facts === undefined) return unchecked('unknown_format');
      seen = { marker, facts };
      return storedAs(facts);
    }
    return unchecked('unreadable');
  };
}

const versionOf = (stat: BigIntStats): string =>
  [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');

const isMissing = (error: unknown): boolean =>
  isRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR');

function windowsFileStore(
  options: DaemonClaudeSignInStoreOptions,
): (home: string) => Promise<ClaudeStoredLogin> {
  let checked:
    | {
        readonly version: string;
        readonly result: Promise<Unchecked | undefined>;
      }
    | undefined;
  const checkOwner = async (file: string): Promise<Unchecked | undefined> => {
    const results = await Promise.all(
      (['file', 'directory'] as const).map((kind) =>
        options.secureFiles.permissions({
          path: kind === 'file' ? file : dirname(file),
          kind,
          mode: 'owner-only',
          action: 'verify',
        }),
      ),
    );
    if (results.some((result) => result.state === 'unverifiable'))
      return unchecked('unreadable');
    return results.every(
      (result) =>
        result.state === 'private' || result.cause === 'elevated_default_owner',
    )
      ? undefined
      : unchecked('not_private');
  };
  const checkOwnerOncePerVersion = async (
    file: string,
    version: string,
  ): Promise<Unchecked | undefined> => {
    const run =
      checked?.version === version
        ? checked
        : { version, result: checkOwner(file) };
    checked = run;
    const forget = (): void => {
      if (checked === run) checked = undefined;
    };
    try {
      const refusal = await run.result;
      if (refusal?.reason === 'unreadable') forget();
      return refusal;
    } catch (error) {
      forget();
      throw error;
    }
  };

  return async (home) => {
    const file = join(home, '.claude', '.credentials.json');
    for (let tries = 0; tries < READ_TRIES; tries += 1) {
      try {
        const before = await lstat(file, { bigint: true });
        if (!before.isFile()) return unchecked('not_private');
        if (before.size > BigInt(CLAUDE_LOGIN_FILE_MAX_BYTES))
          return unchecked('too_large');
        const version = versionOf(before);
        const refusal = await checkOwnerOncePerVersion(file, version);
        if (refusal) return refusal;
        const facts = parseStored(await readFile(file, 'utf8'));
        if (versionOf(await lstat(file, { bigint: true })) !== version)
          continue;
        if (facts === undefined) {
          if (tries + 1 === READ_TRIES) return unchecked('unknown_format');
          await delay(FILE_RETRY_MS);
          continue;
        }
        return facts === 'none'
          ? { kind: 'not_in_file' }
          : { kind: 'login', facts };
      } catch (error) {
        if (isMissing(error)) return { kind: 'not_in_file' };
        throw error;
      }
    }
    return unchecked('unreadable');
  };
}

const WINDOWS_TOOL_VARIABLES = [
  'SystemRoot',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
];

function windowsStore(
  options: DaemonClaudeSignInStoreOptions,
): () => Promise<ClaudeStoredLogin> {
  const exec = options.execFile ?? execClaudeTool;
  const readFromFile = windowsFileStore(options);
  return async () => {
    const environment = options.environment();
    const home = claudeChildHome(environment, true) ?? homedir();
    const env: NodeJS.ProcessEnv = Object.fromEntries(
      WINDOWS_TOOL_VARIABLES.map((name) => [
        name,
        environment[name] ?? environment[name.toUpperCase()],
      ]),
    );
    const saved = await readWindowsClaudeLogin(exec, env, home);
    if (saved === null) return readFromFile(home);
    const facts = parseStored(saved);
    if (facts === undefined) return unchecked('unknown_format');
    return facts === 'none' ? { kind: 'signed_out' } : { kind: 'login', facts };
  };
}

export function createDaemonClaudeSignInStore(
  options: DaemonClaudeSignInStoreOptions,
): DaemonClaudeSignInStore | undefined {
  if (options.os === 'linux') return undefined;
  const read =
    options.os === 'darwin' ? macKeychainStore(options) : windowsStore(options);
  return {
    read: (signal) =>
      untilCallAborted(
        read().catch(() => unchecked('unreadable')),
        signal,
      ),
  };
}
