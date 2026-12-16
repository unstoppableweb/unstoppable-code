import { createGitHubCredentialLeasePort } from '../../git/github-credential-lease';
// CAN-4109: the daemon's pull request reads lease the stored GitHub token
// under the `github-api` purpose, one dispatch and one operation at a time;
// the Git purposes and Git operations never cross over (CAN-9912).
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type GitHubCredentialLeasePort,
  type GitHubCredentialLeaseRequest,
  type GitHubCredentialPurpose,
} from '../../git/github-credential-lease';
import { createFakeSecretProtection } from '../../../platform/testing/fake-secret-protection';
import { createDaemonVault, type DaemonVault } from '../daemon-vault';
import {
  createGitHubCredentialAuthority,
  createVaultFamilyAuthority,
  type GitHubCredentialAuthority,
} from '../github-credential-authority';
import { createGitHubCredentialFenceStore } from '../github-credential-fence-store';
import { GITHUB_PAT_OWNED_FAMILY_ROW } from '../families';
import { openVaultReadRepository } from '../repository/read-repository';
import {
  recordingSecureFiles,
  storeFixtureClock,
  storeFolder,
} from '../repository/__tests__/store-fixtures';

const identity = { brandId: 'canopy', build: 'development' };
const READS = [
  'core.pullRequest.get',
  'core.pullRequest.list',
  'core.pullRequest.mergeQueue.get',
] as const;

let root: string;
let vault: DaemonVault;
let authority: GitHubCredentialAuthority;
let leases: GitHubCredentialLeasePort;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'github-api-lease-'));
  const secureFiles = {
    ...recordingSecureFiles(),
    rename: async (move: {
      from: string;
      to: string;
    }): Promise<{ kind: 'renamed'; sourceState: 'removed' }> => {
      await rename(move.from, move.to);
      return { kind: 'renamed', sourceState: 'removed' };
    },
  };
  vault = createDaemonVault({
    secureDataRoot: root,
    platform: { os: 'darwin', secureFiles },
    slots: createFakeSecretProtection({ backend: 'macos_keychain' }).port,
  });
  const repository = await vault.repository();
  const writer = await vault.writer('github-pat');
  authority = createGitHubCredentialAuthority({
    identity,
    repository: () => Promise.resolve(repository),
    probeKeyIfDue: () => vault.probeKeyIfDue(),
    writer: () => Promise.resolve(writer),
    fences: createGitHubCredentialFenceStore({
      secureDataRoot: root,
      secureFiles,
    }),
    legacyGeneration: () => Promise.resolve('one'),
  });
  leases = createGitHubCredentialLeasePort({ source: authority });
  expect(
    await authority.set({
      source: identity,
      legacyGeneration: 'one',
      material: Buffer.from('test-only-pat'),
    }),
  ).toEqual({ kind: 'committed' });
});

afterEach(async () => {
  await vault.dispose();
  await rm(root, { recursive: true, force: true });
});

function readRequest(
  operation: (typeof READS)[number],
  key = 'dispatch-one',
): GitHubCredentialLeaseRequest {
  return {
    purpose: 'github-api',
    audience: { operation, key },
    expiresAt: performance.now() + 30_000,
  };
}

describe('the github-api credential purpose (CAN-4109)', () => {
  it.each(READS)(
    'leases the stored token once for %s, then refuses a second delivery',
    async (operation) => {
      const request = readRequest(operation);
      const minted = await leases.mint(request);
      if (minted.kind !== 'minted') throw new Error(minted.reason);
      expect(minted.lease.audience).toEqual(request.audience);
      const seen: string[] = [];
      expect(
        await minted.lease.deliver(request, (material) => {
          seen.push(Buffer.from(material).toString());
          return 'sent';
        }),
      ).toEqual({ kind: 'delivered', value: 'sent' });
      expect(seen).toEqual(['test-only-pat']);
      expect(await minted.lease.deliver(request, () => 'again')).toEqual({
        kind: 'refused',
        reason: 'consumed',
      });
    },
  );

  it('refuses github-api for a Git operation and the Git purposes for a read', async () => {
    for (const operation of [
      'worker.git.push',
      'worker.git.fetch',
      'worker.git.pull',
    ] as const)
      expect(
        await leases.mint({
          ...readRequest('core.pullRequest.get'),
          audience: { operation, key: 'dispatch-one' },
        }),
      ).toEqual({ kind: 'refused', reason: 'purpose' });
    for (const purpose of ['git-push', 'git-fetch'] as const)
      for (const operation of READS)
        expect(
          await leases.mint({ ...readRequest(operation), purpose }),
        ).toEqual({ kind: 'refused', reason: 'purpose' });
  });

  it('delivers only to the dispatch and operation it was minted for', async () => {
    const request = readRequest('core.pullRequest.get');
    for (const recipient of [
      readRequest('core.pullRequest.list'),
      readRequest('core.pullRequest.get', 'dispatch-two'),
    ]) {
      const minted = await leases.mint(request);
      if (minted.kind !== 'minted') throw new Error(minted.reason);
      const spawn = jest.fn();
      expect(await minted.lease.deliver(recipient, spawn)).toEqual({
        kind: 'refused',
        reason: 'audience',
      });
      expect(spawn).not.toHaveBeenCalled();
    }
  });

  it('refuses a read lease without a dispatch key', async () => {
    expect(await leases.mint(readRequest('core.pullRequest.get', ' '))).toEqual(
      { kind: 'refused', reason: 'audience' },
    );
  });
});

const WRITES = [
  'core.pullRequest.create',
  'core.pullRequest.update',
  'core.pullRequest.merge',
  // CAN-9912 (Ruling 13:12 Dec 15): every pull request write leases the same
  // way, so the gh fallback serves these as it serves create and update.
  'core.pullRequest.close',
  'core.pullRequest.reopen',
  'core.pullRequest.labels.replace',
  'core.pullRequest.reviewers.request',
] as const;

function writeRequest(
  operation: (typeof WRITES)[number],
): GitHubCredentialLeaseRequest {
  return {
    purpose: 'github-api-write',
    audience: { operation, key: 'dispatch-one' },
    expiresAt: performance.now() + 30_000,
  };
}

describe('the github-api-write credential purpose (CAN-9259)', () => {
  it.each(WRITES)('leases the stored token once for %s', async (operation) => {
    const request = writeRequest(operation);
    const minted = await leases.mint(request);
    if (minted.kind !== 'minted') throw new Error(minted.reason);
    const seen: string[] = [];
    expect(
      await minted.lease.deliver(request, (material) => {
        seen.push(Buffer.from(material).toString());
        return 'sent';
      }),
    ).toEqual({ kind: 'delivered', value: 'sent' });
    expect(seen).toEqual(['test-only-pat']);
  });

  // CAN-9912 (Ruling 13:12 Dec 15): no per-operation list for the GitHub
  // API purposes; only the Git operations stay apart.
  it('leases github-api-write for any GitHub operation, never a Git one', async () => {
    for (const operation of READS) {
      const minted = await leases.mint({
        ...writeRequest('core.pullRequest.merge'),
        audience: { operation, key: 'dispatch-one' },
      });
      expect(minted.kind).toBe('minted');
      if (minted.kind === 'minted') minted.lease.revoke();
    }
    for (const operation of [
      'worker.git.push',
      'worker.git.fetch',
      'worker.git.pull',
    ] as const)
      expect(
        await leases.mint({
          ...writeRequest('core.pullRequest.merge'),
          audience: { operation, key: 'dispatch-one' },
        }),
      ).toEqual({ kind: 'refused', reason: 'purpose' });
  });

  it('leases a write operation under github-api, never under a Git purpose', async () => {
    for (const operation of WRITES) {
      const minted = await leases.mint({
        ...writeRequest(operation),
        purpose: 'github-api',
      });
      expect(minted.kind).toBe('minted');
      if (minted.kind === 'minted') minted.lease.revoke();
    }
    for (const purpose of ['git-push', 'git-fetch'] as const)
      for (const operation of WRITES)
        expect(
          await leases.mint({ ...writeRequest(operation), purpose }),
        ).toEqual({ kind: 'refused', reason: 'purpose' });
  });
});

// CAN-10265 CF-0b: the owned PAT row serves the same purposes from the vault
// and its custody journal, with no sidecar fence; reserved until CAN-4736.
describe('the owned PAT row (CF-0b)', () => {
  it('leases github-api from the vault-owned copy and keeps the Git purposes apart', async () => {
    const dir = storeFolder();
    const store = await dir.opened();
    const read = await openVaultReadRepository({
      store,
      slots: createFakeSecretProtection({ backend: 'macos_keychain' }).port,
      signal: new AbortController().signal,
      clock: storeFixtureClock,
    });
    if (read.kind !== 'opened') throw new Error('Vault did not open');
    const reader = read.vault;
    try {
      const journal = reader.openFamilyJournal('github-pat.owned');
      if (!journal) throw new Error('No custody journal');
      const writer = reader.writer('github-pat.owned');
      let generation: string | null = 'one';
      const owned = createVaultFamilyAuthority<GitHubCredentialPurpose>({
        row: { ...GITHUB_PAT_OWNED_FAMILY_ROW, state: 'active' },
        identity,
        repository: () => Promise.resolve(reader.repository),
        probeKeyIfDue: () => reader.probeKeyIfDue(),
        writer: () => Promise.resolve(writer),
        journal: () => Promise.resolve(journal),
        legacyGeneration: () => Promise.resolve(generation),
      });
      expect(
        await owned.set({
          source: identity,
          legacyGeneration: 'one',
          material: Buffer.from('owned-pat'),
        }),
      ).toEqual({ kind: 'committed' });
      // Owned: the legacy file going away does not drop the vault copy.
      generation = null;
      const ownedLeases = createGitHubCredentialLeasePort({ source: owned });
      const request = readRequest('core.pullRequest.get');
      const minted = await ownedLeases.mint(request);
      if (minted.kind !== 'minted') throw new Error(minted.reason);
      const seen: string[] = [];
      expect(
        await minted.lease.deliver(request, (material) => {
          seen.push(Buffer.from(material).toString());
          return 'sent';
        }),
      ).toEqual({ kind: 'delivered', value: 'sent' });
      expect(seen).toEqual(['owned-pat']);
      for (const purpose of ['git-push', 'git-fetch'] as const)
        expect(await ownedLeases.mint({ ...request, purpose })).toEqual({
          kind: 'refused',
          reason: 'purpose',
        });
      // The mirror PAT beside it is untouched: its own family and sidecar.
      const mirrored = await leases.mint(readRequest('core.pullRequest.list'));
      if (mirrored.kind !== 'minted') throw new Error(mirrored.reason);
      expect(
        await mirrored.lease.deliver(
          readRequest('core.pullRequest.list'),
          (material) => Buffer.from(material).toString(),
        ),
      ).toEqual({ kind: 'delivered', value: 'test-only-pat' });
    } finally {
      reader.dispose();
      store.close();
      dir.remove();
    }
  });
});
