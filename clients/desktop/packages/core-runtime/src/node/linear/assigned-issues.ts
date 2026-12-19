import { LINEAR_ISSUE_IDENTIFIER_PATTERN } from '@canopy/protocol/reference-previews';
import { LINEAR_GRAPHQL_ENDPOINT } from './validate-api-token';

/**
 * The signed-in person's assigned Linear issues in active states (not started
 * or started), for the Slack interest profile (CAN-9803, CAN-9910):
 * identifiers and titles only. Safety: fixed GraphQL document, variables only,
 * key in Authorization only, bounded response bytes, strict shape checks, and
 * no key or body retained in thrown errors.
 */

const ASSIGNED_ISSUES_QUERY = `query assignedIssues($first: Int!) {
  viewer {
    assignedIssues(first: $first, filter: { state: { type: { in: ["unstarted", "started"] } } }) {
      nodes { identifier title }
    }
  }
}`;

const ASSIGNED_ISSUES_LIMIT = 50;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;
const LINEAR_KEY_RE = /^[\x21-\x7e]{1,512}$/;
const LINEAR_JSON_CT_RE = /^application\/(?:[\w.+-]+\+)?json\s*(?:;|$)/i;

export interface LinearAssignedIssue {
  readonly identifier: string;
  readonly title: string;
}

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

async function readBoundedBytes(
  response: Response,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = (): void => {
      reject(new Error('Linear assignedIssues request aborted.'));
      void reader.cancel().catch(() => undefined);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => undefined);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      if (signal.aborted)
        throw new Error('Linear assignedIssues request aborted.');
      const step = await Promise.race([reader.read(), aborted]);
      if (signal.aborted)
        throw new Error('Linear assignedIssues request aborted.');
      if (step.done) break;
      total += step.value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => undefined);
        throw new Error('Linear assignedIssues response exceeded size limit.');
      }
      chunks.push(step.value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Pending read may still be unwinding after abort.
    }
  }
}

export async function readLinearAssignedIssues(
  secret: string,
  options: {
    readonly send: typeof fetch;
    readonly signal?: AbortSignal;
    readonly endpoint?: string;
    readonly timeoutMs?: number;
  },
): Promise<readonly LinearAssignedIssue[]> {
  const apiKey = secret.trim();
  if (!LINEAR_KEY_RE.test(apiKey)) {
    throw new Error('Linear API token format is invalid.');
  }
  const signal = AbortSignal.any([
    AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    ...(options.signal ? [options.signal] : []),
  ]);
  const response = await options.send(
    options.endpoint ?? LINEAR_GRAPHQL_ENDPOINT,
    {
      method: 'POST',
      headers: {
        authorization: apiKey,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        query: ASSIGNED_ISSUES_QUERY,
        variables: { first: ASSIGNED_ISSUES_LIMIT },
      }),
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      signal,
    },
  );
  const body = await readBoundedBytes(response, signal);
  const ct = response.headers.get('content-type');
  if (!response.ok || ct === null || !LINEAR_JSON_CT_RE.test(ct)) {
    throw new Error('Linear assignedIssues request failed.');
  }
  let payload: unknown;
  try {
    payload = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(body),
    );
  } catch {
    throw new Error('Linear assignedIssues response was not valid JSON.');
  }
  if (!isPlainRecord(payload)) {
    throw new Error('Linear assignedIssues response was malformed.');
  }
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    throw new Error('Linear assignedIssues returned GraphQL errors.');
  }
  const viewer = isPlainRecord(payload.data) ? payload.data.viewer : null;
  const assigned = isPlainRecord(viewer) ? viewer.assignedIssues : null;
  if (!isPlainRecord(assigned) || !Array.isArray(assigned.nodes)) {
    throw new Error('Linear assignedIssues response was missing nodes.');
  }
  const issues: LinearAssignedIssue[] = [];
  for (const node of assigned.nodes) {
    if (
      !isPlainRecord(node) ||
      typeof node.identifier !== 'string' ||
      !LINEAR_ISSUE_IDENTIFIER_PATTERN.test(node.identifier) ||
      typeof node.title !== 'string'
    ) {
      throw new Error('Linear assignedIssues node was malformed.');
    }
    issues.push({ identifier: node.identifier, title: node.title });
  }
  return issues;
}
