import {
  CORE_CATALOG_SKILL_QUERY_DEFINITIONS,
  CatalogEntrySchema,
} from '@canopy/protocol/canopy-core';

jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/auth', () => ({}));

import { WEB_CORE_HANDLERS } from '@/lib/web-core/manifest';

describe('the web core never links a local skill to the cloud (CAN-6176)', () => {
  it('serves no skill rows, the only shape that carries cloudShare', () => {
    for (const operation of Object.keys(CORE_CATALOG_SKILL_QUERY_DEFINITIONS))
      expect(Object.keys(WEB_CORE_HANDLERS)).not.toContain(operation);
  });

  it('cannot put cloudShare on a catalog snapshot entry', () => {
    const entry = {
      entryId: 'skill:cloud-custom/11111111-2222-4333-8444-555555555555',
      kind: 'skill',
      name: 'helper',
      description: '',
      source: 'user',
      content: { kind: 'skill', entrypoint: null },
      availability: 'available',
      revision: 0,
      createdAt: '2026-11-10T00:00:00.000Z',
      updatedAt: '2026-11-10T00:00:00.000Z',
    };
    const cloudShare = {
      role: 'author',
      remoteId: '11111111-2222-4333-8444-555555555555',
      linkedContentHash: null,
      localContentHash: null,
    };
    expect(CatalogEntrySchema.safeParse(entry).success).toBe(true);
    expect(CatalogEntrySchema.safeParse({ ...entry, cloudShare }).success).toBe(
      false,
    );
    expect(
      CatalogEntrySchema.safeParse({
        ...entry,
        content: { ...entry.content, cloudShare },
      }).success,
    ).toBe(false);
  });
});
