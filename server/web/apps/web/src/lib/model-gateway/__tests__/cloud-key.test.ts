import { randomBytes } from 'node:crypto';

// Persistence contract for cloud AI gateway keys (CAN-5809): a stored envelope
// decrypts only for the member and organization it was saved for.
type Row = {
  organizationId: number;
  userId: number;
  apiKeyEnc: string;
  keyVersion: string;
  baseUrl: string;
  lastRejectedAt: null;
  revision: number;
  updatedAt: Date;
};
const mockRows: Row[] = [];
const mockUrl = 'https://gateway.example.com';
const mockOrgs: Record<string, number> = {
  '11111111-1111-4111-8111-111111111111': 10,
  '22222222-2222-4222-8222-222222222222': 20,
};
const mockModel = {
  id: 'm',
  gatewayId: 'p/m',
  label: 'M',
  harness: 'claude',
  contextWindow: 1000,
  supportedThinkingLevels: [],
  toolSchemaProfile: 'standard',
};

jest.mock('@/lib/prisma', () => {
  const prisma = {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
    $queryRaw: async () => [],
    user: {
      findUnique: async ({ where }: { where: { id: number } }) => ({
        id: where.id,
        email: `u${where.id}@example.test`,
        isAnonymous: false,
        isServiceAccount: false,
        status: 'ACTIVE',
      }),
    },
    organizationUser: {
      findFirst: async ({
        where,
      }: {
        where: { userId: number; organization: { externalId: string } };
      }) => {
        const organizationId = mockOrgs[where.organization.externalId];
        return {
          organizationId,
          createdAt: new Date(0),
          cloudAiGatewayKey:
            mockRows.find(
              (r) =>
                r.userId === where.userId &&
                r.organizationId === organizationId,
            ) ?? null,
          organization: {
            config: {
              enforceMemberModelGateway: true,
              modelGatewayBaseUrl: mockUrl,
              modelGatewayModels: [mockModel],
            },
          },
        };
      },
    },
    cloudAiGatewayKey: {
      upsert: async ({
        create,
      }: {
        create: Omit<Row, 'updatedAt' | 'revision'>;
      }) => {
        mockRows.push({ ...create, revision: 0, updatedAt: new Date() });
      },
    },
  };
  return { prisma };
});
jest.mock('@/lib/feature-flags/ai-gateway', () => ({
  isCloudAiGatewayEnabled: async () => true,
}));
jest.mock('@/lib/model-gateway/discovery', () => ({
  discoverPublicGateway: async ({ baseUrl }: { baseUrl: string }) => ({
    status: 'connected',
    baseUrl,
    models: [],
  }),
}));

import { resolveCloudGatewayKey, saveCloudGatewayKey } from '../cloud-key';

const [X, Y] = Object.keys(mockOrgs);
const KEY_A = 'sk-golden-member-a';
const KEY_B = 'sk-golden-member-b';

beforeAll(async () => {
  process.env.SECRET_ENCRYPTION_KEY_V1 = randomBytes(32).toString('base64');
  await saveCloudGatewayKey({ id: 1 }, X, KEY_A);
  await saveCloudGatewayKey({ id: 2 }, X, KEY_B);
});

it('stores an envelope and decrypts it for the same member and organization', async () => {
  expect(mockRows[0].apiKeyEnc).not.toContain(KEY_A);
  await expect(
    resolveCloudGatewayKey({ userId: 1, organizationId: X }),
  ).resolves.toMatchObject({ ok: true, apiKey: KEY_A, baseUrl: mockUrl });
});

it('never decrypts a key for another member, another organization, or a swapped row', async () => {
  const [a, b] = mockRows;
  mockRows.length = 0;
  mockRows.push(
    { ...a, organizationId: 20 },
    { ...a, userId: 2 },
    { ...b, userId: 1 },
  );
  for (const target of [
    { userId: 1, organizationId: Y },
    { userId: 2, organizationId: X },
    { userId: 1, organizationId: X },
  ])
    await expect(resolveCloudGatewayKey(target)).resolves.toEqual({
      ok: false,
      reason: 'decrypt_failed',
    });
});
