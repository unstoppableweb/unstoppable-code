import { z } from 'zod';

import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  isBotProjectId,
} from '../../../chat-targets';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import {
  CorePipelineExecutionReportKindSchema,
  CorePipelineExecutionStateSchema,
} from '../pipeline/execution-reads';

/*
 * CAN-9910 s20v2: the pipeline executions an archived container captured,
 * read by the daemon for Electron main's archived-containers IPC reads. Main
 * stays the archive's writer. The wire carries no host path a reader uses:
 * requests name a container by ids and a layout, never a folder, and every
 * file a reply names (a report, a step log) is relative to its execution's
 * folder inside the archive. Where a finished run happened (its cwd, target
 * path, plan and task paths) travels apart, in `origin`, for display only:
 * no reader opens or joins it.
 */

/** Version 2: the first shape served. A v1 build's absolute-path shape is never sent to. */
export const ARCHIVE_EXECUTION_OPERATION_VERSION = 2;

/** The most one state, report or step log read may hold (16 MiB). */
export const ARCHIVE_EXECUTION_MAX_FILE_BYTES = 16 * 1024 * 1024;
/** The most one execution list reads across every state (64 MiB). */
export const ARCHIVE_EXECUTION_MAX_LIST_BYTES = 64 * 1024 * 1024;
/** The most lines one step log reply carries. */
export const ARCHIVE_EXECUTION_MAX_LOG_LINES = 200_000;
/** The most a container manifest may hold. */
export const ARCHIVE_EXECUTION_MAX_MANIFEST_BYTES = 1024 * 1024;

const ID = z.string().min(1).max(512);
/** A pipeline-authored job or step id; legacy ids may hold hyphens. */
const RUNTIME_ID = z.string().min(1).max(512);
const COUNTER = z.number().int().min(0).max(10_000);

/**
 * A POSIX path relative to a folder: no leading `/`, no drive, no `\`, no
 * `:`, no empty, `.` or `..` part and no control character. The daemon's
 * bounded reader applies the same rule, so both sides refuse the same paths.
 */
export function isArchiveRelativePath(value: string): boolean {
  if (value.length === 0 || value.length > 2048) return false;
  if (value.includes('\\')) return false;
  for (const char of value) {
    if (char.charCodeAt(0) < 32) return false;
  }
  return value
    .split('/')
    .every(
      (part) =>
        part !== '' && part !== '.' && part !== '..' && !part.includes(':'),
    );
}

/** Relative to `<container>/pipeline-executions/<executionId>/`. */
export const ArchiveRelativePathSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine(isArchiveRelativePath, 'Not an archive-relative path.');

const ATTACHMENT_NAME_HIDDEN_CHARACTER = /[\p{Cc}\p{Cf}]/u;

/**
 * One regular non-dotfile attachment name directly inside
 * `<container>/attachments/`: single path segment, no leading `.`, no `/`,
 * `\`, `:`, control (`\p{Cc}`, C0 and C1) or format (`\p{Cf}`, such as a
 * bidi override) character, at most 255 UTF-16 code units.
 */
export function isArchiveAttachmentFilename(value: string): boolean {
  if (value.length === 0 || value.length > 255) return false;
  if (value.startsWith('.')) return false;
  if (value.includes('/') || value.includes('\\') || value.includes(':'))
    return false;
  return !ATTACHMENT_NAME_HIDDEN_CHARACTER.test(value);
}

export const ArchiveAttachmentFilenameSchema = z
  .string()
  .min(1)
  .max(255)
  .refine(isArchiveAttachmentFilename, 'Not a valid attachment filename.');

/**
 * Where main files a project's archive: an enum, never a path. `appManaged`
 * is only ever an app-managed chat project (a Bot, plan explore, code
 * review, pipeline editor or the shared container viewer).
 */
export const ArchiveLayoutSchema = z.enum(['workspace', 'appManaged']);
export type ArchiveLayout = z.output<typeof ArchiveLayoutSchema>;

/** Whether a project id is one the `appManaged` layout may name. */
export function isArchiveAppManagedProjectId(workspaceId: string): boolean {
  return (
    isBotProjectId(workspaceId) ||
    workspaceId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
    workspaceId === CODE_REVIEW_CHAT_PROJECT_ID ||
    workspaceId === PIPELINE_EDITOR_PROJECT_ID ||
    workspaceId === SHARED_CONTAINER_VIEWER_PROJECT_ID
  );
}

/**
 * The part of a recorded output path inside its execution's folder, as main
 * always re-rooted it: what follows `<sep><executionId><sep>`, else the base
 * name. Null when that is not an archive-relative path.
 */
export function archiveRelativeOutputPath(
  persistedPath: string,
  executionId: string,
  separator: '/' | '\\',
): string | null {
  const normalized =
    separator === '\\' ? persistedPath.replace(/\\/g, '/') : persistedPath;
  const marker = `/${executionId}/`;
  const index = normalized.lastIndexOf(marker);
  const relative =
    index >= 0
      ? normalized.slice(index + marker.length)
      : normalized.slice(normalized.lastIndexOf('/') + 1);
  return isArchiveRelativePath(relative) ? relative : null;
}

/** Maps that hold a run's data, not paths the executor wrote. */
const DATA_KEYS = new Set(['outputs', 'inputs', 'env', 'dynamic_env']);
/**
 * A field the executor records a file or folder in: its name ends in
 * `_file`, `_path` or `_dir` (or `File`, `Path`, `Dir`), wherever it sits in
 * the run's state outside its definition and data (each step's log and
 * transcript, the reports, a shared or curated workflow's cached copy).
 * Each travels archive-relative; one that can't is left out.
 */
const ARTIFACT_KEY = /(?:_file|_path|_dir|File|Path|Dir)$/;
/** The run's definition, as written by its author: never rewritten. */
const DEFINITION_KEYS = new Set(['pipeline_snapshot', 'job_definitions']);

/**
 * Host-only paths of the run (its definition's folder and source, its asset
 * and data folders, its workspace and checkout roots). No renderer reads
 * them for an archived run, so the wire leaves them out.
 */
export const ARCHIVE_EXECUTION_HOST_ONLY_KEYS = [
  'pipeline_file_dir',
  'pipeline_source',
  'pipeline_preference_locator',
  'child_pipeline_authorizations',
  'pipeline_assets',
  'global_workspace_dir',
  'repo_path',
  'execution_checkout_root',
] as const;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Maps keyed by a pipeline-authored id: their keys are never field names. */
const ID_MAPS = new Set([
  'jobs',
  'steps',
  'job_definitions',
  'job_groups',
  'children',
]);

/** Only these agent outputs belong to the executor. Other names are workflow data. */
const AGENT_ARTIFACT =
  /^(?:(?:agent_failure_)?transcript|(?:text|json)_response|proposed_plan)_file$/;

function mapArtifactPaths(
  value: unknown,
  map: (path: string, key: string) => string | undefined,
  idMap = false,
): unknown {
  if (Array.isArray(value))
    return value.map((entry) => mapArtifactPaths(entry, map));
  if (!isRecord(value)) return value;
  const out: JsonRecord = {};
  for (const [key, entry] of Object.entries(value)) {
    if (idMap) out[key] = mapArtifactPaths(entry, map);
    else if (DEFINITION_KEYS.has(key)) out[key] = entry;
    else if (ARTIFACT_KEY.test(key) && typeof entry === 'string') {
      const mapped = map(entry, key);
      if (mapped !== undefined) out[key] = mapped;
    } else if (key === 'outputs' && isRecord(entry)) {
      if (value.log_format_hint !== 'agent') {
        out[key] = entry;
        continue;
      }
      const outputs: JsonRecord = { ...entry };
      for (const [name, output] of Object.entries(entry)) {
        if (!AGENT_ARTIFACT.test(name) || typeof output !== 'string') continue;
        const mapped = map(output, name);
        if (mapped === undefined) delete outputs[name];
        else outputs[name] = mapped;
      }
      out[key] = outputs;
    } else if (DATA_KEYS.has(key)) out[key] = entry;
    else out[key] = mapArtifactPaths(entry, map, ID_MAPS.has(key));
  }
  return out;
}

/**
 * The state with every artifact path (each field named for a file, path or
 * folder outside the run's definition and data, and an agent step's
 * artifact outputs) mapped, `map` given the path and its field name; a path `map` answers undefined for is
 * left out. Other run data (outputs, inputs, env) and the definition are
 * never touched, and job and step ids are never read as field names. Split
 * the origin off first: its paths are not artifacts.
 */
export function mapArchiveExecutionArtifactPaths(
  state: JsonRecord,
  map: (path: string, key: string) => string | undefined,
): JsonRecord {
  const mapped = mapArtifactPaths(state, map);
  return isRecord(mapped) ? mapped : {};
}

/**
 * The executor's own `<BRAND>_OUTPUT_DIR` entries in a run's `env`: the run's
 * folder. On the wire such an entry is empty, meaning that folder.
 */
export const ARCHIVE_EXECUTION_OUTPUT_DIR_ENV =
  /^(?:CANOPY|UNSTOPPABLE_CODE)_OUTPUT_DIR$/;

/** The state with each output-dir `env` entry set to `value(entry)`. */
export function mapArchiveExecutionOutputDirEnv(
  state: JsonRecord,
  value: (entry: string) => string,
): JsonRecord {
  if (!isRecord(state.env)) return state;
  const env: JsonRecord = { ...state.env };
  for (const [name, entry] of Object.entries(env))
    if (
      ARCHIVE_EXECUTION_OUTPUT_DIR_ENV.test(name) &&
      typeof entry === 'string'
    )
      env[name] = value(entry);
  return { ...state, env };
}

/** Display-only: where a finished run happened. Never read, opened or joined. */
export const ArchiveExecutionOriginSchema = z.strictObject({
  cwd: z.string().max(4096).optional(),
  targetPath: z.string().max(4096).optional(),
  planPath: z.string().max(4096).optional(),
  taskPath: z.string().max(4096).optional(),
  taskPlanPath: z.string().max(4096).optional(),
});
export type ArchiveExecutionOrigin = z.output<
  typeof ArchiveExecutionOriginSchema
>;

function withoutKey(record: JsonRecord, key: string): JsonRecord {
  const out: JsonRecord = { ...record };
  delete out[key];
  return out;
}

/**
 * The state without its origin paths and host-only paths, and the origin
 * apart. What remains names no host path outside `jobs`' artifact paths.
 */
export function splitArchiveExecutionOrigin(state: JsonRecord): {
  state: JsonRecord;
  origin: ArchiveExecutionOrigin;
} {
  const origin: ArchiveExecutionOrigin = {};
  let out = withoutKey(state, 'cwd');
  if (typeof state.cwd === 'string') origin.cwd = state.cwd;
  for (const key of ARCHIVE_EXECUTION_HOST_ONLY_KEYS)
    out = withoutKey(out, key);
  if (isRecord(state.target) && 'path' in state.target) {
    if (typeof state.target.path === 'string')
      origin.targetPath = state.target.path;
    out.target = withoutKey(state.target, 'path');
  }
  if (isRecord(state.event_data)) {
    const eventData: JsonRecord = { ...state.event_data };
    const plan = eventData.plan_ready;
    if (isRecord(plan) && 'plan_path' in plan) {
      if (typeof plan.plan_path === 'string') origin.planPath = plan.plan_path;
      eventData.plan_ready = withoutKey(plan, 'plan_path');
    }
    const task = eventData.task_ready;
    if (isRecord(task)) {
      let taskOut = task;
      if ('task_path' in task) {
        if (typeof task.task_path === 'string')
          origin.taskPath = task.task_path;
        taskOut = withoutKey(taskOut, 'task_path');
      }
      if ('plan_path' in task) {
        if (typeof task.plan_path === 'string')
          origin.taskPlanPath = task.plan_path;
        taskOut = withoutKey(taskOut, 'plan_path');
      }
      eventData.task_ready = taskOut;
    }
    out.event_data = eventData;
  }
  return { state: out, origin };
}

/** The state as recorded again, its origin paths back where they were. */
export function restoreArchiveExecutionOrigin(
  state: JsonRecord,
  origin: ArchiveExecutionOrigin,
): JsonRecord {
  const out: JsonRecord = { ...state };
  if (origin.cwd !== undefined) out.cwd = origin.cwd;
  if (origin.targetPath !== undefined && isRecord(out.target))
    out.target = { ...out.target, path: origin.targetPath };
  if (isRecord(out.event_data)) {
    const eventData: JsonRecord = { ...out.event_data };
    if (origin.planPath !== undefined && isRecord(eventData.plan_ready))
      eventData.plan_ready = {
        ...eventData.plan_ready,
        plan_path: origin.planPath,
      };
    if (isRecord(eventData.task_ready)) {
      eventData.task_ready = {
        ...eventData.task_ready,
        ...(origin.taskPath !== undefined
          ? { task_path: origin.taskPath }
          : {}),
        ...(origin.taskPlanPath !== undefined
          ? { plan_path: origin.taskPlanPath }
          : {}),
      };
    }
    out.event_data = eventData;
  }
  return out;
}

/**
 * Why a served state could carry a host path outside `origin`: an artifact
 * path that isn't archive-relative, or an origin or host-only field left in
 * place. Null for a portable state.
 */
export function archiveExecutionStatePathIssue(
  state: JsonRecord,
): string | null {
  let issue: string | null = null;
  // `origin` is display-only and may hold host paths; nothing else may.
  mapArchiveExecutionArtifactPaths(withoutKey(state, 'origin'), (path) => {
    if (issue === null && !isArchiveRelativePath(path))
      issue = 'An artifact path is not archive-relative.';
    return path;
  });
  if (issue !== null) return issue;
  if (isRecord(state.env))
    for (const [name, entry] of Object.entries(state.env))
      if (ARCHIVE_EXECUTION_OUTPUT_DIR_ENV.test(name) && entry !== '')
        return `${name} must name the run's folder as empty.`;
  if ('cwd' in state) return 'cwd belongs in origin.';
  for (const key of ARCHIVE_EXECUTION_HOST_ONLY_KEYS)
    if (key in state) return `${key} is host-only.`;
  if (isRecord(state.target) && 'path' in state.target)
    return 'target.path belongs in origin.';
  if (isRecord(state.event_data)) {
    const { plan_ready: plan, task_ready: task } = state.event_data;
    if (isRecord(plan) && 'plan_path' in plan)
      return 'plan_path belongs in origin.';
    if (isRecord(task) && ('plan_path' in task || 'task_path' in task))
      return 'task paths belong in origin.';
  }
  return null;
}

const PATH_FORM = z.literal('archiveRelative');

/** A served state: artifact paths archive-relative, origin apart. */
export const ArchiveExecutionStateSchema =
  CorePipelineExecutionStateSchema.extend({
    pathForm: PATH_FORM,
    origin: ArchiveExecutionOriginSchema,
  }).superRefine((state, context) => {
    const issue = archiveExecutionStatePathIssue(state);
    if (issue !== null) context.addIssue({ code: 'custom', message: issue });
  });
export type ArchiveExecutionState = z.output<
  typeof ArchiveExecutionStateSchema
>;

export const ARCHIVE_EXECUTION_ERROR_CODES = [
  'core.archive.workspace.invalid',
  'core.archive.container.notFound',
  'core.archive.execution.notFound',
  'core.archive.execution.reportNotFound',
  'core.archive.execution.invalidPath',
  'core.archive.execution.tooLarge',
] as const;
export type ArchiveExecutionErrorCode =
  (typeof ARCHIVE_EXECUTION_ERROR_CODES)[number];

const containerFields = {
  workspaceId: ID,
  archiveId: ID,
  layout: ArchiveLayoutSchema,
};

export const ArchiveExecutionListParamsSchema = z.strictObject({
  ...containerFields,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type ArchiveExecutionListParams = z.input<
  typeof ArchiveExecutionListParamsSchema
>;

export const ArchiveExecutionOmittedSchema = z.strictObject({
  executionId: z.string().min(1).max(512),
  reason: z.enum(['tooLarge', 'invalid']),
});

export const ArchiveExecutionListResultSchema = z.strictObject({
  pathForm: PATH_FORM,
  /**
   * Every listed execution's state, newest first as the executor orders its
   * summaries; a client derives each summary from its state.
   */
  states: z.array(ArchiveExecutionStateSchema),
  /** States left out: over the per-state or list cap, or unreadable. */
  omitted: z.array(ArchiveExecutionOmittedSchema),
});
export type ArchiveExecutionListResult = z.output<
  typeof ArchiveExecutionListResultSchema
>;

export const ArchiveExecutionGetParamsSchema = z.strictObject({
  ...containerFields,
  executionId: ID,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type ArchiveExecutionGetParams = z.input<
  typeof ArchiveExecutionGetParamsSchema
>;

export const ArchiveExecutionGetResultSchema = z.strictObject({
  execution: ArchiveExecutionStateSchema,
});
export type ArchiveExecutionGetResult = z.output<
  typeof ArchiveExecutionGetResultSchema
>;

export const ArchiveExecutionReportReadParamsSchema = z.strictObject({
  ...containerFields,
  executionId: ID,
  kind: CorePipelineExecutionReportKindSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type ArchiveExecutionReportReadParams = z.input<
  typeof ArchiveExecutionReportReadParamsSchema
>;

export const ArchiveExecutionReportReadResultSchema = z.strictObject({
  /** A text report over the cap is its last 16 MiB; a JSON one is refused. */
  content: z.string(),
  relativePath: ArchiveRelativePathSchema,
  truncated: z.boolean(),
});
export type ArchiveExecutionReportReadResult = z.output<
  typeof ArchiveExecutionReportReadResultSchema
>;

export const ArchiveExecutionLogLocatorSchema = z.discriminatedUnion('kind', [
  /** The log the step recorded, relative to its execution's folder. */
  z.strictObject({
    kind: z.literal('relativePath'),
    relativePath: ArchiveRelativePathSchema,
  }),
  /** The log the executor names for a step, at the job's artifact locator. */
  z.strictObject({
    kind: z.literal('step'),
    jobId: RUNTIME_ID,
    stepId: RUNTIME_ID,
    attempt: COUNTER.optional(),
    iteration: COUNTER.optional(),
    recovery: COUNTER.optional(),
  }),
]);
export type ArchiveExecutionLogLocator = z.output<
  typeof ArchiveExecutionLogLocatorSchema
>;

export const ArchiveExecutionLogReadParamsSchema = z.strictObject({
  ...containerFields,
  executionId: ID,
  locator: ArchiveExecutionLogLocatorSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type ArchiveExecutionLogReadParams = z.input<
  typeof ArchiveExecutionLogReadParamsSchema
>;

/** Ruling 11:50: both transports get the first bytes and complete UTF-8
 * characters. Count the displayed prefix before normalizing line endings. */
export const ArchiveExecutionLogReadResultSchema = z.discriminatedUnion(
  'truncated',
  [
    z.strictObject({ lines: z.array(z.string()), truncated: z.literal(false) }),
    z.strictObject({
      lines: z.array(z.string()),
      truncated: z.literal(true),
      prefixBytes: z
        .number()
        .int()
        .min(0)
        .max(ARCHIVE_EXECUTION_MAX_FILE_BYTES),
    }),
  ],
);
export type ArchiveExecutionLogReadResult = z.output<
  typeof ArchiveExecutionLogReadResultSchema
>;

/**
 * One regular non-dotfile attachment captured inside `<container>/attachments/`.
 * No host path crosses the wire; Electron main reconstructs `absolutePath`
 * locally under its own archive folder.
 */
export const ArchiveAttachmentEntrySchema = z.strictObject({
  filename: ArchiveAttachmentFilenameSchema,
  sizeBytes: z.number().int().min(0),
  createdAt: z.iso.datetime({ offset: true }),
});
export type ArchiveAttachmentEntry = z.output<
  typeof ArchiveAttachmentEntrySchema
>;

/**
 * The attachments the container captured, newest first by `createdAt` (then
 * ascending `filename`). A container with no attachments folder answers none.
 */
export const ArchiveAttachmentListResultSchema = z.strictObject({
  attachments: z.array(ArchiveAttachmentEntrySchema),
});
export type ArchiveAttachmentListResult = z.output<
  typeof ArchiveAttachmentListResultSchema
>;

/**
 * The plans the container captured, each as stored (keys in stored order),
 * newest first by updatedAt. A missing or damaged capture has none; one over
 * the per-file cap is refused, never truncated.
 */
export const ArchivePlanListResultSchema = z.strictObject({
  plans: z.array(z.record(z.string(), z.unknown())),
});
export type ArchivePlanListResult = z.output<
  typeof ArchivePlanListResultSchema
>;

const error = inherentOperationErrorSchema([...ARCHIVE_EXECUTION_ERROR_CODES]);

/**
 * Served by the daemon only, for Electron main's archived-containers reads.
 * Main sends at most two at once (four waiting per caller, sixteen in all)
 * and gives each a 30 s deadline; the daemon runs at most two at once too.
 * Each definition is spelled out (the census reads them from source);
 * `version` is ARCHIVE_EXECUTION_OPERATION_VERSION.
 */
export const CORE_ARCHIVE_EXECUTION_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.archive.attachment.list': defineCanopyQuery({
      plane: 'core',
      domain: 'archive',
      version: 2,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.archive.read'],
      params: ArchiveExecutionListParamsSchema,
      result: ArchiveAttachmentListResultSchema,
      error,
    }),
    'core.archive.execution.list': defineCanopyQuery({
      plane: 'core',
      domain: 'archive',
      version: 2,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.archive.read'],
      params: ArchiveExecutionListParamsSchema,
      result: ArchiveExecutionListResultSchema,
      error,
    }),
    'core.archive.execution.get': defineCanopyQuery({
      plane: 'core',
      domain: 'archive',
      version: 2,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.archive.read'],
      params: ArchiveExecutionGetParamsSchema,
      result: ArchiveExecutionGetResultSchema,
      error,
    }),
    'core.archive.execution.report.read': defineCanopyQuery({
      plane: 'core',
      domain: 'archive',
      version: 2,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.archive.read'],
      params: ArchiveExecutionReportReadParamsSchema,
      result: ArchiveExecutionReportReadResultSchema,
      error,
    }),
    'core.archive.execution.log.read': defineCanopyQuery({
      plane: 'core',
      domain: 'archive',
      version: 2,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.archive.read'],
      params: ArchiveExecutionLogReadParamsSchema,
      result: ArchiveExecutionLogReadResultSchema,
      error,
    }),
    'core.archive.plan.list': defineCanopyQuery({
      plane: 'core',
      domain: 'archive',
      version: 2,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.archive.read'],
      params: ArchiveExecutionListParamsSchema,
      result: ArchivePlanListResultSchema,
      error,
    }),
  });

/** What a module serving these advertises (an operation's version alone is not). */
export const CORE_ARCHIVE_EXECUTION_SCHEMA_REVISIONS = {
  'core.archive.attachment.list': ARCHIVE_EXECUTION_OPERATION_VERSION,
  'core.archive.execution.list': ARCHIVE_EXECUTION_OPERATION_VERSION,
  'core.archive.execution.get': ARCHIVE_EXECUTION_OPERATION_VERSION,
  'core.archive.execution.report.read': ARCHIVE_EXECUTION_OPERATION_VERSION,
  'core.archive.execution.log.read': ARCHIVE_EXECUTION_OPERATION_VERSION,
  'core.archive.plan.list': ARCHIVE_EXECUTION_OPERATION_VERSION,
} as const;
