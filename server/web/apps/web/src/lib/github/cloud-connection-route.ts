import { unstable_rethrow } from 'next/navigation';
import { z } from 'zod';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { checkBackendApiGatewayIngress } from '@/lib/backend-api/gateway-ingress';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import { INSTRUMENTED_ERROR_CODE_HEADER } from '@/lib/observability/instrumented-route';
import { getRequestLog } from '@/lib/observability/request-context';
import { classifyDatabaseRequestError } from '@/lib/prisma-resilience';
import {
  readBoundedRequestText,
  RequestBodyTooLargeError,
} from '@/lib/read-bounded-request-text';
import {
  getRawRequestHostFromHeaders,
  getRequestOrigin,
} from '@/lib/request-origin';
import { getCurrentSessionUser } from '@/lib/session-user';
import {
  GITHUB_CLOUD_CONNECT_INTENTS,
  type GitHubCloudConnectIntent,
} from './cloud-connection-contracts';
import {
  isGitHubCloudConnectionError,
  toGitHubCloudErrorBody,
} from './cloud-connection-errors';
import type {
  GitHubCloudInstallRoutingRejection,
  GitHubCloudRequestFacts,
} from './cloud-install-state';

export const GITHUB_CLOUD_INTERNAL_ERROR_CODE = 'internal_error';
export const GITHUB_CLOUD_INTERNAL_ERROR_COPY =
  'Something went wrong. Try again.';

const ROUTE_ERRORS = {
  invalid_request: { status: 400, error: "Couldn't process that request." },
  origin_not_allowed: {
    status: 403,
    error: "That request isn't allowed from this site.",
  },
  not_found: { status: 404, error: 'Not found.' },
  [GITHUB_CLOUD_INTERNAL_ERROR_CODE]: {
    status: 500,
    error: GITHUB_CLOUD_INTERNAL_ERROR_COPY,
  },
} as const;
type RouteErrorCode = keyof typeof ROUTE_ERRORS;

export interface GitHubCloudRouteContext {
  endpoint: string;
  method: string;
}

export interface GitHubCloudJsonInit {
  status?: number;
  headers?: Record<string, string>;
  setCookie?: string;
}

export function gitHubCloudJson(
  body: unknown,
  init: GitHubCloudJsonInit = {},
): Response {
  const headers = new Headers(init.headers);
  headers.set('Cache-Control', 'no-store');
  if (init.setCookie !== undefined) {
    headers.append('Set-Cookie', init.setCookie);
  }
  return Response.json(body, { status: init.status ?? 200, headers });
}

function routeErrorResponse(code: RouteErrorCode): Response {
  const { status, error } = ROUTE_ERRORS[code];
  return gitHubCloudJson(
    { error, code },
    { status, headers: { [INSTRUMENTED_ERROR_CODE_HEADER]: code } },
  );
}

export function gitHubCloudNotFoundResponse(): Response {
  return routeErrorResponse('not_found');
}

function withNoStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export type GitHubCloudRouteGate =
  | { ok: true; user: CurrentAccountUser }
  | { ok: false; response: Response };

export interface GitHubCloudRouteGateOptions {
  requireCloudGit: boolean;
}

export async function requireGitHubCloudUser(
  request: Request,
  options: GitHubCloudRouteGateOptions,
): Promise<GitHubCloudRouteGate> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return { ok: false, response: withNoStore(auth.response) };
  if (options.requireCloudGit && !isCloudGitEnabled()) {
    return { ok: false, response: gitHubCloudNotFoundResponse() };
  }
  return { ok: true, user: auth.user };
}

const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_.]{0,63}$/;
const SAFE_ERROR_CODE = /^[A-Za-z0-9_-]{1,64}$/;

export function describeGitHubCloudFailure(error: unknown): {
  errorName: string;
  errorCode?: string;
} {
  if (!(error instanceof Error)) return { errorName: 'NonError' };
  const errorName = SAFE_ERROR_NAME.test(error.name) ? error.name : 'Error';
  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' && SAFE_ERROR_CODE.test(code)
    ? { errorName, errorCode: code }
    : { errorName };
}

export function gitHubCloudErrorResponse(
  error: unknown,
  context: GitHubCloudRouteContext,
): Response {
  unstable_rethrow(error);
  if (isGitHubCloudConnectionError(error)) {
    return gitHubCloudJson(toGitHubCloudErrorBody(error), {
      status: error.status,
      headers: { [INSTRUMENTED_ERROR_CODE_HEADER]: error.code },
    });
  }
  if (classifyDatabaseRequestError(error) !== undefined) throw error;
  getRequestLog().error('github_cloud.route_failed', {
    endpoint: context.endpoint,
    method: context.method,
    ...describeGitHubCloudFailure(error),
  });
  return routeErrorResponse(GITHUB_CLOUD_INTERNAL_ERROR_CODE);
}

export async function gitHubCloudBestEffort<T>(
  work: () => Promise<T>,
  event: string,
  context: GitHubCloudRouteContext,
): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    getRequestLog().warn(event, {
      endpoint: context.endpoint,
      method: context.method,
      ...describeGitHubCloudFailure(error),
    });
    return undefined;
  }
}

export function gitHubCloudRoutingRejectionResponse(
  reason: GitHubCloudInstallRoutingRejection,
  context: GitHubCloudRouteContext,
): Response {
  const log = getRequestLog();
  const meta = {
    endpoint: context.endpoint,
    method: context.method,
    reason,
  };
  switch (reason) {
    case 'origin-not-allowed':
      log.warn('github_cloud.connect_routing_rejected', meta);
      return routeErrorResponse('origin_not_allowed');
    case 'origin-missing':
    case 'not-completion-host':
    case 'request-origin-invalid':
      log.warn('github_cloud.connect_routing_rejected', meta);
      return routeErrorResponse('invalid_request');
    case 'completion-endpoint-invalid':
      log.error('github_cloud.connect_routing_rejected', meta);
      return routeErrorResponse(GITHUB_CLOUD_INTERNAL_ERROR_CODE);
  }
}

const MAX_CONNECT_BODY_BYTES = 4 * 1024;

const connectBodySchema = z.strictObject({
  returnTo: z.string().optional(),
  intent: z.enum(GITHUB_CLOUD_CONNECT_INTENTS).optional(),
  continuationGeneration: z
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
});

export interface GitHubCloudConnectBody {
  returnTo?: string;
  intent?: GitHubCloudConnectIntent;
  continuationGeneration?: number;
}

export type GitHubCloudConnectBodyResult =
  | { ok: true; body: GitHubCloudConnectBody }
  | { ok: false; response: Response };

export async function readGitHubCloudConnectBody(
  request: Request,
): Promise<GitHubCloudConnectBodyResult> {
  const invalid = {
    ok: false,
    response: routeErrorResponse('invalid_request'),
  } as const;
  let text: string;
  try {
    text = await readBoundedRequestText(request, MAX_CONNECT_BODY_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) return invalid;
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return invalid;
  }
  const parsed = connectBodySchema.safeParse(raw);
  return parsed.success ? { ok: true, body: parsed.data } : invalid;
}

export async function readGitHubCloudRequestFacts(
  request: Request,
): Promise<GitHubCloudRequestFacts> {
  return {
    requestOrigin: (await getRequestOrigin()).origin,
    requestHost: getRawRequestHostFromHeaders(request),
    gatewayIngress: checkBackendApiGatewayIngress(request.headers),
  };
}
