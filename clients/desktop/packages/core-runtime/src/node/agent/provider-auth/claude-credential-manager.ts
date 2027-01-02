import { readFile } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { isRecord } from '../../type-guards';
import { claudeCodeCredentialsKeychainService } from './claude-keychain-service';

const PART_LENGTH = 2_400;
const PARTS_MAX = 64;
const READ_TRIES = 3;
const LOOKS = 2;
const ABSENT = '-';
const PRESENT = '+';
const ANSWER = /^(?:-|\+[A-Za-z0-9+/]*={0,2})$/;
const NO_FILE: ReadonlySet<unknown> = new Set([
  'ENOENT',
  'ENOTDIR',
  'EISDIR',
  'ELOOP',
]);

type Saved = Buffer | null;

interface Split {
  readonly parts: number;
  readonly length: number;
}

interface ClaudeCredentialManagerSource {
  readonly home: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly run: (file: string, args: readonly string[]) => Promise<string>;
}

async function textOf(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (isRecord(error) && NO_FILE.has(error.code)) return '';
    throw error;
  }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function claudeUsesCredentialManager({
  home,
  env,
}: ClaudeCredentialManagerSource): Promise<boolean> {
  const folder = env.CLAUDE_CONFIG_DIR;
  const config = parsed(
    (await textOf(join(folder || join(home, '.claude'), '.config.json'))) ||
      (await textOf(join(folder || home, '.claude.json'))),
  );
  if (!isRecord(config)) return false;
  const switches = config.cachedGrowthBookFeatures ?? config.cachedFeatureFlags;
  return isRecord(switches) && switches.tengu_windows_credman === true;
}

const isCount = (value: unknown, max: number): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value > 0 &&
  value <= max;

function splitOf(manifest: Saved | undefined): Split | undefined {
  const saved = manifest ? parsed(manifest.toString('utf8')) : undefined;
  if (!isRecord(saved)) return undefined;
  const { n: parts, l: length } = saved;
  if (!isCount(parts, Number.MAX_SAFE_INTEGER)) return undefined;
  return isCount(length, parts * PART_LENGTH) ? { parts, length } : undefined;
}

const loginReadScript = (entry: string): string => `
$ErrorActionPreference = 'Stop'
$env:PSModulePath = $PSHOME + '\\Modules'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class CanopyCredentialReader {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public UInt32 Flags;
    public UInt32 Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public UInt32 CredentialBlobSize;
    public IntPtr CredentialBlob;
    public UInt32 Persist;
    public UInt32 AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CredRead(string target, UInt32 type, UInt32 reservedFlag, out IntPtr credentialPtr);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern void CredFree(IntPtr buffer);

  static string Read(string target) {
    IntPtr pointer;
    if (!CredRead(target, 1, 0, out pointer)) {
      int error = Marshal.GetLastWin32Error();
      if (error == 1168) return "${ABSENT}";
      throw new InvalidOperationException("CredRead failed with Windows error " + error);
    }
    try {
      CREDENTIAL credential = (CREDENTIAL)Marshal.PtrToStructure(pointer, typeof(CREDENTIAL));
      byte[] bytes = new byte[credential.CredentialBlobSize];
      if (bytes.Length > 0) Marshal.Copy(credential.CredentialBlob, bytes, 0, bytes.Length);
      return "${PRESENT}" + Convert.ToBase64String(bytes);
    } finally {
      CredFree(pointer);
    }
  }

  public static string Look(string entry) {
    List<string> found = new List<string>();
    found.Add(Read(entry + "#m"));
    found.Add(Read(entry));
    if (found[0] != "${ABSENT}") {
      for (int part = 0; part < ${String(PARTS_MAX)}; part++) {
        string saved = Read(entry + "#" + part);
        if (saved == "${ABSENT}") break;
        found.Add(saved);
      }
      found.Add(Read(entry + "#m"));
    }
    return string.Join(" ", found.ToArray());
  }
}
'@
$entry = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(entry, 'utf8').toString('base64')}'))
$looks = foreach ($look in 1..${String(LOOKS)}) { [CanopyCredentialReader]::Look($entry) }
[Console]::Out.Write([string]::Join([string][char]10, @($looks)))
`;

async function lookTwice({
  env,
  run,
}: ClaudeCredentialManagerSource): Promise<readonly (readonly Saved[])[]> {
  const root = env.SystemRoot ?? env.SYSTEMROOT;
  if (!root || !/^[A-Za-z]:\\/.test(root))
    throw new Error('The Windows folder is unknown.');
  const entry = `${claudeCodeCredentialsKeychainService(env)}/claude-code-user`;
  const stdout = await run(
    win32.join(root, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(loginReadScript(entry), 'utf16le').toString('base64'),
    ],
  );
  const looks = stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.split(' '));
  if (
    looks.length !== LOOKS ||
    !looks.every(
      (answers) =>
        answers.length >= 2 && answers.every((answer) => ANSWER.test(answer)),
    )
  )
    throw new Error('Reading the saved credentials gave an unknown answer.');
  return looks.map((answers) =>
    answers.map((answer) =>
      answer === ABSENT
        ? null
        : Buffer.from(answer.slice(PRESENT.length), 'base64'),
    ),
  );
}

function loginOf([manifest, whole, ...rest]: readonly Saved[]):
  | string
  | null
  | undefined {
  const split = splitOf(manifest);
  if (!split) return whole?.toString('utf8') || null;
  if (split.parts > PARTS_MAX) throw new Error('The login is too long.');
  const after = rest[rest.length - 1];
  const parts = rest.slice(0, -1).slice(0, split.parts);
  const text = parts.map((part) => part?.toString('utf8') ?? '').join('');
  return manifest &&
    after?.equals(manifest) &&
    parts.length === split.parts &&
    text.length === split.length
    ? Buffer.from(text, 'base64').toString('utf8')
    : undefined;
}

export async function readClaudeCredentialManagerLogin(
  source: ClaudeCredentialManagerSource,
): Promise<string | null> {
  if (!(await claudeUsesCredentialManager(source))) return null;
  for (let tries = 0; tries < READ_TRIES; tries += 1) {
    const [first, last] = (await lookTwice(source)).map(loginOf);
    if (typeof last === 'string') return last;
    if (first === null && last === null) return null;
  }
  throw new Error('The login changed while it was read.');
}
