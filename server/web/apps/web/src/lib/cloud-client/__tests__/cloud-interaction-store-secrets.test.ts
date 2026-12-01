/**
 * The browser's cloud interaction store answers an agent's secret request
 * (agent-secret-requests, unit U5) through its own submit route, never the
 * question respond route, and keeps no value in its state: a failed send is
 * never resent, so the form asks for the values again.
 */
import { createCloudInteractionStore } from '@/lib/cloud-client/cloud-interaction-store';
import type { CloudChatInteractionList } from '@/lib/cloud/agent-interaction-wire';

const CHAT = '00000000-0000-4000-8000-0000000000c1';
const CANARY = 'canary-0e9a-browser-store';

const LISTED: CloudChatInteractionList = {
  interactions: [
    {
      kind: 'secret_request',
      id: 'interaction-1',
      toolCallId: 'call-1',
      reason: 'Deploy to staging.',
      secrets: [{ name: 'API_KEY' }],
    },
  ],
  canAnswerQuestions: true,
  canApprove: true,
};

interface Call {
  readonly path: string;
  readonly init?: RequestInit;
}

function backend(answers: Record<string, () => Response>) {
  const calls: Call[] = [];
  const fetchBackend = async (
    path: string,
    init?: RequestInit,
  ): Promise<Response> => {
    calls.push({ path, ...(init === undefined ? {} : { init }) });
    const answer = Object.entries(answers).find(([suffix]) =>
      path.endsWith(suffix),
    )?.[1];
    if (!answer) throw new Error(`unexpected ${path}`);
    return answer();
  };
  return { calls, fetchBackend };
}

describe('cloud interaction store secret requests', () => {
  it('sends the values once to the submit route and drops the request when it settles', async () => {
    let listed: CloudChatInteractionList = LISTED;
    const { calls, fetchBackend } = backend({
      '/interactions': () => Response.json(listed),
      '/interactions/interaction-1/secrets': () => {
        listed = { ...LISTED, interactions: [] };
        return Response.json({ status: 'submitted' });
      },
    });
    const store = createCloudInteractionStore(fetchBackend);
    await store.refresh(CHAT);
    expect(store.get(CHAT)?.interactions[0]?.kind).toBe('secret_request');
    await store.submitSecrets(CHAT, 'interaction-1', {
      action: 'provide',
      values: { API_KEY: CANARY },
    });
    const submit = calls.find((call) => call.path.endsWith('/secrets'));
    const body: unknown = JSON.parse(String(submit?.init?.body));
    expect(body).toMatchObject({
      action: 'provide',
      values: { API_KEY: CANARY },
    });
    expect(
      typeof body === 'object' && body !== null && 'submissionId' in body
        ? body.submissionId
        : null,
    ).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls.some((call) => call.path.endsWith('/respond'))).toBe(false);
    expect(store.get(CHAT)?.interactions).toEqual([]);
    expect(JSON.stringify(store.get(CHAT))).not.toContain(CANARY);
  });

  it('keeps a refused send as its state and reason only, never the values', async () => {
    const { fetchBackend } = backend({
      '/interactions': () => Response.json(LISTED),
      '/interactions/interaction-1/secrets': () =>
        Response.json(
          {
            error: 'A value was refused.',
            code: 'SECRET_REQUEST_INVALID',
            details: { field: 'values.API_KEY', reason: 'too_long' },
          },
          { status: 422 },
        ),
    });
    const store = createCloudInteractionStore(fetchBackend);
    await store.refresh(CHAT);
    await store.submitSecrets(CHAT, 'interaction-1', {
      action: 'provide',
      values: { API_KEY: CANARY },
    });
    expect(store.get(CHAT)?.secretSends['interaction-1']).toEqual({
      action: 'provide',
      state: 'rejected',
      message: 'API_KEY is too long.',
    });
    expect(store.get(CHAT)?.interactions).toHaveLength(1);
    expect(JSON.stringify(store.get(CHAT))).not.toContain(CANARY);
  });

  it('reads an already answered request as settled', async () => {
    const { fetchBackend } = backend({
      '/interactions': () => Response.json({ ...LISTED, interactions: [] }),
      '/interactions/interaction-1/secrets': () =>
        Response.json(
          { code: 'INTERACTION_ALREADY_RESOLVED' },
          { status: 409 },
        ),
    });
    const store = createCloudInteractionStore(fetchBackend);
    await store.submitSecrets(CHAT, 'interaction-1', { action: 'decline' });
    expect(store.get(CHAT)?.alreadyAnswered).toBe(true);
    expect(store.get(CHAT)?.secretSends).toEqual({});
  });
});
