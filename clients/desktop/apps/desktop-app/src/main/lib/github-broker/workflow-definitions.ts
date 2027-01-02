import type {
  GitHubWorkflowDefinitionGraph,
  GitHubWorkflowDefinitionSource,
} from '@canopy/desktop-shared/types';
import {
  buildGitHubWorkflowDefinitionGraph,
  listGitHubWorkflowCalls,
  MAX_GITHUB_WORKFLOW_CALLED_FILES,
} from '@canopy/desktop-shared/lib/github-workflow-definition-graph';
import { normalizeGitHubRepositoryReference } from '@canopy/desktop-shared/lib/github-workflow-run-references';
import {
  getGitHubBroker,
  GitHubBrokerError,
  type GitHubRawResponse,
} from './index';

export const MAX_WORKFLOW_DEFINITION_BYTES = 256 * 1024;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;

interface WorkflowFileText {
  text: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCachedWorkflowFileText(value: unknown): value is WorkflowFileText {
  return isRecord(value) && typeof value.text === 'string';
}

export function normalizeGitHubWorkflowFile(value: unknown): WorkflowFileText {
  if (
    !isRecord(value) ||
    value.type !== 'file' ||
    typeof value.content !== 'string' ||
    (value.encoding !== undefined && value.encoding !== 'base64') ||
    (typeof value.size === 'number' &&
      value.size > MAX_WORKFLOW_DEFINITION_BYTES)
  ) {
    throw new GitHubBrokerError(
      'invalid_response',
      'GitHub workflow file response was malformed.',
    );
  }
  const buffer = Buffer.from(value.content, 'base64');
  if (buffer.byteLength > MAX_WORKFLOW_DEFINITION_BYTES) {
    throw new GitHubBrokerError(
      'invalid_response',
      'GitHub workflow file is too large to read.',
    );
  }
  return { text: buffer.toString('utf8') };
}

interface WorkflowFileLocator {
  repository: string;
  path: string;
  sha: string;
}

export function resolveGitHubWorkflowCall(
  uses: string,
  repository: string,
  source: GitHubWorkflowDefinitionSource,
): WorkflowFileLocator | null {
  const trimmed = uses.trim();
  if (trimmed.startsWith('./')) {
    const path = trimmed.slice(2);
    if (path.length === 0 || path.includes('..')) return null;
    const pinned = source.referenced.find(
      (entry) => entry.repository === repository && entry.path === path,
    );
    return { repository, path, sha: pinned?.sha ?? source.sha };
  }
  const at = trimmed.lastIndexOf('@');
  if (at <= 0) return null;
  const ref = trimmed.slice(at + 1);
  const [owner, name, ...rest] = trimmed.slice(0, at).split('/');
  const remoteRepository = normalizeGitHubRepositoryReference(
    `${owner ?? ''}/${name ?? ''}`,
  );
  const path = rest.join('/');
  if (!remoteRepository || path.length === 0 || path.includes('..')) {
    return null;
  }
  const pinned = source.referenced.find(
    (entry) => entry.repository === remoteRepository && entry.path === path,
  );
  const sha = pinned?.sha ?? (COMMIT_SHA_PATTERN.test(ref) ? ref : undefined);
  return sha ? { repository: remoteRepository, path, sha } : null;
}

async function fetchWorkflowFile(
  locator: WorkflowFileLocator,
  options: {
    priority: 'interactive' | 'watcher';
    signal?: AbortSignal;
    caller?: string;
  },
): Promise<string> {
  const [owner, repository] = locator.repository.split('/');
  if (!owner || !repository) {
    throw new GitHubBrokerError(
      'invalid_response',
      'GitHub workflow file request was malformed.',
    );
  }
  const result = await getGitHubBroker().execute<WorkflowFileText>(
    async (
      octokit,
      conditionalHeaders,
    ): Promise<GitHubRawResponse<WorkflowFileText>> => {
      const route: string = 'GET /repos/{owner}/{repo}/contents/{path}';
      const response = await octokit.request(route, {
        owner,
        repo: repository,
        path: locator.path,
        ref: locator.sha,
        headers: conditionalHeaders,
      });
      return {
        status: response.status,
        headers: response.headers,
        data: normalizeGitHubWorkflowFile(response.data),
      };
    },
    {
      priority: options.priority,
      ...(options.caller ? { caller: options.caller } : {}),
      operation: 'read',
      idempotency: 'safe',
      resourceKey: `workflow-definition:${locator.repository}/${locator.path}@${locator.sha}`,
      conditional: true,
      isCachedData: isCachedWorkflowFileText,
      timeoutMs: 20_000,
      ...(options.signal ? { signal: options.signal } : {}),
    },
  );
  if (result.kind !== 'read') {
    throw new GitHubBrokerError(
      'invalid_response',
      'GitHub workflow file read returned a mutation result.',
    );
  }
  return result.data.text;
}

export async function fetchGitHubWorkflowDefinitionGraph(options: {
  repository: string;
  source: GitHubWorkflowDefinitionSource;
  priority: 'interactive' | 'watcher';
  signal?: AbortSignal;
  caller?: string;
}): Promise<GitHubWorkflowDefinitionGraph | null> {
  const root = await fetchWorkflowFile(
    {
      repository: options.repository,
      path: options.source.path,
      sha: options.source.sha,
    },
    options,
  );
  const called = new Map<string, string>();
  const calls = listGitHubWorkflowCalls(root).slice(
    0,
    MAX_GITHUB_WORKFLOW_CALLED_FILES,
  );
  for (const uses of calls) {
    const locator = resolveGitHubWorkflowCall(
      uses,
      options.repository,
      options.source,
    );
    if (!locator) continue;
    try {
      called.set(uses, await fetchWorkflowFile(locator, options));
    } catch (error) {
      if (options.signal?.aborted) throw error;
    }
  }
  return buildGitHubWorkflowDefinitionGraph({
    sha: options.source.sha,
    observedAt: new Date().toISOString(),
    root,
    called,
  });
}
