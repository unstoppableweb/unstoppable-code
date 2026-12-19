import path from 'node:path';
import { open, realpath, stat } from 'node:fs/promises';
import { redactSecrets } from '@canopy/execution-engine/lib/redaction';
import { relativeInsideByNameOrRealpath } from '@canopy/execution-engine/node/lib/path-safety';
import type {
  ExecutionState,
  PipelineAdvisorReport,
} from '@canopy/execution-engine/types/pipeline';

/**
 * Workflow Advisor input bounds (CAN-10327). The advisor gets one bounded,
 * redacted digest of the run instead of reading the execution directory with
 * tools: a run's state file alone can exceed a small model's context window.
 *
 * Token counts here are estimates at 2.5 UTF-8 bytes per token. That
 * overcounts English and JSON and roughly matches CJK, where each character
 * takes three bytes and about one token, so a digest that fits the estimate
 * fits the model.
 */
const BYTES_PER_TOKEN = 2.5;
/** Characters the digest is first built to; a multibyte-heavy run is refit. */
const CHARS_PER_TOKEN = 2.5;
/** Most digest tokens a turn sends, whatever the model's window. */
export const PIPELINE_ADVISOR_MAX_DIGEST_TOKENS = 24_000;
/** Fewest digest tokens worth sending; a smaller budget fails the turn. */
export const PIPELINE_ADVISOR_MIN_DIGEST_TOKENS = 2_000;
/** Window assumed when the model's window is unknown, such as a custom model. */
export const PIPELINE_ADVISOR_FALLBACK_CONTEXT_WINDOW = 32_000;
/** Harness instructions and structured-output plumbing around our prompt. */
const HARNESS_OVERHEAD_TOKENS = 12_000;
/** Room left for the reply, thinking included, as a share of the window. */
const OUTPUT_RESERVE_SHARE = 0.25;
const MAX_OUTPUT_RESERVE_TOKENS = 32_000;
/** Margin for estimate error. */
const SAFETY_SHARE = 0.1;

const MAX_ERROR_CHARS = 600;
const MAX_SUMMARY_CHARS = 800;
const MAX_JOB_BLOCK_CHARS = 4_000;
/** Smallest cut-down job block worth sending. */
const MIN_PARTIAL_JOB_CHARS = 120;
const MAX_LOG_TAIL_CHARS = 6_000;
const MAX_LOG_TAILS = 8;
/** Extra log read before the cut, so a secret straddling it is still seen whole. */
const LOG_REDACTION_LOOKBACK_CHARS = 4_000;
const MAX_DIGEST_FITS = 3;
/** Share of the digest budget the job list may use before log tails. */
const JOB_SECTION_SHARE = 0.6;

export function estimatePipelineAdvisorTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / BYTES_PER_TOKEN);
}

export interface PipelineAdvisorInputBudget {
  readonly contextWindow: number;
  readonly outputReserveTokens: number;
  readonly instructionTokens: number;
  readonly digestTokens: number;
}

export class PipelineAdvisorContextTooSmallError extends Error {
  constructor(contextWindow: number) {
    super(
      `Workflow Advisor was skipped: the monitor model's ${contextWindow.toLocaleString(
        'en-US',
      )}-token context window can't fit the run details with room for a reply. Choose a model with a larger context window.`,
    );
    this.name = 'PipelineAdvisorContextTooSmallError';
  }
}

/**
 * The digest budget for one turn: the model's window less the instructions,
 * the reply reserve and a safety margin, capped so a large window does not
 * buy a larger bill.
 */
export function resolvePipelineAdvisorInputBudget(args: {
  readonly contextWindow: number | undefined;
  readonly instructions: string;
}): PipelineAdvisorInputBudget {
  const contextWindow =
    typeof args.contextWindow === 'number' &&
    Number.isFinite(args.contextWindow) &&
    args.contextWindow > 0
      ? Math.floor(args.contextWindow)
      : PIPELINE_ADVISOR_FALLBACK_CONTEXT_WINDOW;
  const outputReserveTokens = Math.min(
    MAX_OUTPUT_RESERVE_TOKENS,
    Math.ceil(contextWindow * OUTPUT_RESERVE_SHARE),
  );
  const instructionTokens =
    estimatePipelineAdvisorTokens(args.instructions) + HARNESS_OVERHEAD_TOKENS;
  const available =
    contextWindow -
    outputReserveTokens -
    instructionTokens -
    Math.ceil(contextWindow * SAFETY_SHARE);
  const digestTokens = Math.min(PIPELINE_ADVISOR_MAX_DIGEST_TOKENS, available);
  if (digestTokens < PIPELINE_ADVISOR_MIN_DIGEST_TOKENS) {
    throw new PipelineAdvisorContextTooSmallError(contextWindow);
  }
  return {
    contextWindow,
    outputReserveTokens,
    instructionTokens,
    digestTokens,
  };
}

export type PipelineAdvisorLogTailReader = (
  filePath: string,
  maxChars: number,
) => Promise<string | null>;

export interface BuildPipelineAdvisorDigestArgs {
  readonly state: ExecutionState;
  readonly executionDataDir: string;
  readonly digestTokens: number;
  readonly previousReport?: PipelineAdvisorReport;
  readonly now?: Date;
  readonly readLogTail?: PipelineAdvisorLogTailReader;
}

export interface PipelineAdvisorDigest {
  readonly text: string;
  readonly estimatedTokens: number;
  readonly includedJobCount: number;
  readonly omittedJobCount: number;
  readonly includedLogCount: number;
}

type JobResult = ExecutionState['jobs'][string];
type StepResult = JobResult['steps'][string];

const JOB_STATUS_PRIORITY: Readonly<Record<JobResult['status'], number>> = {
  failure: 0,
  cancelled: 1,
  paused: 2,
  restarting: 2,
  running: 2,
  waiting_for_capacity: 3,
  queued: 3,
  pending: 4,
  success: 5,
  skipped: 6,
};

/**
 * A text digest of one run that fits `digestTokens`: run facts, job and step
 * statuses with timings and errors (failed and active jobs first), then the
 * tails of failed and running step logs. The whole digest is redacted, and
 * step outputs, environment and inputs are left out. What does not fit is
 * counted, not sent.
 */
export async function buildPipelineAdvisorDigest(
  args: BuildPipelineAdvisorDigestArgs,
): Promise<PipelineAdvisorDigest> {
  let budgetChars = Math.floor(args.digestTokens * CHARS_PER_TOKEN);
  let digest = await assembleDigest(args, budgetChars);
  // Multibyte text (CJK, emoji) costs more tokens per character: shrink the
  // character budget until the byte estimate fits.
  for (
    let fit = 1;
    fit < MAX_DIGEST_FITS && digest.estimatedTokens > args.digestTokens;
    fit += 1
  ) {
    budgetChars = Math.floor(
      (budgetChars * args.digestTokens * 0.95) / digest.estimatedTokens,
    );
    digest = await assembleDigest(args, budgetChars);
  }
  if (digest.estimatedTokens > args.digestTokens) {
    // Keep the omission note: clip the body to what the note leaves.
    const body = digest.text.slice(0, digest.text.length - digest.note.length);
    const text = `${clipToTokens(
      body,
      args.digestTokens - estimatePipelineAdvisorTokens(digest.note),
    )}${digest.note}`;
    return {
      ...digest,
      text,
      estimatedTokens: estimatePipelineAdvisorTokens(text),
    };
  }
  return digest;
}

async function assembleDigest(
  args: BuildPipelineAdvisorDigestArgs,
  budgetChars: number,
): Promise<PipelineAdvisorDigest & { readonly note: string }> {
  const readLogTail = args.readLogTail ?? readPipelineLogTail;
  const now = args.now ?? new Date();
  const { state } = args;

  const header = clip(
    buildHeader(state, args.previousReport, now),
    budgetChars,
  );
  const parts: string[] = [header];
  let used = header.length;
  // Reserve room for the closing omission note.
  const noteReserve = 300;

  const jobIds = orderedJobIds(state);
  const logSteps = logCandidates(state, jobIds);
  // With no failed or running steps there are no log tails, so the job list
  // may use the whole budget.
  const jobBudget = Math.max(
    0,
    Math.floor(
      (budgetChars - used - noteReserve) *
        (logSteps.length > 0 ? JOB_SECTION_SHARE : 1),
    ),
  );
  let jobChars = 0;
  let includedJobCount = 0;
  parts.push('\n## Jobs\n');
  used += '\n## Jobs\n'.length;
  // Jobs go in priority order until the budget runs out: a block that does
  // not fit is cut to the room left, and every job after it is counted, so a
  // lower-priority job never takes the place of a failed one.
  for (const jobId of jobIds) {
    const room = jobBudget - jobChars;
    if (room < MIN_PARTIAL_JOB_CHARS) break;
    const block = clip(
      buildJobBlock(state, jobId),
      Math.min(MAX_JOB_BLOCK_CHARS, room),
    );
    parts.push(block);
    jobChars += block.length;
    used += block.length;
    includedJobCount += 1;
    if (block.length >= room) break;
  }
  const omittedByStatus = new Map<string, number>();
  for (const jobId of jobIds.slice(includedJobCount)) {
    const status = state.jobs[jobId]?.status ?? 'pending';
    omittedByStatus.set(status, (omittedByStatus.get(status) ?? 0) + 1);
  }

  let includedLogCount = 0;
  let omittedLogCount = 0;
  const logHeading = '\n## Log tails (oldest lines cut)\n';
  for (const candidate of logSteps) {
    const remaining =
      budgetChars -
      used -
      noteReserve -
      (includedLogCount === 0 ? logHeading.length : 0);
    const headingLine = `\n### ${candidate.jobId} / ${candidate.stepId} (${candidate.status})\n`;
    const room = Math.min(MAX_LOG_TAIL_CHARS, remaining - headingLine.length);
    if (includedLogCount >= MAX_LOG_TAILS || room < 200) {
      omittedLogCount += 1;
      continue;
    }
    const logPath = await resolveLogPath(
      args.executionDataDir,
      candidate.step.log_file,
    );
    const tail = logPath
      ? await readLogTail(logPath, room + LOG_REDACTION_LOOKBACK_CHARS).catch(
          () => null,
        )
      : null;
    if (!tail || !tail.trim()) continue;
    // Redact before cutting, so the cut can't split a secret past its pattern.
    const redacted = clipStart(redactLogTail(stripAnsi(tail)), room);
    const block = `${includedLogCount === 0 ? logHeading : ''}${headingLine}${redacted}\n`;
    parts.push(block);
    used += block.length;
    includedLogCount += 1;
  }

  const omittedJobCount = Array.from(omittedByStatus.values()).reduce(
    (sum, count) => sum + count,
    0,
  );
  // Counts and statuses only, so the note needs no redaction; it is added
  // after the cut so the cut can't remove it.
  const note =
    omittedJobCount > 0 || omittedLogCount > 0
      ? clip(
          `\n## Omitted to fit the model\n${[
            ...Array.from(omittedByStatus.entries()).map(
              ([status, count]) => `${count} ${status} job(s)`,
            ),
            ...(omittedLogCount > 0 ? [`${omittedLogCount} step log(s)`] : []),
          ].join(', ')} left out; their counts are in the run summary above.\n`,
          noteReserve,
        )
      : '';

  // Names, ids and codes come from user YAML and runtime state, so the
  // whole digest is redacted, not only errors and logs.
  const text = `${clip(redactSecrets(parts.join('')), budgetChars - note.length)}${note}`;
  return {
    text,
    note,
    estimatedTokens: estimatePipelineAdvisorTokens(text),
    includedJobCount,
    omittedJobCount,
    includedLogCount,
  };
}

function buildHeader(
  state: ExecutionState,
  previousReport: PipelineAdvisorReport | undefined,
  now: Date,
): string {
  const counts = new Map<string, number>();
  for (const job of Object.values(state.jobs)) {
    counts.set(job.status, (counts.get(job.status) ?? 0) + 1);
  }
  const plannedJobs = Object.keys(state.pipeline_snapshot.jobs).length;
  const lines = [
    `Workflow: ${oneLine(state.pipeline_snapshot.name)} (${state.pipeline_id})`,
    `Run: ${state.id}`,
    `Status: ${state.status}`,
    `Started: ${state.started_at}`,
    ...(state.completed_at ? [`Completed: ${state.completed_at}`] : []),
    `Now: ${now.toISOString()}`,
    `Jobs: ${Object.keys(state.jobs).length} started of ${plannedJobs} defined` +
      (counts.size > 0
        ? ` (${Array.from(counts.entries())
            .map(([status, count]) => `${status} ${count}`)
            .join(', ')})`
        : ''),
  ];
  const reasons = state.status_reasons ?? [];
  if (reasons.length > 0) {
    lines.push('Active pause reasons:');
    for (const reason of reasons.slice(0, 10)) {
      lines.push(
        `- ${reason.kind} / ${reason.provider ?? 'pipeline'} / ${reason.code} / ${reason.source.job_id}.${reason.source.step_id}`,
      );
    }
  }
  if (previousReport) {
    lines.push(
      `Previous advisor report (${previousReport.kind}, ${previousReport.generatedAt}): health ${previousReport.health.status}, score ${previousReport.health.score}. ${clip(
        redactSecrets(oneLine(previousReport.health.summary)),
        MAX_SUMMARY_CHARS,
      )}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

function orderedJobIds(state: ExecutionState): string[] {
  const definitionOrder = Object.keys(state.pipeline_snapshot.jobs);
  const ids = Array.from(
    new Set([...Object.keys(state.jobs), ...definitionOrder]),
  );
  const positions = new Map(definitionOrder.map((id, index) => [id, index]));
  const position = (id: string): number =>
    positions.get(id) ?? definitionOrder.length;
  return ids.sort((left, right) => {
    const leftStatus = state.jobs[left]?.status ?? 'pending';
    const rightStatus = state.jobs[right]?.status ?? 'pending';
    return (
      JOB_STATUS_PRIORITY[leftStatus] - JOB_STATUS_PRIORITY[rightStatus] ||
      position(left) - position(right) ||
      left.localeCompare(right)
    );
  });
}

function buildJobBlock(state: ExecutionState, jobId: string): string {
  const job = state.jobs[jobId];
  const definition =
    state.job_definitions?.[jobId] ?? state.pipeline_snapshot.jobs[jobId];
  const needs = definition?.needs ?? [];
  const facts = [
    `- job ${jobId} [${job?.status ?? 'not started'}]`,
    ...(job?.started_at ? [`started ${job.started_at}`] : []),
    ...(job?.completed_at ? [`ended ${job.completed_at}`] : []),
    ...(durationText(job?.started_at, job?.completed_at)
      ? [`took ${durationText(job?.started_at, job?.completed_at)}`]
      : []),
    ...(needs.length > 0 ? [`needs ${needs.join(', ')}`] : []),
    ...(job?.retry_count ? [`retries ${job.retry_count}`] : []),
    ...(job?.iteration_count && job.iteration_count > 1
      ? [`iterations ${job.iteration_count}`]
      : []),
  ];
  const lines = [facts.join(', ')];
  const usesByStep = new Map(
    (definition?.steps ?? []).map((item) => [item.id, item.uses]),
  );
  // Steps needing attention lead, so a block cut to fit keeps the failure.
  const stepIds = Array.from(
    new Set([...usesByStep.keys(), ...Object.keys(job?.steps ?? {})]),
  ).sort(
    (left, right) =>
      stepAttentionRank(job?.steps[left]?.status) -
      stepAttentionRank(job?.steps[right]?.status),
  );
  for (const stepId of stepIds) {
    const step = job?.steps[stepId];
    const uses = usesByStep.get(stepId);
    const stepFacts = [
      `  - step ${stepId}${uses ? ` (${uses})` : ''} [${step?.status ?? 'not started'}]`,
      ...(durationText(step?.started_at, step?.completed_at)
        ? [`took ${durationText(step?.started_at, step?.completed_at)}`]
        : step?.started_at
          ? [`started ${step.started_at}`]
          : []),
      ...(step?.exit_code !== undefined && step.exit_code !== 0
        ? [`exit ${step.exit_code}`]
        : []),
      ...(step?.agent_model ? [`model ${step.agent_model}`] : []),
      ...(step?.recovery_count ? [`recoveries ${step.recovery_count}`] : []),
      ...(step?.failure_code ? [`failure ${step.failure_code}`] : []),
    ];
    lines.push(stepFacts.join(', '));
    if (step?.error) {
      lines.push(
        `    error: ${clip(redactSecrets(oneLine(step.error)), MAX_ERROR_CHARS)}`,
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

function stepAttentionRank(status: StepResult['status'] | undefined): number {
  if (status === 'failure') return 0;
  if (status === 'running' || status === 'paused' || status === 'cancelled') {
    return 1;
  }
  return 2;
}

interface LogCandidate {
  readonly jobId: string;
  readonly stepId: string;
  readonly status: StepResult['status'];
  readonly step: StepResult;
}

function logCandidates(
  state: ExecutionState,
  orderedIds: readonly string[],
): LogCandidate[] {
  const candidates: LogCandidate[] = [];
  for (const jobId of orderedIds) {
    const job = state.jobs[jobId];
    if (!job) continue;
    for (const [stepId, step] of Object.entries(job.steps)) {
      if (
        step.status === 'failure' ||
        step.status === 'running' ||
        step.status === 'paused'
      ) {
        candidates.push({ jobId, stepId, status: step.status, step });
      }
    }
  }
  return candidates.sort(
    (left, right) =>
      (left.status === 'failure' ? 0 : 1) -
      (right.status === 'failure' ? 0 : 1),
  );
}

/**
 * The step's recorded log, only when it lies inside the run's data directory
 * both as named and after symlinks resolve.
 */
async function resolveLogPath(
  executionDataDir: string,
  logFile: string | undefined,
): Promise<string | undefined> {
  if (!logFile) return undefined;
  const resolved = path.resolve(executionDataDir, logFile);
  if (relativeInsideByNameOrRealpath(executionDataDir, resolved) === null) {
    return undefined;
  }
  const [realRoot, realLog] = await Promise.all([
    realpath(executionDataDir).catch(() => null),
    realpath(resolved).catch(() => null),
  ]);
  if (!realRoot || !realLog) return undefined;
  const relative = path.relative(realRoot, realLog);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative)
    ? realLog
    : undefined;
}

/** Reads at most the last `maxChars` bytes of a log file. */
export async function readPipelineLogTail(
  filePath: string,
  maxChars: number,
): Promise<string | null> {
  // Check before opening: opening a FIFO or device for reading can block.
  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile()) return null;
  const handle = await open(filePath, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) return null;
    const { size } = stats;
    const length = Math.min(size, Math.max(0, maxChars));
    if (length === 0) return '';
    const buffer = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await handle.read(
        buffer,
        filled,
        length - filled,
        size - length + filled,
      );
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    const text = buffer.subarray(0, filled).toString('utf8');
    if (length < size) {
      // Drop the first, likely partial, line when the read started mid-file,
      // unless it is the whole window (one long line); then drop only the
      // character the byte cut may have split.
      const newline = text.indexOf('\n');
      // Keep the window when dropping the first line would leave little.
      return newline !== -1 && newline < text.length / 2
        ? text.slice(newline + 1)
        : text.replace(/^\uFFFD+/, '');
    }
    return text;
  } finally {
    await handle.close();
  }
}

function durationText(
  startedAt: string | undefined,
  completedAt: string | undefined,
): string | undefined {
  if (!startedAt || !completedAt) return undefined;
  const ms = Date.parse(completedAt) - Date.parse(startedAt);
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  const seconds = Math.round(ms / 1000);
  if (seconds < 120) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 120 ? `${minutes}m` : `${Math.round(minutes / 60)}h`;
}

function oneLine(value: string | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Redacts a log tail, including a private key the read cut through: its END
 * marker with no BEGIN, or a BEGIN with no END at the end of the file.
 */
function redactLogTail(value: string): string {
  let text = redactSecrets(value);
  const end = /-----END [A-Z ]*PRIVATE KEY-----/.exec(text);
  if (
    end &&
    !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text.slice(0, end.index))
  ) {
    text = `<PRIVATE_KEY>${text.slice(end.index + end[0].length)}`;
  }
  return text.replace(
    /-----BEGIN [A-Z ]*PRIVATE KEY-----(?![\s\S]*-----END [A-Z ]*PRIVATE KEY-----)[\s\S]*$/,
    '<PRIVATE_KEY>',
  );
}

function clipToTokens(value: string, tokens: number): string {
  let text = value;
  while (text.length > 0 && estimatePipelineAdvisorTokens(text) > tokens) {
    const over = estimatePipelineAdvisorTokens(text) - tokens;
    text = clip(text, Math.max(0, text.length - Math.max(16, over)));
  }
  return text;
}

function stripAnsi(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function clip(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const marker = ' …[cut]';
  return `${value.slice(0, Math.max(0, maxChars - marker.length))}${marker}`;
}

function clipStart(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const marker = '[cut]… ';
  return `${marker}${value.slice(value.length - (maxChars - marker.length))}`;
}
