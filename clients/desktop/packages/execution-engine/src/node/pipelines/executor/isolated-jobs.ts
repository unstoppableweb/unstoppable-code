import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, promises as fsp } from 'node:fs';
import path from 'node:path';
import { isPathInside } from '@canopy/execution-engine/node/lib/path-safety';
import type {
  JobResult,
  MatrixContext,
  NormalizedJob,
  PipelineInputValue,
  PipelineJsonValue,
  ReportOutputs,
  StepResult,
} from '@canopy/execution-engine/types/pipeline';
import type {
  CanopyEventData,
  ExpressionCanopyContext,
  ExpressionNeedsState,
} from './execution-context';
import {
  isExecutionFailureCode,
  isExecutionFailureOrigin,
} from './execution-failure';
import { runJob, type RunJobOptions } from './job-runner';
import { createPendingStep } from './retry-utils';

export const ISOLATED_JOB_MAX_FILES = 1_000;
export const ISOLATED_JOB_MAX_FILE_BYTES = 64 * 1024 * 1024;

interface PipelineIsolatedJobRoots {
  readonly workspace: string;
  readonly executionsDir: string;
  readonly tempRootDir: string;
  readonly outputDir: string;
}

const WIRE_ROOTS: PipelineIsolatedJobRoots = {
  workspace: 'isolated-root:workspace',
  executionsDir: 'isolated-root:executions',
  tempRootDir: 'isolated-root:temp',
  outputDir: 'isolated-root:output',
};

export interface PipelineIsolatedJobFile {
  readonly path: string;
  readonly contentBase64: string;
  readonly executable?: true;
}

export interface PipelineIsolatedJobRequest {
  readonly version: 1;
  readonly executionId: string;
  readonly jobId: string;
  readonly logicalJobId: string;
  readonly commit: string;
  readonly job: NormalizedJob;
  readonly matrix?: MatrixContext;
  readonly cwd: string;
  readonly needs: Record<string, ExpressionNeedsState>;
  readonly inputs: Record<string, PipelineInputValue>;
  readonly env: Record<string, string>;
  readonly canopy?: ExpressionCanopyContext;
  readonly files: readonly PipelineIsolatedJobFile[];
}

export type PipelineIsolatedJobOutcome =
  | {
      readonly kind: 'completed';
      readonly job: JobResult;
      readonly files: readonly PipelineIsolatedJobFile[];
    }
  | { readonly kind: 'unavailable'; readonly reason: string };

export interface PipelineIsolatedJobPort {
  run(
    request: PipelineIsolatedJobRequest,
    signal: AbortSignal,
  ): Promise<PipelineIsolatedJobOutcome>;
}

export interface PipelineIsolatedJobVariantSource {
  request(
    jobId: string,
    signal: AbortSignal,
  ): Promise<PipelineIsolatedJobRequest>;
  report(
    jobId: string,
    outcome: Extract<PipelineIsolatedJobOutcome, { kind: 'completed' }>,
    signal: AbortSignal,
  ): Promise<void>;
}

type RootPair = readonly [from: string, to: string];

const ROOT_KEYS = [
  'workspace',
  'executionsDir',
  'tempRootDir',
  'outputDir',
] as const;

function resolvedRoots(
  roots: PipelineIsolatedJobRoots,
): PipelineIsolatedJobRoots {
  return {
    workspace: path.resolve(roots.workspace),
    executionsDir: path.resolve(roots.executionsDir),
    tempRootDir: path.resolve(roots.tempRootDir),
    outputDir: path.resolve(roots.outputDir),
  };
}

function rootPairs(
  from: PipelineIsolatedJobRoots,
  to: PipelineIsolatedJobRoots,
): readonly RootPair[] {
  return ROOT_KEYS.map((key): RootPair => [from[key], to[key]]).sort(
    (left, right) => right[0].length - left[0].length,
  );
}

function movePaths(value: string, pairs: readonly RootPair[]): string {
  let moved = value;
  for (const [from, to] of pairs) {
    if (from === to || !moved.includes(from)) continue;
    const pattern = new RegExp(
      `${escapeRegExp(from)}(?=${escapeRegExp(path.sep)}|[\\s"'\`,;)\\]}>|]|$)`,
      'g',
    );
    moved = moved.replace(pattern, () => to);
  }
  return moved;
}

function moveRecord(
  record: Readonly<Record<string, string>>,
  pairs: readonly RootPair[],
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [
      key,
      movePaths(value, pairs),
    ]),
  );
}

function moveInput(
  value: PipelineInputValue,
  pairs: readonly RootPair[],
): PipelineInputValue {
  if (typeof value === 'string') return movePaths(value, pairs);
  if (Array.isArray(value)) return value.map((item) => moveInput(item, pairs));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, moveInput(item, pairs)]),
    );
  }
  return value;
}

function moveMatrix(
  matrix: MatrixContext,
  pairs: readonly RootPair[],
): MatrixContext {
  const move = (value: PipelineJsonValue): PipelineJsonValue => {
    if (typeof value === 'string') return movePaths(value, pairs);
    if (Array.isArray(value)) return value.map(move);
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, move(item)]),
      );
    }
    return value;
  };
  return Object.fromEntries(
    Object.entries(matrix).map(([key, value]) => [key, move(value)]),
  );
}

function moveInputs(
  inputs: Readonly<Record<string, PipelineInputValue>>,
  pairs: readonly RootPair[],
): Record<string, PipelineInputValue> {
  return Object.fromEntries(
    Object.entries(inputs).map(([key, value]) => [
      key,
      moveInput(value, pairs),
    ]),
  );
}

function moveNeeds(
  needs: Readonly<Record<string, ExpressionNeedsState>>,
  pairs: readonly RootPair[],
): Record<string, ExpressionNeedsState> {
  return Object.fromEntries(
    Object.entries(needs).map(([jobId, state]) => [
      jobId,
      {
        ...state,
        outputs: moveRecord(state.outputs, pairs),
        ...(state.children
          ? {
              children: state.children.map((child) => ({
                ...child,
                matrix: moveMatrix(child.matrix, pairs),
                outputs: moveRecord(child.outputs, pairs),
              })),
            }
          : {}),
      },
    ]),
  );
}

function moveReportOutputs(
  outputs: ReportOutputs | undefined,
  pairs: readonly RootPair[],
): ReportOutputs | undefined {
  if (!outputs) return undefined;
  return {
    ...(outputs.report_file === undefined
      ? {}
      : { report_file: movePaths(outputs.report_file, pairs) }),
    ...(outputs.report_json_file === undefined
      ? {}
      : { report_json_file: movePaths(outputs.report_json_file, pairs) }),
  };
}

function moveStep(step: StepResult, pairs: readonly RootPair[]): StepResult {
  const reportOutputs = moveReportOutputs(step.report_outputs, pairs);
  return {
    status: step.status,
    ...(step.conclusion === undefined ? {} : { conclusion: step.conclusion }),
    ...(step.outcome === undefined ? {} : { outcome: step.outcome }),
    outputs: moveRecord(step.outputs, pairs),
    dynamic_env: moveRecord(step.dynamic_env, pairs),
    ...(step.started_at === undefined ? {} : { started_at: step.started_at }),
    ...(step.completed_at === undefined
      ? {}
      : { completed_at: step.completed_at }),
    ...(step.exit_code === undefined ? {} : { exit_code: step.exit_code }),
    ...(step.error === undefined
      ? {}
      : { error: movePaths(step.error, pairs) }),
    ...(isExecutionFailureOrigin(step.failure_origin)
      ? { failure_origin: step.failure_origin }
      : {}),
    ...(isExecutionFailureCode(step.failure_code)
      ? { failure_code: step.failure_code }
      : {}),
    ...(step.bot_mode_block === undefined
      ? {}
      : { bot_mode_block: step.bot_mode_block }),
    ...(step.log_file === undefined
      ? {}
      : { log_file: movePaths(step.log_file, pairs) }),
    ...(step.resolved_run === undefined
      ? {}
      : { resolved_run: movePaths(step.resolved_run, pairs) }),
    ...(step.log_format_hint === undefined
      ? {}
      : { log_format_hint: step.log_format_hint }),
    ...(step.agent_provider === undefined
      ? {}
      : { agent_provider: step.agent_provider }),
    ...(step.agent_harness === undefined
      ? {}
      : { agent_harness: step.agent_harness }),
    ...(step.agent_account_type === undefined
      ? {}
      : { agent_account_type: step.agent_account_type }),
    ...(step.agent_model === undefined
      ? {}
      : { agent_model: step.agent_model }),
    ...(step.pause_requested === undefined
      ? {}
      : { pause_requested: step.pause_requested }),
    ...(reportOutputs ? { report_outputs: reportOutputs } : {}),
  };
}

function moveSteps(
  steps: Readonly<Record<string, StepResult>>,
  pairs: readonly RootPair[],
): Record<string, StepResult> {
  return Object.fromEntries(
    Object.entries(steps).map(([id, step]) => [id, moveStep(step, pairs)]),
  );
}

function moveJob(job: JobResult, pairs: readonly RootPair[]): JobResult {
  const reportOutputs = moveReportOutputs(job.report_outputs, pairs);
  return {
    status: job.status,
    ...(job.conclusion === undefined ? {} : { conclusion: job.conclusion }),
    ...(job.outcome === undefined ? {} : { outcome: job.outcome }),
    steps: moveSteps(job.steps, pairs),
    outputs: moveRecord(job.outputs, pairs),
    ...(job.started_at === undefined ? {} : { started_at: job.started_at }),
    ...(job.completed_at === undefined
      ? {}
      : { completed_at: job.completed_at }),
    retry_count: job.retry_count ?? 0,
    retry_history: (job.retry_history ?? []).map((attempt) => ({
      ...attempt,
      steps: moveSteps(attempt.steps, pairs),
      ...(attempt.iteration_history
        ? {
            iteration_history: attempt.iteration_history.map((snapshot) => ({
              ...snapshot,
              steps: moveSteps(snapshot.steps, pairs),
            })),
          }
        : {}),
    })),
    iteration_count: job.iteration_count ?? 1,
    ...(job.iteration_history
      ? {
          iteration_history: job.iteration_history.map((snapshot) => ({
            ...snapshot,
            steps: moveSteps(snapshot.steps, pairs),
          })),
        }
      : {}),
    ...(reportOutputs ? { report_outputs: reportOutputs } : {}),
  };
}

function moveEvent(
  event: CanopyEventData,
  pairs: readonly RootPair[],
): CanopyEventData {
  return {
    ...(event.plan_ready
      ? {
          plan_ready: {
            ...event.plan_ready,
            plan_path: movePaths(event.plan_ready.plan_path, pairs),
          },
        }
      : {}),
    ...(event.task_ready
      ? {
          task_ready: {
            task_path: movePaths(event.task_ready.task_path, pairs),
            plan_path: movePaths(event.task_ready.plan_path, pairs),
          },
        }
      : {}),
  };
}

function eventPaths(event: CanopyEventData): string[] {
  return [
    event.plan_ready?.plan_path,
    event.task_ready?.task_path,
    event.task_ready?.plan_path,
  ].filter((value): value is string => value !== undefined && value !== '');
}

function portableCanopy(
  canopy: ExpressionCanopyContext | undefined,
  pairs: readonly RootPair[],
): ExpressionCanopyContext | undefined {
  if (!canopy) return undefined;
  return {
    event_name: canopy.event_name,
    event: moveEvent(canopy.event, pairs),
    project_id: canopy.project_id,
    task_id: canopy.task_id,
    owner: canopy.owner,
    initiator: canopy.initiator,
  };
}

function* stringsOf(value: unknown): Generator<string> {
  if (typeof value === 'string') {
    yield value;
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = undefined;
      }
      if (parsed !== undefined) yield* stringsOf(parsed);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) yield* stringsOf(item);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) yield* stringsOf(item);
  }
}

async function existingAncestor(folder: string): Promise<string> {
  let current = path.resolve(folder);
  for (;;) {
    const real = await fsp.realpath(current).catch(() => null);
    if (real !== null) return real;
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

function realFolders(bases: readonly string[]): Promise<string[]> {
  return Promise.all(
    bases.map((base) => fsp.realpath(base).catch(() => path.resolve(base))),
  );
}

function fileRoots(roots: PipelineIsolatedJobRoots): readonly string[] {
  return [roots.executionsDir, roots.tempRootDir, roots.outputDir];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function* pathsIn(text: string, bases: readonly string[]): Generator<string> {
  const trimmed = text.trim();
  if (path.isAbsolute(trimmed)) yield trimmed;
  for (const base of bases) {
    const pattern = new RegExp(
      `${escapeRegExp(base)}${escapeRegExp(path.sep)}[^\\s"'\`<>|;,()\\[\\]{}]+`,
      'g',
    );
    for (const match of text.matchAll(pattern)) yield match[0];
  }
}

function textOf(content: Buffer): string | null {
  if (content.includes(0)) return null;
  const text = content.toString('utf8');
  return Buffer.from(text, 'utf8').equals(content) ? text : null;
}

function moveContent(content: Buffer, pairs: readonly RootPair[]): Buffer {
  const text = textOf(content);
  return text === null ? content : Buffer.from(movePaths(text, pairs), 'utf8');
}

class FileBudget {
  private count = 0;
  private bytes = 0;

  takeAll(files: readonly PipelineIsolatedJobFile[]): void {
    for (const file of files)
      this.take(Buffer.byteLength(file.contentBase64, 'base64'));
  }

  take(size: number): void {
    this.count += 1;
    this.bytes += size;
    if (this.count > ISOLATED_JOB_MAX_FILES) {
      throw new Error(
        `A read-only job's variant can carry at most ${String(ISOLATED_JOB_MAX_FILES)} files`,
      );
    }
    if (this.bytes > ISOLATED_JOB_MAX_FILE_BYTES) {
      throw new Error(
        `A read-only job's variant can carry at most ${String(ISOLATED_JOB_MAX_FILE_BYTES / (1024 * 1024))} MiB of files`,
      );
    }
  }
}

type SkipFile = (filePath: string) => Promise<boolean>;

async function addFile(
  filePath: string,
  files: Map<string, PipelineIsolatedJobFile>,
  budget: FileBudget,
  realBases: readonly string[],
  skip: SkipFile | undefined,
): Promise<void> {
  if (files.has(filePath)) return;
  const stat = await fsp.lstat(filePath).catch(() => null);
  if (!stat) return;
  if (stat.isDirectory()) {
    for (const entry of await fsp.readdir(filePath)) {
      await addFile(path.join(filePath, entry), files, budget, realBases, skip);
    }
    return;
  }
  if (!stat.isFile()) return;
  const real = await fsp.realpath(filePath).catch(() => null);
  if (real === null || !realBases.some((base) => isPathInside(base, real)))
    return;
  if (skip && (await skip(filePath))) return;
  budget.take(stat.size);
  files.set(filePath, {
    path: filePath,
    contentBase64: (await fsp.readFile(filePath)).toString('base64'),
    ...((stat.mode & 0o111) !== 0 ? { executable: true } : {}),
  });
}

async function collectFiles(
  value: unknown,
  roots: PipelineIsolatedJobRoots,
  toWire: readonly RootPair[],
  walkFolders: readonly string[],
  skip?: SkipFile,
): Promise<PipelineIsolatedJobFile[]> {
  const files = new Map<string, PipelineIsolatedJobFile>();
  const budget = new FileBudget();
  const bases = fileRoots(roots);
  const realBases = await realFolders(bases);
  const candidates = new Set<string>();
  for (const text of stringsOf(value)) {
    for (const candidate of pathsIn(text, bases)) candidates.add(candidate);
  }
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (!bases.some((base) => isPathInside(base, resolved))) continue;
    if (
      bases.some((base) => path.resolve(base) === resolved) &&
      !walkFolders.some((folder) => path.resolve(folder) === resolved)
    )
      continue;
    await addFile(resolved, files, budget, realBases, skip);
  }
  return [...files.values()].map((file) => ({
    ...file,
    path: movePaths(file.path, toWire),
    contentBase64: moveContent(
      Buffer.from(file.contentBase64, 'base64'),
      toWire,
    ).toString('base64'),
  }));
}

async function writeFiles(
  files: readonly PipelineIsolatedJobFile[],
  pairs: readonly RootPair[],
  roots: PipelineIsolatedJobRoots,
): Promise<void> {
  const bases = fileRoots(roots);
  const budget = new FileBudget();
  for (const file of files) {
    const target = path.resolve(movePaths(file.path, pairs));
    if (
      !bases.some(
        (base) => isPathInside(base, target) && target !== path.resolve(base),
      )
    ) {
      throw new Error(
        "A read-only job's variant sent a file outside the run's folders",
      );
    }
    const content = moveContent(
      Buffer.from(file.contentBase64, 'base64'),
      pairs,
    );
    budget.take(content.byteLength);
    const realBases = await realFolders(bases);
    const ancestor = await existingAncestor(path.dirname(target));
    if (
      !realBases.some(
        (base) => isPathInside(base, ancestor) || isPathInside(ancestor, base),
      )
    ) {
      throw new Error(
        "A read-only job's variant sent a file outside the run's folders",
      );
    }
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const folder = await fsp.realpath(path.dirname(target));
    if (!realBases.some((base) => isPathInside(base, folder))) {
      throw new Error(
        "A read-only job's variant sent a file outside the run's folders",
      );
    }
    const destination = path.join(folder, path.basename(target));
    const mode = file.executable ? 0o700 : 0o600;
    const existing = await fsp.lstat(destination).catch(() => null);
    if (
      existing?.isFile() &&
      ((existing.mode & 0o111) !== 0) === (file.executable === true)
    ) {
      const current = await fsp.readFile(destination).catch(() => null);
      if (current?.equals(content)) continue;
    }
    const temporary = path.join(
      folder,
      `.${path.basename(target)}.${randomUUID()}.isolated`,
    );
    const handle = await fsp.open(
      temporary,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        fsConstants.O_NOFOLLOW,
      mode,
    );
    try {
      await handle.writeFile(content);
      await handle.chmod(mode);
    } finally {
      await handle.close();
    }
    await fsp.rename(temporary, destination);
  }
}

function git(cwd: string, args: readonly string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', cwd, ...args],
      {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      },
      (error, stdout) => resolve(error ? null : stdout),
    );
  });
}

interface WorkspaceState {
  readonly root: string;
  readonly commit: string;
  readonly changes: readonly string[];
}

async function workspaceState(
  cwd: string,
  runFolders: readonly string[],
): Promise<WorkspaceState | null> {
  const root = (await git(cwd, ['rev-parse', '--show-toplevel']))?.trim();
  const commit = (await git(cwd, ['rev-parse', '--verify', 'HEAD']))?.trim();
  const status = await git(cwd, [
    'status',
    '--porcelain=v1',
    '-z',
    '--no-renames',
    '--untracked-files=all',
  ]);
  if (!root || !commit || status === null) return null;
  const changes = status
    .split('\0')
    .filter((entry) => entry.length > 3)
    .filter(
      (entry) =>
        !runFolders.some((folder) =>
          isPathInside(folder, path.join(root, entry.slice(3))),
        ),
    )
    .sort();
  return { root, commit, changes };
}

function sameChanges(left: WorkspaceState, right: WorkspaceState): boolean {
  return (
    left.changes.length === right.changes.length &&
    left.changes.every((change, index) => change === right.changes[index])
  );
}

function failedJob(
  options: RunJobOptions,
  message: string,
  conclusion: 'failure' | 'cancelled',
): JobResult {
  const now = new Date().toISOString();
  const [first, ...rest] = options.job.steps;
  const steps: Record<string, StepResult> = {};
  if (first) {
    steps[first.id] = {
      status: conclusion,
      conclusion,
      outcome: conclusion,
      outputs: {},
      dynamic_env: {},
      ...(conclusion === 'failure' ? { error: message } : {}),
      completed_at: now,
    };
  }
  for (const step of rest) {
    steps[step.id] =
      conclusion === 'failure'
        ? createPendingStep()
        : {
            status: 'cancelled',
            conclusion: 'cancelled',
            outcome: 'cancelled',
            outputs: {},
            dynamic_env: {},
            completed_at: now,
          };
  }
  Object.assign(options.jobResult, {
    status: conclusion,
    conclusion: toleratedConclusion(options, conclusion),
    outcome: conclusion,
    steps,
    outputs: {},
    completed_at: now,
  });
  return options.jobResult;
}

function toleratedConclusion(
  options: RunJobOptions,
  outcome: 'failure' | 'cancelled',
): 'success' | 'failure' | 'cancelled' {
  return outcome === 'failure' && options.job.continue_on_error
    ? 'success'
    : outcome;
}

function jobDefinition(job: NormalizedJob): NormalizedJob {
  return {
    name: job.name,
    needs: job.needs,
    ...(job.if === undefined ? {} : { if: job.if }),
    ...(job.env === undefined ? {} : { env: job.env }),
    ...(job.outputs === undefined ? {} : { outputs: job.outputs }),
    timeout_minutes: job.timeout_minutes,
    max_retries: job.max_retries,
    ...(job.max_iterations === undefined
      ? {}
      : { max_iterations: job.max_iterations }),
    ...(job.max_iterations_expression === undefined
      ? {}
      : { max_iterations_expression: job.max_iterations_expression }),
    continue_on_error: job.continue_on_error,
    ...(job.continue_on_error_expression === undefined
      ? {}
      : { continue_on_error_expression: job.continue_on_error_expression }),
    ...(job.isolation === undefined ? {} : { isolation: job.isolation }),
    steps: job.steps,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runIsolatedJob(
  options: RunJobOptions,
  port: PipelineIsolatedJobPort,
  run: { readonly outputDir: string; readonly logicalJobId: string },
): Promise<JobResult> {
  const workspace = await workspaceState(options.repoPath ?? options.cwd, [
    options.runtime.executionsDir,
    options.runtime.tempRootDir,
    run.outputDir,
  ]);
  if (!workspace || workspace.changes.length > 0) return runJob(options);

  const roots = resolvedRoots({
    workspace: workspace.root,
    executionsDir: options.runtime.executionsDir,
    tempRootDir: options.runtime.tempRootDir,
    outputDir: run.outputDir,
  });
  const toWire = rootPairs(roots, WIRE_ROOTS);
  const fromWire = rootPairs(WIRE_ROOTS, roots);
  const reachable = [roots.workspace, ...fileRoots(roots)];
  const eventFiles = options.canopy ? eventPaths(options.canopy.event) : [];
  if (
    eventFiles.some(
      (file) =>
        !reachable.some((root) => isPathInside(root, path.resolve(file))),
    )
  )
    return runJob(options);
  let files: PipelineIsolatedJobFile[];
  try {
    const named = await collectFiles(
      {
        needs: options.needs,
        inputs: options.inputs,
        matrix: options.matrix,
        event: eventFiles,
      },
      roots,
      toWire,
      fileRoots(roots),
    );
    const fromEnv = await collectFiles(options.env, roots, toWire, []);
    const byPath = new Map(named.map((file) => [file.path, file]));
    for (const file of fromEnv) byPath.set(file.path, file);
    files = [...byPath.values()];
    new FileBudget().takeAll(files);
  } catch {
    return runJob(options);
  }
  const pristine = structuredClone(options.jobResult);
  options.jobResult.started_at ??= new Date().toISOString();
  options.jobResult.status = 'running';
  options.jobResult.completed_at = undefined;
  options.jobResult.steps = Object.fromEntries(
    options.job.steps.map((step) => [step.id, createPendingStep()]),
  );
  options.jobResult.outputs = {};
  await options.saveState();

  let outcome: PipelineIsolatedJobOutcome;
  try {
    const canopy = portableCanopy(options.canopy, toWire);
    outcome = await port.run(
      {
        version: 1,
        executionId: options.executionId,
        jobId: options.jobId,
        logicalJobId: run.logicalJobId,
        commit: workspace.commit,
        job: jobDefinition(options.job),
        ...(options.matrix
          ? { matrix: moveMatrix(options.matrix, toWire) }
          : {}),
        cwd: movePaths(
          await fsp
            .realpath(options.cwd)
            .catch(() => path.resolve(options.cwd)),
          toWire,
        ),
        needs: moveNeeds(options.needs, toWire),
        inputs: moveInputs(options.inputs, toWire),
        env: moveRecord(options.env, toWire),
        ...(canopy ? { canopy } : {}),
        files,
      },
      options.signal,
    );
  } catch (error) {
    const result = options.signal.aborted
      ? failedJob(options, '', 'cancelled')
      : failedJob(
          options,
          `The read-only job's sandbox failed: ${errorMessage(error)}`,
          'failure',
        );
    await options.saveState();
    return result;
  }

  if (outcome.kind === 'unavailable') {
    for (const key of Object.keys(options.jobResult)) {
      if (!(key in pristine)) Reflect.deleteProperty(options.jobResult, key);
    }
    Object.assign(options.jobResult, pristine);
    return runJob(options);
  }
  if (options.signal.aborted) {
    const result = failedJob(options, '', 'cancelled');
    await options.saveState();
    return result;
  }

  try {
    await writeFiles(outcome.files, fromWire, roots);
  } catch (error) {
    const result = failedJob(options, errorMessage(error), 'failure');
    await options.saveState();
    return result;
  }
  if (options.signal.aborted) {
    const result = failedJob(options, '', 'cancelled');
    await options.saveState();
    return result;
  }

  const variant = moveJob(outcome.job, fromWire);
  Object.assign(options.jobResult, {
    ...variant,
    steps: Object.fromEntries(
      options.job.steps.map((step) => [
        step.id,
        variant.steps[step.id] ?? createPendingStep(),
      ]),
    ),
    started_at: options.jobResult.started_at,
    completed_at: variant.completed_at ?? new Date().toISOString(),
  });
  if (variant.status === 'paused') {
    const pausedId = Object.entries(outcome.job.steps).find(
      ([, step]) => step.status === 'paused' || step.pause_requested === true,
    )?.[0];
    const paused =
      pausedId === undefined
        ? undefined
        : Object.entries(options.jobResult.steps).find(
            ([id]) => id === pausedId,
          );
    const message =
      "A read-only job's variant can't pause in its own sandbox; run the job without isolation to pause it";
    if (!paused) {
      const result = failedJob(options, message, 'failure');
      await options.saveState();
      return result;
    }
    {
      paused[1].status = 'failure';
      paused[1].conclusion = 'failure';
      paused[1].outcome = 'failure';
      paused[1].error = message;
      paused[1].completed_at = new Date().toISOString();
    }
    options.jobResult.status = 'failure';
    options.jobResult.conclusion = toleratedConclusion(options, 'failure');
    options.jobResult.outcome = 'failure';
    options.jobResult.completed_at = new Date().toISOString();
  } else if (
    variant.status !== 'success' &&
    variant.status !== 'failure' &&
    variant.status !== 'cancelled' &&
    variant.status !== 'skipped'
  ) {
    const result = failedJob(
      options,
      `A read-only job's variant ended unfinished (${variant.status})`,
      'failure',
    );
    await options.saveState();
    return result;
  }
  await options.saveState();
  return options.jobResult;
}

export const READ_ONLY_WORKSPACE_WRITE_MESSAGE =
  "This step changed the workspace, which a read-only job may not do; its changes stay in the job's own sandbox";

export interface IsolatedJobVariantContext extends Pick<
  RunJobOptions,
  | 'runtime'
  | 'secretEnv'
  | 'signal'
  | 'modelConfig'
  | 'modelAliases'
  | 'modelAliasPreferences'
  | 'resolvedPluginCollections'
  | 'pipelineId'
  | 'pipelineName'
  | 'pipelineAssets'
  | 'projectId'
  | 'worktreeId'
  | 'initiationSource'
  | 'scope'
  | 'onStepOutput'
  | 'onEvent'
  | 'capacity'
  | 'pipelinePackageOverlay'
  | 'pipelinePackageBindings'
> {
  readonly workspace: string;
  readonly outputDir: string;
  readonly pipelineDataDir?: string;
  readonly executionId?: string;
  readonly launchSecrets: RunJobOptions['launchSecrets'];
}

export async function runIsolatedJobVariant(
  request: PipelineIsolatedJobRequest,
  context: IsolatedJobVariantContext,
): Promise<Extract<PipelineIsolatedJobOutcome, { kind: 'completed' }>> {
  return (await runVariant(request, context)).outcome;
}

async function runVariant(
  request: PipelineIsolatedJobRequest,
  context: IsolatedJobVariantContext,
): Promise<{
  readonly outcome: Extract<PipelineIsolatedJobOutcome, { kind: 'completed' }>;
  readonly local: JobResult;
}> {
  const runFolders = [
    context.runtime.executionsDir,
    context.runtime.tempRootDir,
    context.outputDir,
  ];
  const before = await workspaceState(context.workspace, runFolders);
  if (!before) {
    throw new Error("The read-only job's sandbox has no git checkout");
  }
  if (before.commit !== request.commit) {
    throw new Error(
      `The read-only job's sandbox is at ${before.commit}, not the run's ${request.commit}`,
    );
  }
  const roots = resolvedRoots({
    workspace: before.root,
    executionsDir: context.runtime.executionsDir,
    tempRootDir: context.runtime.tempRootDir,
    outputDir: context.outputDir,
  });
  const runAs = context.executionId ?? request.executionId;
  const ownTemp: readonly RootPair[] =
    runAs === request.executionId
      ? []
      : [
          [
            path.join(roots.tempRootDir, runAs),
            `${WIRE_ROOTS.tempRootDir}/${request.executionId}`,
          ],
        ];
  const inbound: readonly RootPair[] = [
    ...ownTemp.map(([local, wire]): RootPair => [wire, local]),
    ...rootPairs(WIRE_ROOTS, roots),
  ];
  const toWire: readonly RootPair[] = [
    ...ownTemp,
    ...rootPairs(roots, WIRE_ROOTS),
  ];
  await writeFiles(request.files, inbound, roots);
  const delivered = new Map(
    await Promise.all(
      request.files.map(async (file): Promise<[string, string | null]> => {
        const local = path.resolve(movePaths(file.path, inbound));
        return [local, await fileDigest(local)];
      }),
    ),
  );
  await fsp.mkdir(context.outputDir, { recursive: true });

  let refused = false;
  const jobResult: JobResult = {
    status: 'pending',
    steps: {},
    outputs: {},
    retry_count: 0,
    retry_history: [],
    iteration_count: 0,
  };
  const canopy = request.canopy
    ? {
        ...request.canopy,
        event: moveEvent(request.canopy.event, inbound),
        ...(context.pipelineDataDir === undefined
          ? {}
          : { pipeline_data_dir: context.pipelineDataDir }),
      }
    : undefined;
  await runJob({
    executionId: runAs,
    jobId: request.jobId,
    pipeline: {
      name: context.pipelineName ?? request.jobId,
      scope: ['directory'],
      jobs: {},
    },
    job: request.job,
    jobResult,
    cwd: movePaths(request.cwd, inbound),
    env: moveRecord(request.env, inbound),
    secretEnv: context.secretEnv,
    launchSecrets: context.launchSecrets,
    runtime: context.runtime,
    repoPath: roots.workspace,
    ...(context.scope ? { scope: context.scope } : {}),
    ...(context.modelConfig ? { modelConfig: context.modelConfig } : {}),
    needs: moveNeeds(request.needs, inbound),
    inputs: moveInputs(request.inputs, inbound),
    ...(canopy ? { canopy } : {}),
    ...(context.pipelineAssets
      ? { pipelineAssets: context.pipelineAssets }
      : {}),
    signal: context.signal,
    saveState: () => Promise.resolve(),
    ...(context.onStepOutput ? { onStepOutput: context.onStepOutput } : {}),
    ...(context.onEvent ? { onEvent: context.onEvent } : {}),
    ...(context.projectId ? { projectId: context.projectId } : {}),
    ...(context.worktreeId ? { worktreeId: context.worktreeId } : {}),
    ...(context.initiationSource
      ? { initiationSource: context.initiationSource }
      : {}),
    ...(context.pipelineId ? { pipelineId: context.pipelineId } : {}),
    ...(context.pipelineName ? { pipelineName: context.pipelineName } : {}),
    ...(context.resolvedPluginCollections
      ? { resolvedPluginCollections: context.resolvedPluginCollections }
      : {}),
    ...(context.modelAliases ? { modelAliases: context.modelAliases } : {}),
    ...(context.modelAliasPreferences
      ? { modelAliasPreferences: context.modelAliasPreferences }
      : {}),
    ...(request.matrix ? { matrix: moveMatrix(request.matrix, inbound) } : {}),
    pipelinePackageLogicalJobId: request.logicalJobId,
    ...(context.pipelinePackageOverlay
      ? { pipelinePackageOverlay: context.pipelinePackageOverlay }
      : {}),
    ...(context.pipelinePackageBindings
      ? { pipelinePackageBindings: context.pipelinePackageBindings }
      : {}),
    ...(context.capacity ? { capacity: context.capacity } : {}),
    afterStep: async (): Promise<string | null> => {
      const after = await workspaceState(context.workspace, runFolders);
      if (after && after.commit === before.commit && sameChanges(before, after))
        return null;
      refused = true;
      if (!after) return READ_ONLY_WORKSPACE_WRITE_MESSAGE;
      if (after.commit !== before.commit)
        return `${READ_ONLY_WORKSPACE_WRITE_MESSAGE} (it moved HEAD to ${after.commit})`;
      const changed = after.changes
        .filter((change) => !before.changes.includes(change))
        .map((change) => change.slice(3));
      const named = changed.slice(0, 5).join(', ');
      return named
        ? `${READ_ONLY_WORKSPACE_WRITE_MESSAGE} (${named}${changed.length > 5 ? ', …' : ''})`
        : READ_ONLY_WORKSPACE_WRITE_MESSAGE;
    },
  });
  if (refused) {
    jobResult.status = 'failure';
    jobResult.conclusion = 'failure';
    jobResult.outcome = 'failure';
  }
  const result = moveJob(jobResult, toWire);
  const returned = await collectFiles(
    moveJob(jobResult, []),
    roots,
    toWire,
    [roots.outputDir],
    async (filePath) => {
      const before = delivered.get(path.resolve(filePath));
      return before !== undefined && before === (await fileDigest(filePath));
    },
  );
  return {
    outcome: { kind: 'completed', job: result, files: returned },
    local: jobResult,
  };
}

export async function runIsolatedJobAsVariant(
  options: RunJobOptions,
  source: PipelineIsolatedJobVariantSource,
  run: { readonly outputDir: string },
): Promise<JobResult> {
  options.jobResult.started_at ??= new Date().toISOString();
  options.jobResult.status = 'running';
  await options.saveState();
  let job: JobResult;
  try {
    const request = await source.request(options.jobId, options.signal);
    const pipelineDataDir = options.canopy?.pipeline_data_dir;
    const ran = await runVariant(request, {
      runtime: options.runtime,
      signal: options.signal,
      executionId: options.executionId,
      workspace: options.repoPath ?? options.cwd,
      outputDir: run.outputDir,
      launchSecrets: options.launchSecrets,
      ...(pipelineDataDir === undefined ? {} : { pipelineDataDir }),
      ...(options.secretEnv ? { secretEnv: options.secretEnv } : {}),
      ...(options.modelConfig ? { modelConfig: options.modelConfig } : {}),
      ...(options.modelAliases ? { modelAliases: options.modelAliases } : {}),
      ...(options.modelAliasPreferences
        ? { modelAliasPreferences: options.modelAliasPreferences }
        : {}),
      ...(options.resolvedPluginCollections
        ? { resolvedPluginCollections: options.resolvedPluginCollections }
        : {}),
      ...(options.pipelineId ? { pipelineId: options.pipelineId } : {}),
      ...(options.pipelineName ? { pipelineName: options.pipelineName } : {}),
      ...(options.pipelineAssets
        ? { pipelineAssets: options.pipelineAssets }
        : {}),
      ...(options.projectId ? { projectId: options.projectId } : {}),
      ...(options.worktreeId ? { worktreeId: options.worktreeId } : {}),
      ...(options.initiationSource
        ? { initiationSource: options.initiationSource }
        : {}),
      ...(options.scope ? { scope: options.scope } : {}),
      ...(options.onStepOutput ? { onStepOutput: options.onStepOutput } : {}),
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
      ...(options.capacity ? { capacity: options.capacity } : {}),
      ...(options.pipelinePackageOverlay
        ? { pipelinePackageOverlay: options.pipelinePackageOverlay }
        : {}),
      ...(options.pipelinePackageBindings
        ? { pipelinePackageBindings: options.pipelinePackageBindings }
        : {}),
    });
    await source.report(options.jobId, ran.outcome, options.signal);
    job = ran.local;
  } catch (error) {
    const result = options.signal.aborted
      ? failedJob(options, '', 'cancelled')
      : failedJob(options, errorMessage(error), 'failure');
    await options.saveState();
    return result;
  }
  const paused = job.status === 'paused';
  Object.assign(options.jobResult, {
    ...job,
    steps: Object.fromEntries(
      options.job.steps.map((step) => [
        step.id,
        job.steps[step.id] ?? createPendingStep(),
      ]),
    ),
    started_at: options.jobResult.started_at,
    completed_at: job.completed_at ?? new Date().toISOString(),
    ...(paused
      ? { status: 'failure', conclusion: 'failure', outcome: 'failure' }
      : {}),
  });
  await options.saveState();
  return options.jobResult;
}

async function fileDigest(filePath: string): Promise<string | null> {
  const [content, stat] = await Promise.all([
    fsp.readFile(filePath).catch(() => null),
    fsp.lstat(filePath).catch(() => null),
  ]);
  if (content === null || stat === null) return null;
  const executable = (stat.mode & 0o111) !== 0 ? 'x' : '-';
  return `${createHash('sha256').update(content).digest('hex')}:${executable}`;
}
