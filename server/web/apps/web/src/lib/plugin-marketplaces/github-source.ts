import { createHash } from 'node:crypto';
import { Parser } from 'tar';
import type { GitHubMarketplaceSourceSpec } from './source-spec';
import { isSafeMarketplacePath } from './marketplace-manifest';
import {
  CORE_CAPABILITY_BLOB_MAX_BYTES,
  CURATED_PLUGIN_MAX_MATERIALIZED_BYTES,
  CURATED_PLUGIN_TREE_MAX_FILES,
} from '@/lib/curated-plugins/admin/plugin-tree-materialization';
import { MarketplaceTransportError } from './errors';

export const MARKETPLACE_SOURCE_TREE_MAX_ENTRIES = 10_000;
const GITHUB_API_RESPONSE_MAX_BYTES = 24 * 1024 * 1024;
const GITHUB_ARCHIVE_MAX_BYTES = 96 * 1024 * 1024;
const GITHUB_ARCHIVE_MAX_EXTRACTED_BYTES = 128 * 1024 * 1024;
const GITHUB_TIMEOUT_MS = 10_000;

interface GitHubTreeEntryBase {
  path: string;
  sha: string;
  size?: number;
}

type GitHubRegularFileMode = '100644' | '100664' | '100755';

export type GitHubTreeEntry = GitHubTreeEntryBase &
  (
    | { type: 'blob'; kind: 'file'; mode: GitHubRegularFileMode }
    | { type: 'blob'; kind: 'symlink'; mode: '120000' }
    | { type: 'tree'; kind: 'tree'; mode: '040000' }
  );

type ImportableGitHubFile = GitHubTreeEntry & { kind: 'file' };

type GitHubTreeClassification =
  | Pick<ImportableGitHubFile, 'type' | 'kind' | 'mode'>
  | { type: 'blob'; kind: 'symlink'; mode: '120000' }
  | { type: 'tree'; kind: 'tree'; mode: '040000' }
  | { type: 'commit'; kind: 'submodule'; mode: '160000' };

export interface GitHubRepositorySnapshot {
  source: GitHubMarketplaceSourceSpec;
  revision: string;
  entries: readonly GitHubTreeEntry[];
  readFile(path: string): Promise<Buffer>;
}

export interface GitHubSubtreePreflight {
  fileCount: number;
  /** Null when GitHub omitted at least one blob size. */
  declaredBytes: number | null;
}

export type MarketplaceFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function responseBytes(
  response: Response,
  maxBytes: number,
  subject: string,
): Promise<Buffer> {
  if (!response.ok) {
    const message = `GitHub API request failed with HTTP ${String(response.status)}`;
    if (
      response.status === 403 ||
      response.status === 429 ||
      response.status >= 500
    ) {
      throw new MarketplaceTransportError(message);
    }
    throw new Error(message);
  }
  const declared = response.headers.get('content-length');
  if (declared !== null && Number(declared) > maxBytes) {
    try {
      await response.body?.cancel();
    } catch {
      // The deterministic size error below is authoritative.
    }
    throw new Error(`${subject} exceeds size limit`);
  }
  if (response.body === null) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // The deterministic size error below is authoritative.
        }
        throw new Error(`${subject} exceeds size limit`);
      }
      chunks.push(
        Buffer.from(value.buffer, value.byteOffset, value.byteLength),
      );
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 1) return chunks[0] ?? Buffer.alloc(0);
  return Buffer.concat(chunks, totalBytes);
}

async function githubJson(
  url: URL,
  fetchImpl: MarketplaceFetch,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'canopy-web',
      },
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
  } catch (error) {
    throw new MarketplaceTransportError(
      `GitHub API request failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const bytes = await responseBytes(
    response,
    GITHUB_API_RESPONSE_MAX_BYTES,
    'GitHub API response',
  );
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('GitHub API returned invalid JSON');
  }
}

function requiredString(
  value: Record<string, unknown>,
  key: string,
  context: string,
): string {
  const field = value[key];
  if (typeof field !== 'string' || field.length === 0) {
    throw new Error(`GitHub API ${context} omitted ${key}`);
  }
  return field;
}

function classifyGitHubTreeEntry(
  type: unknown,
  mode: unknown,
): GitHubTreeClassification | null {
  if (
    type === 'blob' &&
    (mode === '100644' || mode === '100664' || mode === '100755')
  ) {
    return { type, kind: 'file', mode };
  }
  if (type === 'blob' && mode === '120000') {
    return { type, kind: 'symlink', mode };
  }
  if (type === 'tree' && mode === '040000') {
    return { type, kind: 'tree', mode };
  }
  if (type === 'commit' && mode === '160000') {
    return { type, kind: 'submodule', mode };
  }
  return null;
}

export function isImportableRegularFile(
  entry: GitHubTreeEntry | undefined,
): entry is ImportableGitHubFile {
  return entry?.kind === 'file';
}

function parseTree(value: unknown): GitHubTreeEntry[] {
  if (!isRecord(value) || !Array.isArray(value.tree)) {
    throw new Error('GitHub API returned an invalid repository tree');
  }
  if (value.truncated === true) {
    throw new Error('GitHub repository tree was truncated');
  }
  if (value.tree.length > MARKETPLACE_SOURCE_TREE_MAX_ENTRIES) {
    throw new Error(
      `GitHub repository tree exceeds ${String(MARKETPLACE_SOURCE_TREE_MAX_ENTRIES)} entries`,
    );
  }
  const entries: GitHubTreeEntry[] = [];
  for (const candidate of value.tree) {
    if (!isRecord(candidate)) continue;
    const path = candidate.path;
    const type = candidate.type;
    const mode = candidate.mode;
    const sha = candidate.sha;
    if (
      typeof path !== 'string' ||
      !isSafeMarketplacePath(path) ||
      typeof sha !== 'string' ||
      !/^[a-f0-9]{40}$/i.test(sha)
    ) {
      throw new Error('GitHub repository tree contains an invalid entry');
    }
    if (type !== 'blob' && type !== 'tree' && type !== 'commit') {
      throw new Error('GitHub repository tree contains an invalid entry');
    }
    // An unrecognized mode on a valid entry type is skipped like a submodule:
    // it can never be imported, but it must not fail the whole repository.
    const classification = classifyGitHubTreeEntry(type, mode);
    if (classification === null || classification.kind === 'submodule')
      continue;
    entries.push({
      path,
      ...classification,
      sha,
      ...(typeof candidate.size === 'number' ? { size: candidate.size } : {}),
    });
    if (
      typeof candidate.size === 'number' &&
      (!Number.isSafeInteger(candidate.size) || candidate.size < 0)
    ) {
      throw new Error('GitHub repository tree contains an invalid blob size');
    }
  }
  return entries;
}

function apiUrl(source: GitHubMarketplaceSourceSpec, suffix = ''): URL {
  return new URL(
    `https://api.github.com/repos/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}${suffix}`,
  );
}

async function githubArchive(
  source: GitHubMarketplaceSourceSpec,
  revision: string,
  fetchImpl: MarketplaceFetch,
): Promise<Buffer> {
  let response: Response;
  try {
    response = await fetchImpl(apiUrl(source, `/tarball/${revision}`), {
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'canopy-web',
      },
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
  } catch (error) {
    throw new MarketplaceTransportError(
      `GitHub archive request failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return responseBytes(
    response,
    GITHUB_ARCHIVE_MAX_BYTES,
    'GitHub repository archive',
  );
}

function archiveRelativePath(path: string): string | null {
  const separator = path.indexOf('/');
  if (separator < 0 || separator === path.length - 1) return null;
  const relative = path.slice(separator + 1);
  if (!isSafeMarketplacePath(relative)) {
    throw new Error(`GitHub repository archive contains unsafe path "${path}"`);
  }
  return relative;
}

function gitBlobSha(content: Buffer): string {
  return createHash('sha1')
    .update(`blob ${String(content.byteLength)}\0`, 'utf8')
    .update(content)
    .digest('hex');
}

export function extractGitHubArchive(
  archive: Buffer,
  entriesByPath: ReadonlyMap<string, GitHubTreeEntry>,
  maxExtractedBytes = GITHUB_ARCHIVE_MAX_EXTRACTED_BYTES,
): Promise<ReadonlyMap<string, Buffer>> {
  return new Promise((resolve, reject) => {
    const files = new Map<string, Buffer>();
    let extractedBytes = 0;
    const parser = new Parser({
      strict: true,
      noResume: true,
      onReadEntry(entry) {
        if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
          parser.abort(
            new Error('GitHub repository archive contains invalid entry size'),
          );
          return;
        }
        extractedBytes += entry.size;
        if (extractedBytes > maxExtractedBytes) {
          parser.abort(
            new Error('GitHub repository archive exceeds extracted size limit'),
          );
          return;
        }
        if (entry.type !== 'File' && entry.type !== 'OldFile') {
          entry.resume();
          return;
        }
        let path: string | null;
        try {
          path = archiveRelativePath(entry.path);
        } catch (error) {
          parser.abort(
            error instanceof Error ? error : new Error(String(error)),
          );
          return;
        }
        const expected = path === null ? undefined : entriesByPath.get(path);
        if (path === null || !isImportableRegularFile(expected)) {
          entry.resume();
          return;
        }
        if (
          entry.size > CORE_CAPABILITY_BLOB_MAX_BYTES ||
          (expected.size !== undefined &&
            expected.size > CORE_CAPABILITY_BLOB_MAX_BYTES)
        ) {
          // Such a file can never pass subtree preflight. Do not retain an
          // unrelated oversized repository file merely because the archive
          // contains it; a selected subtree still receives the precise cap
          // error from inspectGitHubSubtree before readFile is called.
          entry.resume();
          return;
        }
        const chunks: Buffer[] = [];
        entry.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        entry.on('end', () => {
          const content = Buffer.concat(chunks);
          if (gitBlobSha(content) !== expected.sha.toLowerCase()) {
            parser.abort(
              new Error(
                `GitHub repository archive file "${path}" hash mismatch`,
              ),
            );
            return;
          }
          files.set(path, content);
        });
        entry.resume();
      },
    });
    parser.once('error', reject);
    parser.once('end', () => resolve(files));
    parser.end(archive);
  });
}

/** Resolve an unauthenticated public GitHub source to one immutable commit. */
export async function fetchGitHubRepositorySnapshot(
  source: GitHubMarketplaceSourceSpec,
  fetchImpl: MarketplaceFetch = fetch,
): Promise<GitHubRepositorySnapshot> {
  let ref = source.ref;
  if (ref === undefined) {
    const repository = await githubJson(apiUrl(source), fetchImpl);
    if (!isRecord(repository)) {
      throw new Error('GitHub API returned invalid repository metadata');
    }
    ref = requiredString(repository, 'default_branch', 'repository metadata');
  }
  const commit = await githubJson(
    apiUrl(source, `/commits/${encodeURIComponent(ref)}`),
    fetchImpl,
  );
  if (!isRecord(commit)) {
    throw new Error('GitHub API returned invalid commit metadata');
  }
  const revision = requiredString(commit, 'sha', 'commit metadata');
  if (!/^[a-f0-9]{40}$/i.test(revision)) {
    throw new Error('GitHub API returned an invalid commit SHA');
  }
  const tree = parseTree(
    await githubJson(
      apiUrl(source, `/git/trees/${revision}?recursive=1`),
      fetchImpl,
    ),
  );
  const importableEntriesByPath = new Map(
    tree
      .filter(isImportableRegularFile)
      .map((entry) => [entry.path, entry] as const),
  );
  let archiveFiles: Promise<ReadonlyMap<string, Buffer>> | undefined;
  return {
    source,
    revision,
    entries: tree,
    async readFile(path): Promise<Buffer> {
      if (!isSafeMarketplacePath(path)) {
        throw new Error(`Unsafe GitHub tree path "${path}"`);
      }
      const entry = importableEntriesByPath.get(path);
      if (!isImportableRegularFile(entry)) {
        throw new Error(`GitHub repository file "${path}" was not found`);
      }
      archiveFiles ??= githubArchive(source, revision, fetchImpl).then(
        (archive) => extractGitHubArchive(archive, importableEntriesByPath),
      );
      const content = (await archiveFiles).get(path);
      if (content === undefined) {
        throw new Error(`GitHub repository archive omitted file "${path}"`);
      }
      return content;
    },
  };
}

/** Restricts a subtree read to the paths a plugin actually materializes. */
export type GitHubSubtreeFilter = (relativePath: string) => boolean;

function subtreeEntries(
  snapshot: GitHubRepositorySnapshot,
  prefix: string,
  filter: GitHubSubtreeFilter | undefined,
): GitHubTreeEntry[] {
  return snapshot.entries.filter(
    (entry) =>
      isImportableRegularFile(entry) &&
      entry.path.startsWith(prefix) &&
      (filter === undefined || filter(entry.path.slice(prefix.length))),
  );
}

/**
 * Validate a subtree and compute its declared resource cost without fetching
 * any blob bodies. Symlinks are intentionally excluded and never followed.
 */
export function inspectGitHubSubtree(
  snapshot: GitHubRepositorySnapshot,
  root: string,
  filter?: GitHubSubtreeFilter,
): GitHubSubtreePreflight {
  if (root !== '.' && !isSafeMarketplacePath(root)) {
    throw new Error(`Unsafe plugin root "${root}"`);
  }
  const prefix = root === '.' ? '' : `${root}/`;
  const entries = subtreeEntries(snapshot, prefix, filter);
  if (entries.length === 0) {
    throw new Error(`Plugin root "${root}" contains no files`);
  }
  if (entries.length > CURATED_PLUGIN_TREE_MAX_FILES) {
    throw new Error(
      `Plugin root "${root}" exceeds ${String(CURATED_PLUGIN_TREE_MAX_FILES)} files (received ${String(entries.length)})`,
    );
  }
  let declaredBytes = 0;
  let hasUnknownSize = false;
  for (const entry of entries) {
    if (entry.size === undefined) {
      hasUnknownSize = true;
      continue;
    }
    if (entry.size > CORE_CAPABILITY_BLOB_MAX_BYTES) {
      throw new Error(
        `Plugin file "${entry.path}" exceeds agentic-core's 4 MiB capability blob limit`,
      );
    }
    declaredBytes += entry.size;
    if (declaredBytes > CURATED_PLUGIN_MAX_MATERIALIZED_BYTES) {
      throw new Error(
        `Plugin root "${root}" exceeds ${String(CURATED_PLUGIN_MAX_MATERIALIZED_BYTES)} aggregate materialized bytes`,
      );
    }
  }
  return {
    fileCount: entries.length,
    declaredBytes: hasUnknownSize ? null : declaredBytes,
  };
}

/** Read a path-contained subtree by value without following symlinks. */
export async function readGitHubSubtree(
  snapshot: GitHubRepositorySnapshot,
  root: string,
  filter?: GitHubSubtreeFilter,
): Promise<Map<string, Buffer>> {
  inspectGitHubSubtree(snapshot, root, filter);
  const prefix = root === '.' ? '' : `${root}/`;
  const entries = subtreeEntries(snapshot, prefix, filter);
  const files = new Map<string, Buffer>();
  let downloadedBytes = 0;
  for (const entry of entries) {
    const relative = entry.path.slice(prefix.length);
    if (!isSafeMarketplacePath(relative)) {
      throw new Error(`Plugin tree contains unsafe path "${entry.path}"`);
    }
    const content = await snapshot.readFile(entry.path);
    if (content.byteLength > CORE_CAPABILITY_BLOB_MAX_BYTES) {
      throw new Error(
        `Plugin file "${entry.path}" exceeds agentic-core's 4 MiB capability blob limit`,
      );
    }
    downloadedBytes += content.byteLength;
    if (downloadedBytes > CURATED_PLUGIN_MAX_MATERIALIZED_BYTES) {
      throw new Error(
        `Plugin root "${root}" exceeds ${String(CURATED_PLUGIN_MAX_MATERIALIZED_BYTES)} aggregate materialized bytes`,
      );
    }
    files.set(relative, content);
  }
  return files;
}
