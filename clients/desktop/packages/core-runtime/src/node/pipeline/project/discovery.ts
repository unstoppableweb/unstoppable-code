import { constants as fsConstants, type Dirent } from 'node:fs';
import {
  lstat,
  open,
  opendir,
  readFile,
  realpath,
  stat,
  type FileHandle,
} from 'node:fs/promises';
import * as path from 'node:path';
import {
  getTriggerTypes,
  normalizePipeline,
  normalizePipelineScopes,
  parsePipelineText,
  type Pipeline,
  type ShellType,
} from '@canopy/pipeline-interop';
import type { PipelineInfo } from '@canopy/protocol/pipelines';
import { measureSerializedBytes } from '../../serialized-size-budget';

/**
 * Segment-aware containment check (unlike `startsWith('..')`, does not reject
 * valid filenames such as `..draft.yml` directly inside `parentDir`).
 */
function isPathInside(parentDir: string, childPath: string): boolean {
  const relative = path.relative(
    path.resolve(parentDir),
    path.resolve(childPath),
  );
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

/*
 * Project workflow discovery over a checkout's pipelines folders (moved from
 * Electron main, CAN-9910 S1). Everything here only reads. The writing
 * variants, which reconcile the project share-link catalog
 * (./share-links-store), run in the core daemon
 * (`core.pipeline.project.discover`); Electron main reaches them over the
 * daemon route and binds the read-only scans through execution-engine's
 * node/pipelines/project-discovery.
 */

/** What a host supplies: its brand's folders and its platform's shell. */
export interface ProjectPipelineDiscoveryHost {
  /** The brand's project pipelines folders under a checkout root. */
  readonly projectPipelinesDirCandidates: (root: string) => string[];
  /** The default shell a run's normalization assumes on this host. */
  readonly defaultShell: () => ShellType;
}

const PROJECT_PIPELINE_ID_PREFIX = 'project--';

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  const code = error.code;
  return typeof code === 'string' ? code : undefined;
}

function isYamlPipelineFile(filePath: string): boolean {
  const extension = path.extname(filePath).toLowerCase();
  return extension === '.yaml' || extension === '.yml';
}

function normalizeRelativePath(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

export function getCreatedAt(stats: { birthtime: Date; mtime: Date }): string {
  const birthtimeMs = stats.birthtime.getTime();
  if (!Number.isNaN(birthtimeMs) && birthtimeMs > 0) {
    return stats.birthtime.toISOString();
  }

  return stats.mtime.toISOString();
}

export function getProjectPipelineId(relativeFilePath: string): string {
  const parsed = path.posix.parse(normalizeRelativePath(relativeFilePath));
  const idPath = parsed.dir
    ? path.posix.join(parsed.dir, parsed.base)
    : parsed.base;
  return `${PROJECT_PIPELINE_ID_PREFIX}${idPath}`;
}

/**
 * Bounds for unattended discovery (the cloud inventory sync scans every
 * worktree in the background, on repository-controlled trees). Every bound
 * is enforced during enumeration or before a file is read, never after the
 * fact, so a hostile or merely huge checkout costs at most this much work.
 */
export interface DiscoverProjectPipelinesLimits {
  /** Directory entries visited, across every candidate root, before the walk stops. */
  maxEntries: number;
  /** YAML candidates read and parsed before the rest are skipped. */
  maxFiles: number;
  /** Cumulative bytes read; a file that would exceed it is skipped. */
  maxBytes: number;
  /**
   * Scan-wide budget for parsed documents' serialized size, charged (for
   * the measuring work, fit or not) before normalization, so alias
   * amplification is caught before anything copies a document and cannot
   * be multiplied across files.
   */
  maxSerializedBytes: number;
}

/**
 * The bounds every unattended scan of a checkout uses: the cloud inventory
 * sync across worktrees, and a core listing that asks for `bounded` project
 * discovery (the Workflows Library's other-worktree count, CAN-965).
 */
export const UNATTENDED_PROJECT_DISCOVERY_LIMITS: DiscoverProjectPipelinesLimits =
  {
    maxEntries: 5_000,
    maxFiles: 200,
    maxBytes: 4 * 1024 * 1024,
    maxSerializedBytes: 4 * 1024 * 1024,
  };

export interface BoundedProjectPipelineDiscovery {
  pipelines: PipelineInfo[];
  /**
   * True when a bound skipped at least one candidate, cut the walk short,
   * or a pipelines directory was refused because it resolves outside the
   * checkout: the list may be missing pipelines the live path would show.
   */
  truncated: boolean;
}

export interface ProjectPipelineDiscovery extends BoundedProjectPipelineDiscovery {
  /** Existing YAML candidates, including files that did not parse. */
  existingFilePaths: string[];
}

interface EnumeratedYamlFiles {
  /** Relative to the pipelines directory, in a deterministic order. */
  files: string[];
  truncated: boolean;
  /** Entries consumed from the budget the caller passed. */
  visited: number;
}

/**
 * Metadata bounds for unattended discovery. js-yaml keeps aliases as shared
 * references, so a small file can carry a `name` or `description` that is
 * an enormous (or alias-amplified) value; the synced summary only ever
 * carries bounded strings.
 */
const MAX_BOUNDED_PIPELINE_NAME_LENGTH = 256;
const MAX_BOUNDED_PIPELINE_DESCRIPTION_LENGTH = 2_048;
const MAX_BOUNDED_PIPELINE_ICON_LENGTH = 64;

function boundedString(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.slice(0, maxLength) : '';
}

/**
 * Walk one pipelines directory breadth-first without following symlinked
 * directories (a symlinked file is still listed and validated by the
 * caller), stopping once `maxEntries` entries were visited. Directories are
 * streamed one entry at a time through `opendir`, so a directory with a
 * flood of immediate children is never materialized past the remaining
 * budget; only the bounded set that was read is sorted, which keeps the
 * order deterministic for the files that made it in.
 */
async function resolveExcludedRootForms(
  excludedDescendantRoots: readonly string[] | undefined,
): Promise<string[]> {
  if (!excludedDescendantRoots || excludedDescendantRoots.length === 0) {
    return [];
  }
  const forms = new Set<string>();
  for (const excluded of excludedDescendantRoots) {
    const resolved = path.resolve(excluded);
    forms.add(resolved);
    try {
      forms.add(await realpath(resolved));
    } catch {
      // Missing excluded root still keeps its lexical form.
    }
  }
  return Array.from(forms);
}

function isInsideAnyRoot(candidate: string, roots: readonly string[]): boolean {
  return roots.some((root) => isPathInside(root, candidate));
}

async function enumerateYamlFiles(
  rootDir: string,
  maxEntries: number | undefined,
  excludedRoots: readonly string[] = [],
  signal?: AbortSignal,
): Promise<EnumeratedYamlFiles> {
  const files: string[] = [];
  const pendingDirs: string[] = [''];
  let visited = 0;
  let truncated = false;
  while (pendingDirs.length > 0) {
    signal?.throwIfAborted();
    const relativeDir = pendingDirs.shift() ?? '';
    const currentDir = path.join(rootDir, relativeDir);
    if (
      excludedRoots.length > 0 &&
      isInsideAnyRoot(path.resolve(currentDir), excludedRoots)
    ) {
      truncated = true;
      continue;
    }
    let dir: Awaited<ReturnType<typeof opendir>>;
    try {
      dir = await opendir(currentDir);
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') continue;
      throw error;
    }
    const entries: Dirent[] = [];
    let exhausted = false;
    // Breaking out of the iteration closes the directory handle.
    for await (const entry of dir) {
      // A flooded directory is streamed entry by entry; stop it promptly.
      signal?.throwIfAborted();
      if (maxEntries !== undefined && visited >= maxEntries) {
        exhausted = true;
        break;
      }
      visited += 1;
      entries.push(entry);
    }
    if (exhausted) {
      // Keep what was read: the files already listed are still valid.
      entries.sort((left, right) => left.name.localeCompare(right.name));
      for (const entry of entries) {
        if (entry.isFile() || entry.isSymbolicLink()) {
          files.push(
            relativeDir ? path.join(relativeDir, entry.name) : entry.name,
          );
        }
      }
      return { files, truncated: true, visited };
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relativePath = relativeDir
        ? path.join(relativeDir, entry.name)
        : entry.name;
      if (entry.isDirectory()) {
        if (
          excludedRoots.length > 0 &&
          isInsideAnyRoot(path.resolve(rootDir, relativePath), excludedRoots)
        ) {
          truncated = true;
          continue;
        }
        pendingDirs.push(relativePath);
        continue;
      }
      if (entry.isFile() || entry.isSymbolicLink()) {
        files.push(relativePath);
      }
    }
  }
  return { files, truncated, visited };
}

/**
 * `full` runs each document through `normalizePipeline`, rejecting any it
 * refuses. `scope` reads only the declared scopes, for a listing: full
 * normalization expands static matrices, so a size-bounded document could
 * still cost a lot of synchronous work (CAN-965).
 */
export type DiscoveryValidation = 'full' | 'scope';

/**
 * One scan of `cwd`'s pipelines folders, writing nothing. `existingFilePaths`
 * lists every YAML candidate that exists, parsed or not, for the share-link
 * reconcile that the daemon runs after it.
 */
export interface DiscoverProjectPipelinesOptions {
  /** Descendant roots (e.g. child repos of a workspace root) that must never be scanned. */
  readonly excludedDescendantRoots?: readonly string[];
  /**
   * Ends the scan between directories and files once aborted, so a caller
   * that was answered as cancelled leaves no read running past its slot.
   */
  readonly signal?: AbortSignal;
}

export async function discoverProjectPipelineFiles(
  host: ProjectPipelineDiscoveryHost,
  cwd: string,
  limits: DiscoverProjectPipelinesLimits | undefined,
  validation: DiscoveryValidation = 'full',
  captureBoundedDocument?: (
    info: PipelineInfo,
    pipeline: Pipeline,
    serializedBytes: number,
    rawDocument: string,
  ) => void,
  options?: DiscoverProjectPipelinesOptions,
): Promise<ProjectPipelineDiscovery> {
  const pipelines: PipelineInfo[] = [];
  const existingFilePaths: string[] = [];
  const seenDirs = new Set<string>();
  let truncated = false;
  let filesSeen = 0;
  let bytesRead = 0;
  // One entry budget and one serialized-size budget for the whole scan,
  // shared across candidate roots and files.
  let remainingEntries = limits?.maxEntries;
  let remainingSerializedBytes = limits?.maxSerializedBytes;
  // Bounded discovery is unattended, so a pipelines directory must resolve
  // inside the real checkout: a repository-controlled symlink must not point
  // the scan at arbitrary paths. The live, user-initiated path is not
  // contained this way, so a refusal is reported as truncation.
  const realCwd = limits ? await realpath(cwd) : null;
  const excludedRoots = await resolveExcludedRootForms(
    options?.excludedDescendantRoots,
  );

  const signal = options?.signal;
  signal?.throwIfAborted();
  for (const pipelinesDir of host.projectPipelinesDirCandidates(cwd)) {
    signal?.throwIfAborted();
    const normalizedDir = path.resolve(pipelinesDir);
    if (seenDirs.has(normalizedDir)) continue;
    seenDirs.add(normalizedDir);

    let realPipelinesDirForCheck: string | null = null;
    if (realCwd !== null) {
      let realDir: string;
      try {
        realDir = await realpath(pipelinesDir);
      } catch (error) {
        if (getErrorCode(error) === 'ENOENT') continue;
        throw error;
      }
      if (
        !isPathInside(realCwd, realDir) ||
        isInsideAnyRoot(normalizedDir, excludedRoots) ||
        isInsideAnyRoot(realDir, excludedRoots)
      ) {
        truncated = true;
        continue;
      }
      realPipelinesDirForCheck = realDir;
    } else if (
      excludedRoots.length > 0 &&
      isInsideAnyRoot(normalizedDir, excludedRoots)
    ) {
      truncated = true;
      continue;
    }

    const enumerated = await enumerateYamlFiles(
      pipelinesDir,
      remainingEntries,
      excludedRoots,
      signal,
    );
    if (enumerated.truncated) truncated = true;
    if (remainingEntries !== undefined) {
      remainingEntries = Math.max(0, remainingEntries - enumerated.visited);
    }

    for (const entry of enumerated.files) {
      if (!isYamlPipelineFile(entry)) {
        continue;
      }

      const relativeFilePath = normalizeRelativePath(entry);
      const absolutePath = path.join(pipelinesDir, entry);
      if (limits && filesSeen >= limits.maxFiles) {
        truncated = true;
        break;
      }
      filesSeen += 1;
      // Outside the per-file catch, which skips errors without a code.
      signal?.throwIfAborted();

      try {
        let fileStats: { birthtime: Date; mtime: Date; size: number };
        let raw: string;
        if (limits && realPipelinesDirForCheck !== null) {
          const remainingBytes = Math.max(0, limits.maxBytes - bytesRead);
          const opened = await openAndReadBoundedFile(
            absolutePath,
            realPipelinesDirForCheck,
            remainingBytes,
            excludedRoots,
          );
          if (opened.outcome === 'skip') {
            if (opened.truncated) truncated = true;
            continue;
          }
          existingFilePaths.push(absolutePath);
          if (opened.outcome === 'too-large') {
            truncated = true;
            continue;
          }
          bytesRead += opened.bytesRead;
          fileStats = opened.stats;
          raw = opened.raw;
        } else {
          const lstats = await lstat(absolutePath);
          if (lstats.isSymbolicLink()) {
            const [resolved, realPipelinesDir] = await Promise.all([
              realpath(absolutePath),
              realpath(pipelinesDir),
            ]);
            if (
              !isPathInside(realPipelinesDir, resolved) ||
              isInsideAnyRoot(resolved, excludedRoots)
            ) {
              continue;
            }
          } else if (
            excludedRoots.length > 0 &&
            isInsideAnyRoot(path.resolve(absolutePath), excludedRoots)
          ) {
            truncated = true;
            continue;
          }

          const stats = await stat(absolutePath);
          if (!stats.isFile()) {
            continue;
          }
          existingFilePaths.push(absolutePath);
          if (limits && bytesRead + stats.size > limits.maxBytes) {
            truncated = true;
            continue;
          }
          bytesRead += stats.size;
          fileStats = stats;
          raw = await readFile(absolutePath, 'utf8');
        }

        const pipeline: Pipeline = parsePipelineText(raw);
        // Unattended: js-yaml keeps aliases as shared references, so a
        // document within the raw byte budget can still be exponentially
        // larger once anything copies it. Bound its serialized size before
        // normalization or metadata projection touch it; the check stops
        // at the budget instead of expanding the aliases.
        let serializedBytes = 0;
        if (remainingSerializedBytes !== undefined) {
          // The walk's cost is charged to one scan-wide budget whether or
          // not the document fit, so many amplified files cannot multiply
          // the work: once the budget is spent every further document is
          // skipped at no cost and reported as truncation.
          const measured = measureSerializedBytes(
            pipeline,
            remainingSerializedBytes,
          );
          remainingSerializedBytes = Math.max(
            0,
            remainingSerializedBytes - measured.bytes,
          );
          serializedBytes = measured.bytes;
          if (measured.exceeded) {
            truncated = true;
            continue;
          }
        }
        const normalized =
          validation === 'scope'
            ? { scope: normalizePipelineScopes(pipeline.scope, 'Pipeline') }
            : normalizePipeline(pipeline, {
                defaultShell: host.defaultShell(),
              });
        if (limits) {
          // Unattended: metadata must be bounded strings. A name that is
          // not one is a pipeline the summary cannot carry, so it is
          // skipped and reported; description and icon are clamped.
          if (
            typeof pipeline.name !== 'string' ||
            pipeline.name.length > MAX_BOUNDED_PIPELINE_NAME_LENGTH
          ) {
            truncated = true;
            continue;
          }
          const info: PipelineInfo = {
            id: getProjectPipelineId(relativeFilePath),
            name: pipeline.name,
            description: boundedString(
              pipeline.description,
              MAX_BOUNDED_PIPELINE_DESCRIPTION_LENGTH,
            ),
            icon: boundedString(
              pipeline.icon,
              MAX_BOUNDED_PIPELINE_ICON_LENGTH,
            ),
            filename: relativeFilePath,
            createdAt: getCreatedAt(fileStats),
            updatedAt: fileStats.mtime.toISOString(),
            triggerTypes: getTriggerTypes(pipeline.on),
            stepCount: Object.values(pipeline.jobs).reduce(
              (count, job) => count + job.steps.length,
              0,
            ),
            scopes: normalized.scope,
            source: 'project',
            readonly: true,
            filePath: absolutePath,
          };
          pipelines.push(info);
          captureBoundedDocument?.(info, pipeline, serializedBytes, raw);
          continue;
        }
        pipelines.push({
          id: getProjectPipelineId(relativeFilePath),
          name: pipeline.name,
          description: pipeline.description ?? '',
          icon: pipeline.icon ?? '',
          filename: relativeFilePath,
          createdAt: getCreatedAt(fileStats),
          updatedAt: fileStats.mtime.toISOString(),
          triggerTypes: getTriggerTypes(pipeline.on),
          stepCount: Object.values(pipeline.jobs).reduce(
            (count, job) => count + job.steps.length,
            0,
          ),
          scopes: normalized.scope,
          source: 'project',
          readonly: true,
          filePath: absolutePath,
        });
      } catch (error) {
        const code = getErrorCode(error);
        if (code === 'ENOENT' || code === undefined) {
          continue;
        }
        throw error;
      }
    }
  }

  pipelines.sort((left, right) => left.filename.localeCompare(right.filename));
  return { pipelines, truncated, existingFilePaths };
}

export interface BoundedProjectPipelineDocument {
  /** The parsed document as discovery read and bounded it, before normalization. */
  pipeline: Pipeline;
  /** Its serialized size as discovery measured it. */
  serializedBytes: number;
}

/**
 * Bounded discovery that writes nothing and does no normalization work: no
 * share-link metadata is attached or reconciled, so a read of a checkout
 * nobody opened (the Library's count of other worktrees' project pipelines,
 * CAN-965) never moves a published workflow's saved binding, and only each
 * document's declared scopes are validated, so no static matrix is
 * expanded. Rows carry no author-side share link, and a document that
 * parses with valid scopes is listed even where a run would refuse it.
 */
export async function readProjectPipelinesWithinBounds(
  host: ProjectPipelineDiscoveryHost,
  cwd: string,
  limits: DiscoverProjectPipelinesLimits,
  /**
   * `full` lists only documents that pass the run's own normalization, as
   * the scheduler's discovery does, still writing nothing (CAN-5782).
   */
  validation: DiscoveryValidation = 'scope',
  options?: DiscoverProjectPipelinesOptions,
): Promise<BoundedProjectPipelineDiscovery> {
  const { pipelines, truncated } = await discoverProjectPipelineFiles(
    host,
    cwd,
    limits,
    validation,
    undefined,
    options,
  );
  return { pipelines, truncated };
}

/**
 * Validates that a checkout root resolves cleanly to its expected directory
 * without symlink redirection: the root itself is a real directory (not a
 * link), its realpath equals its real parent joined with its name, and a
 * checkout under `dataRoot` resolves inside the real `dataRoot`. OS-level
 * parent links (e.g. `/var` -> `/private/var`) stay allowed. Shared by the
 * daemon's worktree list and main's compatibility reader so both scan only a
 * checkout that passes the same checks.
 */
export async function validateProjectCheckoutRoot(
  absolutePath: string,
  dataRoot: string,
): Promise<{ valid: true; realCheckoutRoot: string } | { valid: false }> {
  const resolvedCheckout = path.resolve(absolutePath);
  let rootLstat;
  try {
    rootLstat = await lstat(resolvedCheckout);
  } catch {
    return { valid: false };
  }
  if (!rootLstat.isDirectory() || rootLstat.isSymbolicLink()) {
    return { valid: false };
  }
  let realCheckoutRoot: string;
  let realParent: string;
  try {
    [realCheckoutRoot, realParent] = await Promise.all([
      realpath(resolvedCheckout),
      realpath(path.dirname(resolvedCheckout)),
    ]);
  } catch {
    return { valid: false };
  }
  if (
    realCheckoutRoot !== path.join(realParent, path.basename(resolvedCheckout))
  ) {
    return { valid: false };
  }
  const resolvedDataRoot = path.resolve(dataRoot);
  if (isPathInside(resolvedDataRoot, resolvedCheckout)) {
    let realDataRoot: string;
    try {
      realDataRoot = await realpath(resolvedDataRoot);
    } catch {
      return { valid: false };
    }
    const relFromDataRoot = path.relative(resolvedDataRoot, resolvedCheckout);
    if (realCheckoutRoot !== path.join(realDataRoot, relFromDataRoot)) {
      return { valid: false };
    }
  }
  return { valid: true, realCheckoutRoot };
}

/** Read a uniquely named document without normalizing or reopening it. */
export async function readProjectPipelineWithinBounds(
  host: ProjectPipelineDiscoveryHost,
  cwd: string,
  limits: DiscoverProjectPipelinesLimits,
  matches: (info: Pick<PipelineInfo, 'id' | 'filename'>) => boolean,
): Promise<{ pipeline?: Pipeline; truncated: boolean; ambiguous: boolean }> {
  let match: Pipeline | undefined;
  let ambiguous = false;
  const { truncated } = await discoverProjectPipelineFiles(
    host,
    cwd,
    limits,
    'scope',
    (info, pipeline) => {
      if (!matches(info)) return;
      // Dispatch normalizes candidates before choosing the first match.
      // A scope-only scan cannot determine which of several matches will run.
      if (match) ambiguous = true;
      else match = pipeline;
    },
  );
  return { pipeline: ambiguous ? undefined : match, truncated, ambiguous };
}

export async function loadProjectPipelineFromDisk(
  filePath: string,
): Promise<Pipeline> {
  const raw = await readFile(filePath, 'utf8');
  return parsePipelineText(raw);
}

/** Bounds for reading one repository pipeline file. */
export interface ProjectPipelineFileLimits {
  /** Bytes on disk; a larger file is refused before it is read in full. */
  maxBytes: number;
  /** Serialized size of the parsed document, measured before anyone copies it. */
  maxSerializedBytes: number;
}

export const PROJECT_PIPELINE_FILE_LIMITS: ProjectPipelineFileLimits = {
  maxBytes: 4 * 1024 * 1024,
  maxSerializedBytes: 4 * 1024 * 1024,
};

export type ProjectPipelineFileRefusalReason =
  | 'outside-pipelines-directory'
  | 'not-a-file'
  | 'changed-during-read'
  | 'too-large'
  | 'too-large-when-parsed'
  | 'invalid-yaml';

const PROJECT_PIPELINE_FILE_REFUSAL_MESSAGES: Record<
  ProjectPipelineFileRefusalReason,
  string
> = {
  'outside-pipelines-directory':
    'Workflow file is outside the project pipelines directory',
  'not-a-file': 'Workflow path is not a regular file',
  'changed-during-read': 'Workflow file changed while it was being read',
  'too-large': 'Workflow file is too large',
  'too-large-when-parsed': 'Workflow file is too large once parsed',
  'invalid-yaml': 'Workflow file is not valid YAML',
};

/**
 * A repository pipeline file the bounded loader would not read. The message
 * names only the reason (and, for a YAML syntax error, its line and column):
 * never the path, a link target or the file's content.
 */
export class ProjectPipelineFileRefusal extends Error {
  readonly reason: ProjectPipelineFileRefusalReason;

  constructor(reason: ProjectPipelineFileRefusalReason, detail?: string) {
    const message = PROJECT_PIPELINE_FILE_REFUSAL_MESSAGES[reason];
    super(detail ? `${message} (${detail})` : message);
    this.name = 'ProjectPipelineFileRefusal';
    this.reason = reason;
  }
}

// Neither flag exists on Windows, where both are `undefined` at runtime
// although Node's types declare numbers: OR in 0 there, never NaN. The
// identity check after the open still refuses a swapped file, and a FIFO is
// still refused by the regular-file check.
const OPEN_NO_FOLLOW: number = fsConstants.O_NOFOLLOW ?? 0;
// A FIFO opened for reading without it blocks until a writer appears.
const OPEN_NON_BLOCKING: number = fsConstants.O_NONBLOCK ?? 0;

/** The pipelines directory that lexically holds `filePath`, resolved. */
async function realPipelinesDirectoryFor(
  host: ProjectPipelineDiscoveryHost,
  cwd: string,
  filePath: string,
): Promise<string> {
  const pipelinesDir = host
    .projectPipelinesDirCandidates(cwd)
    .map((candidate) => path.resolve(candidate))
    .find((candidate) => isPathInside(candidate, filePath));
  if (pipelinesDir === undefined) {
    throw new ProjectPipelineFileRefusal('outside-pipelines-directory');
  }
  const [realCwd, realDir] = await Promise.all([
    realpath(cwd),
    realpath(pipelinesDir),
  ]);
  // A repository-controlled symlink must not move the directory itself out
  // of the checkout.
  if (!isPathInside(realCwd, realDir)) {
    throw new ProjectPipelineFileRefusal('outside-pipelines-directory');
  }
  return realDir;
}

/** Read at most `min(size, maxBytes) + 1` bytes, refusing anything larger. */
async function readBoundedText(
  handle: FileHandle,
  size: number,
  maxBytes: number,
): Promise<string> {
  const buffer = Buffer.alloc(Math.min(size, maxBytes) + 1);
  let filled = 0;
  while (filled < buffer.length) {
    const { bytesRead } = await handle.read(
      buffer,
      filled,
      buffer.length - filled,
      filled,
    );
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  if (filled > maxBytes) throw new ProjectPipelineFileRefusal('too-large');
  // More bytes than the open file reported: it grew while being read.
  if (filled > size) {
    throw new ProjectPipelineFileRefusal('changed-during-read');
  }
  return buffer.toString('utf8', 0, filled);
}

function yamlErrorPosition(error: unknown): string | undefined {
  if (!(error instanceof Error) || error.name !== 'YAMLException') {
    return undefined;
  }
  if (!('mark' in error)) return '';
  const mark = error.mark;
  if (
    typeof mark !== 'object' ||
    mark === null ||
    !('line' in mark) ||
    !('column' in mark) ||
    typeof mark.line !== 'number' ||
    typeof mark.column !== 'number'
  ) {
    return '';
  }
  return `line ${mark.line + 1}, column ${mark.column + 1}`;
}

/** Parse without letting a YAML syntax error quote the file's lines. */
function parseBoundedPipelineText(raw: string): Pipeline {
  try {
    return parsePipelineText(raw);
  } catch (error) {
    const position = yamlErrorPosition(error);
    if (position === undefined) throw error;
    throw new ProjectPipelineFileRefusal('invalid-yaml', position || undefined);
  }
}

/**
 * Read one repository pipeline file the caller already named by path,
 * contained to the project pipelines directory that holds it and bounded
 * like discovery. Unlike {@link readProjectPipelineWithinBounds}, which
 * scans the checkout for a match, this opens exactly `filePath`; it is the
 * read for every repository pipeline path a caller holds, and
 * {@link loadProjectPipelineFromDisk} stays for the app's own store files.
 *
 * - The real file must be inside the real pipelines directory, which must be
 *   inside the real checkout. A symlinked file that resolves inside it still
 *   loads, as discovery lists it.
 * - The real path is opened without following a final symlink (one swapped
 *   in is refused) and without blocking (a FIFO is refused as not a file).
 *   With the file held open, a fresh real path of `filePath` must still be
 *   inside the directory and name the same file, so a swap between the check
 *   and the open is refused.
 * - The byte bound is checked on the held file and enforced while reading
 *   it, then the parsed document's serialized size is bounded before any
 *   caller normalizes or copies it.
 */
async function openAndReadBoundedFile(
  absolutePath: string,
  realDir: string,
  maxBytes: number,
  excludedRoots: readonly string[],
): Promise<
  | { readonly outcome: 'skip'; readonly truncated?: boolean }
  | { readonly outcome: 'too-large' }
  | {
      readonly outcome: 'ok';
      readonly raw: string;
      readonly bytesRead: number;
      readonly stats: { birthtime: Date; mtime: Date; size: number };
    }
> {
  const resolvedFile = path.resolve(absolutePath);
  if (isInsideAnyRoot(resolvedFile, excludedRoots)) {
    return { outcome: 'skip', truncated: true };
  }
  let realFile: string;
  try {
    realFile = await realpath(resolvedFile);
  } catch (error) {
    const code = getErrorCode(error);
    // A vanished file or a dangling link names no workflow and is skipped as
    // before; a link loop is a candidate the scan could not read, so the
    // list is reported partial.
    if (code === 'ENOENT' || code === 'ENOTDIR') return { outcome: 'skip' };
    if (code === 'ELOOP') return { outcome: 'skip', truncated: true };
    throw error;
  }
  // A link leading out of the pipelines folder is a standing policy refusal,
  // skipped as before rather than reported as a failed read.
  if (!isPathInside(realDir, realFile)) {
    return { outcome: 'skip' };
  }
  if (isInsideAnyRoot(realFile, excludedRoots)) {
    return { outcome: 'skip', truncated: true };
  }

  let handle: FileHandle;
  try {
    handle = await open(
      realFile,
      fsConstants.O_RDONLY | OPEN_NO_FOLLOW | OPEN_NON_BLOCKING,
    );
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'ENOENT') return { outcome: 'skip' };
    if (
      code === 'ENOTDIR' ||
      code === 'ELOOP' ||
      code === 'EMLINK' ||
      code === 'ENXIO'
    ) {
      return { outcome: 'skip', truncated: true };
    }
    throw error;
  }
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) return { outcome: 'skip' };
    // Past this point the path checked out before the open: a different
    // answer now is a swap mid-read, reported as partial.
    const reachedPath = await realpath(resolvedFile);
    if (!isPathInside(realDir, reachedPath)) {
      return { outcome: 'skip', truncated: true };
    }
    if (isInsideAnyRoot(reachedPath, excludedRoots)) {
      return { outcome: 'skip', truncated: true };
    }
    const reached = await stat(reachedPath, { bigint: true });
    if (opened.dev !== reached.dev || opened.ino !== reached.ino) {
      return { outcome: 'skip', truncated: true };
    }
    if (opened.size > BigInt(maxBytes)) {
      return { outcome: 'too-large' };
    }
    const size = Number(opened.size);
    const raw = await readBoundedText(handle, size, maxBytes);
    const numStats = await handle.stat();
    return {
      outcome: 'ok',
      raw,
      bytesRead: size,
      stats: {
        birthtime: numStats.birthtime,
        mtime: numStats.mtime,
        size: numStats.size,
      },
    };
  } catch (error) {
    if (error instanceof ProjectPipelineFileRefusal) {
      if (error.reason === 'too-large') return { outcome: 'too-large' };
      return { outcome: 'skip', truncated: true };
    }
    const code = getErrorCode(error);
    if (code === 'ENOENT') return { outcome: 'skip' };
    if (code === 'ENOTDIR') return { outcome: 'skip', truncated: true };
    throw error;
  } finally {
    await handle.close();
  }
}

export interface LoadedBoundedProjectPipelineDocument {
  readonly pipeline: Pipeline;
  readonly raw: string;
  readonly serializedBytes: number;
}

/**
 * Same open-and-verify bounded read as {@link loadProjectPipelineWithinBounds},
 * also returning the verified raw YAML text and measured serialized size so
 * callers never reopen the file.
 */
export async function loadProjectPipelineDocumentWithinBounds(
  host: ProjectPipelineDiscoveryHost,
  cwd: string,
  filePath: string,
  limits: ProjectPipelineFileLimits = PROJECT_PIPELINE_FILE_LIMITS,
  options?: DiscoverProjectPipelinesOptions,
): Promise<LoadedBoundedProjectPipelineDocument> {
  options?.signal?.throwIfAborted();
  const resolvedFile = path.resolve(filePath);
  const excludedRoots = await resolveExcludedRootForms(
    options?.excludedDescendantRoots,
  );
  options?.signal?.throwIfAborted();
  if (isInsideAnyRoot(resolvedFile, excludedRoots)) {
    throw new ProjectPipelineFileRefusal('outside-pipelines-directory');
  }
  const realDir = await realPipelinesDirectoryFor(host, cwd, resolvedFile);
  if (isInsideAnyRoot(realDir, excludedRoots)) {
    throw new ProjectPipelineFileRefusal('outside-pipelines-directory');
  }
  const realFile = await realpath(resolvedFile);
  if (
    !isPathInside(realDir, realFile) ||
    isInsideAnyRoot(realFile, excludedRoots)
  ) {
    throw new ProjectPipelineFileRefusal('outside-pipelines-directory');
  }

  let handle: FileHandle;
  try {
    handle = await open(
      realFile,
      fsConstants.O_RDONLY | OPEN_NO_FOLLOW | OPEN_NON_BLOCKING,
    );
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw new ProjectPipelineFileRefusal('changed-during-read');
    }
    throw error;
  }
  let raw: string;
  // Closed on every path: refusal, read error or success.
  try {
    // BigInt stats: Windows file ids can exceed 2^53, where number stats
    // would round two different files to the same `ino`.
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) throw new ProjectPipelineFileRefusal('not-a-file');
    const reachedPath = await realpath(resolvedFile);
    if (
      !isPathInside(realDir, reachedPath) ||
      isInsideAnyRoot(reachedPath, excludedRoots)
    ) {
      throw new ProjectPipelineFileRefusal('outside-pipelines-directory');
    }
    const reached = await stat(reachedPath, { bigint: true });
    if (opened.dev !== reached.dev || opened.ino !== reached.ino) {
      throw new ProjectPipelineFileRefusal('changed-during-read');
    }
    if (opened.size > BigInt(limits.maxBytes)) {
      throw new ProjectPipelineFileRefusal('too-large');
    }
    raw = await readBoundedText(handle, Number(opened.size), limits.maxBytes);
  } finally {
    await handle.close();
  }
  // An abort that landed during the open or read returns nothing.
  options?.signal?.throwIfAborted();

  const pipeline = parseBoundedPipelineText(raw);
  const measured = measureSerializedBytes(pipeline, limits.maxSerializedBytes);
  if (measured.exceeded) {
    throw new ProjectPipelineFileRefusal('too-large-when-parsed');
  }
  return { pipeline, raw, serializedBytes: measured.bytes };
}

export async function loadProjectPipelineWithinBounds(
  host: ProjectPipelineDiscoveryHost,
  cwd: string,
  filePath: string,
  limits: ProjectPipelineFileLimits = PROJECT_PIPELINE_FILE_LIMITS,
  options?: DiscoverProjectPipelinesOptions,
): Promise<Pipeline> {
  const loaded = await loadProjectPipelineDocumentWithinBounds(
    host,
    cwd,
    filePath,
    limits,
    options,
  );
  return loaded.pipeline;
}
