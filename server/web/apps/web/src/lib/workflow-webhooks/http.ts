import 'server-only';
import {
  accountWorkflowWebhookCatalogInputSchema,
  accountWorkflowWebhookPublishInputSchema,
  accountWorkflowWebhooksReadInputSchema,
  accountWorkflowWebhookTokenCreateInputSchema,
} from '@canopy/protocol/settings/account-workflow-webhooks';
import { WORKFLOW_WEBHOOK_LIMITS } from '@canopy/protocol/workflow-webhooks';
import { getBearerToken } from '@/lib/api-keys';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';
import type { WorkflowWebhookApiResponse } from './auth';
import {
  createWorkflowWebhookToken,
  disableWorkflowWebhook,
  publishWorkflowWebhook,
  readAccountWorkflowWebhooks,
  readWorkflowWebhookCatalog,
  type SettingsUser,
} from './bindings';
import {
  productionWorkflowWebhookDeps,
  productionWorkflowWebhookSettingsDeps,
} from './composition';
import { readWorkflowWebhookRun, startWorkflowWebhookRun } from './runs';

const BINDING_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NO_STORE = { 'cache-control': 'private, no-store' } as const;

function respond(answer: WorkflowWebhookApiResponse): Response {
  return Response.json(answer.body, {
    status: answer.status,
    headers: { ...NO_STORE, ...answer.headers },
  });
}

export async function handleWorkflowWebhookStart(
  request: Request,
  bindingId: string,
): Promise<Response> {
  return respond(
    await startWorkflowWebhookRun(
      {
        bearer: getBearerToken(request),
        bindingId,
        idempotencyKey: request.headers.get('idempotency-key'),
        readBody: async () => {
          const body = await parseJsonBody(request, {
            maxBytes: WORKFLOW_WEBHOOK_LIMITS.requestBodyBytes,
          });
          if (body.ok) return { kind: 'json', body: body.body };
          return body.response.status === 413
            ? { kind: 'too_large' }
            : { kind: 'invalid' };
        },
      },
      productionWorkflowWebhookDeps(),
    ),
  );
}

export async function handleWorkflowWebhookRunStatus(
  request: Request,
  runId: string,
): Promise<Response> {
  return respond(
    await readWorkflowWebhookRun(
      { bearer: getBearerToken(request), runId },
      productionWorkflowWebhookDeps(),
    ),
  );
}

async function signedIn(
  request: Request,
): Promise<
  | { readonly ok: true; readonly user: SettingsUser }
  | { readonly ok: false; readonly response: Response }
> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth;
  return {
    ok: true,
    user: { ...auth.user, isAnonymous: auth.user.isAnonymous === true },
  };
}

export async function handleWorkflowWebhooksRead(
  request: Request,
): Promise<Response> {
  const auth = await signedIn(request);
  if (!auth.ok) return auth.response;
  const url = new URL(request.url);
  const workflowKey = url.searchParams.get('workflowKey');
  const input = accountWorkflowWebhooksReadInputSchema.safeParse(
    workflowKey === null ? {} : { workflowKey },
  );
  if (!input.success) return jsonError(400, 'Send a valid workflow key.');
  return Response.json(
    await readAccountWorkflowWebhooks(
      auth.user,
      input.data,
      productionWorkflowWebhookSettingsDeps(),
    ),
    { headers: NO_STORE },
  );
}

export async function handleWorkflowWebhookCatalog(
  request: Request,
): Promise<Response> {
  const auth = await signedIn(request);
  if (!auth.ok) return auth.response;
  const input = accountWorkflowWebhookCatalogInputSchema.safeParse({
    remoteId: new URL(request.url).searchParams.get('remoteId') ?? '',
  });
  if (!input.success) return jsonError(400, 'Send the computer to read.');
  return Response.json(
    await readWorkflowWebhookCatalog(
      auth.user,
      input.data.remoteId,
      productionWorkflowWebhookSettingsDeps(),
    ),
    { headers: NO_STORE },
  );
}

export async function handleWorkflowWebhookPublish(
  request: Request,
): Promise<Response> {
  const auth = await signedIn(request);
  if (!auth.ok) return auth.response;
  const body = await parseJsonBody(request, {
    maxBytes: WORKFLOW_WEBHOOK_LIMITS.requestBodyBytes * 2,
  });
  if (!body.ok) return body.response;
  const input = accountWorkflowWebhookPublishInputSchema.safeParse(body.body);
  if (!input.success)
    return jsonError(400, 'Send a complete binding configuration.');
  return Response.json(
    await publishWorkflowWebhook(
      auth.user,
      input.data,
      productionWorkflowWebhookSettingsDeps(),
    ),
    { headers: NO_STORE },
  );
}

export async function handleWorkflowWebhookDisable(
  request: Request,
  bindingId: string,
): Promise<Response> {
  const auth = await signedIn(request);
  if (!auth.ok) return auth.response;
  if (!BINDING_ID_PATTERN.test(bindingId)) return jsonError(404, 'Not found');
  const binding = await disableWorkflowWebhook(
    auth.user,
    bindingId.toLowerCase(),
    productionWorkflowWebhookSettingsDeps(),
  );
  return binding === null
    ? jsonError(404, 'Not found')
    : Response.json({ binding }, { headers: NO_STORE });
}

export async function handleWorkflowWebhookTokenCreate(
  request: Request,
  bindingId: string,
): Promise<Response> {
  const auth = await signedIn(request);
  if (!auth.ok) return auth.response;
  if (!BINDING_ID_PATTERN.test(bindingId)) return jsonError(404, 'Not found');
  const deps = productionWorkflowWebhookSettingsDeps();
  if (!(await deps.gate.isOnFor(auth.user))) return jsonError(404, 'Not found');
  const body = await parseJsonBody(request, { maxBytes: 1024 });
  if (!body.ok) return body.response;
  const input = accountWorkflowWebhookTokenCreateInputSchema.safeParse({
    ...(typeof body.body === 'object' && body.body !== null ? body.body : {}),
    bindingId: bindingId.toLowerCase(),
  });
  if (!input.success) return jsonError(400, 'Send a name for the token.');
  return Response.json(
    await createWorkflowWebhookToken(auth.user, input.data, deps),
    { headers: NO_STORE },
  );
}
