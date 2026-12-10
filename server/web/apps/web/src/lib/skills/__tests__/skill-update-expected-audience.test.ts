/**
 * A desktop updating its cloud copy names the audience the person consented
 * to (CAN-6176). The cloud checks it under the skill's row lock, as it
 * writes, so a public link published or a move made after the desktop's own
 * read can't widen who receives the update. A client that names no audience
 * keeps the old behaviour.
 *
 * A create names it too (CAN-7037): creation finds an identical skill the
 * owner already has by its content hash, and that row is refused rather than
 * returned or relinked when it reaches anyone the caller didn't agree to.
 */
const SKILL_ID = '5f0e2a1c-7a3b-4c6d-9e8f-0a1b2c3d4e5f';
const OLD_SKILL = '---\nname: notes\ndescription: Notes.\n---\nOld body.\n';
const NEW_SKILL = '---\nname: notes\ndescription: Notes.\n---\nNew body.\n';

type Record = { [key: string]: unknown };

const db = {
  /** What each read of the skill returns, in order; then `current`. */
  reads: [] as Record[],
  /** The identical skill a create finds by content hash, or none. */
  identical: null as Record | null,
  attached: 0,
  current: null as Record | null,
  locks: 0,
  writes: [] as Record[],
};

const read = (): Record | null => db.reads.shift() ?? db.current;

jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => {
  const client = {
    customSkill: {
      findUnique: () => Promise.resolve(read()),
      findFirst: () => Promise.resolve(db.identical),
      findUniqueOrThrow: () => Promise.resolve(read()),
      updateMany: ({ data }: { data: Record }) => {
        db.writes.push(data);
        return Promise.resolve({ count: 1 });
      },
    },
    customSkillRevision: { create: () => Promise.resolve({}) },
    customSkillPublicShare: {
      deleteMany: () => Promise.resolve({ count: 1 }),
    },
    $executeRaw: (sql: TemplateStringsArray) => {
      if (sql.join('?').includes('FOR UPDATE')) db.locks += 1;
      return Promise.resolve(1);
    },
    $transaction: (work: (tx: unknown) => Promise<unknown>) => work(client),
  };
  return { prisma: client };
});
jest.mock('@/lib/pipelines/pipeline-package-service', () => ({
  applyCapabilityPackageAttachment: () => {
    db.attached += 1;
    return Promise.resolve();
  },
  pinCapabilityPackageForPublicShare: () => Promise.resolve(),
}));
jest.mock('@/lib/share-analytics/share-analytics-service', () => ({
  recordShareEvent: () => Promise.resolve(),
}));
jest.mock('@/lib/shared-item-updates/notify-service', () => ({
  notifySharedItemUpdated: () => Promise.resolve(),
}));
jest.mock('@/lib/teams/profile-overrides', () => ({
  applyOrgNameOverridesByOwningOrg: () => Promise.resolve(),
}));

import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  createSharedSkill,
  SkillServiceError,
  updateSharedSkill,
} from '../skill-service';
import { hashRawSkill } from '../skill-parser';

const USER = {
  id: 7,
  externalId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  name: 'Owner',
  email: 'owner@example.com',
  image: null,
  role: 'DEVELOPER',
  status: 'ACTIVE',
  isAnonymous: false,
  isServiceAccount: false,
  apiKeyId: 1,
  apiKeySource: 'OAUTH_DESKTOP',
  personalOrganizationId: null,
  personalOrganizationExternalId: null,
  organizationIds: [],
  organizationTeamIds: [],
  organizationExternalIds: [],
  organizationTeamExternalIds: [],
} as unknown as CurrentCanopyApiUser;

const PUBLIC_LINK = {
  externalId: 'b1b2b3b4-c5c6-4d7d-8e9e-f0f1f2f3f4f5',
  pinnedContentHash: 'old-hash',
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

const skill = (overrides: Record = {}): Record => ({
  id: 1,
  externalId: SKILL_ID,
  name: 'notes',
  description: 'Notes.',
  rawSkill: OLD_SKILL,
  contentHash: 'old-hash',
  userInvocable: true,
  dependencies: null,
  createdByUserId: USER.id,
  createdByUser: { externalId: USER.externalId, name: 'Owner', image: null },
  ownerType: 'USER',
  ownerUserId: USER.id,
  ownerOrganizationTeamId: null,
  ownerOrganizationId: null,
  ownerUser: { externalId: USER.externalId, name: 'Owner' },
  ownerOrganizationTeam: null,
  ownerOrganization: null,
  publicShare: null,
  savedFromSkill: null,
  packageLink: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...overrides,
});

const update = (body: Record): Promise<unknown> =>
  updateSharedSkill(USER, SKILL_ID, JSON.stringify(body));

beforeEach(() => {
  db.reads = [];
  db.identical = null;
  db.attached = 0;
  db.current = skill();
  db.locks = 0;
  db.writes = [];
});

describe('a cloud copy update names the audience it was consented for', () => {
  it('updates a private copy the desktop was told is private', async () => {
    await expect(
      update({ rawSkill: NEW_SKILL, expectedAudience: 'private' }),
    ).resolves.toBeDefined();
    expect(db.writes).toHaveLength(1);
  });

  it('refuses under the row lock when a public link appeared after the update first read the copy', async () => {
    // The unlocked read still sees the private copy; the locked one sees
    // the public link published in between.
    db.reads = [skill()];
    db.current = skill({ publicShare: PUBLIC_LINK });
    const refused = await update({
      rawSkill: NEW_SKILL,
      expectedAudience: 'private',
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(SkillServiceError);
    expect(refused).toMatchObject({
      status: 409,
      body: { code: 'audience_changed' },
    });
    expect(db.locks).toBe(1);
    expect(db.writes).toEqual([]);
  });

  it('refuses the same way for a copy whose content is unchanged, which only relinks its package', async () => {
    db.reads = [skill()];
    db.current = skill({ publicShare: PUBLIC_LINK });
    await expect(
      update({ rawSkill: OLD_SKILL, expectedAudience: 'private' }),
    ).rejects.toMatchObject({
      status: 409,
      body: { code: 'audience_changed' },
    });
    expect(db.writes).toEqual([]);
  });

  it('refuses a copy that already reaches more people than the desktop was told', async () => {
    db.current = skill({ publicShare: PUBLIC_LINK });
    await expect(
      update({ rawSkill: NEW_SKILL, expectedAudience: 'private' }),
    ).rejects.toMatchObject({
      status: 409,
      body: { code: 'audience_changed' },
    });
    // Named rightly, the same update goes ahead.
    await expect(
      update({ rawSkill: NEW_SKILL, expectedAudience: 'public_link' }),
    ).resolves.toBeDefined();
    expect(db.writes).toHaveLength(1);
  });

  it('keeps the old behaviour for a client that names no audience', async () => {
    db.reads = [skill()];
    db.current = skill({ publicShare: PUBLIC_LINK });
    await expect(update({ rawSkill: NEW_SKILL })).resolves.toBeDefined();
    expect(db.writes).toHaveLength(1);
  });

  it('rejects an audience it does not know', async () => {
    await expect(
      update({ rawSkill: NEW_SKILL, expectedAudience: 'everyone' }),
    ).rejects.toThrow(/expectedAudience/);
    expect(db.writes).toEqual([]);
  });
});

describe('a create names the audience it was consented for (CAN-7037)', () => {
  const DIGEST = `pp:v1:${'a'.repeat(43)}`;
  const UPLOAD = 'c1c2c3c4-d5d6-4e7e-8f9f-a0a1a2a3a4a5';
  const create = (body: Record): Promise<unknown> =>
    createSharedSkill(USER, JSON.stringify(body));

  it('refuses to answer with an identical private skill that has a public link', async () => {
    db.identical = skill({ publicShare: PUBLIC_LINK });
    await expect(
      create({
        rawSkill: OLD_SKILL,
        shareScope: 'private',
        expectedAudience: 'private',
      }),
    ).rejects.toMatchObject({
      status: 409,
      body: { code: 'audience_changed' },
    });
    expect(db.attached).toBe(0);
    // A client that names no audience gets the identical skill, as before.
    await expect(
      create({ rawSkill: OLD_SKILL, shareScope: 'private' }),
    ).resolves.toMatchObject({ id: SKILL_ID });
  });

  it('refuses an identical skill a team or an organization owns, whatever matched it', async () => {
    for (const ownerType of ['TEAM', 'ORGANIZATION']) {
      db.identical = skill({ ownerType });
      await expect(
        create({
          rawSkill: OLD_SKILL,
          shareScope: 'private',
          expectedAudience: 'private',
          capabilityPackage: { digest: DIGEST },
          committedPackageUploadId: UPLOAD,
        }),
      ).rejects.toMatchObject({
        status: 409,
        body: { code: 'audience_changed' },
      });
    }
    expect(db.attached).toBe(0);
    expect(db.locks).toBe(0);
  });

  it('never relinks a new package onto an identical skill that gained a public link, checked under its row lock', async () => {
    // The unlocked read finds a private copy; the locked one sees the public
    // link published in between.
    db.identical = skill();
    db.current = skill({ publicShare: PUBLIC_LINK });
    const refused = await create({
      rawSkill: OLD_SKILL,
      shareScope: 'private',
      expectedAudience: 'private',
      capabilityPackage: { digest: DIGEST },
      committedPackageUploadId: UPLOAD,
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(SkillServiceError);
    expect(refused).toMatchObject({
      status: 409,
      body: { code: 'audience_changed' },
    });
    expect(db.locks).toBe(1);
    expect(db.attached).toBe(0);
  });

  it('relinks an identical skill that is still private', async () => {
    db.identical = skill();
    await expect(
      create({
        rawSkill: OLD_SKILL,
        shareScope: 'private',
        expectedAudience: 'private',
        capabilityPackage: { digest: DIGEST },
        committedPackageUploadId: UPLOAD,
      }),
    ).resolves.toMatchObject({ id: SKILL_ID });
    expect(db.attached).toBe(1);
  });

  it('behaves exactly as before for a caller that names no audience', async () => {
    // Every existing create caller: the identical skill comes back even with
    // a public link, a new package relinks onto it without a row lock, and a
    // first share creates the row, all as before CAN-7037.
    db.identical = skill({ publicShare: PUBLIC_LINK });
    await expect(
      create({ rawSkill: OLD_SKILL, shareScope: 'private' }),
    ).resolves.toMatchObject({ id: SKILL_ID });
    await expect(
      create({
        rawSkill: OLD_SKILL,
        shareScope: 'private',
        capabilityPackage: { digest: DIGEST },
        committedPackageUploadId: UPLOAD,
      }),
    ).resolves.toMatchObject({ id: SKILL_ID });
    expect(db.attached).toBe(1);
    expect(db.locks).toBe(0);
  });

  it('rejects an audience it does not know', async () => {
    await expect(
      create({
        rawSkill: OLD_SKILL,
        shareScope: 'private',
        expectedAudience: 'everyone',
      }),
    ).rejects.toThrow(/expectedAudience/);
  });
});

describe('a cloud copy update names the package it expects to replace (CAN-7733)', () => {
  const OURS = `pp:v1:${'a'.repeat(43)}`;
  const THEIRS = `pp:v1:${'b'.repeat(43)}`;
  // Stored at OLD_SKILL's real hash, so resending OLD_SKILL takes the
  // package-only relink branch and NEW_SKILL the content branch.
  const stored = (overrides: Record = {}): Record =>
    skill({ contentHash: hashRawSkill(OLD_SKILL), ...overrides });
  const linkedTo = (digest: string): Record =>
    stored({
      packageLink: { packageId: 9, package: { digest, manifest: null } },
    });

  it.each([
    ['unchanged', OLD_SKILL],
    ['new', NEW_SKILL],
  ])(
    'refuses %s SKILL.md under the row lock when another package was attached after the first read',
    async (_case, rawSkill) => {
      // The unlocked read still sees the package the desktop read; the
      // locked one sees the package another publish attached in between.
      db.reads = [linkedTo(OURS)];
      db.current = linkedTo(THEIRS);
      await expect(
        update({ rawSkill, expectedCurrentPackageDigest: OURS }),
      ).rejects.toMatchObject({
        status: 409,
        message: 'Skill has changed since it was loaded',
      });
      expect(db.locks).toBe(1);
      expect(db.writes).toEqual([]);
      expect(db.attached).toBe(0);
    },
  );

  it('refuses a copy expected to hold no package once one was attached', async () => {
    db.reads = [stored()];
    db.current = linkedTo(THEIRS);
    await expect(
      update({ rawSkill: NEW_SKILL, expectedCurrentPackageDigest: null }),
    ).rejects.toMatchObject({ status: 409 });
    expect(db.writes).toEqual([]);
    expect(db.attached).toBe(0);
  });

  it('goes ahead while the package is the one named, and keeps the old behaviour for a client that names none', async () => {
    await expect(
      update({ rawSkill: NEW_SKILL, expectedCurrentPackageDigest: null }),
    ).resolves.toBeDefined();
    db.reads = [stored(), linkedTo(THEIRS)];
    await expect(update({ rawSkill: NEW_SKILL })).resolves.toBeDefined();
    expect(db.writes).toHaveLength(2);
  });

  it('rejects a value that is not a package digest', async () => {
    await expect(
      update({ rawSkill: NEW_SKILL, expectedCurrentPackageDigest: 'old' }),
    ).rejects.toThrow(/expectedCurrentPackageDigest/);
    expect(db.writes).toEqual([]);
  });
});
