import { CLOUD_SESSION_TERMINAL_KEEPALIVE_MAX_IDLE_MS } from '@canopy/protocol/cloud-session';
import { getCoreFacade, type CoreFacade } from '@/lib/agentic-core/core-facade';
import {
  booleanQuery,
  codedCoreError,
  failureResponse,
  optionalString,
  ownedSession,
  sessionFileKey,
  wakeSpendabilityFailure,
  withSessionExecutionClaim,
} from '@/lib/cloud/cloud-session-sandbox-access';
import { readJsonObjectBody } from '@/lib/cloud/request-body';
import { jsonError } from '@/lib/session-user';

export async function mintCloudSessionTerminal(args: {
  readonly userId: number;
  readonly chatId: string;
  readonly url: URL;
  readonly core?: CoreFacade;
}): Promise<Response> {
  const wake = booleanQuery(args.url.searchParams, 'wake');
  if (wake === null) return jsonError(400, 'invalid wake');
  const explicitKey = optionalString(args.url.searchParams, 'key');
  const owned = await ownedSession(
    args.userId,
    args.chatId,
    wake === true ? 'wake' : 'mutate',
    explicitKey,
  );
  if (!owned.ok) return owned.response;
  const key = sessionFileKey(explicitKey, owned.session.sandboxBinding);
  if (!key.ok) return jsonError(key.status, key.error);
  if (wake === true) {
    const spendability = await wakeSpendabilityFailure(
      args.userId,
      owned.session,
    );
    if (spendability !== null) return failureResponse(spendability);
  }
  try {
    const credential = await withSessionExecutionClaim({
      userId: args.userId,
      chatId: args.chatId,
      session: owned.session,
      kind: 'terminal',
      run: () =>
        (args.core ?? getCoreFacade()).openSessionTerminal(
          owned.session.accountId,
          owned.session.coreAgentSessionId,
          {
            key: key.key,
            ...(wake === undefined ? {} : { wake }),
          },
        ),
    });
    return Response.json(credential, {
      headers: { 'cache-control': 'no-store' },
    });
  } catch (error) {
    return codedCoreError(error);
  }
}

export function parseKeepaliveIdleMs(
  body: Record<string, unknown>,
): number | null {
  const value = body.idleMs;
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= CLOUD_SESSION_TERMINAL_KEEPALIVE_MAX_IDLE_MS
    ? value
    : null;
}

export async function keepaliveCloudSessionTerminal(args: {
  readonly userId: number;
  readonly chatId: string;
  readonly request: Request;
  readonly core?: CoreFacade;
}): Promise<Response> {
  const params = new URL(args.request.url).searchParams;
  if (params.has('wake'))
    return jsonError(400, 'keepalive does not accept wake');
  const parsed = await readJsonObjectBody(args.request);
  if (!parsed.ok) return parsed.response;
  const idleMs = parseKeepaliveIdleMs(parsed.body);
  if (idleMs === null) return jsonError(400, 'invalid idleMs');
  const explicitKey = optionalString(params, 'key');
  const owned = await ownedSession(
    args.userId,
    args.chatId,
    'mutate',
    explicitKey,
  );
  if (!owned.ok) return owned.response;
  const key = sessionFileKey(explicitKey, owned.session.sandboxBinding);
  if (!key.ok) return jsonError(key.status, key.error);
  try {
    const result = await withSessionExecutionClaim({
      userId: args.userId,
      chatId: args.chatId,
      session: owned.session,
      kind: 'terminal',
      run: () =>
        (args.core ?? getCoreFacade()).keepaliveSessionTerminal(
          owned.session.accountId,
          owned.session.coreAgentSessionId,
          { idleMs },
          { key: key.key },
        ),
    });
    return Response.json(result);
  } catch (error) {
    return codedCoreError(error);
  }
}
