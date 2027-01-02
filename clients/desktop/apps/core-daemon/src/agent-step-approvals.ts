import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  resolve,
  sep,
} from 'node:path';
import {
  type ApprovalRepoRoot,
  approvalEvaluationContext,
  lessPermissiveApprovalMode,
} from '@canopy/core-runtime/node/agent/approvals';
import {
  APPROVAL_UNAVAILABLE_MESSAGE,
  APPROVAL_UNAVAILABLE_REASON,
  AgentHostRequestRefusedError,
  CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE,
  CLAUDE_WORKER_APPROVAL_FAILED_MESSAGE,
  type ClaudeWorkerApprovalSession,
  type ClaudeWorkerApprovalSessionInit,
  type ClaudeWorkerToolApprovalPort,
  type ClaudeWorkerToolDecision,
} from '@canopy/core-runtime/node/agent/host-requests';
import { validateId } from '@canopy/core-runtime/node/identifiers';
import { isJsonObject } from '@canopy/core-runtime/node/w5/file-store';
import {
  evaluateApproval,
  projectRunFileRefusal,
} from '@canopy/desktop-shared/lib/approval-engine';
import { createDataRootApprovalProtection } from '@canopy/desktop-shared/node/approvals/data-root-protection';
import { decideClaudeHostToolUse } from '@canopy/desktop-shared/node/claude/claude-worker/claude-host-tool-guard';
import {
  CANOPY_INJECTED_TOOL_REGISTRY,
  LEDGER_INJECTED_TOOL_KEYS,
} from '@canopy/execution-engine/lib/canopy-injected-tools';
import type {
  ApprovalCheck,
  ApprovalEvaluationContext,
  ApprovalMode,
  ApprovalRule,
} from '@canopy/protocol/approval-policy';
import {
  WORKER_AGENT_CLAUDE_WORKER_APPROVAL_SESSIONS_MAX,
  type WorkerAgentClaudeWorkerApprovalAllowance,
} from '@canopy/protocol/canopy-core';
import { isCertainWritePath, isFileRead } from './agent-claude-turn-approvals';
import { findPlacesBehind } from './agent-step-links';
import type {
  DaemonApprovalRuleSource,
  DaemonStepApprovalRules,
  DaemonStepApprovalRulesReader,
  DaemonStepWorkspaceState,
} from './approvals';
import { daemonApprovalCanopyJsonSource } from './canopy-json-source';

export const DAEMON_STEP_APPROVAL_CHECK_MS = 10_000;

export const DAEMON_STEP_APPROVAL_RULE_DENIED =
  'An approval rule denies this tool.';

export const DAEMON_STEP_APPROVAL_SAFETY_DENIED =
  'This command is blocked by a safety rule.';

export const DAEMON_STEP_APPROVAL_GAP_MESSAGES = {
  preferences_missing:
    "No preferences are saved on this computer yet, so unattended steps can't use tools. Save your approval settings once, then run the workflow again.",
  preferences_unreadable:
    "The tool was not run because preferences.json, in the data folder, can't be read. Repair the file or restore a copy of it, then run the workflow again.",
  global_rule_unreadable:
    "The tool was not run because an approval rule in preferences.json can't be read. Correct the rule in that file, then run the workflow again. Saving any setting removes the rule, so if it blocked something, add it again in Settings.",
  project_rules_unreadable:
    "The tool was not run because this project's approvals.json, in the data folder, can't be read in full. Repair the file or restore a copy of it, then run the workflow again.",
  repository_rules_unreadable:
    "The tool was not run because canopy.json in the project's repository can't be read. Repair the file, then run the workflow again.",
  repository_rule_unreadable:
    "The tool was not run because an approval rule in canopy.json, in the project's repository, can't be read. Correct or remove the rule, then run the workflow again.",
  project_unknown:
    "The tool was not run because this step's project isn't saved on this computer, so its approval rules aren't known. Choose a project that is on this computer for the workflow, then run it again.",
  project_unreadable:
    "The tool was not run because this project's workspace.json, in the data folder, can't be read or doesn't give a known project type. Repair the file or restore a copy of it, then run the workflow again.",
  repository_not_set:
    "The tool was not run because this project's workspace.json doesn't say where its repository is. Add the project again from its repository folder, then run the workflow there.",
  repository_missing:
    "The tool was not run because the project's repository folder can't be opened. Connect its drive or put the folder back, then run the workflow again.",
  repository_unconfirmed:
    "The tool was not run because Git couldn't find the top folder of the project's repository, so its canopy.json rules can't be checked. Make sure Git works in that folder, then run the workflow again.",
  repository_root_unsupported:
    "The tool was not run because canopy.json can't be looked up in the project's repository. This happens when the project folder is a submodule, a link or a bare repository, keeps its Git folder somewhere else, or is itself named worktrees. Use the main folder of a regular clone as the project, then run the workflow there.",
  repository_rules_in_worktree:
    "The tool was not run because this project is a Git worktree with its own canopy.json, but the main folder of its repository has none, so the rules in it aren't used. Add canopy.json to the main folder, then run the workflow again.",
  check_timed_out:
    "The tool was not run because reading the approval rules took too long. Check that the project's drive responds, then run the workflow again.",
  rules_unavailable:
    'The tool was not run because the saved approval rules could not be loaded. Restart the background service, then run the workflow again.',
} as const;

type StepRulesGap = keyof typeof DAEMON_STEP_APPROVAL_GAP_MESSAGES;

const WORKSPACE_GAPS: Record<
  Exclude<DaemonStepWorkspaceState, 'ok'>,
  StepRulesGap
> = {
  absent: 'project_unknown',
  unreadable: 'project_unreadable',
  no_repository: 'repository_not_set',
};

const UNREADABLE_GAPS: Record<DaemonApprovalRuleSource, StepRulesGap> = {
  project_rules: 'project_rules_unreadable',
  committed_rules: 'repository_rules_unreadable',
  preferences: 'preferences_unreadable',
  other_workspace: 'project_unknown',
};

export interface DaemonStepApprovalPortOptions {
  readonly dataRoot: string;
  readonly toolsNamespace: string;
  readonly readRules: DaemonStepApprovalRulesReader;
  readonly readTopFolder: (
    folder: string,
    signal: AbortSignal,
  ) => Promise<string>;
  readonly checkMs?: number;
  readonly neverHadApp?: () => Promise<boolean>;
  readonly guardsWhatRunsLater?: {
    readonly readHooksFolder: DaemonStepApprovalPortOptions['readTopFolder'];
  };
}

export const DAEMON_STEP_CLAUDE_LOADS_MESSAGE =
  "Claude loads .claude and .mcp.json, and what their links lead to, by itself, and nobody can be asked while the desktop app is closed, so the file wasn't changed. Leave it as it is and say what should change.";

export const DAEMON_STEP_CLAUDE_UNREADABLE_MESSAGE =
  "The file wasn't changed because a .claude folder here can't be checked in full for links. It can't be read, has links that go in circles or holds too much. Repair or shrink that folder, then run the workflow again.";

export const DAEMON_STEP_GIT_HOOKS_MESSAGE =
  "Git runs what is in this repository's hooks folder by itself, and nobody can be asked while the desktop app is closed, so the file wasn't changed. Leave it as it is and say what should change.";

export const DAEMON_STEP_GIT_HOOKS_UNREADABLE_MESSAGE =
  "The file wasn't changed because the hooks folder of its Git repository can't be found or checked in full. Make sure Git works in that folder and look at its core.hooksPath setting, then run the workflow again.";

const HUSKY_SCRIPTS_FOLDER = '_';
const CLAUDE_FOLDER = '.claude';
const CLAUDE_WORKTREES_FOLDER = 'worktrees';
const CLAUDE_SERVERS_FILE = '.mcp.json';

const ALLOWED: ClaudeWorkerToolDecision = { decision: 'allow' };

const NEEDS_PERSON: ClaudeWorkerToolDecision = {
  decision: 'deny',
  message: APPROVAL_UNAVAILABLE_MESSAGE,
  reason: APPROVAL_UNAVAILABLE_REASON,
};

function denied(message: string): ClaudeWorkerToolDecision {
  return { decision: 'deny', message };
}

function allowanceRules(
  allowances: readonly WorkerAgentClaudeWorkerApprovalAllowance[],
  server: string,
): ApprovalRule[] {
  const createdAt = new Date().toISOString();
  const allow = (target: ApprovalRule['target']): ApprovalRule => ({
    id: randomUUID(),
    behavior: 'allow',
    target,
    createdAt,
    origin: 'settings',
  });
  return [
    ...(allowances.includes('toolSearch')
      ? [allow({ kind: 'tool', toolName: 'ToolSearch' })]
      : []),
    ...(allowances.includes('reportStructuredResult')
      ? [allow({ kind: 'mcp', server, tool: 'ReportStructuredResult' })]
      : []),
    ...(allowances.includes('ledgerTools')
      ? LEDGER_INJECTED_TOOL_KEYS.map((key) =>
          allow({
            kind: 'mcp',
            server,
            tool: CANOPY_INJECTED_TOOL_REGISTRY[key].displayName,
          }),
        )
      : []),
  ];
}

function beforeAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = (): void =>
      reject(new Error('The approval check ended before it was decided.'));
    signal.addEventListener('abort', stop, { once: true });
    void work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', stop));
    if (signal.aborted) stop();
  });
}

const BARE_REPOSITORY_FILE = 'HEAD';
const COMMON_FOLDER_FILE = 'commondir';

interface GitEntry {
  readonly folder: string;
  readonly stats?: Stats;
}

async function nearestGitEntry(start: string): Promise<GitEntry | undefined> {
  for (let folder = start; ; folder = dirname(folder)) {
    try {
      return { folder, stats: await lstat(join(folder, '.git')) };
    } catch (error) {
      if (!isJsonObject(error) || error.code !== 'ENOENT') return { folder };
    }
    if (dirname(folder) === folder) return undefined;
  }
}

const GIT_FILE_TEXT = /^gitdir: (.+)[\r\n]*$/;
const COMMON_FOLDER_TEXT = /^(.+)[\r\n]*$/;

async function readNamedFolder(file: string, text: RegExp): Promise<string> {
  const target = (await stat(file)).isFile()
    ? text.exec(await readFile(file, 'utf8'))?.[1]
    : undefined;
  if (target === undefined) throw new Error('This file names no folder.');
  const pathWithLinksKept = isAbsolute(target)
    ? target
    : `${dirname(file)}${sep}${target}`;
  const folder = await realpath(pathWithLinksKept);
  if (!(await stat(folder)).isDirectory())
    throw new Error('This file names no folder.');
  return folder;
}

async function mayExist(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    return !(
      isJsonObject(error) &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    );
  }
}

async function readGitFolders({ folder }: GitEntry): Promise<string[]> {
  const entry = join(folder, '.git');
  const own = (await stat(entry)).isDirectory()
    ? await realpath(entry)
    : await readNamedFolder(entry, GIT_FILE_TEXT);
  const commonFile = join(own, COMMON_FOLDER_FILE);
  return (await mayExist(commonFile))
    ? [own, await readNamedFolder(commonFile, COMMON_FOLDER_TEXT)]
    : [own];
}

async function isRootOfGitEntry(
  root: string,
  { folder, stats }: GitEntry,
): Promise<boolean> {
  try {
    const realRoot = await realpath(root);
    if (stats?.isDirectory()) return folder === realRoot;
    if (!stats?.isFile()) return false;
    const gitFolder = await readNamedFolder(
      join(folder, '.git'),
      GIT_FILE_TEXT,
    );
    const worktrees = await realpath(join(realRoot, '.git', 'worktrees'));
    if (dirname(gitFolder) !== worktrees) return false;
    const config = await readFile(join(realRoot, '.git', 'config'), 'utf8');
    return /^\s*bare\s*=\s*false\s*$/m.test(config);
  } catch {
    return false;
  }
}

async function hasRuleFile(folder: string): Promise<boolean> {
  for (const path of daemonApprovalCanopyJsonSource.candidates(folder)) {
    try {
      await lstat(path);
      return true;
    } catch (error) {
      if (!isJsonObject(error) || error.code !== 'ENOENT') return true;
    }
  }
  return false;
}

interface GitFolderRange {
  readonly folder: string;
  readonly top: string;
}

interface StepRepository extends GitFolderRange {
  readonly root: string;
}

interface StepFolder extends GitFolderRange {
  readonly gitFolders: readonly string[] | undefined;
}

async function readStepFolder(cwd: string): Promise<StepFolder> {
  const folder = await realpath(cwd).catch(() => resolve(cwd));
  const entry = await nearestGitEntry(folder);
  if (!entry) return { folder, top: parse(folder).root, gitFolders: [] };
  const gitFolders = await readGitFolders(entry).catch(() => undefined);
  return { folder, top: entry.folder, gitFolders };
}

async function readStepRepository(
  { path, configured, confirmed }: ApprovalRepoRoot,
  readTopFolder: (folder: string) => Promise<string>,
): Promise<StepRulesGap | StepRepository> {
  let folder: string;
  try {
    folder = await realpath(configured);
  } catch {
    return 'repository_missing';
  }
  const entry = await nearestGitEntry(folder);
  if (!confirmed)
    return entry
      ? 'repository_unconfirmed'
      : { folder, top: parse(folder).root, root: folder };
  if (!entry || !(await isRootOfGitEntry(path, entry)))
    return 'repository_root_unsupported';
  try {
    const root = await realpath(path);
    const top = await readTopFolder(folder);
    if ((await realpath(top.replace(/[\r\n]+$/, ''))) !== entry.folder)
      return 'repository_root_unsupported';
    if ((await hasRuleFile(entry.folder)) && !(await hasRuleFile(root)))
      return 'repository_rules_in_worktree';
    return { folder, top: entry.folder, root };
  } catch {
    return 'repository_root_unsupported';
  }
}

function gitSources(
  { folder, top }: GitFolderRange,
  kind: ApprovalCheck['kind'],
): string[] {
  const sources: string[] = [];
  for (let level = folder; ; level = dirname(level)) {
    sources.push(join(level, '.git', '**'));
    if (kind === 'file-write') sources.push(join(level, BARE_REPOSITORY_FILE));
    if (level === top || level === dirname(level)) return sources;
  }
}

function repositoryRuleSources(
  repository: StepRepository,
  kind: ApprovalCheck['kind'],
): string[] {
  return [
    ...[repository.root, repository.top].flatMap((at) =>
      daemonApprovalCanopyJsonSource.candidates(at),
    ),
    ...gitSources(repository, kind),
  ];
}

const LOCALE_WITH_PLAIN_UNICODE_ORDER = 'en';
const LOOSEST_DISK_NAMES = new Intl.Collator(LOCALE_WITH_PLAIN_UNICODE_ORDER, {
  sensitivity: 'base',
});

function fileNames(path: string): string[] {
  return path
    .split(/[\\/]/)
    .map((name) => name.replace(/[. ]*(?::.*)?$/s, '').toUpperCase());
}

function mayBeSameName(first: string, second: string): boolean {
  return LOOSEST_DISK_NAMES.compare(first, second) === 0;
}

function mayMakeGitFolder(
  names: readonly string[],
  kind: ApprovalCheck['kind'],
): boolean {
  return (
    names.some((name) => mayBeSameName(name, '.git')) ||
    (kind === 'file-write' &&
      mayBeSameName(names[names.length - 1], BARE_REPOSITORY_FILE))
  );
}

function changeTargets(check: ApprovalCheck): string[] {
  const targets: readonly (string | undefined)[] =
    check.kind === 'file-write'
      ? [check.resolvedPath ?? check.path, check.resolvedNamePath]
      : check.kind === 'command'
        ? (check.resolvedPaths ?? [])
        : [];
  return targets.filter((path): path is string => path !== undefined);
}

function mayNameRuleSource(
  check: ApprovalCheck,
  sources: readonly string[],
): boolean {
  const paths = changeTargets(check).map((path) => fileNames(path));
  return (
    paths.some((path) => mayMakeGitFolder(path, check.kind)) ||
    mayBeInside(paths, sources)
  );
}

function mayBeInside(
  paths: readonly (readonly string[])[],
  folders: readonly string[],
): boolean {
  return folders.some((source) => {
    const names = fileNames(source.replace(/[\\/]\*\*$/, ''));
    return paths.some(
      (path) =>
        path.length >= names.length &&
        names.every((name, index) => mayBeSameName(name, path[index])),
    );
  });
}

interface FolderLevels {
  readonly levels: readonly string[];
  readonly repository: GitEntry | undefined;
}

async function readLevels(folder: string): Promise<FolderLevels> {
  const repository = await nearestGitEntry(folder);
  const home = repository
    ? undefined
    : await realpath(homedir()).catch(() => undefined);
  const levels: string[] = [];
  for (let level = folder; level !== home; level = dirname(level)) {
    levels.push(level);
    if (level === repository?.folder || level === dirname(level)) break;
  }
  return { levels, repository };
}

function readWrittenLevels(
  check: ApprovalCheck,
  { folder }: StepFolder,
): Promise<FolderLevels[]> {
  const folders = new Set([folder, ...changeTargets(check).map(dirname)]);
  return Promise.all(Array.from(folders, readLevels));
}

function findPlacesClaudeLoads(
  written: readonly FolderLevels[],
  stop: AbortSignal,
): Promise<string[]> {
  const levels = [...new Set(written.flatMap((each) => each.levels))];
  return findPlacesBehind(
    levels.flatMap((level) => [
      join(level, CLAUDE_FOLDER),
      join(level, CLAUDE_SERVERS_FILE),
    ]),
    stop,
    new Set(
      levels.map((level) =>
        join(level, CLAUDE_FOLDER, CLAUDE_WORKTREES_FOLDER),
      ),
    ),
  );
}

function mayChangeWhatClaudeLoads(
  check: ApprovalCheck,
  { folder }: StepFolder,
  places: readonly string[],
): boolean {
  const own = fileNames(folder);
  const paths = changeTargets(check).map((path) => fileNames(path));
  return (
    mayBeInside(paths, places) ||
    paths.some((path) =>
      (mayBeInside([path], [folder]) ? path.slice(own.length) : path).some(
        (name) =>
          mayBeSameName(name, CLAUDE_FOLDER) ||
          mayBeSameName(name, CLAUDE_SERVERS_FILE),
      ),
    )
  );
}

async function placesGitRuns(
  repository: GitEntry,
  readHooksFolder: DaemonStepApprovalPortOptions['readTopFolder'],
  stop: AbortSignal,
): Promise<string[]> {
  const top = repository.folder;
  const answer = (await readHooksFolder(top, stop)).replace(/\r?\n$/, '');
  if (answer === '') throw new Error('Git named no hooks folder.');
  const hooks = resolve(top, answer);
  const runsFilesOneLevelUp = basename(hooks) === HUSKY_SCRIPTS_FOLDER;
  return findPlacesBehind([runsFilesOneLevelUp ? dirname(hooks) : hooks], stop);
}

async function refusalOfGitHook(
  check: ApprovalCheck,
  written: readonly FolderLevels[],
  readHooksFolder: DaemonStepApprovalPortOptions['readTopFolder'],
  stop: AbortSignal,
): Promise<string | undefined> {
  const repositories = new Map(
    written.flatMap(({ repository }) =>
      repository ? [[repository.folder, repository] as const] : [],
    ),
  );
  try {
    const places = await Promise.all(
      Array.from(repositories.values(), (repository) =>
        placesGitRuns(repository, readHooksFolder, stop),
      ),
    );
    const paths = changeTargets(check).map((path) => fileNames(path));
    return mayBeInside(paths, places.flat())
      ? DAEMON_STEP_GIT_HOOKS_MESSAGE
      : undefined;
  } catch {
    return DAEMON_STEP_GIT_HOOKS_UNREADABLE_MESSAGE;
  }
}

async function refusalOfLaterUse(
  check: ApprovalCheck,
  step: StepFolder,
  readHooksFolder: DaemonStepApprovalPortOptions['readTopFolder'],
  stop: AbortSignal,
): Promise<string | undefined> {
  const written = await readWrittenLevels(check, step);
  const loaded = await findPlacesClaudeLoads(written, stop).catch(
    () => undefined,
  );
  if (mayChangeWhatClaudeLoads(check, step, loaded ?? []))
    return DAEMON_STEP_CLAUDE_LOADS_MESSAGE;
  if (!loaded) return DAEMON_STEP_CLAUDE_UNREADABLE_MESSAGE;
  return refusalOfGitHook(check, written, readHooksFolder, stop);
}

async function isGitFolder(folder: string): Promise<boolean> {
  if (!(await mayExist(join(folder, BARE_REPOSITORY_FILE)))) return false;
  const [common, objects, refs] = await Promise.all(
    [COMMON_FOLDER_FILE, 'objects', 'refs'].map((name) =>
      mayExist(join(folder, name)),
    ),
  );
  return common || (objects && refs);
}

async function namesPathInGitFolder(check: ApprovalCheck): Promise<boolean> {
  const folders = new Set<string>();
  for (const target of changeTargets(check))
    for (
      let folder = check.kind === 'command' ? target : dirname(target);
      !folders.has(folder);
      folder = dirname(folder)
    ) {
      folders.add(folder);
      if (await isGitFolder(folder)) return true;
    }
  return false;
}

function hasCertainTarget(check: ApprovalCheck): boolean {
  if (check.kind === 'file-write') return isCertainWritePath(check.path);
  return !(
    check.kind === 'tool' &&
    isFileRead(check) &&
    check.resolvedReadPath === undefined
  );
}

async function modeUnlessPreferencesAreLost(
  { preferencesSaved, stepMode, modeBeforeFirstSave }: DaemonStepApprovalRules,
  neverHadApp: DaemonStepApprovalPortOptions['neverHadApp'],
): Promise<ApprovalMode | undefined> {
  if (preferencesSaved) return stepMode;
  return (await neverHadApp?.().catch(() => false)) === true
    ? modeBeforeFirstSave
    : undefined;
}

function savedRulesGap(
  saved: DaemonStepApprovalRules,
  savedMode: ApprovalMode | undefined,
): StepRulesGap | undefined {
  if (saved.workspace !== 'ok') return WORKSPACE_GAPS[saved.workspace];
  const [unreadable] = saved.unreadable;
  if (unreadable) return UNREADABLE_GAPS[unreadable];
  if (savedMode === undefined) return 'preferences_missing';
  if (saved.globalRuleSkipped) return 'global_rule_unreadable';
  if (saved.repositoryRuleSkipped) return 'repository_rule_unreadable';
  return undefined;
}

type StepRulesGapLog = (
  workspaceId: string | undefined,
  gap: StepRulesGap | undefined,
) => void;

function createStepRulesGapLog(): StepRulesGapLog {
  const logged = new Map<string | undefined, StepRulesGap>();
  return (workspaceId, gap) => {
    if (logged.get(workspaceId) === gap) return;
    if (gap === undefined) {
      logged.delete(workspaceId);
      return;
    }
    logged.set(workspaceId, gap);
    process.stderr.write(
      `${JSON.stringify({
        level: 'warn',
        message: 'Unattended steps are refused every tool until this is fixed.',
        reason: gap,
        workspaceId,
      })}\n`,
    );
  };
}

function createStepPolicy(
  options: DaemonStepApprovalPortOptions,
  init: ClaudeWorkerApprovalSessionInit,
  logGap: StepRulesGapLog,
): (
  check: ApprovalCheck,
  stop: AbortSignal,
) => Promise<ClaudeWorkerToolDecision> {
  const { workspaceId, cwd } = init;
  const refusedFor = (
    gap: StepRulesGap,
    stop: AbortSignal,
  ): ClaudeWorkerToolDecision => {
    if (!stop.aborted) logGap(workspaceId, gap);
    return denied(DAEMON_STEP_APPROVAL_GAP_MESSAGES[gap]);
  };
  if (workspaceId === undefined)
    return (_check, stop) =>
      Promise.resolve(refusedFor('project_unknown', stop));
  const refusalWithoutApp = async (
    check: ApprovalCheck,
    step: StepFolder,
    stop: AbortSignal,
  ): Promise<string | undefined> =>
    options.guardsWhatRunsLater && check.kind === 'file-write'
      ? refusalOfLaterUse(
          check,
          step,
          options.guardsWhatRunsLater.readHooksFolder,
          stop,
        )
      : undefined;
  const session = allowanceRules(init.allowances, options.toolsNamespace);
  const protection = createDataRootApprovalProtection({
    dataRoot: options.dataRoot,
    cwd,
    projectPath: join(
      options.dataRoot,
      'workspaces',
      workspaceId,
      'approvals.json',
    ),
  });
  const deniesKeptUntilTheStepEnds = new Map<string, ApprovalRule>();
  let mode = init.mode;
  return async (check, stop) => {
    const [canonical, protectedFileWritePaths, protectedFileExemptPaths] =
      await Promise.all([
        protection.canonicalizeCheck(check),
        protection.protectedFileWritePaths(),
        protection.exemptFolders([]),
      ]);
    const saved = await options.readRules(workspaceId).catch(() => undefined);
    if (!saved) return refusedFor('rules_unavailable', stop);
    const savedMode = await modeUnlessPreferencesAreLost(
      saved,
      options.neverHadApp,
    );
    const gap = savedRulesGap(saved, savedMode);
    if (gap) return refusedFor(gap, stop);
    const repository =
      saved.repoRoot &&
      (await readStepRepository(saved.repoRoot, (folder) =>
        options.readTopFolder(folder, stop),
      ));
    if (typeof repository === 'string') return refusedFor(repository, stop);
    const step = await readStepFolder(cwd);
    const ruleSources = await protection.canonicalFileNames([
      ...gitSources(step, check.kind),
      ...(step.gitFolders ?? []).map((folder) => join(folder, '**')),
      ...(repository ? repositoryRuleSources(repository, check.kind) : []),
    ]);
    if (!stop.aborted) logGap(workspaceId, undefined);
    mode = lessPermissiveApprovalMode(mode, savedMode ?? 'ask');
    for (const rule of saved.project)
      if (rule.behavior === 'deny')
        deniesKeptUntilTheStepEnds.set(JSON.stringify(rule.target), rule);
    const context: ApprovalEvaluationContext = {
      ...approvalEvaluationContext({
        canonical,
        mode,
        rules: {
          session,
          project: [...saved.project, ...deniesKeptUntilTheStepEnds.values()],
          global: [...saved.global],
        },
        rulesUnreadable: false,
        protectedFileWritePaths,
        protectedFileWriteOnlyPaths: [],
      }),
      protectedFileExemptPaths,
    };
    const evaluation = evaluateApproval(canonical.check, context);
    switch (evaluation.outcome) {
      case 'allow': {
        if (!hasCertainTarget(canonical.check)) return NEEDS_PERSON;
        if (!step.gitFolders && !isFileRead(canonical.check))
          return NEEDS_PERSON;
        if (mayNameRuleSource(canonical.check, ruleSources))
          return NEEDS_PERSON;
        if (await namesPathInGitFolder(canonical.check)) return NEEDS_PERSON;
        const message = await refusalWithoutApp(canonical.check, step, stop);
        if (message !== undefined) return { ...NEEDS_PERSON, message };
        return evaluateApproval(canonical.check, {
          ...context,
          protectedFileWritePaths: [],
          protectedFileWriteOnlyPaths: ruleSources,
          protectedFileExemptPaths: [],
        }).outcome === 'allow'
          ? ALLOWED
          : NEEDS_PERSON;
      }
      case 'deny':
        return denied(
          evaluation.safety === true
            ? DAEMON_STEP_APPROVAL_SAFETY_DENIED
            : DAEMON_STEP_APPROVAL_RULE_DENIED,
        );
      default: {
        const message = projectRunFileRefusal(canonical.check, context);
        if (message === undefined) return NEEDS_PERSON;
        const later = await refusalWithoutApp(canonical.check, step, stop);
        return { ...NEEDS_PERSON, message: later ?? message };
      }
    }
  };
}

export function createDaemonStepApprovalPort(
  options: DaemonStepApprovalPortOptions,
): ClaudeWorkerToolApprovalPort {
  const live = new Set<string>();
  const lifetime = new AbortController();
  const logGap = createStepRulesGapLog();

  return {
    open(init, signal): Promise<ClaudeWorkerApprovalSession> {
      const { workerSessionId, cwd, planMode, workspaceId } = init;
      const refuse = (message: string): Promise<never> =>
        Promise.reject(new AgentHostRequestRefusedError(message));
      if (lifetime.signal.aborted || signal?.aborted)
        return refuse(CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE);
      if (!isAbsolute(cwd))
        return refuse('This step has no folder of its own to check against.');
      if (live.has(workerSessionId))
        return refuse('This step approval session is already open.');
      if (live.size >= WORKER_AGENT_CLAUDE_WORKER_APPROVAL_SESSIONS_MAX)
        return refuse('Too many step approval sessions are open.');
      try {
        if (workspaceId !== undefined) validateId(workspaceId, 'workspaceId');
      } catch {
        return refuse(
          'This step names no workspace the rules can be read for.',
        );
      }
      const decidePolicy = createStepPolicy(options, init, logGap);
      const ended = new AbortController();
      const over = AbortSignal.any([ended.signal, lifetime.signal]);
      live.add(workerSessionId);

      const session: ClaudeWorkerApprovalSession = {
        workerSessionId,
        async decide(call, callSignal): Promise<ClaudeWorkerToolDecision> {
          if (over.aborted)
            return denied(CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE);
          const timeout = AbortSignal.timeout(
            options.checkMs ?? DAEMON_STEP_APPROVAL_CHECK_MS,
          );
          const stop = AbortSignal.any([
            over,
            timeout,
            ...(callSignal ? [callSignal] : []),
          ]);
          const undecided = (): ClaudeWorkerToolDecision => {
            if (over.aborted)
              return denied(CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE);
            if (!timeout.aborted)
              return denied(CLAUDE_WORKER_APPROVAL_FAILED_MESSAGE);
            logGap(workspaceId, 'check_timed_out');
            return denied(DAEMON_STEP_APPROVAL_GAP_MESSAGES.check_timed_out);
          };
          const refusals: ClaudeWorkerToolDecision[] = [];
          try {
            const { hookSpecificOutput } = await beforeAbort(
              decideClaudeHostToolUse(
                {
                  check: async (check) => {
                    const decision = await decidePolicy(check, stop);
                    if (decision.decision === 'deny') refusals.push(decision);
                    return decision;
                  },
                  dispose: () => undefined,
                },
                {
                  tool_name: call.toolName,
                  tool_input: call.toolInput,
                  ...(call.toolUseId !== undefined && {
                    tool_use_id: call.toolUseId,
                  }),
                },
                { planMode, fullAccess: false, cwd },
              ),
              stop,
            );
            if (stop.aborted) return undecided();
            const [refusal] = refusals;
            if (refusal) return refusal;
            return hookSpecificOutput.permissionDecision === 'allow'
              ? ALLOWED
              : denied(
                  hookSpecificOutput.permissionDecisionReason ??
                    CLAUDE_WORKER_APPROVAL_FAILED_MESSAGE,
                );
          } catch {
            return undecided();
          }
        },
        close(): Promise<void> {
          if (!ended.signal.aborted) {
            ended.abort();
            live.delete(workerSessionId);
          }
          return Promise.resolve();
        },
      };
      return Promise.resolve(session);
    },
    close(): void {
      lifetime.abort();
      live.clear();
    },
  };
}
