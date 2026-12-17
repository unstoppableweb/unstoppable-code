jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/web-core/chat', () => ({ WEB_CORE_CHAT_HANDLERS: {} }));

import { WEB_CORE_INTEGRATION_CREDENTIAL_OPERATIONS as operations } from '../integration-credentials';
import { webCoreTestSession } from './outcome';

const session = webCoreTestSession(1);
it.each(['github.pat', 'linear.apiToken'])(
  'registers but refuses %s credential writes without returning secrets',
  async (credentialKind) => {
    for (const [name, operation] of Object.entries(operations)) {
      expect(operation.definition.requiredGrants).toEqual([
        'core.integration.write',
      ]);
      const params = name.endsWith('.set')
        ? {
            credentialKind,
            secret: 'synthetic-secret',
            _meta: { idempotencyKey: 'synthetic-key' },
          }
        : { credentialKind };
      await expect(operation.handle({ session, params })).rejects.toMatchObject(
        {
          payload: {
            kind: 'capability_unavailable',
            retry: { kind: 'never' },
          },
        },
      );
    }
  },
);
it('validates the first set contract and requires well-formed keyed metadata before dispatch', async () => {
  const { handle } = operations['core.integration.credential.set'];
  for (const _meta of [
    undefined,
    {},
    { idempotencyKey: '' },
    { idempotencyKey: 'x'.repeat(513) },
  ]) {
    await expect(
      handle({
        session,
        params: {
          credentialKind: 'github.pat',
          secret: 'synthetic-secret',
          _meta,
        },
      }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
  }
});

// CAN-10293: the vault family seed (and CF-0r's execution read) is daemon-only,
// for the launching desktop's proven peer; the web core never serves a vault
// operation, even to a caller holding the vault grants.
it('serves no vault operation', async () => {
  const { WEB_CORE_HANDLERS, isWebCoreOperation, webCoreManifestOperations } =
    await import('../manifest');
  expect(isWebCoreOperation('core.vault.family.seed')).toBe(false);
  const names = [
    ...Object.keys(WEB_CORE_HANDLERS),
    ...webCoreManifestOperations(
      new Set(['core.vault.seed', 'core.vault.executionRead']),
      new Set(),
      true,
    ).map(({ name }) => name),
  ];
  expect(names).toContain('core.integration.credential.set');
  expect(names.filter((name) => name.startsWith('core.vault.'))).toEqual([]);
});

it.each(Object.entries(operations))(
  'marks %s unavailable while retaining its registration',
  async (name, operation) => {
    const {
      WEB_CORE_HANDLERS,
      isWebCoreOperation,
      webCoreGrants,
      webCoreManifestOperations,
      webCoreUnavailableOperations,
    } = await import('../manifest');
    expect(isWebCoreOperation(name)).toBe(true);
    expect(WEB_CORE_HANDLERS[name]).toBe(operation);
    const available = await WEB_CORE_HANDLERS[name].available?.(session);
    expect(available).toBe(false);
    const unavailable = await webCoreUnavailableOperations(session);
    expect(unavailable.has(name)).toBe(true);
    const grants = webCoreGrants(session.principalId);
    expect(
      webCoreManifestOperations(grants, unavailable, false).find(
        (operation) => operation.name === name,
      ),
    ).toBeUndefined();
    expect(
      webCoreManifestOperations(grants, unavailable, true).find(
        (operation) => operation.name === name,
      ),
    ).toMatchObject({ name, available: false });
  },
);
