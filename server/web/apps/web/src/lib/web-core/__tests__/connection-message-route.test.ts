jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/session-user', () => ({
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
}));
// The route body under test; cloudRoute's own admission and tracing aren't.
jest.mock('@/lib/observability/api-route', () => ({
  cloudRoute: (_name: string, handler: unknown) => handler,
}));
const mockSession: { current: unknown } = { current: null };
const mockServe = jest.fn();
jest.mock('@/lib/web-core/connections', () => ({
  WEB_CORE_MESSAGE_MAX_BYTES: 16 * 1024 * 1024,
  resolveWebCoreSession: async () =>
    mockSession.current ??
    Response.json({ error: 'Unauthorized' }, { status: 401 }),
  serveWebCoreMessage: (...args: unknown[]) => mockServe(...args),
  closeWebCoreConnection: async () => true,
}));

import { POST } from '@/app/api/cloud/core/connections/[connectionId]/route';

const CONNECTION = '00000000-0000-4000-8000-0000000000e1';
const context = { params: Promise.resolve({ connectionId: CONNECTION }) };

function post(body: string): Promise<Response> {
  return POST(
    new Request(
      `https://example.com/api/cloud/core/connections/${CONNECTION}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      },
    ),
    context,
  );
}

describe('web core connection message route (CAN-5988)', () => {
  beforeEach(() => {
    mockServe.mockReset();
    mockServe.mockResolvedValue({ jsonrpc: '2.0', id: 1, result: {} });
    mockSession.current = { sessionId: 1, brandId: 'canopy' };
  });

  it('refuses a message once its session is revoked, before serving it', async () => {
    mockSession.current = null;
    const response = await post(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'core.chat.attachment.upload',
      }),
    );
    expect(response.status).toBe(401);
    expect(mockServe).not.toHaveBeenCalled();
  });

  it('refuses a body over WEB_CORE_MESSAGE_MAX_BYTES with 413, and serves one under it', async () => {
    const over = await post('x'.repeat(16 * 1024 * 1024 + 1));
    expect(over.status).toBe(413);
    expect(mockServe).not.toHaveBeenCalled();

    const message = {
      jsonrpc: '2.0',
      id: 1,
      method: 'core.runtime.health.get',
    };
    const under = await post(JSON.stringify(message));
    expect(under.status).toBe(200);
    expect(mockServe).toHaveBeenCalledWith(
      mockSession.current,
      CONNECTION,
      message,
    );
  });
});
