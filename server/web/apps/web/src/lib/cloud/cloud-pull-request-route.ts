import type { z } from 'zod';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser } from '@/lib/session-user';
import {
  CloudPullRequestError,
  toCloudPullRequestErrorBody,
} from './cloud-pull-request-errors';
import {
  resolveCloudPullRequestTarget,
  type CloudPullRequestTarget,
} from './cloud-pull-request-target';

export interface RouteContext {
  params: Promise<{ chatId: string }>;
}

type SessionCaller = { readonly id: number; readonly isAnonymous: false };

function namedTarget(
  user: SessionCaller,
  chatId: string,
  body: { readonly repoId?: string },
): Promise<CloudPullRequestTarget> {
  return resolveCloudPullRequestTarget(
    user,
    chatId,
    body.repoId === undefined ? {} : { repoId: body.repoId },
  );
}

function errorResponse(error: CloudPullRequestError): Response {
  return Response.json(toCloudPullRequestErrorBody(error), {
    status: error.status,
  });
}

async function readBody<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    const text = await request.text();
    raw = text.trim() === '' ? {} : JSON.parse(text);
  } catch {
    throw new CloudPullRequestError('invalid-request');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new CloudPullRequestError('invalid-request');
  return parsed.data;
}

export function cloudPullRequestRoute<T extends { readonly repoId?: string }>(
  endpoint: string,
  schema: z.ZodType<T>,
  run: (target: CloudPullRequestTarget, body: T) => Promise<unknown>,
  resolve: (
    user: SessionCaller,
    chatId: string,
    body: T,
  ) => Promise<CloudPullRequestTarget> = namedTarget,
): (request: Request, context: RouteContext) => Promise<Response> {
  return cloudRoute(
    `chats/[chatId]/${endpoint}`,
    async (request: Request, context: RouteContext) => {
      const auth = await getCurrentSessionUser(request);
      if (!auth.ok) return auth.response;
      if (!isCloudGitEnabled()) {
        return errorResponse(new CloudPullRequestError('not-found'));
      }
      try {
        const body = await readBody(request, schema);
        const { chatId } = await context.params;
        const target = await resolve(
          { id: auth.user.id, isAnonymous: false },
          chatId,
          body,
        );
        return Response.json(await run(target, body));
      } catch (error) {
        if (error instanceof CloudPullRequestError) return errorResponse(error);
        throw error;
      }
    },
  );
}
