/**
 * CAN-7226: installing a shared template creates each of its custom skills
 * through `createSharedSkill`. A template whose skill looks like it holds a
 * secret is refused before any skill is created: the claim on the project is
 * released, its install record is dropped, and no skill row is written. The
 * refusal names the skill, file and rule, never the secret.
 *
 * Retroactive by design: a template shared before this check that holds such
 * a skill can no longer be installed.
 */
const USER_ID = 7;
const SHARE_ID = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f';
// Built at runtime so no secret-shaped literal is committed.
const SENTINEL = `gh${'p'}_${'Q'.repeat(30)}`;

const db = {
  calls: [] as string[],
  updates: [] as unknown[],
  created: [] as unknown[],
  share: null as Record<string, unknown> | null,
};

jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => {
  const reservation = {
    id: 21,
    externalId: '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b',
    archivedAt: new Date('2026-11-19T00:00:00Z'),
    purgedAt: null,
    expiresAt: null,
    installedFromTemplateShareId: 31,
    installedFromTemplateContentHash: null,
    installedFromTemplateClaimToken: null,
  };
  // Answers only the template claim and its release; any other model call,
  // a skill write included, is recorded and refused.
  const model = (name: string): unknown =>
    new Proxy(
      {},
      {
        get:
          (_target, method: string) =>
          (args: unknown): Promise<unknown> => {
            db.calls.push(`${name}.${method}`);
            if (name === 'workspaceTemplateShare' && method === 'findFirst')
              return Promise.resolve(db.share);
            // CAN-10044 slice 4c: a publication without a key creates a row.
            if (name === 'workspaceTemplateShare' && method === 'create') {
              db.created.push(args);
              return Promise.resolve({
                externalId: '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b',
                pinnedContentHash: 'f'.repeat(64),
              });
            }
            if (
              name === 'cloudWorkspace' &&
              (method === 'upsert' || method === 'findUnique')
            )
              return Promise.resolve(reservation);
            if (
              (name === 'cloudWorkspace' ||
                name === 'workspaceTemplateShare') &&
              method === 'updateMany'
            ) {
              db.updates.push(args);
              return Promise.resolve({ count: 1 });
            }
            return Promise.reject(new Error(`unexpected ${name}.${method}`));
          },
      },
    );
  const client: Record<string, unknown> = new Proxy(
    {},
    {
      get: (_target, key: string) => {
        if (key === '$transaction')
          return (work: (tx: unknown) => Promise<unknown>) => {
            db.calls.push('$transaction');
            return work(client);
          };
        // A publication key's advisory lock and row lock (CAN-10044 4c).
        if (key === '$executeRaw' || key === '$queryRaw')
          return (): Promise<unknown[]> => {
            db.calls.push(key);
            return Promise.resolve([]);
          };
        return model(key);
      },
    },
  );
  return { prisma: client };
});
jest.mock('@/lib/cloud/cloud-service', () => ({
  ensureAccount: jest.fn(),
  completeClaimedWorkspaceTemplateInstallation: jest.fn(),
  createWorkspaceWithDisposition: jest.fn(),
}));
jest.mock('@/lib/cloud/cloud-lifecycle-service', () => ({
  lockCloudWorkspace: jest.fn(),
}));
jest.mock('@/lib/shared-item-updates/subscription-service', () => ({
  upsertWorkspaceTemplateCloudInstall: jest.fn(),
  removeWorkspaceTemplateCloudInstall: jest.fn(),
}));
jest.mock('@/lib/shared-item-updates/notify-service', () => ({
  notifySharedItemUpdated: jest.fn(),
}));
jest.mock('@/lib/share-analytics/share-analytics-service', () => ({
  recordShareEvent: jest.fn(),
}));

import {
  serializeSharedWorkspaceTemplateForHash,
  SHARED_WORKSPACE_TEMPLATE_READER_VERSION_HEADER,
  validateSharedWorkspaceTemplateDocument,
  type SharedWorkspaceTemplateDocument,
} from '@canopy/protocol';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { lockCloudWorkspace } from '@/lib/cloud/cloud-lifecycle-service';
import {
  completeClaimedWorkspaceTemplateInstallation,
  ensureAccount,
} from '@/lib/cloud/cloud-service';
import { recordShareEvent } from '@/lib/share-analytics/share-analytics-service';
import {
  removeWorkspaceTemplateCloudInstall,
  upsertWorkspaceTemplateCloudInstall,
} from '@/lib/shared-item-updates/subscription-service';
import {
  hashWorkspaceTemplateDocument,
  workspaceTemplateReaderVersion,
} from '../workspace-template-core';
import {
  createWorkspaceTemplateShare,
  getPublicWorkspaceTemplateShare,
  installWorkspaceTemplateShare,
  WorkspaceTemplateServiceError,
} from '../workspace-template-service';

const user = {
  apiKeyId: null,
  apiKeySource: 'SESSION',
  id: USER_ID,
  externalId: 'user-7',
  name: 'Installer',
  email: 'installer@example.com',
  image: null,
  role: 'USER',
  status: 'ACTIVE',
  isAnonymous: false,
  isServiceAccount: false,
  organizationIds: [],
  organizationTeamIds: [],
} as unknown as CurrentCanopyApiUser;

function template(
  rawSkill: string,
  name = 'deploy-helper',
): SharedWorkspaceTemplateDocument {
  return {
    version: 2,
    name: 'Ops',
    description: 'Ops kit',
    instructions: '',
    plugins: [],
    customSkills: [{ clientKey: 'k1', name, rawSkill }],
    starterPrompts: [],
  };
}

function shareWith(document: SharedWorkspaceTemplateDocument): string {
  const hash = hashWorkspaceTemplateDocument(document);
  db.share = {
    id: 31,
    externalId: SHARE_ID,
    pinnedDocument: document,
    pinnedContentHash: hash,
    audience: 'PUBLIC',
    createdByUserId: 99,
    ownerOrganizationTeamId: null,
    ownerOrganizationId: null,
  };
  return hash;
}

async function install(hash: string): Promise<unknown> {
  return installWorkspaceTemplateShare(user, 'brand-1', SHARE_ID, hash).then(
    () => undefined,
    (error: unknown) => error,
  );
}

let logged: string[] = [];
let spies: jest.SpyInstance[] = [];
beforeEach(() => {
  db.calls = [];
  db.updates = [];
  db.created = [];
  jest.mocked(ensureAccount).mockResolvedValue({ id: 11 } as never);
  jest
    .mocked(completeClaimedWorkspaceTemplateInstallation)
    .mockResolvedValue(true as never);
  jest.mocked(lockCloudWorkspace).mockResolvedValue(undefined as never);
  jest
    .mocked(upsertWorkspaceTemplateCloudInstall)
    .mockResolvedValue(undefined as never);
  jest
    .mocked(removeWorkspaceTemplateCloudInstall)
    .mockResolvedValue(undefined as never);
  jest.mocked(recordShareEvent).mockResolvedValue(undefined as never);
  logged = [];
  spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(
        args.map((arg) => JSON.stringify(arg) ?? String(arg)).join(' '),
      );
    }),
  );
});
afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  // The sentinel never reaches a log line on any path.
  expect(logged.join('\n')).not.toContain(SENTINEL);
});

/** The claim is released: its token cleared on the reserved project. */
function releasedClaim(): boolean {
  return db.updates.some(
    (update) =>
      typeof update === 'object' &&
      update !== null &&
      'data' in update &&
      JSON.stringify(update.data) ===
        JSON.stringify({
          installedFromTemplateClaimToken: null,
          installedFromTemplateClaimedAt: null,
        }),
  );
}

describe('template install refuses a skill that looks like it holds a secret (CAN-7226)', () => {
  it('refuses with the skill, file and rule, releases the claim and creates no skill', async () => {
    const hash = shareWith(
      template(
        `---\nname: deploy-helper\ndescription: Deploys.\n---\nUse ${SENTINEL} to deploy.\n`,
      ),
    );
    const error = await install(hash);

    expect(error).toBeInstanceOf(WorkspaceTemplateServiceError);
    expect(error).toMatchObject({ status: 422 });
    expect(error instanceof Error && error.message).toBe(
      'Couldn\'t install this project template because its skill "deploy-helper" looks like it contains a secret (a GitHub token in SKILL.md). Ask the person who shared it to remove it, then try again.',
    );
    expect(JSON.stringify(error)).not.toContain(SENTINEL);
    expect(String(error)).not.toContain(SENTINEL);

    // No skill row is read or written.
    expect(db.calls.filter((call) => call.startsWith('customSkill.'))).toEqual(
      [],
    );
    expect(completeClaimedWorkspaceTemplateInstallation).not.toHaveBeenCalled();
    expect(releasedClaim()).toBe(true);
    expect(removeWorkspaceTemplateCloudInstall).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['only its name', '---\nname: deploy-helper\n---\nDeploy.\n'],
    [
      'its name and its text',
      `---\nname: deploy-helper\n---\nUse ${SENTINEL} to deploy.\n`,
    ],
  ])(
    'refuses a skill whose name looks like a secret (%s) without showing the name',
    async (_case, rawSkill) => {
      const hash = shareWith(template(rawSkill, `deploy ${SENTINEL}`));
      const error = await install(hash);
      expect(error).toBeInstanceOf(WorkspaceTemplateServiceError);
      expect(error).toMatchObject({ status: 422 });
      expect(error instanceof Error && error.message).toBe(
        "Couldn't install this project template because one of its skills has a name that looks like it contains a secret (a GitHub token). Ask the person who shared it to rename it, then try again.",
      );
      expect(JSON.stringify(error)).not.toContain(SENTINEL);
      expect(
        db.calls.filter((call) => call.startsWith('customSkill.')),
      ).toEqual([]);
      expect(releasedClaim()).toBe(true);
    },
  );

  it('still installs a template whose skill only names a placeholder', async () => {
    const hash = shareWith(
      template(
        '---\nname: deploy-helper\n---\nSet api_key: ${{ secrets.API_KEY }}\n',
      ),
    );
    // Past the check the install creates the skill; this database refuses
    // that write, so the claim is released again, but not by a 422.
    const error = await install(hash);
    expect(error).not.toMatchObject({ status: 422 });
    expect(db.calls).toContain('customSkill.findFirst');
    expect(releasedClaim()).toBe(true);
  });
});

// A template stored before the npm token rule is read again at install, so
// one whose skill holds a bare npm token is now refused there.
describe('template install refuses a stored skill holding a bare npm token (CAN-7475)', () => {
  const NPM_TOKEN = `np${'m'}_${'Q'.repeat(36)}`;

  it('refuses with the skill, file and rule, releases the claim and creates no skill', async () => {
    const hash = shareWith(
      template(
        `---\nname: deploy-helper\ndescription: Deploys.\n---\nPublish with ${NPM_TOKEN}.\n`,
      ),
    );
    const error = await install(hash);
    expect(error).toBeInstanceOf(WorkspaceTemplateServiceError);
    expect(error).toMatchObject({ status: 422 });
    expect(error instanceof Error && error.message).toBe(
      'Couldn\'t install this project template because its skill "deploy-helper" looks like it contains a secret (an npm token in SKILL.md). Ask the person who shared it to remove it, then try again.',
    );
    expect(JSON.stringify(error)).not.toContain(NPM_TOKEN);
    expect(String(error)).not.toContain(NPM_TOKEN);
    expect(logged.join('\n')).not.toContain(NPM_TOKEN);
    expect(db.calls.filter((call) => call.startsWith('customSkill.'))).toEqual(
      [],
    );
    expect(releasedClaim()).toBe(true);
  });

  it("still installs a template whose skill only names npm's own variables", async () => {
    const hash = shareWith(
      template(
        '---\nname: deploy-helper\n---\nSet npm_config_registry, then run npm publish.\n',
      ),
    );
    const error = await install(hash);
    expect(error).not.toMatchObject({ status: 422 });
    expect(db.calls).toContain('customSkill.findFirst');
  });
});

describe('a project template keeps plugin pins and serves them to reader 2 (CAN-10044 slice 4c)', () => {
  const PIN = 'a'.repeat(40);
  const unpinnedRef = {
    type: 'plugin' as const,
    marketplace: { type: 'github' as const, repo: 'acme/tools' },
    plugin_name: 'lint',
  };
  const skillRef = {
    type: 'skill' as const,
    source: { type: 'github' as const, repo: 'acme/tools' },
    skill_name: 'review',
  };
  const unpinned: SharedWorkspaceTemplateDocument = {
    version: 2,
    name: 'Ops',
    description: 'Ops kit',
    instructions: '',
    plugins: [unpinnedRef, skillRef],
    customSkills: [],
    starterPrompts: [],
  };
  const pinned: SharedWorkspaceTemplateDocument = {
    ...unpinned,
    plugins: [{ ...unpinnedRef, revision: PIN }, skillRef],
  };
  const storedRow = (document: unknown): Record<string, unknown> => ({
    id: 31,
    externalId: SHARE_ID,
    pinnedDocument: document,
    pinnedContentHash: hashWorkspaceTemplateDocument(unpinned),
    audience: 'PUBLIC',
    createdByUserId: 99,
    ownerOrganizationTeamId: null,
    ownerOrganizationId: null,
    updatedAt: new Date('2026-12-13T00:00:00Z'),
  });

  it('W1/W2: keeps a valid pin only when asked, refuses an invalid one, and hashes without pins', () => {
    const kept = validateSharedWorkspaceTemplateDocument(pinned, {
      keepPluginPins: true,
    });
    expect(kept.ok && kept.document.plugins).toEqual(pinned.plugins);
    const dropped = validateSharedWorkspaceTemplateDocument(pinned);
    expect(dropped.ok && dropped.document.plugins).toEqual(unpinned.plugins);
    for (const bad of [
      { ...unpinnedRef, revision: 'abc123' },
      { ...skillRef, revision: PIN },
    ]) {
      const refused = validateSharedWorkspaceTemplateDocument(
        { ...unpinned, plugins: [bad] },
        { keepPluginPins: true },
      );
      expect(refused).toEqual({
        ok: false,
        error: 'Workspace template plugins must all be shareable plugin refs.',
      });
    }
    // An unpinned document's bytes are unchanged; a pin never moves the hash.
    expect(serializeSharedWorkspaceTemplateForHash(unpinned)).toBe(
      JSON.stringify(unpinned),
    );
    expect(hashWorkspaceTemplateDocument(pinned)).toBe(
      hashWorkspaceTemplateDocument(unpinned),
    );
  });

  it('W4: a desktop publication stores the pin and refuses an invalid one', async () => {
    await createWorkspaceTemplateShare(user, pinned);
    expect(db.created).toHaveLength(1);
    expect(db.created[0]).toMatchObject({
      data: {
        pinnedDocument: { plugins: pinned.plugins },
        pinnedContentHash: hashWorkspaceTemplateDocument(unpinned),
      },
    });
    const refused = await createWorkspaceTemplateShare(user, {
      ...unpinned,
      plugins: [{ ...unpinnedRef, revision: 'not-a-commit' }],
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(WorkspaceTemplateServiceError);
    expect(refused).toMatchObject({
      status: 400,
      message: 'Workspace template plugins must all be shareable plugin refs.',
    });
    expect(db.created).toHaveLength(1);
    // Desktop publishes under its publication key: an existing row is
    // updated in place, and keeps the pin too.
    db.share = {
      ...storedRow(unpinned),
      curated: false,
      createdByUserId: USER_ID,
    };
    await createWorkspaceTemplateShare(user, pinned, {
      clientPublicationKey: '6f7a8b9c-0d1e-4f2a-8b3c-4d5e6f7a8b9c',
    });
    expect(db.created).toHaveLength(1);
    expect(db.updates).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          pinnedDocument: expect.objectContaining({ plugins: pinned.plugins }),
          pinnedContentHash: hashWorkspaceTemplateDocument(unpinned),
        }),
      }),
    ]);
  });

  it('W4: serves the pin to reader 2 only, with one hash for every reader', async () => {
    db.share = storedRow(pinned);
    const reader2 = await getPublicWorkspaceTemplateShare(SHARE_ID, {
      readerVersion: 2,
    });
    expect(reader2?.template.plugins).toEqual(pinned.plugins);
    for (const options of [{ readerVersion: 1 }, {}]) {
      const reader1 = await getPublicWorkspaceTemplateShare(SHARE_ID, options);
      expect(reader1?.template.plugins).toEqual(unpinned.plugins);
      // One hash, which each reader's own copy hashes to.
      expect(reader1?.contentHash).toBe(
        reader1 && hashWorkspaceTemplateDocument(reader1.template),
      );
      expect(reader1?.contentHash).toBe(
        reader2 && hashWorkspaceTemplateDocument(reader2.template),
      );
    }
    // A stored pin reader 2 can't read hides the share from it only.
    db.share = storedRow({
      ...unpinned,
      plugins: [{ ...unpinnedRef, revision: 'bad' }],
    });
    expect(
      await getPublicWorkspaceTemplateShare(SHARE_ID, { readerVersion: 2 }),
    ).toBeNull();
    expect(
      (await getPublicWorkspaceTemplateShare(SHARE_ID))?.template.plugins,
    ).toEqual([unpinnedRef]);
  });

  it('reads the reader version from its header, capped at this build', () => {
    const versionOf = (value?: string): number =>
      workspaceTemplateReaderVersion(
        new Request('https://example.test/', {
          headers:
            value === undefined
              ? {}
              : { [SHARED_WORKSPACE_TEMPLATE_READER_VERSION_HEADER]: value },
        }),
      );
    expect(versionOf('2')).toBe(2);
    expect(versionOf('9')).toBe(2);
    expect(versionOf('x')).toBe(1);
    expect(versionOf('02')).toBe(1);
    expect(versionOf()).toBe(1);
  });

  it('U1 (slice 4f): says it served reader 2, and a reader-1 copy is unchanged', async () => {
    db.share = storedRow(pinned);
    // A reader compares pins only when the web says it served them.
    expect(
      await getPublicWorkspaceTemplateShare(SHARE_ID, { readerVersion: 2 }),
    ).toMatchObject({ readerVersion: 2, template: pinned });
    for (const options of [{ readerVersion: 1 }, {}]) {
      const reader1 = await getPublicWorkspaceTemplateShare(SHARE_ID, options);
      expect(reader1?.template).toEqual(unpinned);
      expect(reader1 && 'readerVersion' in reader1).toBe(false);
    }
  });
});
