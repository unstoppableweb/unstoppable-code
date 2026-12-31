import 'server-only';
import { accountWebhookTokenCreateInputSchema } from '@canopy/protocol/settings/account-webhook-tokens';
import { getBearerToken } from '@/lib/api-keys';
import { isWebhookOrchestratorRequestsEnabledFor } from '@/lib/feature-flags/webhook-orchestrator-requests';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';
import { webhookIngressWorkers } from './composition';
import { isWebhookTokenShape } from './token-secrets';
import {
  INVALID_TOKEN,
  readWebhookMessageStatus,
  sendWebhookMessage,
  WEBHOOK_MESSAGE_TEXT_MAX,
  type WebhookApiResponse,
} from './messages';
import {
  createAccountWebhookToken,
  readAccountWebhookTokens,
  revokeAccountWebhookToken,
} from './tokens';

const NO_STORE = { 'cache-control': 'private, no-store' } as const;

const SEND_BODY_MAX_BYTES = WEBHOOK_MESSAGE_TEXT_MAX * 12 + 4_096;

function respond(answer: WebhookApiResponse): Response {
  return Response.json(answer.body, {
    status: answer.status,
    headers: { ...NO_STORE, ...answer.headers },
  });
}

export async function handleWebhookSend(request: Request): Promise<Response> {
  const bearer = getBearerToken(request);
  if (bearer === null || !isWebhookTokenShape(bearer))
    return respond(INVALID_TOKEN);
  const workers = webhookIngressWorkers();
  return respond(
    await sendWebhookMessage(
      {
        bearer,
        idempotencyKey: request.headers.get('idempotency-key'),
        body: undefined,
        readBody: async () => {
          const body = await parseJsonBody(request, {
            maxBytes: SEND_BODY_MAX_BYTES,
          });
          return body.ok ? body.body : undefined;
        },
      },
      {
        receive: (message) => workers.receiveTrustedEvent(message),
        now: () => new Date(),
      },
    ),
  );
}

export async function handleWebhookStatus(
  request: Request,
  messageId: string,
): Promise<Response> {
  return respond(
    await readWebhookMessageStatus({
      bearer: getBearerToken(request),
      messageId,
    }),
  );
}

async function signedInWithWebhook(
  request: Request,
  options: { readonly requireOffered: boolean },
): Promise<
  | { readonly ok: true; readonly userId: number }
  | { readonly ok: false; readonly response: Response }
> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth;
  if (
    options.requireOffered &&
    !(await isWebhookOrchestratorRequestsEnabledFor({
      ...auth.user,
      isAnonymous: auth.user.isAnonymous === true,
    }))
  )
    return { ok: false, response: jsonError(404, 'Not found') };
  return { ok: true, userId: auth.user.id };
}

export async function handleWebhookTokensRead(
  request: Request,
): Promise<Response> {
  const auth = await signedInWithWebhook(request, { requireOffered: true });
  if (!auth.ok) return auth.response;
  return Response.json(await readAccountWebhookTokens(auth.userId), {
    headers: NO_STORE,
  });
}

export async function handleWebhookTokenCreate(
  request: Request,
): Promise<Response> {
  const auth = await signedInWithWebhook(request, { requireOffered: true });
  if (!auth.ok) return auth.response;
  const body = await parseJsonBody(request, { maxBytes: 1024 });
  if (!body.ok) return body.response;
  const input = accountWebhookTokenCreateInputSchema.safeParse(body.body);
  if (!input.success)
    return jsonError(400, 'Send a name and the computer the token is for.');
  return Response.json(
    await createAccountWebhookToken(auth.userId, input.data),
    { headers: NO_STORE },
  );
}

export async function handleWebhookTokenRevoke(
  request: Request,
  tokenId: string,
): Promise<Response> {
  const auth = await signedInWithWebhook(request, { requireOffered: false });
  if (!auth.ok) return auth.response;
  return (await revokeAccountWebhookToken(auth.userId, tokenId))
    ? Response.json({ ok: true }, { headers: NO_STORE })
    : jsonError(404, 'Not found');
}
