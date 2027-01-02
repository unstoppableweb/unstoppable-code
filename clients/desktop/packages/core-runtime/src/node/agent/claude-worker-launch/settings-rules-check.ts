import { posix, win32 } from 'node:path';
import type { ClaudeLaunchPlatform } from './types';

export const CLAUDE_RULES_CHECK_TIMEOUT_MS = 1_000;
export const CLAUDE_SETTINGS_MAX_BYTES = 2 * 1024 * 1024;

function managedRoot(platform: ClaudeLaunchPlatform): string {
  if (platform === 'win32') return 'C:\\Program Files\\ClaudeCode';
  return platform === 'darwin'
    ? '/Library/Application Support/ClaudeCode'
    : '/etc/claude-code';
}

export function buildClaudeRulesCheckSource(input: {
  readonly platform: ClaudeLaunchPlatform;
  readonly cwd: string;
}): string {
  const paths = input.platform === 'win32' ? win32 : posix;
  const root = managedRoot(input.platform);
  const profiles =
    input.platform === 'darwin'
      ? `
  const profile = 'com.anthropic.claudecode.plist';
  files.push(
    path.join('/Library/Managed Preferences', profile),
    path.join('/Library/Managed Preferences', os.userInfo().username, profile),
  );`
      : '';
  const childHome =
    input.platform === 'win32'
      ? 'filled(process.env.HOME) || filled(process.env.USERPROFILE)'
      : 'filled(process.env.HOME)';
  return `const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

function isAbsent(error) {
  return Boolean(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

function filled(value) {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

async function readSmallFile(file) {
  const found = await fs.stat(file);
  if (!found.isFile() || found.size > ${String(CLAUDE_SETTINGS_MAX_BYTES)}) {
    throw new Error('Not a small regular file.');
  }
  return await fs.readFile(file, 'utf8');
}

async function readIfPresent(file) {
  try {
    return await readSmallFile(file);
  } catch (error) {
    if (isAbsent(error)) return undefined;
    throw error;
  }
}

async function mayExist(file) {
  try {
    await fs.stat(file);
    return true;
  } catch (error) {
    return !isAbsent(error);
  }
}

async function mayHoldRule(file) {
  const text = await readIfPresent(file);
  if (text === undefined) return false;
  const settings = JSON.parse(text.replace(/^\\uFEFF/, ''));
  if (!isRecord(settings)) return true;
  if ('policyHelper' in settings || 'policyHelpers' in settings) return true;
  const { permissions } = settings;
  if (permissions === undefined) return false;
  if (!isRecord(permissions)) return true;
  if (permissions.denyInsteadOfPrompting === true) return true;
  return [permissions.deny, permissions.ask].some(
    (rules) => rules !== undefined && !(Array.isArray(rules) && rules.length === 0),
  );
}

async function managedSettingsFiles() {
  const files = [${JSON.stringify(paths.join(root, 'managed-settings.json'))}];${profiles}
  const folder = ${JSON.stringify(paths.join(root, 'managed-settings.d'))};
  try {
    for (const name of await fs.readdir(folder)) {
      if (name.endsWith('.json') && !name.startsWith('.')) files.push(path.join(folder, name));
    }
  } catch (error) {
    if (!isAbsent(error)) throw error;
  }
  return files;
}

async function findGitRoot(cwd) {
  let current = path.resolve(cwd);
  try {
    current = await fs.realpath(current);
  } catch {}
  while (true) {
    try {
      await fs.lstat(path.join(current, '.git'));
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  }
}

async function mainCheckout(gitRoot) {
  let gitDir = path.join(gitRoot, '.git');
  if (!(await fs.stat(gitDir)).isDirectory()) {
    const named = /^gitdir:\\s*(.+?)\\s*$/m.exec(await readSmallFile(gitDir));
    if (named === null) throw new Error('The .git file names no Git directory.');
    gitDir = path.resolve(gitRoot, named[1]);
  }
  const common = ((await readIfPresent(path.join(gitDir, 'commondir'))) || '').trim();
  const shared = await fs.realpath(path.resolve(gitDir, common));
  return path.basename(shared) === '.git' ? path.dirname(shared) : shared;
}

async function projectSettingsFiles(cwd) {
  const gitRoot = await findGitRoot(cwd);
  const files = [cwd, ...(gitRoot === undefined ? [] : [gitRoot])].flatMap((folder) => [
    path.join(folder, '.claude', 'settings.json'),
    path.join(folder, '.claude', 'settings.local.json'),
  ]);
  if (gitRoot === undefined) return files;
  return [...files, path.join(await mainCheckout(gitRoot), '.claude', 'settings.local.json')];
}

function userConfigFolders(cwd) {
  const { CLAUDE_CONFIG_DIR: configDir, USERPROFILE: profile } = process.env;
  const home = ${childHome};
  return [
    path.join(home ? path.resolve(home.trim()) : os.homedir(), '.claude'),
    ...(filled(profile) ? [path.join(path.resolve(profile.trim()), '.claude')] : []),
    ...(configDir === undefined ? [] : [path.resolve(cwd, configDir)]),
  ].map((folder) => folder.normalize('NFC'));
}

async function mayHoldRules(cwds) {
  const files = await Promise.all([managedSettingsFiles(), ...cwds.map(projectSettingsFiles)]);
  const folders = Array.from(new Set(cwds.flatMap(userConfigFolders)));
  const all = new Set([
    ...files.flat(),
    ...folders.map((folder) => path.join(folder, 'settings.json')),
    ...folders.map((folder) => path.join(folder, 'remote-settings.json')),
  ]);
  const held = await Promise.all([
    ...Array.from(all, mayHoldRule),
    ...folders.map((folder) => mayExist(path.join(folder, 'state', 'hybrid-settings.json'))),
  ]);
  return held.includes(true);
}

async function mustRunAsWritten(payload) {
  const timer = setTimeout(
    () => process.kill(process.pid, 'SIGKILL'),
    ${String(CLAUDE_RULES_CHECK_TIMEOUT_MS)},
  );
  try {
    const cwds = [${JSON.stringify(input.cwd)}, filled(payload.cwd) || process.cwd()];
    return await mayHoldRules(Array.from(new Set(cwds)));
  } catch {
    return true;
  } finally {
    clearTimeout(timer);
  }
}
`;
}
