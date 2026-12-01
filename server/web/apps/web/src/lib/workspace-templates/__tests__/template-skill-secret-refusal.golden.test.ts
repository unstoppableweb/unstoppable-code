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
            if (
              name === 'cloudWorkspace' &&
              (method === 'upsert' || method === 'findUnique')
            )
              return Promise.resolve(reservation);
            if (name === 'cloudWorkspace' && method === 'updateMany') {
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

import type { SharedWorkspaceTemplateDocument } from '@canopy/protocol';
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
import { hashWorkspaceTemplateDocument } from '../workspace-template-core';
import {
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
