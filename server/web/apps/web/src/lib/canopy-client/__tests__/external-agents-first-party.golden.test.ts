/**
 * External agents on the web knows which connection the product owns
 * (CAN-9004). The server marks Slack's connection with `firstPartyClient`;
 * the browser client must keep it, because the shared page uses it to show
 * the connection's fixed access and to send the person to Settings →
 * Connections for Pause, Change computer and Disconnect instead of offering
 * its own Pause and Remove. A break hides that, so the web offers an access
 * editor and Remove for Slack's connection, which desktop doesn't.
 */
import { createHttpExternalAgentsClient } from '../external-agents-client';

const CONNECTION_ID = '9a9a9a9a-0000-4000-8000-000000000009';

function detail(firstPartyClient?: string): Record<string, unknown> {
  return {
    id: CONNECTION_ID,
    server: 'tasks',
    clientName: 'Slack',
    label: null,
    verified: true,
    status: 'active',
    createdAt: '2026-12-01T00:00:00.000Z',
    lastUsedAt: null,
    expiresAt: null,
    access: {
      read: [],
      write: [],
      destructive: [],
      organizations: null,
      desktops: 1,
      managed: null,
    },
    ...(firstPartyClient === undefined ? {} : { firstPartyClient }),
    revision: 1,
    from: null,
    returnsTo: 'slack.com',
    loopback: false,
    groups: [],
    current: {
      groups: {},
      disabledTools: [],
      enabledDefaultOff: [],
      organizations: { mode: 'selected', organizationIds: [] },
      hosts: {
        managed: false,
        connected: {
          mode: 'selected',
          remoteIds: ['0f0f0f0f-0000-4000-8000-000000000001'],
        },
        exposeNames: false,
      },
    },
    organizations: [],
    remoteControlEnabled: true,
    maxTools: 40,
    activity: [],
    confirmationClasses: [],
    confirmation: {
      profile: 'act',
      settings: 'act',
      membership: 'act',
      sharing: 'act',
      content: 'act',
      task: 'act',
      pipeline: 'act',
    },
    waiting: [],
    textContentCompatibility: false,
  };
}

function clientAnswering(body: unknown) {
  return createHttpExternalAgentsClient({
    fetchImpl: async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
}

describe('the web External agents client', () => {
  it("keeps Slack's first-party mark on a connection", async () => {
    const result = await clientAnswering(detail('slack')).getConnection(
      CONNECTION_ID,
    );
    expect(result).toMatchObject({
      ok: true,
      value: { firstPartyClient: 'slack' },
    });
  });

  it('leaves an ordinary agent unmarked', async () => {
    const result = await clientAnswering(detail()).getConnection(CONNECTION_ID);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.firstPartyClient).toBeUndefined();
  });

  it('refuses a first-party client it does not know', async () => {
    const result = await clientAnswering(detail('unknown-app')).getConnection(
      CONNECTION_ID,
    );
    expect(result).toEqual({ ok: false, error: 'unavailable' });
  });
});
