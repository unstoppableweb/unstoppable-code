// ---------------------------------------------------------------------------
// Immutable repository manifest snapshot (REG-3021 A4). Server-only: it hashes
// with node:crypto and reads through the GitHub user-token transport.
//
// The repository's project configuration file (`canopy.json` and its brand
// variants) is read once, at one resolved default-branch commit, and compiled
// into a normalized snapshot that is persisted with the workspace. Retries and
// the later template write (A7) use the stored snapshot; nothing re-reads the
// mutable branch or the file.
//
// Only a deliberately small subset of the manifest runs in cloud: the `setup`
// and `teardown` scripts, compiled to the command fields Core's template
// setup/teardown DTO carries. Anything cloud cannot honour is refused with a
// typed reason instead of being translated into different behaviour:
// unbounded (`null`) timeouts, a custom shell, and teardown timeouts above
// Core's ceiling. Interactive lifecycle scripts and non-lifecycle scripts
// become visible warnings, never silent drops.
//
// Multi-repository manifests (`repos`, REG-3023) are refused unless the caller
// opens the multi-repo switch. Open, the root manifest's `before-setup`,
// `after-setup`, `before-teardown` and `after-teardown` and each child's
// effective `setup`/`teardown` (the root's `repos[i].scripts` override, else
// the child's own manifest) are composed into one ordered setup list and one
// teardown list for the root mount, as desktop runs them (the root's plain
// `setup` and `teardown` never run); child commands run in `repos/<id>` with
// the brand's
// `*_WORKSPACE_CHILD_REPO_ID` set. Such snapshots are `schemaVersion: 2`;
// single-repository snapshots stay `schemaVersion: 1`.
//
// This is a behavioural re-statement of the desktop parser
// (`packages/desktop-shared/src/node/lib/canopy-json.ts` and `scripts.ts`),
// kept separate because web cannot import desktop-shared. The snapshot pins
// configuration only; it does not pin the eventual checkout (REG-3022 must
// pass the stored commit through its checkout contract).
//
// Never log or return manifest contents: warnings carry script names only,
// and failures carry the fixed copy plus the commit and hash as diagnostics.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import {
  isCanopyJsonId,
  readCanopyJsonRepoEntries,
} from '@canopy/protocol/canopy-json';
import { getBrandForCurrentRequest } from '@/lib/brand';
import {
  getRepositoryFileContent,
  type GitHubRepositoryFileContent,
} from '@/lib/github/app-client';
import {
  isGitHubOwnerLogin,
  isGitHubRepositoryName,
  parseGitHubRepositoryUrl,
} from '@/lib/github/repository-url';
import {
  CLOUD_REPOSITORY_WARNING_CODES,
  type CloudRepositoryErrorCode,
  type CloudRepositoryErrorDetails,
  type CloudRepositoryWarningCode,
} from './cloud-repository-contracts';
import { CloudRepositoryError } from './cloud-repository-errors';

// ---------------------------------------------------------------------------
// Snapshot contract
// ---------------------------------------------------------------------------

export const CLOUD_MANIFEST_SNAPSHOT_SCHEMA_VERSION = 1;

/**
 * One compiled lifecycle command. Core runs a command without `cwd` in the
 * mount directory, which is the manifest's repository-root semantics; only a
 * child's command in a multi-repo snapshot has one, exactly `repos/<id>`.
 * `continueOnError` is always false: manifests have no such option, so a
 * failing command fails the step.
 */
export type CloudManifestCommand = {
  command: string;
  timeoutMs: number;
  continueOnError: false;
  cwd?: string;
};

export type CloudManifestWarning = {
  code: CloudRepositoryWarningCode;
  scriptName: string;
  /** The child a multi-repo warning is about; absent for the root. */
  repoId?: string;
};

/**
 * A child repository of a multi-repo manifest, checked out at `repos/<id>`.
 * A type, not an interface, so the snapshot stays assignable to Prisma JSON.
 */
export type CloudManifestChildRepo = {
  id: string;
  name: string;
  /** Owner and repository as the manifest URL names them. */
  ownerLogin: string;
  repoName: string;
};

type CloudManifestSnapshotFields = {
  /** The resolved default-branch commit the manifest was read at. */
  commitSha: string;
  /** The candidate file name that existed; null when no manifest exists. */
  fileName: string | null;
  /** SHA-256 hex of the raw file bytes; null when no manifest exists. */
  hash: string | null;
  present: boolean;
  setupCommands: readonly CloudManifestCommand[];
  teardownCommands: readonly CloudManifestCommand[];
  warnings: readonly CloudManifestWarning[];
};

/**
 * Version 1 is a single-repository manifest. Version 2 is a multi-repo root
 * whose commands are already composed for the root mount; its `repos` lists
 * the children (never empty) and its file, hash and presence are the root's.
 */
export type CloudManifestSnapshot =
  | ({ schemaVersion: 1 } & CloudManifestSnapshotFields)
  | ({
      schemaVersion: 2;
      repos: readonly CloudManifestChildRepo[];
    } & CloudManifestSnapshotFields);

/** Core's runtime fallback for a command without a timeout (5 minutes). */
export const CLOUD_MANIFEST_DEFAULT_TIMEOUT_MS = 300_000;

/**
 * The desktop parser's `MAX_SCRIPT_TIMEOUT_SECONDS`. Core's setup-command DTO
 * has no timeout maximum (a 32-bit millisecond column holds 2,000,000 s), so
 * setup keeps the desktop bound.
 */
export const CLOUD_MANIFEST_MAX_TIMEOUT_SECONDS = 2_000_000;

/**
 * Core composes all of a sandbox's teardown commands into one script whose
 * timeout is 5 s plus each command's seconds, and refuses a script above one
 * hour (3,600,000 ms, `SANDBOX_TEARDOWN_TIMEOUT_TOO_LARGE`). 3,595 s is the
 * most a single teardown command can request. Larger values are refused, not
 * clamped.
 */
export const CLOUD_MANIFEST_MAX_TEARDOWN_TIMEOUT_SECONDS = 3_595;

/** Core's teardown script ceiling and the allowance it adds to the commands. */
export const CORE_TEARDOWN_MAX_TOTAL_MS = 3_600_000;
export const CORE_TEARDOWN_OVERHEAD_MS = 5_000;

/** Children per multi-repo manifest: Core caps checkout overrides at 16. */
export const CLOUD_MANIFEST_MAX_CHILD_REPOS = 15;

/**
 * Longest child id: `workspace/repos/<id>` must fit the repository row's
 * 255-character subdirectory column. Desktop has no such bound.
 */
export const CLOUD_MANIFEST_MAX_CHILD_REPO_ID_LENGTH = 100;

/**
 * Bounds how many scripts one manifest may declare, so the persisted
 * snapshot (one warning per unscheduled script) stays small whatever the file
 * holds. The desktop parser has no such bound.
 */
export const CLOUD_MANIFEST_MAX_SCRIPTS = 100;

/**
 * The most warnings a v2 snapshot can hold: the root manifest, each child's
 * override and own manifest (one warning per script each), and `.gitignore`.
 */
const MULTI_REPO_MAX_WARNINGS =
  CLOUD_MANIFEST_MAX_SCRIPTS * (1 + 2 * CLOUD_MANIFEST_MAX_CHILD_REPOS) + 1;

/** Matches the persisted warning's script-name bound in the A2 contract. */
const SCRIPT_NAME_MAX_LENGTH = 255;

// ---------------------------------------------------------------------------
// Failure vocabulary
// ---------------------------------------------------------------------------

/** Why a manifest's content was refused. */
export type CloudManifestFailureReason =
  | 'invalid-json'
  | 'not-an-object'
  | 'unsupported-version'
  | 'invalid-scripts'
  | 'unsupported-script-option'
  | 'multi-repo-unsupported'
  | 'invalid-repos'
  | 'unsupported-repos';

/** Why a candidate that exists could not be read as manifest text. */
export type CloudManifestFileFailureReason =
  | 'not-a-file'
  | 'unsupported-encoding'
  | 'too-large';

export type CloudManifestReadFailureReason =
  | CloudManifestFailureReason
  | CloudManifestFileFailureReason;

type CloudManifestErrorCode = Extract<
  CloudRepositoryErrorCode,
  | 'cloud-repository-manifest-invalid'
  | 'cloud-repository-manifest-unsupported'
  | 'cloud-repository-multi-repo-unsupported'
>;

/**
 * The typed error each reason surfaces as: unsupported options and children
 * and multi-repo manifests (switch closed) have their own codes; everything
 * else is an unreadable manifest.
 */
export function cloudManifestFailureCode(
  reason: CloudManifestReadFailureReason,
): CloudManifestErrorCode {
  if (
    reason === 'unsupported-script-option' ||
    reason === 'unsupported-repos'
  ) {
    return 'cloud-repository-manifest-unsupported';
  }
  if (reason === 'multi-repo-unsupported') {
    return 'cloud-repository-multi-repo-unsupported';
  }
  return 'cloud-repository-manifest-invalid';
}

// ---------------------------------------------------------------------------
// Parsing and compiling
// ---------------------------------------------------------------------------

export type CloudManifestScripts = {
  setupCommands: readonly CloudManifestCommand[];
  teardownCommands: readonly CloudManifestCommand[];
  warnings: readonly CloudManifestWarning[];
};

export type CloudWorkspaceManifestParseResult =
  | ({ ok: true } & CloudManifestScripts)
  | { ok: false; reason: CloudManifestFailureReason };

/** The child scripts a root `repos[i].scripts` override can replace. */
export type CloudManifestChildScriptName = 'setup' | 'teardown';

/**
 * A root's overrides of one child's scripts. A present key replaces the
 * child's own script; null runs nothing (disabled, or skipped as interactive).
 */
export type CloudManifestScriptOverrides = Partial<
  Record<CloudManifestChildScriptName, CloudManifestCommand | null>
>;

export type CloudManifestMultiRepoChild = CloudManifestChildRepo & {
  scriptOverrides: CloudManifestScriptOverrides;
};

/**
 * A multi-repo root manifest, compiled but not yet composed: the children's
 * own manifests are read separately (see {@link readCloudChildManifest}) and
 * {@link composeCloudMultiRepoSnapshot} makes the snapshot. `warnings` holds
 * the root's own warnings, then each override's (with its `repoId`).
 */
export interface CloudManifestMultiRepoRoot {
  children: readonly CloudManifestMultiRepoChild[];
  beforeSetupCommands: readonly CloudManifestCommand[];
  afterSetupCommands: readonly CloudManifestCommand[];
  beforeTeardownCommands: readonly CloudManifestCommand[];
  afterTeardownCommands: readonly CloudManifestCommand[];
  warnings: readonly CloudManifestWarning[];
}

export type CloudWorkspaceManifestMultiRepoParseResult =
  | CloudWorkspaceManifestParseResult
  | { ok: true; kind: 'multi-repo-root'; root: CloudManifestMultiRepoRoot };

/**
 * `multiRepo` is the creation switch: closed, a root's `repos` is refused.
 * A `child` manifest never refuses or follows `repos`.
 */
export interface CloudManifestParseOptions {
  multiRepo: boolean;
  role: 'root' | 'child';
  /** Already compiled root overrides; replaced child scripts never execute. */
  scriptOverrides?: CloudManifestScriptOverrides;
}

const SINGLE_REPO_ROOT: CloudManifestParseOptions = {
  multiRepo: false,
  role: 'root',
};

type LifecycleOutcome =
  | { kind: 'command'; command: CloudManifestCommand }
  | { kind: 'skipped' }
  | { kind: 'disabled' }
  | {
      kind: 'refused';
      reason: Extract<
        CloudManifestFailureReason,
        'invalid-scripts' | 'unsupported-script-option'
      >;
    };

const INVALID_SCRIPTS: LifecycleOutcome = {
  kind: 'refused',
  reason: 'invalid-scripts',
};
const UNSUPPORTED_OPTION: LifecycleOutcome = {
  kind: 'refused',
  reason: 'unsupported-script-option',
};

/** The keys the desktop parser accepts on a script object. */
const SCRIPT_OBJECT_KEYS: readonly string[] = [
  'command',
  'timeoutSeconds',
  'devServerPattern',
  'shell',
  'interactive',
];

/** The desktop parser's dev-server pattern limits. */
const DEV_SERVER_MAX_PATTERNS = 8;
const DEV_SERVER_MAX_PATTERN_LENGTH = 1000;
const DEV_SERVER_MAX_LABEL_LENGTH = 80;
const DEV_SERVER_ENTRY_KEYS: readonly string[] = [
  'pattern',
  'label',
  'openTarget',
  'autoOpen',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function isScriptName(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= SCRIPT_NAME_MAX_LENGTH &&
    !hasControlCharacter(value)
  );
}

function compareNames(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

function isTimeoutSeconds(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= CLOUD_MANIFEST_MAX_TIMEOUT_SECONDS
  );
}

function isDevServerPatternSource(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const source = value.trim();
  if (source.length === 0 || source.length > DEV_SERVER_MAX_PATTERN_LENGTH) {
    return false;
  }
  try {
    new RegExp(source);
    return true;
  } catch {
    return false;
  }
}

function isDevServerPatternEntry(value: unknown): boolean {
  if (typeof value === 'string') return isDevServerPatternSource(value);
  if (!isRecord(value)) return false;
  if (!Object.keys(value).every((key) => DEV_SERVER_ENTRY_KEYS.includes(key))) {
    return false;
  }
  if (!isDevServerPatternSource(value.pattern)) return false;
  if (Object.hasOwn(value, 'autoOpen') && typeof value.autoOpen !== 'boolean') {
    return false;
  }
  if (
    Object.hasOwn(value, 'openTarget') &&
    value.openTarget !== 'in-app' &&
    value.openTarget !== 'external'
  ) {
    return false;
  }
  if (Object.hasOwn(value, 'label')) {
    const label = value.label;
    if (typeof label !== 'string') return false;
    const trimmed = label.trim();
    if (trimmed.length === 0 || trimmed.length > DEV_SERVER_MAX_LABEL_LENGTH) {
      return false;
    }
  }
  return true;
}

/**
 * `devServerPattern` is display metadata cloud ignores, but a malformed one is
 * still a malformed manifest (the desktop parser rejects it).
 */
function isDevServerPattern(value: unknown): boolean {
  const entries: readonly unknown[] = Array.isArray(value) ? value : [value];
  return (
    entries.length > 0 &&
    entries.length <= DEV_SERVER_MAX_PATTERNS &&
    entries.every(isDevServerPatternEntry)
  );
}

function commandOutcome(
  command: string,
  timeoutSeconds: number | undefined,
): LifecycleOutcome {
  return {
    kind: 'command',
    command: {
      command,
      timeoutMs:
        timeoutSeconds === undefined
          ? CLOUD_MANIFEST_DEFAULT_TIMEOUT_MS
          : timeoutSeconds * 1000,
      continueOnError: false,
    },
  };
}

/** A script object whose shape has been validated, options not yet judged. */
type ScriptObject = {
  command: string;
  interactive: boolean;
  /** undefined: omitted; null: explicitly unbounded. */
  timeoutSeconds: number | null | undefined;
  hasShell: boolean;
};

/**
 * Validate a script object the way the desktop parser does. Every field is
 * checked, including those cloud ignores (`devServerPattern`) and those of a
 * script that will be skipped: a malformed file is malformed whatever runs.
 */
function readScriptObject(value: Record<string, unknown>): ScriptObject | null {
  if (!Object.keys(value).every((key) => SCRIPT_OBJECT_KEYS.includes(key))) {
    return null;
  }
  const { command, interactive, timeoutSeconds, devServerPattern, shell } =
    value;
  if (typeof command !== 'string' || command.trim().length === 0) return null;
  if (interactive !== undefined && typeof interactive !== 'boolean') {
    return null;
  }
  if (devServerPattern !== undefined && !isDevServerPattern(devServerPattern)) {
    return null;
  }
  let seconds: number | null | undefined;
  if (timeoutSeconds === null || isTimeoutSeconds(timeoutSeconds)) {
    seconds = timeoutSeconds;
  } else if (timeoutSeconds !== undefined) {
    return null;
  }
  return {
    command: command.trim(),
    interactive: interactive === true,
    timeoutSeconds: seconds,
    hasShell: shell !== undefined,
  };
}

/** Scripts Core runs in its teardown script, under its one-hour ceiling. */
const TEARDOWN_SCRIPT_NAMES: readonly string[] = [
  'teardown',
  'before-teardown',
  'after-teardown',
];

/**
 * Shape errors (the file is malformed, as the desktop parser would also say)
 * are decided before option refusals (the file is valid but asks for
 * something cloud cannot run), and options are only refused on a script that
 * would run: an interactive script is skipped, so its options never apply.
 */
function compileLifecycleScript(
  name: string,
  source: ScriptSource,
  overridden = false,
): LifecycleOutcome {
  const script: ScriptObject | null =
    typeof source === 'string'
      ? readScriptObject({ command: source })
      : readScriptObject(source);
  if (script === null) return INVALID_SCRIPTS;
  if (overridden) return { kind: 'disabled' };
  if (script.interactive) return { kind: 'skipped' };
  // Core's command DTO has no shell, and null (unbounded) is not something its
  // runtime fallback can represent. Refuse rather than change the semantics.
  if (script.hasShell || script.timeoutSeconds === null) {
    return UNSUPPORTED_OPTION;
  }
  if (
    TEARDOWN_SCRIPT_NAMES.includes(name) &&
    script.timeoutSeconds !== undefined &&
    script.timeoutSeconds > CLOUD_MANIFEST_MAX_TEARDOWN_TIMEOUT_SECONDS
  ) {
    return UNSUPPORTED_OPTION;
  }
  return commandOutcome(script.command, script.timeoutSeconds);
}

type ScriptSource = string | Record<string, unknown>;

function isScriptSource(value: unknown): value is ScriptSource {
  return typeof value === 'string' || isRecord(value);
}

type ScriptRecordRefusal = Extract<
  CloudManifestFailureReason,
  'invalid-scripts' | 'unsupported-script-option'
>;

/** Each lifecycle name the record declares: its command, or null for none. */
type CompiledScriptRecord = {
  commands: ReadonlyMap<string, CloudManifestCommand | null>;
  warnings: CloudManifestWarning[];
};

type ScriptRecordResult =
  | { ok: true; compiled: CompiledScriptRecord }
  | { ok: false; reason: ScriptRecordRefusal };

/**
 * Compile one `scripts` record: the `lifecycle` names run, every other name
 * becomes a `script-not-scheduled` warning. `allowNull` admits a null script
 * (a root override disabling a child script). A name that is unusable or
 * repeated, or a script that is not a source, makes the record invalid.
 */
function compileScriptRecord(
  scripts: unknown,
  lifecycle: readonly string[],
  allowNull: boolean,
  overrides: CloudManifestScriptOverrides = {},
): ScriptRecordResult {
  if (!isRecord(scripts)) return { ok: false, reason: 'invalid-scripts' };
  const entries = Object.entries(scripts);
  if (entries.length > CLOUD_MANIFEST_MAX_SCRIPTS) {
    return { ok: false, reason: 'invalid-scripts' };
  }
  const sources = new Map<string, ScriptSource | null>();
  const warnings: CloudManifestWarning[] = [];
  const seen = new Set<string>();
  for (const [rawName, source] of entries) {
    const name = rawName.trim();
    const usable = isScriptSource(source) || (allowNull && source === null);
    if (!isScriptName(name) || seen.has(name) || !usable) {
      return { ok: false, reason: 'invalid-scripts' };
    }
    seen.add(name);
    if (lifecycle.includes(name)) {
      sources.set(name, source);
    } else {
      warnings.push({ code: 'script-not-scheduled', scriptName: name });
    }
  }

  const outcomes: Array<readonly [string, LifecycleOutcome]> = [];
  for (const name of lifecycle) {
    const source = sources.get(name);
    if (source === undefined) continue;
    outcomes.push([
      name,
      source === null
        ? { kind: 'disabled' }
        : compileLifecycleScript(
            name,
            source,
            CHILD_SCRIPT_NAMES.some(
              (key) => key === name && overrides[key] !== undefined,
            ),
          ),
    ]);
  }
  // A malformed file outranks an unsupported option.
  const refusals = outcomes.flatMap(([, outcome]) =>
    outcome.kind === 'refused' ? [outcome.reason] : [],
  );
  const refusal =
    refusals.find((reason) => reason === 'invalid-scripts') ?? refusals[0];
  if (refusal !== undefined) return { ok: false, reason: refusal };

  const commands = new Map<string, CloudManifestCommand | null>();
  for (const [name, outcome] of outcomes) {
    if (outcome.kind === 'skipped') {
      warnings.push({ code: 'interactive-script-skipped', scriptName: name });
    }
    commands.set(name, outcome.kind === 'command' ? outcome.command : null);
  }
  warnings.sort((left, right) =>
    compareNames(left.scriptName, right.scriptName),
  );
  return { ok: true, compiled: { commands, warnings } };
}

function commandList(
  compiled: CompiledScriptRecord,
  name: string,
): CloudManifestCommand[] {
  const command = compiled.commands.get(name);
  return command ? [command] : [];
}

/** An absent `scripts` is an empty record; any other non-record is invalid. */
function scriptsOf(manifest: Record<string, unknown>): unknown {
  return manifest.scripts === undefined ? {} : manifest.scripts;
}

const CHILD_SCRIPT_NAMES: readonly CloudManifestChildScriptName[] = [
  'setup',
  'teardown',
];

/** Desktop never runs a multi-repo root's plain `setup` or `teardown`. */
const MULTI_REPO_ROOT_SCRIPT_NAMES: readonly string[] = [
  'before-setup',
  'after-setup',
  'before-teardown',
  'after-teardown',
];

/** The single-repository (and child) subset: `setup` and `teardown`. */
function readScripts(
  manifest: Record<string, unknown>,
  overrides: CloudManifestScriptOverrides = {},
): CloudWorkspaceManifestParseResult {
  const result = compileScriptRecord(
    scriptsOf(manifest),
    CHILD_SCRIPT_NAMES,
    false,
    overrides,
  );
  if (!result.ok) return result;
  return {
    ok: true,
    setupCommands: commandList(result.compiled, 'setup'),
    teardownCommands: commandList(result.compiled, 'teardown'),
    warnings: result.compiled.warnings,
  };
}

type ChildRepoRefusal = Extract<
  CloudManifestFailureReason,
  'invalid-repos' | 'unsupported-repos'
>;

type ChildRepoIdentity =
  | { ok: true; ownerLogin: string; repoName: string }
  | { ok: false; reason: ChildRepoRefusal };

/** scp-like SSH, `git@<host>:<path>`: GitHub's form is `git@github.com:o/r`. */
const SCP_LIKE_URL = /^git@([^:/]+):(.*)$/;
const GITHUB_HOSTS: readonly string[] = ['github.com', 'www.github.com'];

/** A URL that parses but names a host other than GitHub. */
function isOutsideGitHub(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return !GITHUB_HOSTS.includes(host);
}

/**
 * A child URL through the strict GitHub parser, GitHub's SSH form normalised
 * to HTTPS first. Another host is unsupported (desktop could clone it, cloud
 * cannot); anything else that does not parse is invalid.
 */
function resolveChildRepoUrl(url: string): ChildRepoIdentity {
  const scp = SCP_LIKE_URL.exec(url);
  if (scp !== null && scp[1].toLowerCase() !== 'github.com') {
    return { ok: false, reason: 'unsupported-repos' };
  }
  const parsed = parseGitHubRepositoryUrl(
    scp === null ? url : `https://github.com/${scp[2]}`,
  );
  if (parsed.ok) {
    return { ok: true, ownerLogin: parsed.owner, repoName: parsed.repo };
  }
  return {
    ok: false,
    reason: isOutsideGitHub(url) ? 'unsupported-repos' : 'invalid-repos',
  };
}

function scriptOverridesOf(
  compiled: CompiledScriptRecord,
): CloudManifestScriptOverrides {
  const overrides: CloudManifestScriptOverrides = {};
  for (const name of CHILD_SCRIPT_NAMES) {
    const command = compiled.commands.get(name);
    if (command !== undefined) overrides[name] = command;
  }
  return overrides;
}

/** A malformed file outranks anything unsupported, whichever part it is in. */
function firstRefusal(
  reasons: readonly CloudManifestFailureReason[],
): CloudManifestFailureReason {
  return (
    reasons.find(
      (reason) =>
        cloudManifestFailureCode(reason) ===
        'cloud-repository-manifest-invalid',
    ) ?? reasons[0]
  );
}

function readMultiRepoRoot(
  manifest: Record<string, unknown>,
): CloudWorkspaceManifestMultiRepoParseResult {
  const entries = readCanopyJsonRepoEntries(manifest.repos);
  if (!entries.ok) return { ok: false, reason: 'invalid-repos' };
  const rootScripts = compileScriptRecord(
    scriptsOf(manifest),
    MULTI_REPO_ROOT_SCRIPT_NAMES,
    false,
  );

  const refusals: CloudManifestFailureReason[] = [];
  if (entries.repos.length > CLOUD_MANIFEST_MAX_CHILD_REPOS) {
    refusals.push('unsupported-repos');
  }
  const children: CloudManifestMultiRepoChild[] = [];
  const overrideWarnings: CloudManifestWarning[] = [];
  const fullNames = new Set<string>();
  for (const entry of entries.repos) {
    if (entry.id.length > CLOUD_MANIFEST_MAX_CHILD_REPO_ID_LENGTH) {
      refusals.push('unsupported-repos');
    }
    const identity = resolveChildRepoUrl(entry.url);
    // `scripts: {}` compiles to no overrides, the same as an absent key.
    const overrides = compileScriptRecord(
      entry.scripts ?? {},
      CHILD_SCRIPT_NAMES,
      true,
    );
    if (!overrides.ok) refusals.push(overrides.reason);
    if (!identity.ok) {
      refusals.push(identity.reason);
      continue;
    }
    const fullName =
      `${identity.ownerLogin}/${identity.repoName}`.toLowerCase();
    if (fullNames.has(fullName)) refusals.push('invalid-repos');
    fullNames.add(fullName);
    if (!overrides.ok) continue;
    children.push({
      id: entry.id,
      name: entry.name,
      ownerLogin: identity.ownerLogin,
      repoName: identity.repoName,
      scriptOverrides: scriptOverridesOf(overrides.compiled),
    });
    for (const warning of overrides.compiled.warnings) {
      overrideWarnings.push({ ...warning, repoId: entry.id });
    }
  }
  if (!rootScripts.ok || refusals.length > 0) {
    return {
      ok: false,
      reason: firstRefusal(
        rootScripts.ok ? refusals : [rootScripts.reason, ...refusals],
      ),
    };
  }
  return {
    ok: true,
    kind: 'multi-repo-root',
    root: {
      children,
      beforeSetupCommands: commandList(rootScripts.compiled, 'before-setup'),
      afterSetupCommands: commandList(rootScripts.compiled, 'after-setup'),
      beforeTeardownCommands: commandList(
        rootScripts.compiled,
        'before-teardown',
      ),
      afterTeardownCommands: commandList(
        rootScripts.compiled,
        'after-teardown',
      ),
      warnings: [...rootScripts.compiled.warnings, ...overrideWarnings],
    },
  };
}

function isEmptyArray(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const list: readonly unknown[] = value;
  return list.length === 0;
}

/**
 * Parse manifest text into the supported lifecycle subset. Failures are
 * exactly `{ ok: false, reason }`; the caller attaches the commit and hash
 * (see {@link buildCloudManifestSnapshot}). Order of refusal: malformed JSON,
 * not an object, unsupported version, then, for a root with the switch
 * closed, an own `repos` property (even an empty one), then the scripts.
 *
 * With the switch open, a root with a non-empty `repos` is a multi-repo root
 * (`kind: 'multi-repo-root'`), and `repos: []` is a single-repo manifest.
 */
export function parseCloudWorkspaceManifest(
  raw: string,
  options?: CloudManifestParseOptions &
    ({ multiRepo: false } | { role: 'child' }),
): CloudWorkspaceManifestParseResult;
export function parseCloudWorkspaceManifest(
  raw: string,
  options: CloudManifestParseOptions,
): CloudWorkspaceManifestMultiRepoParseResult;
export function parseCloudWorkspaceManifest(
  raw: string,
  options: CloudManifestParseOptions = SINGLE_REPO_ROOT,
): CloudWorkspaceManifestMultiRepoParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'invalid-json' };
  }
  if (!isRecord(parsed)) return { ok: false, reason: 'not-an-object' };
  if (parsed.version !== 1) {
    return { ok: false, reason: 'unsupported-version' };
  }
  if (options.role === 'root' && Object.hasOwn(parsed, 'repos')) {
    if (!options.multiRepo) {
      return { ok: false, reason: 'multi-repo-unsupported' };
    }
    if (!isEmptyArray(parsed.repos)) return readMultiRepoRoot(parsed);
  }
  return readScripts(
    parsed,
    options.role === 'child' ? options.scriptOverrides : undefined,
  );
}

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

function assertCommitSha(commitSha: string): void {
  if (!COMMIT_SHA.test(commitSha)) {
    throw new RangeError('Manifest snapshot requires a full commit SHA');
  }
}

/** SHA-256 hex of the raw manifest bytes (before any decoding). */
export function hashCloudManifestContent(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function freezeCommand(command: CloudManifestCommand): CloudManifestCommand {
  return Object.freeze({
    command: command.command,
    timeoutMs: command.timeoutMs,
    continueOnError: command.continueOnError,
    ...(command.cwd === undefined ? {} : { cwd: command.cwd }),
  });
}

function freezeWarning(warning: CloudManifestWarning): CloudManifestWarning {
  return Object.freeze({
    code: warning.code,
    scriptName: warning.scriptName,
    ...(warning.repoId === undefined ? {} : { repoId: warning.repoId }),
  });
}

function freezeRepo(repo: CloudManifestChildRepo): CloudManifestChildRepo {
  return Object.freeze({
    id: repo.id,
    name: repo.name,
    ownerLogin: repo.ownerLogin,
    repoName: repo.repoName,
  });
}

/** A fresh, deeply frozen snapshot: a stored revision must not drift. */
function freezeSnapshot(
  snapshot: CloudManifestSnapshot,
): CloudManifestSnapshot {
  const setupCommands = Object.freeze(
    snapshot.setupCommands.map(freezeCommand),
  );
  const teardownCommands = Object.freeze(
    snapshot.teardownCommands.map(freezeCommand),
  );
  const warnings = Object.freeze(snapshot.warnings.map(freezeWarning));
  if (snapshot.schemaVersion === 1) {
    return Object.freeze({
      schemaVersion: 1,
      commitSha: snapshot.commitSha,
      fileName: snapshot.fileName,
      hash: snapshot.hash,
      present: snapshot.present,
      setupCommands,
      teardownCommands,
      warnings,
    });
  }
  return Object.freeze({
    schemaVersion: 2,
    commitSha: snapshot.commitSha,
    fileName: snapshot.fileName,
    hash: snapshot.hash,
    present: snapshot.present,
    repos: Object.freeze(snapshot.repos.map(freezeRepo)),
    setupCommands,
    teardownCommands,
    warnings,
  });
}

/** The snapshot of a repository with no manifest at the commit. */
export function absentCloudManifestSnapshot(
  commitSha: string,
): CloudManifestSnapshot {
  assertCommitSha(commitSha);
  return freezeSnapshot({
    schemaVersion: CLOUD_MANIFEST_SNAPSHOT_SCHEMA_VERSION,
    commitSha,
    fileName: null,
    hash: null,
    present: false,
    setupCommands: [],
    teardownCommands: [],
    warnings: [],
  });
}

function presentSnapshot(
  commitSha: string,
  fileName: string,
  hash: string,
  scripts: CloudManifestScripts,
): CloudManifestSnapshot {
  return freezeSnapshot({
    schemaVersion: CLOUD_MANIFEST_SNAPSHOT_SCHEMA_VERSION,
    commitSha,
    fileName,
    hash,
    present: true,
    setupCommands: scripts.setupCommands,
    teardownCommands: scripts.teardownCommands,
    warnings: scripts.warnings,
  });
}

export type CloudManifestBuildResult =
  | { ok: true; snapshot: CloudManifestSnapshot }
  | {
      ok: false;
      reason: CloudManifestFailureReason;
      error: CloudRepositoryError;
    };

export type CloudManifestReadResult =
  | { ok: true; snapshot: CloudManifestSnapshot }
  | {
      ok: false;
      reason: CloudManifestReadFailureReason;
      error: CloudRepositoryError;
    };

function manifestFailure<Reason extends CloudManifestReadFailureReason>(
  reason: Reason,
  commitSha: string,
  hash: string | null,
): { ok: false; reason: Reason; error: CloudRepositoryError } {
  const details: CloudRepositoryErrorDetails =
    hash === null
      ? { manifestCommitSha: commitSha }
      : { manifestCommitSha: commitSha, manifestHash: hash };
  return {
    ok: false,
    reason,
    error: new CloudRepositoryError(cloudManifestFailureCode(reason), {
      details,
    }),
  };
}

export interface BuildCloudManifestSnapshotInput {
  commitSha: string;
  /** The candidate file name the bytes were read from. */
  fileName: string;
  bytes: Uint8Array;
}

/**
 * UTF-8 text of the raw bytes, or null when they are not UTF-8. A byte-order
 * mark is kept, so it fails JSON parsing as it does on desktop.
 */
function decodeManifest(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return null;
  }
}

/**
 * Hash the raw bytes, decode them as UTF-8, and compile the supported
 * single-repository subset. A failure carries the commit and hash as
 * `CloudRepositoryError` details; a missing hash can only mean the bytes
 * never existed.
 */
export function buildCloudManifestSnapshot(
  input: BuildCloudManifestSnapshotInput,
): CloudManifestBuildResult {
  const { commitSha, fileName, bytes } = input;
  assertCommitSha(commitSha);
  const hash = hashCloudManifestContent(bytes);
  const text = decodeManifest(bytes);
  if (text === null) return manifestFailure('invalid-json', commitSha, hash);
  const parsed = parseCloudWorkspaceManifest(text);
  if (!parsed.ok) return manifestFailure(parsed.reason, commitSha, hash);
  return {
    ok: true,
    snapshot: presentSnapshot(commitSha, fileName, hash, parsed),
  };
}

// ---------------------------------------------------------------------------
// Multi-repo composition
// ---------------------------------------------------------------------------

export interface ComposeCloudMultiRepoSnapshotInput {
  root: CloudManifestMultiRepoRoot;
  /** The root manifest's commit, file and hash. */
  commitSha: string;
  fileName: string;
  hash: string;
  /** Each child's own manifest by repo id; a missing id has no manifest. */
  childManifests: ReadonlyMap<string, CloudManifestScripts>;
  /** The brand's environment prefixes, primary first. */
  envPrefixes: readonly string[];
}

const ENV_PREFIX = /^[A-Z][A-Z0-9_]*$/;
const CHILD_REPO_ID_ENV_SUFFIX = 'WORKSPACE_CHILD_REPO_ID';
const CHILD_CWD_PREFIX = 'repos/';

function effectiveChildCommands(
  child: CloudManifestMultiRepoChild,
  name: CloudManifestChildScriptName,
  own: readonly CloudManifestCommand[],
): readonly CloudManifestCommand[] {
  const override = child.scriptOverrides[name];
  if (override === undefined) return own;
  return override === null ? [] : [override];
}

function isOverridden(
  child: CloudManifestMultiRepoChild,
  scriptName: string,
): boolean {
  return CHILD_SCRIPT_NAMES.some(
    (name) => name === scriptName && child.scriptOverrides[name] !== undefined,
  );
}

/**
 * Compose a multi-repo root and its children's manifests into one v2
 * snapshot for the root mount, in desktop's order. Setup: root
 * `before-setup`, each child's effective `setup` in manifest order, root
 * `after-setup`. Teardown, as desktop's archive teardown: root
 * `before-teardown`, each child's effective `teardown`, root
 * `after-teardown`. A child's
 * effective script is the root override when one is present, else its own.
 * Child commands run in `repos/<id>` with `<PREFIX>_WORKSPACE_CHILD_REPO_ID`
 * exported for every distinct brand prefix, as desktop's `setBrandEnv` sets
 * each candidate. Core runs the whole teardown list as one script, so a
 * total above its ceiling is refused, not truncated.
 */
export function composeCloudMultiRepoSnapshot(
  input: ComposeCloudMultiRepoSnapshotInput,
): CloudManifestBuildResult {
  const { root, commitSha, fileName, hash, childManifests } = input;
  assertCommitSha(commitSha);
  const prefixes = [...new Set(input.envPrefixes)];
  if (prefixes.length === 0 || !prefixes.every((p) => ENV_PREFIX.test(p))) {
    throw new RangeError('Multi-repo composition requires env prefixes');
  }

  const setupCommands: CloudManifestCommand[] = [...root.beforeSetupCommands];
  const teardownCommands: CloudManifestCommand[] = [
    ...root.beforeTeardownCommands,
  ];
  const warnings: CloudManifestWarning[] = [...root.warnings];
  for (const child of root.children) {
    // The id is interpolated into a shell command: never trust a caller's.
    if (!isCanopyJsonId(child.id)) {
      throw new RangeError('Multi-repo composition requires valid repo ids');
    }
    const exports = prefixes
      .map((prefix) => `${prefix}_${CHILD_REPO_ID_ENV_SUFFIX}=${child.id}`)
      .join(' ');
    const inChild = (command: CloudManifestCommand): CloudManifestCommand => ({
      command: `export ${exports}; ${command.command}`,
      timeoutMs: command.timeoutMs,
      continueOnError: false,
      cwd: `${CHILD_CWD_PREFIX}${child.id}`,
    });
    const own = childManifests.get(child.id);
    setupCommands.push(
      ...effectiveChildCommands(child, 'setup', own?.setupCommands ?? []).map(
        inChild,
      ),
    );
    teardownCommands.push(
      ...effectiveChildCommands(
        child,
        'teardown',
        own?.teardownCommands ?? [],
      ).map(inChild),
    );
    for (const warning of own?.warnings ?? []) {
      // An overridden script's own warning is about a script that never runs.
      if (
        warning.code === 'interactive-script-skipped' &&
        isOverridden(child, warning.scriptName)
      ) {
        continue;
      }
      warnings.push({ ...warning, repoId: child.id });
    }
  }
  setupCommands.push(...root.afterSetupCommands);
  teardownCommands.push(...root.afterTeardownCommands);

  const teardownTotalMs = teardownCommands.reduce(
    (total, command) => total + command.timeoutMs,
    CORE_TEARDOWN_OVERHEAD_MS,
  );
  if (teardownTotalMs > CORE_TEARDOWN_MAX_TOTAL_MS) {
    return manifestFailure('unsupported-script-option', commitSha, hash);
  }
  return {
    ok: true,
    snapshot: freezeSnapshot({
      schemaVersion: 2,
      commitSha,
      fileName,
      hash,
      present: true,
      repos: root.children,
      setupCommands,
      teardownCommands,
      warnings,
    }),
  };
}

// ---------------------------------------------------------------------------
// Stored snapshots
// ---------------------------------------------------------------------------

function readWarningCode(value: unknown): CloudRepositoryWarningCode | null {
  return CLOUD_REPOSITORY_WARNING_CODES.find((code) => code === value) ?? null;
}

function isChildCwd(value: unknown, childIds: ReadonlySet<string>): boolean {
  return (
    typeof value === 'string' &&
    value.startsWith(CHILD_CWD_PREFIX) &&
    childIds.has(value.slice(CHILD_CWD_PREFIX.length))
  );
}

/** A `cwd` must be `repos/<id>` of a listed child: v1 lists none. */
function readStoredCommands(
  value: unknown,
  maxTimeoutMs: number,
  childIds: ReadonlySet<string>,
): CloudManifestCommand[] | null {
  if (!Array.isArray(value)) return null;
  const entries: readonly unknown[] = value;
  const commands: CloudManifestCommand[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) return null;
    const { command, timeoutMs, continueOnError, cwd } = entry;
    if (
      typeof command !== 'string' ||
      command.trim().length === 0 ||
      typeof timeoutMs !== 'number' ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > maxTimeoutMs ||
      continueOnError !== false ||
      (Object.hasOwn(entry, 'cwd') && !isChildCwd(cwd, childIds))
    ) {
      return null;
    }
    commands.push({
      command,
      timeoutMs,
      continueOnError,
      ...(typeof cwd === 'string' ? { cwd } : {}),
    });
  }
  return commands;
}

/** A `repoId` must name a listed child: v1 lists none. */
function readStoredWarnings(
  value: unknown,
  maxWarnings: number,
  childIds: ReadonlySet<string>,
): CloudManifestWarning[] | null {
  if (!Array.isArray(value)) return null;
  const entries: readonly unknown[] = value;
  if (entries.length > maxWarnings) return null;
  const warnings: CloudManifestWarning[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) return null;
    const code = readWarningCode(entry.code);
    const { scriptName, repoId } = entry;
    if (code === null || typeof scriptName !== 'string') return null;
    if (!isScriptName(scriptName)) return null;
    if (
      Object.hasOwn(entry, 'repoId') &&
      !(typeof repoId === 'string' && childIds.has(repoId))
    ) {
      return null;
    }
    warnings.push({
      code,
      scriptName,
      ...(typeof repoId === 'string' ? { repoId } : {}),
    });
  }
  return warnings;
}

/** A v2 snapshot's children: 1 to 15, unique ids and repositories. */
function readStoredRepos(value: unknown): CloudManifestChildRepo[] | null {
  if (!Array.isArray(value)) return null;
  const entries: readonly unknown[] = value;
  if (entries.length === 0 || entries.length > CLOUD_MANIFEST_MAX_CHILD_REPOS) {
    return null;
  }
  const repos: CloudManifestChildRepo[] = [];
  const ids = new Set<string>();
  const fullNames = new Set<string>();
  for (const entry of entries) {
    if (!isRecord(entry)) return null;
    const { id, name, ownerLogin, repoName } = entry;
    if (
      !isCanopyJsonId(id) ||
      ids.has(id) ||
      typeof name !== 'string' ||
      name.trim().length === 0 ||
      typeof ownerLogin !== 'string' ||
      !isGitHubOwnerLogin(ownerLogin) ||
      typeof repoName !== 'string' ||
      !isGitHubRepositoryName(repoName)
    ) {
      return null;
    }
    const fullName = `${ownerLogin}/${repoName}`.toLowerCase();
    if (fullNames.has(fullName)) return null;
    ids.add(id);
    fullNames.add(fullName);
    repos.push({ id, name, ownerLogin, repoName });
  }
  return repos;
}

/**
 * Read a persisted snapshot back, failing closed: null for anything that is
 * not exactly what this module writes (including the invariants that an
 * absent manifest has no file, hash, commands or warnings and a present one
 * has a file name and hash; that v1 has no `repos`, `cwd` or `repoId`; and
 * that v2 is present, lists its children and only runs in their
 * directories). The result is a fresh frozen copy that carries only the
 * fields this module owns. This is how a retry replays the stored revision
 * without touching the branch or the file.
 */
export function parseCloudManifestSnapshot(
  value: unknown,
): CloudManifestSnapshot | null {
  if (!isRecord(value)) return null;
  const {
    schemaVersion,
    commitSha,
    fileName,
    hash,
    present,
    setupCommands,
    teardownCommands,
    warnings,
  } = value;
  if (
    (schemaVersion !== 1 && schemaVersion !== 2) ||
    typeof commitSha !== 'string' ||
    !COMMIT_SHA.test(commitSha) ||
    typeof present !== 'boolean'
  ) {
    return null;
  }
  let repos: CloudManifestChildRepo[] = [];
  if (schemaVersion === 2) {
    const stored = readStoredRepos(value.repos);
    if (stored === null || !present) return null;
    repos = stored;
  } else if (Object.hasOwn(value, 'repos')) {
    return null;
  }
  const childIds: ReadonlySet<string> = new Set(repos.map((repo) => repo.id));
  const setup = readStoredCommands(
    setupCommands,
    CLOUD_MANIFEST_MAX_TIMEOUT_SECONDS * 1000,
    childIds,
  );
  const teardown = readStoredCommands(
    teardownCommands,
    CLOUD_MANIFEST_MAX_TEARDOWN_TIMEOUT_SECONDS * 1000,
    childIds,
  );
  const storedWarnings = readStoredWarnings(
    warnings,
    schemaVersion === 1 ? CLOUD_MANIFEST_MAX_SCRIPTS : MULTI_REPO_MAX_WARNINGS,
    childIds,
  );
  if (setup === null || teardown === null || storedWarnings === null) {
    return null;
  }
  const teardownTotalMs = teardown.reduce(
    (total, command) => total + command.timeoutMs,
    CORE_TEARDOWN_OVERHEAD_MS,
  );
  if (teardownTotalMs > CORE_TEARDOWN_MAX_TOTAL_MS) return null;

  if (!present) {
    if (
      fileName !== null ||
      hash !== null ||
      setup.length > 0 ||
      teardown.length > 0 ||
      storedWarnings.length > 0
    ) {
      return null;
    }
    return freezeSnapshot({
      schemaVersion: CLOUD_MANIFEST_SNAPSHOT_SCHEMA_VERSION,
      commitSha,
      fileName: null,
      hash: null,
      present: false,
      setupCommands: [],
      teardownCommands: [],
      warnings: [],
    });
  }
  if (
    typeof fileName !== 'string' ||
    fileName.length === 0 ||
    fileName.length > SCRIPT_NAME_MAX_LENGTH ||
    hasControlCharacter(fileName) ||
    typeof hash !== 'string' ||
    !SHA256_HEX.test(hash)
  ) {
    return null;
  }
  const fields = {
    commitSha,
    fileName,
    hash,
    present: true,
    setupCommands: setup,
    teardownCommands: teardown,
    warnings: storedWarnings,
  };
  return freezeSnapshot(
    schemaVersion === 1
      ? { schemaVersion, ...fields }
      : { schemaVersion, repos, ...fields },
  );
}

// ---------------------------------------------------------------------------
// Reading from GitHub
// ---------------------------------------------------------------------------

export interface ReadCloudManifestSnapshotInput {
  /** The signed-in user's authorized GitHub token. */
  token: string;
  owner: string;
  repo: string;
  /** The resolved default-branch head; every read is pinned to it. */
  commitSha: string;
  /**
   * Candidate manifest file names in precedence order. Defaults to the
   * current brand's `storage.configFileNames` (which needs a request
   * context).
   */
  configFileNames?: readonly string[];
  /**
   * The multi-repo creation switch. Open, a root with a non-empty `repos`
   * reads as a multi-repo root instead of being refused.
   */
  multiRepo?: boolean;
  /**
   * Env prefixes returned with a multi-repo root for composition. Defaults to
   * the current brand's `environment.prefixes`.
   */
  envPrefixes?: readonly string[];
}

export type ReadCloudChildManifestInput = Omit<
  ReadCloudManifestSnapshotInput,
  'multiRepo' | 'envPrefixes'
> & { readonly scriptOverrides?: CloudManifestScriptOverrides };

/** A multi-repo root read at one commit, ready for its children's reads. */
export interface CloudManifestMultiRepoRootRead {
  ok: true;
  kind: 'multi-repo-root';
  commitSha: string;
  fileName: string;
  hash: string;
  envPrefixes: readonly string[];
  root: CloudManifestMultiRepoRoot;
}

export type CloudManifestMultiRepoReadResult =
  | CloudManifestReadResult
  | CloudManifestMultiRepoRootRead;

export type CloudChildManifestReadResult =
  | { ok: true; scripts: CloudManifestScripts }
  | {
      ok: false;
      reason: CloudManifestReadFailureReason;
      error: CloudRepositoryError;
    };

type ManifestFile =
  | { kind: 'absent' }
  | { kind: 'file'; fileName: string; bytes: Uint8Array }
  | { kind: CloudManifestFileFailureReason };

/**
 * Candidates are tried in order and the first that exists wins: only an
 * `absent` (404) candidate moves on to the next name, so a malformed
 * preferred file is never masked by a later one, and a directory, symlink,
 * oversized or oddly encoded entry is an invalid manifest rather than a
 * missing one.
 */
async function findManifestFile(
  input: ReadCloudChildManifestInput,
): Promise<ManifestFile> {
  const { token, owner, repo, commitSha } = input;
  assertCommitSha(commitSha);
  const fileNames =
    input.configFileNames ??
    (await getBrandForCurrentRequest()).storage.configFileNames;
  if (fileNames.length === 0) {
    throw new RangeError('Manifest candidates must not be empty');
  }

  for (const fileName of fileNames) {
    const content = await getRepositoryFileContent(
      token,
      owner,
      repo,
      fileName,
      commitSha,
    );
    switch (content.kind) {
      case 'absent':
        continue;
      case 'file':
        return { kind: 'file', fileName, bytes: content.bytes };
      case 'not-a-file':
      case 'unsupported-encoding':
      case 'too-large':
        return { kind: content.kind };
      default: {
        // Exhaustiveness guard: a new content kind is a compile error here,
        // and at run time it fails closed instead of being skipped like an
        // absent candidate.
        const unhandled: never = content;
        void unhandled;
        throw new TypeError('Unhandled repository file content kind');
      }
    }
  }
  return { kind: 'absent' };
}

const GITIGNORE_FILE = '.gitignore';
const GITIGNORE_REPOS_LINES: readonly string[] = [
  'repos/',
  '/repos/',
  'repos',
  '/repos',
];

function ignoresRepos(content: GitHubRepositoryFileContent): boolean {
  return (
    content.kind === 'file' &&
    new TextDecoder()
      .decode(content.bytes)
      .split('\n')
      .some((line) => GITIGNORE_REPOS_LINES.includes(line.trim()))
  );
}

/**
 * The root of a multi-repo project is expected to ignore `repos/`, where the
 * children are checked out; a missing or unreadable `.gitignore`, or one
 * without such a line, is a visible warning, never a refusal.
 */
async function readMultiRepoRootFile(
  input: ReadCloudManifestSnapshotInput,
  fileName: string,
  bytes: Uint8Array,
): Promise<CloudManifestMultiRepoReadResult> {
  const { token, owner, repo, commitSha } = input;
  const hash = hashCloudManifestContent(bytes);
  const text = decodeManifest(bytes);
  if (text === null) return manifestFailure('invalid-json', commitSha, hash);
  const parsed = parseCloudWorkspaceManifest(text, {
    multiRepo: true,
    role: 'root',
  });
  if (!parsed.ok) return manifestFailure(parsed.reason, commitSha, hash);
  if (!('kind' in parsed)) {
    return {
      ok: true,
      snapshot: presentSnapshot(commitSha, fileName, hash, parsed),
    };
  }

  const gitignore = await getRepositoryFileContent(
    token,
    owner,
    repo,
    GITIGNORE_FILE,
    commitSha,
  );
  const envPrefixes =
    input.envPrefixes ??
    (await getBrandForCurrentRequest()).environment.prefixes;
  const warning: CloudManifestWarning = {
    code: 'root-gitignore-missing-repos',
    scriptName: GITIGNORE_FILE,
  };
  return {
    ok: true,
    kind: 'multi-repo-root',
    commitSha,
    fileName,
    hash,
    envPrefixes,
    root: ignoresRepos(gitignore)
      ? parsed.root
      : { ...parsed.root, warnings: [warning, ...parsed.root.warnings] },
  };
}

/**
 * Read the manifest at one commit and compile its snapshot. No candidate at
 * all is a valid, empty snapshot. GitHub API errors propagate unchanged for
 * the caller to translate. Resolving the default branch head is the caller's
 * job. With `multiRepo`, a root with a non-empty `repos` returns the
 * multi-repo root (`kind: 'multi-repo-root'`) instead of a snapshot.
 */
export function readCloudManifestSnapshot(
  input: ReadCloudManifestSnapshotInput & { multiRepo?: false },
): Promise<CloudManifestReadResult>;
export function readCloudManifestSnapshot(
  input: ReadCloudManifestSnapshotInput,
): Promise<CloudManifestMultiRepoReadResult>;
export async function readCloudManifestSnapshot(
  input: ReadCloudManifestSnapshotInput,
): Promise<CloudManifestMultiRepoReadResult> {
  const { commitSha } = input;
  const file = await findManifestFile(input);
  if (file.kind === 'absent') {
    return { ok: true, snapshot: absentCloudManifestSnapshot(commitSha) };
  }
  if (file.kind !== 'file') return manifestFailure(file.kind, commitSha, null);
  return input.multiRepo === true
    ? readMultiRepoRootFile(input, file.fileName, file.bytes)
    : buildCloudManifestSnapshot({
        commitSha,
        fileName: file.fileName,
        bytes: file.bytes,
      });
}

const NO_SCRIPTS: CloudManifestScripts = Object.freeze({
  setupCommands: [],
  teardownCommands: [],
  warnings: [],
});

/**
 * Read a child repository's own manifest at one commit, probing the same
 * candidates as the root. It only contributes `setup` and `teardown`; its
 * `repos` is never followed. No candidate is a child without scripts.
 */
export async function readCloudChildManifest(
  input: ReadCloudChildManifestInput,
): Promise<CloudChildManifestReadResult> {
  const { commitSha } = input;
  const file = await findManifestFile(input);
  if (file.kind === 'absent') return { ok: true, scripts: NO_SCRIPTS };
  if (file.kind !== 'file') return manifestFailure(file.kind, commitSha, null);
  const hash = hashCloudManifestContent(file.bytes);
  const text = decodeManifest(file.bytes);
  if (text === null) return manifestFailure('invalid-json', commitSha, hash);
  const parsed = parseCloudWorkspaceManifest(text, {
    multiRepo: false,
    role: 'child',
    scriptOverrides: input.scriptOverrides,
  });
  if (!parsed.ok) return manifestFailure(parsed.reason, commitSha, hash);
  return {
    ok: true,
    scripts: {
      setupCommands: parsed.setupCommands,
      teardownCommands: parsed.teardownCommands,
      warnings: parsed.warnings,
    },
  };
}
