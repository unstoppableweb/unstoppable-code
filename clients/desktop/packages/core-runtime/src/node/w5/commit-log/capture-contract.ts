import { isRecord } from './is-record';
import { isSafeWorkspaceId, isWindowsDeviceName } from '../../identifiers';

export const W5_CAPTURE_WORKSPACE_ID_MAX = 255;
export const W5_CAPTURE_KEY_MAX =
  'worktree:/'.length + W5_CAPTURE_WORKSPACE_ID_MAX + 256;

export const W5_CAPTURE_LIMITS = Object.freeze({
  files: 256,
  bytes: 8 * 1024 * 1024,
  responseBytes: 16 * 1024 * 1024,
  evidenceRows: 4096,
});

export type W5CaptureFile =
  | { readonly kind: 'index' | 'index-backup' }
  | { readonly kind: 'manifest' | 'worktrees'; readonly workspaceId: string };

export interface W5CaptureRequest {
  readonly files: readonly W5CaptureFile[];
  readonly discoverWorkspaces: boolean;
}

export type W5FileUnreadableReason = 'unsafe-path' | 'not-file' | 'io';

export type W5FileImage = W5CaptureFile &
  (
    | { readonly state: 'present'; readonly base64: string }
    | { readonly state: 'absent' }
    | { readonly state: 'unreadable'; readonly reason: W5FileUnreadableReason }
  );

export type W5ConfinedFileRead =
  | { readonly state: 'present'; readonly bytes: Uint8Array }
  | { readonly state: 'absent' }
  | { readonly state: 'unreadable'; readonly reason: W5FileUnreadableReason }
  | { readonly state: 'too-large' }
  | { readonly state: 'root-unavailable' }
  | { readonly state: 'root-changed' };

export interface W5ConfinedFileReader {
  read(
    root: string,
    components: readonly string[],
    maxBytes: number,
  ): Promise<W5ConfinedFileRead>;
}

export type W5ConfinedFileReaderSource = () => W5ConfinedFileReader | null;

export interface W5FileLogEvidence {
  readonly file: W5CaptureFile;
  readonly commitId: number;
  readonly state: 'committed' | 'applied' | 'recovery-required';
  readonly previousFingerprint: string | null;
  readonly newFingerprint: string | null;
}

export interface W5FileChainEvidence {
  readonly file: W5CaptureFile;
  readonly decisions: number;
  readonly startsAbsent: boolean;
  readonly discontinuities: number;
}

export const W5_CAPTURE_LOG_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface W5CaptureEvidence {
  readonly logId: string;
  readonly commitId: number;
  readonly retainedCommits: number;
  readonly unresolvedCommits: number;
  readonly schemaVersion: number;
  readonly revisions: Readonly<Record<string, number>>;
  readonly files: readonly W5FileLogEvidence[];
  readonly chains: readonly W5FileChainEvidence[];
  readonly resourceRevisionEligibility: 'unproven';
}

export interface W5CaptureResult {
  readonly files: readonly W5FileImage[];
  readonly discovery:
    | 'not-requested'
    | 'complete'
    | 'unavailable'
    | 'invalid-index';
  readonly log: W5CaptureEvidence;
}

export function w5CaptureFileComponents(
  file: W5CaptureFile,
): readonly string[] {
  switch (file.kind) {
    case 'index':
      return ['index.json'];
    case 'index-backup':
      return ['index.json.bak'];
    case 'manifest':
      return [file.workspaceId, 'workspace.json'];
    case 'worktrees':
      return [file.workspaceId, 'worktrees.json'];
  }
}

export function isW5CaptureWorkspaceId(value: unknown): value is string {
  return (
    isSafeWorkspaceId(value) ||
    (typeof value === 'string' &&
      value.length <= W5_CAPTURE_WORKSPACE_ID_MAX &&
      /^[a-z0-9][a-z0-9-]*$/.test(value) &&
      !isWindowsDeviceName(value))
  );
}

export function isW5CaptureFile(value: unknown): value is W5CaptureFile {
  if (!isRecord(value)) return false;
  if (value.kind === 'index' || value.kind === 'index-backup')
    return Object.keys(value).every((key) => key === 'kind');
  return (
    (value.kind === 'manifest' || value.kind === 'worktrees') &&
    isW5CaptureWorkspaceId(value.workspaceId) &&
    Object.keys(value).every((key) => key === 'kind' || key === 'workspaceId')
  );
}

export function isW5CaptureRequest(value: unknown): value is W5CaptureRequest {
  return (
    isRecord(value) &&
    Object.keys(value).every(
      (key) => key === 'files' || key === 'discoverWorkspaces',
    ) &&
    typeof value.discoverWorkspaces === 'boolean' &&
    Array.isArray(value.files) &&
    value.files.length <= W5_CAPTURE_LIMITS.files &&
    Array.from(value.files).every(isW5CaptureFile)
  );
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function isRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isFingerprint(value: unknown): boolean {
  return (
    value === null ||
    (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))
  );
}

function isChainEvidence(value: unknown): value is W5FileChainEvidence {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, [
      'file',
      'decisions',
      'startsAbsent',
      'discontinuities',
    ]) &&
    isW5CaptureFile(value.file) &&
    isRevision(value.decisions) &&
    typeof value.startsAbsent === 'boolean' &&
    (value.decisions > 0 || !value.startsAbsent) &&
    isRevision(value.discontinuities) &&
    value.discontinuities <= value.decisions
  );
}

function imageFile(value: Record<string, unknown>): W5CaptureFile | undefined {
  const file =
    value.kind === 'index' || value.kind === 'index-backup'
      ? { kind: value.kind }
      : { kind: value.kind, workspaceId: value.workspaceId };
  return isW5CaptureFile(file) ? file : undefined;
}

function isChainFor(chain: unknown, image: unknown): boolean {
  if (!isChainEvidence(chain) || !isRecord(image)) return false;
  const file = imageFile(image);
  return (
    file?.kind === chain.file.kind &&
    ('workspaceId' in file ? file.workspaceId : null) ===
      ('workspaceId' in chain.file ? chain.file.workspaceId : null)
  );
}

export function isW5CaptureResultShape(
  value: unknown,
  options: { readonly canonical?: (image: object) => boolean } = {},
): value is W5CaptureResult {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['files', 'discovery', 'log']) ||
    !Array.isArray(value.files) ||
    value.files.length > W5_CAPTURE_LIMITS.files ||
    !isRecord(value.log)
  )
    return false;
  let bytes = 0;
  for (const file of value.files) {
    if (!isRecord(file) || !imageFile(file)) return false;
    const keys = ['kind', 'state'];
    if (file.kind === 'manifest' || file.kind === 'worktrees')
      keys.push('workspaceId');
    if (file.state === 'present') keys.push('base64');
    if (file.state === 'unreadable') keys.push('reason');
    if (!hasOnlyKeys(file, keys)) return false;
    if (file.state === 'present') {
      if (
        typeof file.base64 !== 'string' ||
        file.base64.length > (W5_CAPTURE_LIMITS.bytes * 4) / 3 + 4
      )
        return false;
      if (options.canonical?.(file) === true) {
        bytes += Buffer.byteLength(file.base64, 'base64');
      } else {
        const decoded = Buffer.from(file.base64, 'base64');
        if (decoded.toString('base64') !== file.base64) return false;
        bytes += decoded.length;
      }
      if (bytes > W5_CAPTURE_LIMITS.bytes) return false;
    } else if (file.state === 'unreadable') {
      if (
        file.reason !== 'unsafe-path' &&
        file.reason !== 'not-file' &&
        file.reason !== 'io'
      )
        return false;
    } else if (file.state !== 'absent') return false;
  }
  const log = value.log;
  const images: readonly unknown[] = value.files;
  return (
    bytes <= W5_CAPTURE_LIMITS.bytes &&
    (value.discovery === 'not-requested' ||
      value.discovery === 'complete' ||
      value.discovery === 'unavailable' ||
      value.discovery === 'invalid-index') &&
    hasOnlyKeys(log, [
      'logId',
      'commitId',
      'retainedCommits',
      'unresolvedCommits',
      'schemaVersion',
      'revisions',
      'files',
      'chains',
      'resourceRevisionEligibility',
    ]) &&
    typeof log.logId === 'string' &&
    W5_CAPTURE_LOG_ID_PATTERN.test(log.logId) &&
    isRevision(log.commitId) &&
    isRevision(log.retainedCommits) &&
    log.retainedCommits <= log.commitId &&
    isRevision(log.unresolvedCommits) &&
    log.unresolvedCommits <= log.retainedCommits &&
    Array.isArray(log.chains) &&
    log.chains.length === images.length &&
    Array.from(log.chains).every((chain: unknown, index) =>
      isChainFor(chain, images[index]),
    ) &&
    isRevision(log.schemaVersion) &&
    log.schemaVersion > 0 &&
    log.resourceRevisionEligibility === 'unproven' &&
    isRecord(log.revisions) &&
    Object.keys(log.revisions).length <= W5_CAPTURE_LIMITS.evidenceRows &&
    Object.entries(log.revisions).every(
      ([key, revision]) =>
        key.length <= W5_CAPTURE_KEY_MAX && isRevision(revision),
    ) &&
    Array.isArray(log.files) &&
    log.files.length + Object.keys(log.revisions).length <=
      W5_CAPTURE_LIMITS.evidenceRows &&
    Array.from(log.files).every(
      (row: unknown) =>
        isRecord(row) &&
        hasOnlyKeys(row, [
          'file',
          'commitId',
          'state',
          'previousFingerprint',
          'newFingerprint',
        ]) &&
        isW5CaptureFile(row.file) &&
        isRevision(row.commitId) &&
        row.commitId > 0 &&
        (row.state === 'committed' ||
          row.state === 'applied' ||
          row.state === 'recovery-required') &&
        isFingerprint(row.previousFingerprint) &&
        isFingerprint(row.newFingerprint),
    )
  );
}

export function isW5CaptureResult(value: unknown): value is W5CaptureResult {
  return (
    isW5CaptureResultShape(value) &&
    Buffer.byteLength(JSON.stringify(value)) <= W5_CAPTURE_LIMITS.responseBytes
  );
}

export function freezeW5Capture(result: W5CaptureResult): W5CaptureResult {
  for (const file of result.files) Object.freeze(file);
  for (const row of [...result.log.files, ...result.log.chains]) {
    Object.freeze(row.file);
    Object.freeze(row);
  }
  Object.freeze(result.files);
  Object.freeze(result.log.files);
  Object.freeze(result.log.chains);
  Object.freeze(result.log.revisions);
  Object.freeze(result.log);
  return Object.freeze(result);
}
