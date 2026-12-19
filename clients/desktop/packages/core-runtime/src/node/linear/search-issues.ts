import {
  CORE_INTEGRATION_LINEAR_ISSUES_QUERY_DEFINITIONS,
  CoreIntegrationLinearIssueAttachmentSchema,
  CoreIntegrationLinearIssueSearchItemSchema,
  type CoreIntegrationLinearCredentialCheckParams,
  type CoreIntegrationLinearCredentialCheckResult,
  type CoreIntegrationLinearIssueAttachment,
  type CoreIntegrationLinearIssueSearchItem,
  type CoreIntegrationLinearIssuesSearchErrorCode,
  type CoreIntegrationLinearIssuesSearchParams,
  type CoreIntegrationLinearIssuesSearchResult,
} from '@canopy/protocol/canopy-core';
import {
  LINEAR_ISSUE_IDENTIFIER_PATTERN,
  parseLinearIssueSearchQuery,
} from '@canopy/protocol/reference-previews';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  GitHubCredentialReason,
  GitHubCredentialUse,
} from '../git/github-credential-lease';
import {
  LINEAR_GRAPHQL_ENDPOINT,
  validateLinearApiToken,
} from './validate-api-token';

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_SEARCH_RESULTS = 20;
const ATTACHMENT_PAGE_SIZE = 50;
const REDACTED = '[redacted]';

const LINEAR_KEY_PATTERN = /^[\x21-\x7e]{1,512}$/;
const ISSUE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const JSON_CONTENT_TYPE_PATTERN =
  /^application\/(?:[\w.+-]+\+)?json\s*(?:;|$)/i;

const SEARCH_ISSUES_QUERY = `query searchIssues($term: String!) {
  searchIssues(term: $term) {
    nodes { id identifier title description url priority priorityLabel branchName }
  }
}`;

const ISSUE_ATTACHMENTS_QUERY = `query issue_attachments($id: String!, $first: Int!) {
  issue(id: $id) {
    attachments(first: $first) {
      nodes { url sourceType title }
      pageInfo { hasNextPage }
    }
  }
}`;

export type LinearTokenAdmit = <T>(
  use: () => T,
) => Promise<GitHubCredentialUse<T>>;

export type LinearTokenResolution =
  | {
      readonly kind: 'ok';
      readonly material: Uint8Array;
      readonly admit: LinearTokenAdmit;
    }
  | { readonly kind: 'absent' }
  | { readonly kind: 'stale' }
  | { readonly kind: 'blocked' };

export type LinearSearchFailureKind =
  | 'unauthorized'
  | 'rateLimited'
  | 'unreachable';

interface LinearGraphqlFailure {
  readonly kind: LinearSearchFailureKind;
  readonly operation: 'searchIssues' | 'issue_attachments';
  readonly status: number | null;
}

class LinearSearchRequestError extends Error {
  readonly failure: LinearGraphqlFailure;
  constructor(failure: LinearGraphqlFailure) {
    super(`Linear ${failure.operation} failed (${failure.kind}).`);
    this.name = 'LinearSearchRequestError';
    this.failure = failure;
  }
}

class LinearAdmissionRefusedError extends Error {
  readonly reason: GitHubCredentialReason;
  constructor(reason: GitHubCredentialReason) {
    super(`Linear credential admission refused (${reason}).`);
    this.name = 'LinearAdmissionRefusedError';
    this.reason = reason;
  }
}

class LinearEgressBlockedError extends Error {
  constructor() {
    super('Linear request blocked by egress policy.');
    this.name = 'LinearEgressBlockedError';
  }
}

function isDeadlineExceededError(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.kind === 'deadline_exceeded'
  );
}

function deadlineExceededError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'deadline_exceeded',
    message: 'Linear issue search deadline exceeded.',
    retry: { kind: 'same_request' },
  });
}

function redactionAffectedRoutingUrl(
  original: string,
  redacted: string,
): boolean {
  if (original === redacted) return false;
  try {
    const before = new URL(original);
    const after = new URL(redacted);
    return (
      before.protocol !== after.protocol ||
      before.username !== after.username ||
      before.password !== after.password ||
      before.hostname !== after.hostname ||
      before.port !== after.port ||
      before.pathname !== after.pathname
    );
  } catch {
    return true;
  }
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isValidIssueId(value: unknown): value is string {
  return typeof value === 'string' && ISSUE_ID_PATTERN.test(value);
}

function isValidIssueIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' && LINEAR_ISSUE_IDENTIFIER_PATTERN.test(value)
  );
}

function classifyGraphqlError(error: unknown): LinearSearchFailureKind {
  const extensions =
    isPlainRecord(error) && isPlainRecord(error.extensions)
      ? error.extensions
      : null;
  if (extensions?.code === 'RATELIMITED') return 'rateLimited';
  switch (extensions?.type) {
    case 'authentication error':
    case 'forbidden':
      return 'unauthorized';
    case 'ratelimited':
      return 'rateLimited';
    default:
      return 'unreachable';
  }
}

function classifyHttpStatus(status: number): LinearSearchFailureKind {
  if (status === 429) return 'rateLimited';
  if (status >= 400 && status < 500) return 'unauthorized';
  return 'unreachable';
}

function tokenRedactionForms(apiKey: string): readonly string[] {
  return [...new Set([apiKey, JSON.stringify(apiKey).slice(1, -1)])].filter(
    (form) => form.length > 0,
  );
}

function containsCredentialForm(
  text: string,
  forms: readonly string[],
): boolean {
  return forms.some((form) => text.includes(form));
}

function redactText(text: string, forms: readonly string[]): string {
  return forms.reduce((out, form) => out.split(form).join(REDACTED), text);
}

function redactAttachment(
  attachment: CoreIntegrationLinearIssueAttachment,
  forms: readonly string[],
): CoreIntegrationLinearIssueAttachment {
  return {
    url: redactText(attachment.url, forms),
    ...(attachment.source !== undefined
      ? {
          source:
            attachment.source === null
              ? null
              : redactText(attachment.source, forms),
        }
      : {}),
    ...(attachment.title !== undefined
      ? {
          title:
            attachment.title === null
              ? null
              : redactText(attachment.title, forms),
        }
      : {}),
  };
}

function redactAndValidateIssue(
  issue: CoreIntegrationLinearIssueSearchItem,
  forms: readonly string[],
): CoreIntegrationLinearIssueSearchItem | null {
  if (
    containsCredentialForm(issue.id, forms) ||
    containsCredentialForm(issue.identifier, forms)
  ) {
    return null;
  }
  const redacted: CoreIntegrationLinearIssueSearchItem = {
    ...issue,
    title: redactText(issue.title, forms),
    description:
      issue.description === null ? null : redactText(issue.description, forms),
    url: redactText(issue.url, forms),
    priorityLabel: redactText(issue.priorityLabel, forms),
    branchName: redactText(issue.branchName, forms),
    ...(issue.attachments !== undefined
      ? {
          attachments: issue.attachments.map((attachment) =>
            redactAttachment(attachment, forms),
          ),
        }
      : {}),
  };
  const parsed = CoreIntegrationLinearIssueSearchItemSchema.safeParse(redacted);
  if (!parsed.success) return null;
  if (containsCredentialForm(JSON.stringify(parsed.data), forms)) return null;
  return parsed.data;
}

/**
 * Shared endpoint resolver for Electron main and core-daemon so both agree on
 * the target Linear GraphQL endpoint. In E2E builds, prefers the runtime
 * `CANOPY_LINEAR_API_BASE_URL` override, falls back to the build-time
 * `__CANOPY_LINEAR_API_BASE_URL__` constant, and fails closed (`null`) when
 * neither is configured. Non-E2E builds always target `LINEAR_GRAPHQL_ENDPOINT`.
 */
export function resolveLinearApiEndpoint(options?: {
  readonly explicitEndpoint?: string | null;
  readonly isE2e?: boolean;
  readonly envBaseUrl?: string;
  readonly bundledBaseUrl?: string;
}): string | null {
  if (options?.explicitEndpoint !== undefined) {
    return options.explicitEndpoint;
  }
  if (options?.isE2e) {
    const envValue = options.envBaseUrl?.trim();
    if (envValue) return envValue;
    const bundledValue = options.bundledBaseUrl?.trim();
    if (bundledValue) return bundledValue;
    return null;
  }
  return LINEAR_GRAPHQL_ENDPOINT;
}

function normalizeEndpointUrl(endpoint: string): string | null {
  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return `${parsed.origin.toLowerCase()}${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

export function linearEndpointsMatch(left: string, right: string): boolean {
  const normalizedLeft = normalizeEndpointUrl(left);
  const normalizedRight = normalizeEndpointUrl(right);
  return normalizedLeft !== null && normalizedLeft === normalizedRight;
}

async function readBoundedBytes(
  response: Response,
  signal: AbortSignal,
): Promise<Uint8Array | 'too_large' | 'failed'> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = (): void => {
      reject(new Error('aborted'));
      void reader.cancel().catch(() => undefined);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => undefined);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      if (signal.aborted) return 'failed';
      const step = await Promise.race([reader.read(), aborted]);
      if (signal.aborted) return 'failed';
      if (step.done) break;
      total += step.value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => undefined);
        return 'too_large';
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
  } catch {
    void reader.cancel().catch(() => undefined);
    return 'failed';
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Pending read may still be unwinding after abort.
    }
  }
}

async function sendLinearGraphql(options: {
  readonly operation: 'searchIssues' | 'issue_attachments';
  readonly apiKey: string;
  readonly admit: LinearTokenAdmit;
  readonly query: string;
  readonly variables: Readonly<Record<string, string | number>>;
  readonly endpoint: string;
  readonly isBlockedByEgress?: (endpoint: string) => Promise<boolean>;
  readonly isBlockedByEgressSync?: (endpoint: string) => boolean;
  readonly send: typeof fetch;
  readonly timeoutMs: number;
  readonly deadlineAtMs?: number;
  readonly signal?: AbortSignal;
}): Promise<unknown> {
  if (!LINEAR_KEY_PATTERN.test(options.apiKey)) {
    throw new LinearSearchRequestError({
      kind: 'unauthorized',
      operation: options.operation,
      status: null,
    });
  }
  if (
    options.deadlineAtMs !== undefined &&
    Date.now() >= options.deadlineAtMs
  ) {
    throw deadlineExceededError();
  }
  if (await options.isBlockedByEgress?.(options.endpoint)) {
    throw new LinearEgressBlockedError();
  }
  const remainingMs =
    options.deadlineAtMs !== undefined
      ? Math.min(options.timeoutMs, options.deadlineAtMs - Date.now())
      : options.timeoutMs;
  if (remainingMs <= 0) {
    throw deadlineExceededError();
  }
  const combined = AbortSignal.any([
    AbortSignal.timeout(remainingMs),
    ...(options.signal ? [options.signal] : []),
  ]);
  const admitted = await options.admit(() => {
    combined.throwIfAborted();
    if (
      options.deadlineAtMs !== undefined &&
      Date.now() >= options.deadlineAtMs
    ) {
      throw deadlineExceededError();
    }
    if (options.isBlockedByEgressSync?.(options.endpoint)) {
      throw new LinearEgressBlockedError();
    }
    return options.send(options.endpoint, {
      method: 'POST',
      headers: {
        authorization: options.apiKey,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        query: options.query,
        variables: options.variables,
      }),
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      signal: combined,
    });
  });
  if (admitted.kind !== 'admitted') {
    throw new LinearAdmissionRefusedError(admitted.reason);
  }
  let response: Response;
  try {
    response = await admitted.value;
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new LinearSearchRequestError({
      kind: 'unreachable',
      operation: options.operation,
      status: null,
    });
  }
  const body = await readBoundedBytes(response, combined);
  if (options.signal?.aborted) {
    throw options.signal.reason ?? new Error('aborted');
  }
  if (body === 'too_large' || body === 'failed') {
    throw new LinearSearchRequestError({
      kind: 'unreachable',
      operation: options.operation,
      status: response.status,
    });
  }
  let payload: unknown = null;
  let parsedJson = false;
  const contentType = response.headers.get('content-type');
  if (contentType !== null && JSON_CONTENT_TYPE_PATTERN.test(contentType)) {
    try {
      payload = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(body),
      );
      parsedJson = true;
    } catch {
      parsedJson = false;
    }
  }
  const errors = isPlainRecord(payload) ? payload.errors : null;
  if (Array.isArray(errors) && errors.length > 0) {
    throw new LinearSearchRequestError({
      kind: classifyGraphqlError(errors[0]),
      operation: options.operation,
      status: response.status,
    });
  }
  if (!response.ok) {
    throw new LinearSearchRequestError({
      kind: classifyHttpStatus(response.status),
      operation: options.operation,
      status: response.status,
    });
  }
  if (!parsedJson || !isPlainRecord(payload)) {
    throw new LinearSearchRequestError({
      kind: 'unreachable',
      operation: options.operation,
      status: response.status,
    });
  }
  return payload.data;
}

function parseIssueNode(
  value: unknown,
): CoreIntegrationLinearIssueSearchItem | null {
  if (
    !isPlainRecord(value) ||
    !isValidIssueId(value.id) ||
    !isValidIssueIdentifier(value.identifier) ||
    typeof value.title !== 'string' ||
    (value.description !== undefined &&
      value.description !== null &&
      typeof value.description !== 'string') ||
    typeof value.url !== 'string' ||
    typeof value.priority !== 'number' ||
    !Number.isFinite(value.priority) ||
    typeof value.priorityLabel !== 'string' ||
    typeof value.branchName !== 'string'
  ) {
    return null;
  }
  return {
    id: value.id,
    identifier: value.identifier,
    title: value.title,
    description: value.description ?? null,
    url: value.url,
    priority: value.priority,
    priorityLabel: value.priorityLabel,
    branchName: value.branchName,
  };
}

function parseAttachmentNode(
  value: unknown,
): CoreIntegrationLinearIssueAttachment | null {
  if (
    !isPlainRecord(value) ||
    typeof value.url !== 'string' ||
    (value.sourceType !== undefined &&
      value.sourceType !== null &&
      typeof value.sourceType !== 'string') ||
    (value.title !== undefined &&
      value.title !== null &&
      typeof value.title !== 'string')
  ) {
    return null;
  }
  return {
    url: value.url,
    ...(value.sourceType !== undefined ? { source: value.sourceType } : {}),
    ...(value.title !== undefined ? { title: value.title } : {}),
  };
}

async function fetchIssueAttachments(options: {
  readonly apiKey: string;
  readonly admit: LinearTokenAdmit;
  readonly redactionForms: readonly string[];
  readonly issue: CoreIntegrationLinearIssueSearchItem;
  readonly endpoint: string;
  readonly isBlockedByEgress?: (endpoint: string) => Promise<boolean>;
  readonly isBlockedByEgressSync?: (endpoint: string) => boolean;
  readonly send: typeof fetch;
  readonly timeoutMs: number;
  readonly deadlineAtMs?: number;
  readonly signal?: AbortSignal;
  readonly logError?: (failure: LinearGraphqlFailure) => void;
}): Promise<CoreIntegrationLinearIssueSearchItem> {
  try {
    const data = await sendLinearGraphql({
      operation: 'issue_attachments',
      apiKey: options.apiKey,
      admit: options.admit,
      query: ISSUE_ATTACHMENTS_QUERY,
      variables: { id: options.issue.id, first: ATTACHMENT_PAGE_SIZE },
      endpoint: options.endpoint,
      isBlockedByEgress: options.isBlockedByEgress,
      isBlockedByEgressSync: options.isBlockedByEgressSync,
      send: options.send,
      timeoutMs: options.timeoutMs,
      deadlineAtMs: options.deadlineAtMs,
      signal: options.signal,
    });
    const issue = isPlainRecord(data) ? data.issue : null;
    const connection = isPlainRecord(issue) ? issue.attachments : null;
    if (!isPlainRecord(connection) || !Array.isArray(connection.nodes)) {
      throw new LinearSearchRequestError({
        kind: 'unreachable',
        operation: 'issue_attachments',
        status: null,
      });
    }
    const rawNodes: unknown[] = connection.nodes;
    const pageInfo = connection.pageInfo;
    if (
      pageInfo !== undefined &&
      (!isPlainRecord(pageInfo) || typeof pageInfo.hasNextPage !== 'boolean')
    ) {
      throw new LinearSearchRequestError({
        kind: 'unreachable',
        operation: 'issue_attachments',
        status: null,
      });
    }
    const attachments: CoreIntegrationLinearIssueAttachment[] = [];
    let routingUrlRedacted = false;
    for (const node of rawNodes) {
      const parsed = parseAttachmentNode(node);
      if (!parsed) {
        throw new LinearSearchRequestError({
          kind: 'unreachable',
          operation: 'issue_attachments',
          status: null,
        });
      }
      const redacted = redactAttachment(parsed, options.redactionForms);
      if (redactionAffectedRoutingUrl(parsed.url, redacted.url)) {
        routingUrlRedacted = true;
      }
      const validated =
        CoreIntegrationLinearIssueAttachmentSchema.safeParse(redacted);
      if (
        !validated.success ||
        containsCredentialForm(
          JSON.stringify(validated.data),
          options.redactionForms,
        )
      ) {
        throw new LinearSearchRequestError({
          kind: 'unreachable',
          operation: 'issue_attachments',
          status: null,
        });
      }
      attachments.push(validated.data);
    }
    return {
      ...options.issue,
      attachments: attachments.slice(0, ATTACHMENT_PAGE_SIZE),
      attachmentsComplete:
        !routingUrlRedacted &&
        isPlainRecord(pageInfo) &&
        pageInfo.hasNextPage === false &&
        rawNodes.length <= ATTACHMENT_PAGE_SIZE,
    };
  } catch (error) {
    if (options.signal?.aborted || isDeadlineExceededError(error)) throw error;
    if (error instanceof LinearSearchRequestError) {
      options.logError?.(error.failure);
    }
    return { ...options.issue, attachmentsComplete: false };
  }
}

function searchError(
  code: CoreIntegrationLinearIssuesSearchErrorCode,
): CanopyOperationError {
  switch (code) {
    case 'core.integration.notAuthenticated':
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code,
        message: 'Connect Linear to look up this issue.',
        retry: { kind: 'never' },
      });
    case 'core.integration.linear.credentialStale':
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code,
        message: 'Linear credential mirror requires seeding.',
        retry: { kind: 'same_request' },
      });
    case 'core.integration.linear.unauthorized':
      return new CanopyOperationError({
        kind: 'permission_denied',
        code,
        message: 'Reconnect Linear to look up this issue.',
        retry: { kind: 'never' },
      });
    case 'core.integration.linear.rateLimited':
      return new CanopyOperationError({
        kind: 'unavailable',
        code,
        message: 'Linear is rate limiting requests. Try again shortly.',
        retry: { kind: 'same_request' },
      });
    case 'core.integration.linear.unreachable':
      return new CanopyOperationError({
        kind: 'unavailable',
        code,
        message: 'Couldn’t reach Linear. Try again.',
        retry: { kind: 'same_request' },
      });
  }
}

function resolveIdentifier(
  normalizedQuery: string,
  exactIdentifier?: string,
): string | null {
  if (
    exactIdentifier &&
    LINEAR_ISSUE_IDENTIFIER_PATTERN.test(exactIdentifier)
  ) {
    return exactIdentifier;
  }
  const upper = normalizedQuery.toUpperCase();
  return LINEAR_ISSUE_IDENTIFIER_PATTERN.test(upper) ? upper : null;
}

const CHECK_UNREACHABLE: CoreIntegrationLinearCredentialCheckResult = {
  valid: false,
  errorKind: 'unreachable',
};
const CHECK_ABSENT: CoreIntegrationLinearCredentialCheckResult = {
  valid: false,
  errorKind: 'absent',
};

/**
 * The saved-token verdict: the issue-search guards (endpoint, egress, mirror
 * resolution, vault `admit` with a synchronous egress check), then the same
 * viewer probe and classification as the candidate `validate`.
 */
async function checkStoredLinearCredential(input: {
  readonly params: CoreIntegrationLinearCredentialCheckParams;
  readonly options: CoreIntegrationLinearIssuesSearchOptions;
  readonly endpoint: string | null;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly deadlineAtMs?: number;
}): Promise<CoreIntegrationLinearCredentialCheckResult> {
  const { params, options, endpoint, deadlineAtMs } = input;
  if (
    endpoint === null ||
    (params.expectedEndpoint !== undefined &&
      !linearEndpointsMatch(endpoint, params.expectedEndpoint)) ||
    (params.requireGuardedEgress === true && !options.isGuardedEgress)
  ) {
    return CHECK_UNREACHABLE;
  }
  if (await options.isBlockedByEgress?.(endpoint)) return CHECK_UNREACHABLE;

  const resolved = await options.resolveToken();
  if (resolved.kind === 'stale') {
    throw searchError('core.integration.linear.credentialStale');
  }
  if (resolved.kind === 'blocked') return CHECK_UNREACHABLE;
  if (resolved.kind === 'absent') return CHECK_ABSENT;
  let apiKey = '';
  try {
    apiKey = new TextDecoder('utf-8').decode(resolved.material).trim();
  } finally {
    resolved.material.fill(0);
  }
  if (!apiKey) return CHECK_ABSENT;

  const remainingMs =
    deadlineAtMs !== undefined
      ? Math.min(input.timeoutMs, deadlineAtMs - Date.now())
      : input.timeoutMs;
  if (remainingMs <= 0) throw deadlineExceededError();

  // `validateLinearApiToken` reports any send failure as unreachable; keep the
  // admission refusal and deadline so they answer as issue search does.
  const sendFailure: { error?: unknown } = {};
  const admittedSend: typeof fetch = async (target, init) => {
    try {
      const admitted = await resolved.admit(() => {
        if (deadlineAtMs !== undefined && Date.now() >= deadlineAtMs) {
          throw deadlineExceededError();
        }
        if (options.isBlockedByEgressSync?.(endpoint)) {
          throw new LinearEgressBlockedError();
        }
        return options.send(target, init);
      });
      if (admitted.kind !== 'admitted') {
        throw new LinearAdmissionRefusedError(admitted.reason);
      }
      return await admitted.value;
    } catch (error) {
      sendFailure.error = error;
      throw error;
    }
  };
  const verdict = await validateLinearApiToken(apiKey, {
    send: admittedSend,
    endpoint,
    timeoutMs: remainingMs,
    signal: input.signal,
  });
  input.signal.throwIfAborted();
  const failure = sendFailure.error;
  if (failure instanceof LinearAdmissionRefusedError) {
    if (failure.reason === 'stale') {
      throw searchError('core.integration.linear.credentialStale');
    }
    return failure.reason === 'absent' ? CHECK_ABSENT : CHECK_UNREACHABLE;
  }
  if (
    failure instanceof CanopyOperationError &&
    failure.payload.kind === 'deadline_exceeded'
  ) {
    throw failure;
  }
  if (!verdict.valid) return { valid: false, errorKind: verdict.errorKind };
  const { displayName } = verdict;
  return displayName === undefined ||
    containsCredentialForm(displayName, tokenRedactionForms(apiKey))
    ? { valid: true }
    : { valid: true, displayName };
}

export interface CoreIntegrationLinearIssuesSearchOptions {
  readonly resolveToken: () => Promise<LinearTokenResolution>;
  readonly isBlockedByEgress?: (endpoint: string) => Promise<boolean>;
  /** Synchronous egress check invoked inside vault admission right before `fetch`. */
  readonly isBlockedByEgressSync?: (endpoint: string) => boolean;
  /** Whether this host enforces a guarded egress profile (local-only / self-host). */
  readonly isGuardedEgress?: boolean;
  readonly send: typeof fetch;
  /** Target GraphQL endpoint, or null when explicitly disabled (e.g. unconfigured E2E). */
  readonly endpoint?: string | null;
  readonly timeoutMs?: number;
  readonly logError?: (failure: LinearGraphqlFailure) => void;
}

export function createCoreIntegrationLinearIssuesSearchModule(
  options: CoreIntegrationLinearIssuesSearchOptions,
): RuntimeModule {
  const endpoint =
    options.endpoint === undefined ? LINEAR_GRAPHQL_ENDPOINT : options.endpoint;
  const { send } = options;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;

  return defineRuntimeModule({
    name: 'core.integration.linear.issues.search',
    plane: 'core',
    definitions: {
      queries: CORE_INTEGRATION_LINEAR_ISSUES_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.integration.linear.issues.search': async (
          params: CoreIntegrationLinearIssuesSearchParams,
          context,
        ): Promise<CoreIntegrationLinearIssuesSearchResult> => {
          const normalizedQuery = parseLinearIssueSearchQuery(params.query);
          if (normalizedQuery === null) return { issues: [] };
          const identifier = resolveIdentifier(
            normalizedQuery,
            params.exactIdentifier,
          );

          if (
            endpoint === null ||
            (params.expectedEndpoint !== undefined &&
              !linearEndpointsMatch(endpoint, params.expectedEndpoint)) ||
            (params.requireGuardedEgress === true && !options.isGuardedEgress)
          ) {
            if (identifier) {
              throw searchError('core.integration.linear.unreachable');
            }
            return { issues: [] };
          }

          if (await options.isBlockedByEgress?.(endpoint)) {
            if (identifier) {
              throw searchError('core.integration.linear.unreachable');
            }
            return { issues: [] };
          }

          const resolved = await options.resolveToken();
          if (resolved.kind === 'stale') {
            throw searchError('core.integration.linear.credentialStale');
          }
          if (resolved.kind === 'blocked') {
            if (identifier) {
              throw searchError('core.integration.linear.unreachable');
            }
            return { issues: [] };
          }
          if (resolved.kind === 'absent') {
            throw searchError('core.integration.notAuthenticated');
          }

          let apiKey = '';
          try {
            apiKey = new TextDecoder('utf-8').decode(resolved.material).trim();
          } finally {
            resolved.material.fill(0);
          }
          if (!apiKey) {
            throw searchError('core.integration.notAuthenticated');
          }

          const redactionForms = tokenRedactionForms(apiKey);
          const parsedDeadline = context.metadata.deadlineAt
            ? Date.parse(context.metadata.deadlineAt)
            : Number.NaN;
          const deadlineAtMs = Number.isFinite(parsedDeadline)
            ? parsedDeadline
            : undefined;

          try {
            const data = await sendLinearGraphql({
              operation: 'searchIssues',
              apiKey,
              admit: resolved.admit,
              query: SEARCH_ISSUES_QUERY,
              variables: { term: identifier ?? normalizedQuery },
              endpoint,
              isBlockedByEgress: options.isBlockedByEgress,
              isBlockedByEgressSync: options.isBlockedByEgressSync,
              send,
              timeoutMs,
              deadlineAtMs,
              signal: context.signal,
            });
            const searchIssues = isPlainRecord(data) ? data.searchIssues : null;
            if (
              !isPlainRecord(searchIssues) ||
              !Array.isArray(searchIssues.nodes)
            ) {
              throw new LinearSearchRequestError({
                kind: 'unreachable',
                operation: 'searchIssues',
                status: null,
              });
            }
            const parsedIssues: CoreIntegrationLinearIssueSearchItem[] = [];
            for (const node of searchIssues.nodes) {
              if (
                isPlainRecord(node) &&
                ((typeof node.id === 'string' &&
                  containsCredentialForm(node.id, redactionForms)) ||
                  (typeof node.identifier === 'string' &&
                    containsCredentialForm(node.identifier, redactionForms)))
              ) {
                continue;
              }
              const parsed = parseIssueNode(node);
              if (!parsed) {
                throw new LinearSearchRequestError({
                  kind: 'unreachable',
                  operation: 'searchIssues',
                  status: null,
                });
              }
              parsedIssues.push(parsed);
            }
            const exactIssues = identifier
              ? parsedIssues.filter(
                  (issue) => issue.identifier.toUpperCase() === identifier,
                )
              : [];
            const otherIssues = identifier
              ? parsedIssues.filter(
                  (issue) => issue.identifier.toUpperCase() !== identifier,
                )
              : parsedIssues;
            const ordered = [...exactIssues, ...otherIssues].slice(
              0,
              MAX_SEARCH_RESULTS,
            );
            const enriched = await Promise.all(
              ordered.map((issue) =>
                identifier && issue.identifier.toUpperCase() === identifier
                  ? fetchIssueAttachments({
                      apiKey,
                      admit: resolved.admit,
                      redactionForms,
                      issue,
                      endpoint,
                      isBlockedByEgress: options.isBlockedByEgress,
                      isBlockedByEgressSync: options.isBlockedByEgressSync,
                      send,
                      timeoutMs,
                      deadlineAtMs,
                      signal: context.signal,
                      logError: options.logError,
                    })
                  : Promise.resolve(issue),
              ),
            );
            const sanitized: CoreIntegrationLinearIssueSearchItem[] = [];
            for (const issue of enriched) {
              const cleaned = redactAndValidateIssue(issue, redactionForms);
              if (cleaned !== null) sanitized.push(cleaned);
            }
            return { issues: sanitized };
          } catch (error) {
            if (context.signal.aborted || isDeadlineExceededError(error)) {
              throw error;
            }
            if (error instanceof LinearEgressBlockedError) {
              if (identifier) {
                throw searchError('core.integration.linear.unreachable');
              }
              return { issues: [] };
            }
            if (error instanceof LinearAdmissionRefusedError) {
              if (error.reason === 'stale') {
                throw searchError('core.integration.linear.credentialStale');
              }
              if (error.reason === 'absent') {
                throw searchError('core.integration.notAuthenticated');
              }
              if (identifier) {
                throw searchError('core.integration.linear.unreachable');
              }
              return { issues: [] };
            }
            if (error instanceof LinearSearchRequestError) {
              options.logError?.(error.failure);
              if (identifier) {
                if (error.failure.kind === 'unauthorized') {
                  throw searchError('core.integration.linear.unauthorized');
                }
                if (error.failure.kind === 'rateLimited') {
                  throw searchError('core.integration.linear.rateLimited');
                }
                throw searchError('core.integration.linear.unreachable');
              }
              return { issues: [] };
            }
            if (identifier) {
              throw searchError('core.integration.linear.unreachable');
            }
            return { issues: [] };
          }
        },
        'core.integration.linear.credential.check': async (
          params: CoreIntegrationLinearCredentialCheckParams,
          context,
        ): Promise<CoreIntegrationLinearCredentialCheckResult> => {
          const parsedDeadline = context.metadata.deadlineAt
            ? Date.parse(context.metadata.deadlineAt)
            : Number.NaN;
          return checkStoredLinearCredential({
            params,
            options,
            endpoint,
            timeoutMs,
            signal: context.signal,
            ...(Number.isFinite(parsedDeadline)
              ? { deadlineAtMs: parsedDeadline }
              : {}),
          });
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
