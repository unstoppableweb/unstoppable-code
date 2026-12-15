import { createGitHubCredentialLeasePort } from '../../git/github-credential-lease';
// CAN-4109: the daemon's pull request reads lease the stored GitHub token
// under the `github-api` purpose, one dispatch and one read operation at a
// time, and no other operation or purpose crosses over.
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type GitHubCredentialLeasePort,
  type GitHubCredentialLeaseRequest,
} from '../../git/github-credential-lease';
import { createFakeSecretProtection } from '../../../platform/testing/fake-secret-protection';
import { createDaemonVault, type DaemonVault } from '../daemon-vault';
import {
  createGitHubCredentialAuthority,
  type GitHubCredentialAuthority,
} from '../github-credential-authority';
import { createGitHubCredentialFenceStore } from '../github-credential-fence-store';
import { recordingSecureFiles } from '../repository/__tests__/store-fixtures';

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

  it('refuses github-api-write for a read or a Git operation', async () => {
    for (const operation of [
      ...READS,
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

  it('refuses a write under github-api or a Git purpose', async () => {
    for (const purpose of ['github-api', 'git-push', 'git-fetch'] as const)
      for (const operation of WRITES)
        expect(
          await leases.mint({ ...writeRequest(operation), purpose }),
        ).toEqual({ kind: 'refused', reason: 'purpose' });
  });
});
