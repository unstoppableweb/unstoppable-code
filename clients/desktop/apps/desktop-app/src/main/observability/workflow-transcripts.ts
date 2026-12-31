import { constants } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { safeJsonParse } from '@canopy/core-runtime/observability';
import {
  mkdir,
  open,
  lstat,
  realpath,
  readdir,
  rename,
  rmdir,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, join, relative, isAbsolute, sep } from 'node:path';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  type AgentAuditEntry,
} from '@canopy/desktop-shared/types';
import { yieldToEventLoop } from '../lib/chat-transcript-field-spool';
import { getChatScopeSealedStorage } from '../lib/chat-scope-file-codec';
import { isErrnoException } from '../lib/type-guards';
import {
  getAgentObservabilityTranscriptFilePath,
  getWorkflowAuditTranscriptsDir,
} from '../lib/paths';

export const WORKFLOW_TRANSCRIPT_MAX_BYTES = 8 * 1024 * 1024;
export const WORKFLOW_TRANSCRIPT_MAX_FRAME_BYTES =
  4 * Math.ceil((WORKFLOW_TRANSCRIPT_MAX_BYTES + 33) / 3);
const MAX_SIDECAR_BYTES =
  WORKFLOW_TRANSCRIPT_MAX_BYTES * (4 * Math.ceil(34 / 3) + 1);
export const WORKFLOW_TRANSCRIPT_WRITE_FLAGS =
  constants.O_RDWR | constants.O_CREAT;
const committedLimits = new Map<string, number>();
const activeAppendPaths = new Set<string>();

async function anchoredWorkflowRoot(writable = false): Promise<string> {
  const root = getWorkflowAuditTranscriptsDir();
  const parent = dirname(root);
  const data = dirname(parent);
  if (writable) {
    const existing = await lstat(parent).catch((error: unknown) => {
      if (isErrnoException(error) && error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (existing && !existing.isDirectory()) refuseUnsafeTranscript();
    await mkdir(root, { recursive: true });
  }
  const canonicalData = await realpath(data);
  if (!(await lstat(parent)).isDirectory()) refuseUnsafeTranscript();
  if ((await realpath(parent)) !== join(canonicalData, basename(parent)))
    refuseUnsafeTranscript();
  if (!(await lstat(root)).isDirectory()) refuseUnsafeTranscript();
  const expected = join(canonicalData, basename(parent), basename(root));
  if ((await realpath(root)) !== expected) refuseUnsafeTranscript();
  return expected;
}

export async function canUnlinkWorkflowTranscript(
  path: string,
): Promise<boolean> {
  return (await verifiedUnlinkParent(path)) !== undefined;
}

interface VerifiedScopeDirectory {
  path: string;
  dev: number;
  ino: number;
}

async function verifiedUnlinkParent(
  path: string,
): Promise<VerifiedScopeDirectory | undefined> {
  try {
    const root = getWorkflowAuditTranscriptsDir();
    const local = relative(root, path).split(sep);
    if (
      local.length !== 2 ||
      !local[0] ||
      !local[1] ||
      !safeSegment(local[0]) ||
      !/^[a-zA-Z0-9_-]+\.cwfenc(?:\.rejected)?$/.test(local[1])
    )
      return undefined;
    if (
      !(await lstat(root)).isDirectory() ||
      !(await lstat(dirname(path))).isDirectory()
    )
      return undefined;
    if (!(await lstat(path)).isFile()) return undefined;
    const verifiedRoot = await anchoredWorkflowRoot();
    const resolved = await realpath(path);
    const inside = relative(verifiedRoot, resolved);
    const parent = join(verifiedRoot, local[0]);
    if (
      inside === '' ||
      inside === '..' ||
      inside.startsWith(`..${sep}`) ||
      isAbsolute(inside) ||
      dirname(resolved) !== parent
    )
      return undefined;
    const directory = await lstat(parent);
    return { path: parent, dev: directory.dev, ino: directory.ino };
  } catch {
    return undefined;
  }
}

async function unlinkContained(
  target: string,
  parent: VerifiedScopeDirectory,
): Promise<void> {
  const [directory, canonical, file] = await Promise.all([
    lstat(dirname(target)),
    realpath(dirname(target)),
    lstat(target),
  ]);
  if (
    !directory.isDirectory() ||
    directory.dev !== parent.dev ||
    directory.ino !== parent.ino ||
    canonical !== parent.path ||
    !file.isFile()
  )
    refuseUnsafeTranscript();
  await unlink(target);
}

export async function removeEmptyWorkflowScopeDirectory(
  path: string,
): Promise<void> {
  const local = relative(getWorkflowAuditTranscriptsDir(), path).split(sep);
  if (local.length !== 2 || !local[0] || !safeSegment(local[0])) return;
  try {
    const expected = join(await anchoredWorkflowRoot(), local[0]);
    const directory = dirname(path);
    if (!(await lstat(directory)).isDirectory()) return;
    if ((await realpath(directory)) !== expected) return;
    if ((await readdir(directory)).length === 0) await rmdir(directory);
  } catch {}
}

export async function removeWorkflowTranscript(path: string): Promise<void> {
  const targets = path.endsWith('.rejected')
    ? [path]
    : [path, `${path}.rejected`];
  for (const target of targets) {
    const parent = await verifiedUnlinkParent(target);
    if (parent === undefined) continue;
    try {
      await unlinkContained(target, parent);
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'ENOENT') throw error;
    }
    forgetWorkflowTranscript(target);
    committedLimits.delete(target);
  }
}

export async function purgeWorkflowScopeTranscripts(
  scopeId: string,
): Promise<void> {
  if (!safeSegment(scopeId)) return;
  await anchoredWorkflowRoot();
  const directory = join(getWorkflowAuditTranscriptsDir(), scopeId);
  if (!(await lstat(directory).catch(() => undefined))?.isDirectory()) return;
  for (const file of await readdir(directory, { withFileTypes: true })) {
    if (
      file.isFile() &&
      /^[a-zA-Z0-9_-]+\.cwfenc(?:\.rejected)?$/.test(file.name)
    )
      await removeWorkflowTranscript(join(directory, file.name)).catch(
        () => {},
      );
  }
}

const WORKFLOW_PROJECT_CHAT_EVENT_TYPES: ReadonlySet<string> = new Set([
  'worktree_chat',
  'standalone_chat',
  'worktree_plan_chat',
]);

export function isWorkflowProjectChatRequest(request: {
  id: string;
  eventType: string;
}): boolean {
  return (
    WORKFLOW_PROJECT_CHAT_EVENT_TYPES.has(request.eventType) &&
    request.id.startsWith(`chat:${PIPELINE_EDITOR_PROJECT_ID}/`)
  );
}

export function chatSummaryProjectFromId(
  id: string | undefined,
): string | undefined {
  return id?.match(/^helper:chat-summary:([^/]+)\/[^/]+\/[^/]+:[^:]+$/)?.[1];
}

export function isWorkflowAuditTranscript(entry: {
  eventType: string;
  projectId?: string;
  id?: string;
}): boolean {
  return (
    entry.eventType === 'pipeline_editor' ||
    (entry.projectId === PIPELINE_EDITOR_PROJECT_ID &&
      WORKFLOW_PROJECT_CHAT_EVENT_TYPES.has(entry.eventType)) ||
    (entry.eventType === 'chat_summary' &&
      (entry.projectId === PIPELINE_EDITOR_PROJECT_ID ||
        chatSummaryProjectFromId(entry.id) === PIPELINE_EDITOR_PROJECT_ID))
  );
}
export interface WorkflowTranscriptIdentity {
  scopeId: string;
  auditFileId: string;
}
function safeSegment(value: string): boolean {
  return /^[a-zA-Z0-9_-]+$/.test(value);
}
type AuditTranscriptEntry = Pick<
  AgentAuditEntry,
  'id' | 'eventType' | 'startedAt' | 'projectId' | 'worktreeId'
>;

export function workflowTranscriptIdentity(
  entry: AuditTranscriptEntry,
): WorkflowTranscriptIdentity | undefined {
  if (!isWorkflowAuditTranscript(entry)) return undefined;
  if (!entry.worktreeId || !safeSegment(entry.worktreeId))
    throw new Error('Invalid workflow audit scope');
  return {
    scopeId: entry.worktreeId,
    auditFileId: `${entry.startedAt.slice(0, 10)}__${basename(getAgentObservabilityTranscriptFilePath(entry), '.jsonl')}`,
  };
}
export function workflowTranscriptPath(
  identity: WorkflowTranscriptIdentity,
): string {
  if (!safeSegment(identity.scopeId) || !safeSegment(identity.auditFileId))
    throw new Error('Invalid workflow audit identity');
  return join(
    getWorkflowAuditTranscriptsDir(),
    identity.scopeId,
    `${identity.auditFileId}.cwfenc`,
  );
}
export function auditTranscriptPath(entry: AuditTranscriptEntry): string {
  const identity = workflowTranscriptIdentity(entry);
  return identity
    ? workflowTranscriptPath(identity)
    : getAgentObservabilityTranscriptFilePath(entry);
}
function aad(
  identity: WorkflowTranscriptIdentity,
  offset: number,
): { purpose: string; scopeId: string; auditFileId: string; offset: number } {
  return { purpose: 'workflow-audit-transcript', ...identity, offset };
}
function refuseUnsafeTranscript(): never {
  process.stderr.write(
    '[observability] workflow transcript rejected: unsafe_file_type\n',
  );
  throw new Error('Unsafe workflow transcript file');
}

async function openWorkflowTranscript(
  path: string,
  writable = false,
): Promise<FileHandle> {
  const verifiedRoot = await anchoredWorkflowRoot(writable);
  if (writable) await mkdir(dirname(path), { recursive: true });
  const expectedScope = join(verifiedRoot, basename(dirname(path)));
  const scope = await lstat(dirname(path));
  if (!scope.isDirectory()) refuseUnsafeTranscript();
  if ((await realpath(dirname(path))) !== expectedScope)
    refuseUnsafeTranscript();
  const before = await lstat(path).catch((error: unknown) => {
    if (writable && isErrnoException(error) && error.code === 'ENOENT')
      return undefined;
    throw error;
  });
  if (before && !before.isFile()) refuseUnsafeTranscript();
  const flags =
    (writable ? WORKFLOW_TRANSCRIPT_WRITE_FLAGS : constants.O_RDONLY) |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);
  const handle = await open(path, flags, 0o600).catch((error: unknown) => {
    if (isErrnoException(error) && error.code === 'ELOOP')
      refuseUnsafeTranscript();
    throw error;
  });
  try {
    const actual = await handle.stat();
    if (
      !actual.isFile() ||
      actual.nlink !== 1 ||
      (before && (before.ino !== actual.ino || before.dev !== actual.dev))
    )
      refuseUnsafeTranscript();
    const [directory, canonical, named] = await Promise.all([
      lstat(dirname(path)),
      realpath(dirname(path)),
      lstat(path),
    ]);
    if (
      !directory.isDirectory() ||
      directory.dev !== scope.dev ||
      directory.ino !== scope.ino ||
      canonical !== expectedScope ||
      named.dev !== actual.dev ||
      named.ino !== actual.ino
    )
      refuseUnsafeTranscript();
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function readWorkflowTranscript(
  identity: WorkflowTranscriptIdentity,
): Promise<string> {
  try {
    return await readWorkflowTranscriptRecords(identity);
  } catch (error) {
    const path = workflowTranscriptPath(identity);
    verifiedLengths.delete(path);
    verifiedFiles.delete(path);
    throw error;
  }
}

const integrityRejections = new Map<
  string,
  { version: string; message: string }
>();

class WorkflowTranscriptIntegrityError extends Error {}

const quarantinedInodes = new Set<string>();

function isSealedFrameRejection(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'WorkflowSealedStorageError' &&
    'code' in error &&
    (error.code === 'authentication_failed' ||
      error.code === 'envelope_invalid')
  );
}

function fileVersion(stats: {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}): string {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}`;
}

async function* workflowRecords(
  identity: WorkflowTranscriptIdentity,
  cancelled: () => boolean = (): boolean => false,
): AsyncGenerator<string, void, unknown> {
  if (cancelled()) return;
  const path = workflowTranscriptPath(identity);
  const handle = await openWorkflowTranscript(path);
  let version: string | undefined;
  try {
    const stats = await handle.stat();
    version = fileVersion(stats);
    if (quarantinedInodes.has(`${stats.dev}:${stats.ino}`))
      throw new Error('Workflow transcript batch was quarantined');
    const rejected = integrityRejections.get(path);
    if (rejected?.version === version)
      throw new WorkflowTranscriptIntegrityError(rejected.message);
    integrityRejections.delete(path);
    const physicalSize = stats.size;
    const size = Math.min(
      physicalSize,
      committedLimits.get(path) ?? physicalSize,
    );
    if (size > MAX_SIDECAR_BYTES)
      throw new WorkflowTranscriptIntegrityError(
        'Workflow transcript exceeds budget',
      );
    const vault = await getChatScopeSealedStorage();
    const chunk = Buffer.alloc(64 * 1024);
    let fragments: Buffer[] = [];
    let fragmentBytes = 0;
    let position = 0;
    let offset = 0;
    let frames = 0;
    let plaintextBytes = 0;
    while (!cancelled()) {
      const limit = Math.min(size, committedLimits.get(path) ?? size);
      if (position >= limit) return;
      const length = Math.min(chunk.length, limit - position);
      const { bytesRead } = await handle.read(chunk, 0, length, position);
      if (!bytesRead) return;
      position += bytesRead;
      let cursor = 0;
      while (cursor < bytesRead && !cancelled()) {
        const newline = chunk.indexOf(10, cursor);
        const end = newline < 0 || newline >= bytesRead ? bytesRead : newline;
        fragmentBytes += end - cursor;
        if (fragmentBytes > WORKFLOW_TRANSCRIPT_MAX_FRAME_BYTES)
          throw new WorkflowTranscriptIntegrityError(
            'Workflow transcript frame exceeds budget',
          );
        fragments.push(Buffer.from(chunk.subarray(cursor, end)));
        if (end === bytesRead) break;
        const line = Buffer.concat(fragments, fragmentBytes).toString('latin1');
        fragments = [];
        fragmentBytes = 0;
        const envelope = Buffer.from(line, 'base64');
        if (envelope.toString('base64') !== line)
          throw new WorkflowTranscriptIntegrityError(
            'Invalid workflow audit frame',
          );
        const plaintext = await vault
          .open('transcript', aad(identity, offset), envelope)
          .catch((error: unknown): never => {
            if (isSealedFrameRejection(error))
              throw new WorkflowTranscriptIntegrityError(
                'Workflow audit frame failed authentication',
              );
            throw error;
          });
        plaintextBytes += plaintext.byteLength + 1;
        if (plaintextBytes > WORKFLOW_TRANSCRIPT_MAX_BYTES)
          throw new WorkflowTranscriptIntegrityError(
            'Workflow transcript exceeds logical budget',
          );
        if (
          cancelled() ||
          offset + line.length + 1 > (committedLimits.get(path) ?? size)
        )
          return;
        yield plaintext.toString('utf8');
        offset += line.length + 1;
        cursor = end + 1;
        frames += 1;
        if (frames % 64 === 0) await yieldToEventLoop();
      }
      await yieldToEventLoop();
    }
  } catch (error) {
    if (error instanceof WorkflowTranscriptIntegrityError && version)
      integrityRejections.set(path, { version, message: error.message });
    throw error;
  } finally {
    await handle.close();
  }
}

export async function workflowTranscriptHasDisplayableRecord(
  identity: WorkflowTranscriptIdentity,
  cancelled: () => boolean = (): boolean => false,
): Promise<boolean> {
  try {
    for await (const plaintext of workflowRecords(identity, cancelled)) {
      const record = safeJsonParse(plaintext);
      if (
        record &&
        record.type !== 'canopy_transcript_truncated' &&
        record.type !== 'canopy_injected_prompt'
      )
        return true;
    }
  } catch {}
  return false;
}

async function readWorkflowTranscriptRecords(
  identity: WorkflowTranscriptIdentity,
): Promise<string> {
  const lines: string[] = [];
  for await (const line of workflowRecords(identity)) lines.push(line);
  return lines.length ? `${lines.join('\n')}\n` : '';
}
const verifiedLengths = new Map<string, number>();
const verifiedFiles = new Map<string, string>();
const VERIFIED_PATH_LIMIT = 256;

export function forgetWorkflowTranscript(path: string): void {
  verifiedLengths.delete(path);
  verifiedFiles.delete(path);
  integrityRejections.delete(path);
}

function rememberVerifiedLength(path: string, length: number): void {
  verifiedLengths.delete(path);
  verifiedLengths.set(path, length);
  if (verifiedLengths.size > VERIFIED_PATH_LIMIT) {
    const oldest = verifiedLengths.keys().next().value;
    if (oldest !== undefined) {
      verifiedLengths.delete(oldest);
      verifiedFiles.delete(oldest);
    }
  }
}

async function verifySuffix(
  handle: FileHandle,
  identity: WorkflowTranscriptIdentity,
  offset: number,
  size: number,
): Promise<number> {
  const vault = await getChatScopeSealedStorage();
  const chunk = Buffer.alloc(64 * 1024);
  let fragments: Buffer[] = [];
  let fragmentBytes = 0;
  let position = offset;
  let frameStart = offset;
  while (position < size) {
    const length = Math.min(chunk.length, size - position);
    const { bytesRead } = await handle.read(chunk, 0, length, position);
    if (bytesRead === 0)
      throw new Error('Workflow audit changed during append');
    let cursor = 0;
    while (cursor < bytesRead) {
      const newline = chunk.indexOf(10, cursor);
      const end = newline < 0 || newline >= bytesRead ? bytesRead : newline;
      fragmentBytes += end - cursor;
      if (fragmentBytes > WORKFLOW_TRANSCRIPT_MAX_FRAME_BYTES)
        throw new Error('Workflow transcript frame exceeds budget');
      fragments.push(Buffer.from(chunk.subarray(cursor, end)));
      if (end === bytesRead) break;
      const text = Buffer.concat(fragments, fragmentBytes).toString('latin1');
      const envelope = Buffer.from(text, 'base64');
      if (envelope.toString('base64') !== text)
        throw new Error('Invalid workflow audit frame');
      await vault.open('transcript', aad(identity, frameStart), envelope);
      frameStart += fragmentBytes + 1;
      fragments = [];
      fragmentBytes = 0;
      cursor = end + 1;
      await yieldToEventLoop();
    }
    position += bytesRead;
    await yieldToEventLoop();
  }
  return frameStart;
}

async function writeAt(
  handle: FileHandle,
  contents: string,
  position: number,
): Promise<void> {
  const bytes = Buffer.from(contents);
  let written = 0;
  while (written < bytes.length) {
    const { bytesWritten } = await handle.write(
      bytes,
      written,
      bytes.length - written,
      position + written,
    );
    written += bytesWritten;
  }
}

export async function appendWorkflowTranscript(
  identity: WorkflowTranscriptIdentity,
  lines: readonly string[],
): Promise<void> {
  const path = workflowTranscriptPath(identity);
  if (activeAppendPaths.has(path))
    throw new Error('Workflow append already active');
  activeAppendPaths.add(path);
  try {
    const vault = await getChatScopeSealedStorage();
    const handle = await openWorkflowTranscript(path, true);
    let handleClosed = false;
    try {
      const file = await handle.stat();
      let size = file.size;
      const committed = committedLimits.get(path);
      if (committed !== undefined) {
        await handle.truncate(Math.min(size, committed));
        size = Math.min(size, committed);
        committedLimits.delete(path);
      }
      if (size > MAX_SIDECAR_BYTES)
        throw new Error('Workflow transcript exceeds budget');
      const fileKey = `${file.dev}:${file.ino}`;
      if (verifiedFiles.get(path) !== fileKey) {
        verifiedLengths.delete(path);
        verifiedFiles.delete(path);
      }
      const cached = verifiedLengths.get(path);
      const base = cached !== undefined && cached <= size ? cached : 0;
      let completeLength = base;
      if (size > base)
        completeLength = await verifySuffix(handle, identity, base, size);
      let offset = completeLength;
      const frames: string[] = [];
      for (const line of lines) {
        if (Buffer.byteLength(line) > WORKFLOW_TRANSCRIPT_MAX_BYTES)
          throw new Error('Workflow transcript record exceeds budget');
        const frame =
          (
            await vault.seal('transcript', aad(identity, offset), line)
          ).toString('base64') + '\n';
        frames.push(frame);
        offset += Buffer.byteLength(frame);
        if (frames.length % 64 === 0) await yieldToEventLoop();
      }
      if (size !== completeLength) await handle.truncate(completeLength);
      committedLimits.set(path, completeLength);
      try {
        await writeAt(handle, frames.join(''), completeLength);
      } catch (error) {
        try {
          await handle.truncate(completeLength);
          rememberVerifiedLength(path, completeLength);
          committedLimits.delete(path);
        } catch {
          verifiedLengths.delete(path);
          verifiedFiles.delete(path);
          committedLimits.set(path, completeLength);
          try {
            const quarantinedFile = await handle.stat();
            const quarantined = `${quarantinedFile.dev}:${quarantinedFile.ino}`;
            await handle.close();
            handleClosed = true;
            if (!(await canUnlinkWorkflowTranscript(path)))
              throw new Error('Unsafe workflow quarantine source');
            await rename(path, `${path}.rejected`);
            quarantinedInodes.add(quarantined);
            committedLimits.delete(path);
          } catch {}
        }
        throw error;
      }
      committedLimits.delete(path);
      rememberVerifiedLength(path, offset);
      verifiedFiles.set(path, fileKey);
    } finally {
      if (!handleClosed) await handle.close();
    }
  } finally {
    activeAppendPaths.delete(path);
  }
}
export async function retainWorkflowTranscripts(
  cutoffTime: number,
): Promise<void> {
  const root = getWorkflowAuditTranscriptsDir();
  if (!(await anchoredWorkflowRoot().catch(() => undefined))) return;
  for (const scope of await readdir(root, { withFileTypes: true }).catch(
    () => [],
  )) {
    if (!scope.isDirectory() || !safeSegment(scope.name)) continue;
    const directory = join(root, scope.name);
    if (!(await lstat(directory).catch(() => undefined))?.isDirectory())
      continue;
    for (const file of await readdir(directory, { withFileTypes: true }).catch(
      (): [] => [],
    )) {
      if (
        !file.isFile() ||
        !/^\d{4}-\d{2}-\d{2}__.*\.cwfenc(?:\.rejected)?$/.test(file.name)
      )
        continue;
      const time = Date.parse(file.name.slice(0, 10));
      if (Number.isFinite(time) && time < cutoffTime) {
        const path = join(directory, file.name);
        await removeWorkflowTranscript(path).catch(() => {});
      }
    }
  }
}
