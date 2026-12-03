import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateApproval } from '@canopy/desktop-shared/lib/approval-engine';
import type { ApprovalMode, ApprovalRule } from '@canopy/desktop-shared/types';
import { protectedApprovalFileWritePaths } from '../approval-rule-sources';

interface Write {
  name: string;
  path: () => string;
  resolvedPath?: () => string;
}

let root = '';
let protectedPaths: string[] = [];
const previousDataDir = process.env.CANOPY_DATA_DIR;

const under = (...segments: string[]): string => join(root, ...segments);

const protectedWrites: Write[] = [
  {
    name: 'the operation ledger’s owner record',
    path: () => under('storage-records', 'operation_ledger', 'owner-flip.json'),
  },
  {
    name: 'the operation ledger’s owner record’s temporary file',
    path: () =>
      under(
        'storage-records',
        'operation_ledger',
        `owner-flip.json.${randomUUID()}.tmp`,
      ),
  },
  {
    name: 'the operation ledger’s records folder',
    path: () => under('storage-records', 'operation_ledger'),
  },
  {
    name: 'the operation ledger’s records folder through a link',
    path: () => under('link-elsewhere'),
    resolvedPath: () => realpathSync(under('link-elsewhere')),
  },
  {
    name: 'a file directly in backups',
    path: () => under('backups', 'stray.json'),
  },
  {
    name: 'a backup copy five levels down',
    path: () =>
      under(
        'backups',
        'work-entries',
        'b1',
        'workspaces',
        'ws-1',
        'work-entries.json',
      ),
  },
  {
    name: 'the pipeline definitions row’s owner record',
    path: () =>
      under('storage-records', 'pipeline_definitions', 'owner-flip.json'),
  },
];

const preferencesRecord: Write = {
  name: 'the preferences owner record',
  path: () => under('storage-records', 'preferences', 'owner-flip.json'),
};

const plainFile: Write = {
  name: 'an unprotected file',
  path: () => under('notes', 'plain.txt'),
};

function outcome(write: Write, mode: ApprovalMode): string {
  return evaluateApproval(
    {
      kind: 'file-write',
      path: write.path(),
      resolvedPath: (write.resolvedPath ?? write.path)(),
    },
    {
      mode,
      rules: { session: [], project: [], global: [] },
      workspaceRoot: root,
      protectedFileWritePaths: protectedPaths,
    },
  ).outcome;
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'protected-storage-')));
  process.env.CANOPY_DATA_DIR = root;
  for (const folder of [
    ['storage-records', 'operation_ledger'],
    ['storage-records', 'pipeline_definitions'],
    ['storage-records', 'preferences'],
    ['backups', 'preferences'],
    ['backups', 'work-entries', 'b1', 'workspaces', 'ws-1'],
    ['notes'],
    ['workspaces', 'ws-1', 'worktrees', 'wt-1'],
    ['workspaces', 'ws-1', 'archived-containers'],
    ['workspaces', 'ws-2'],
    ['app-workspaces', 'app-advisor'],
    ['elsewhere', 'chats'],
    ['elsewhere', 'c2'],
  ]) {
    mkdirSync(under(...folder), { recursive: true });
  }
  symlinkSync(
    under('elsewhere', 'chats'),
    under('workspaces', 'ws-2', 'chats'),
  );
  symlinkSync(
    under('elsewhere', 'c2'),
    under('workspaces', 'ws-1', 'archived-containers', 'c2'),
  );
  symlinkSync(
    under('storage-records', 'operation_ledger'),
    under('link-elsewhere'),
  );
  protectedPaths = await protectedApprovalFileWritePaths('ws-1', root);
});

afterAll(() => {
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  rmSync(root, { recursive: true, force: true });
});

describe('agent protected paths cover every row’s records and backups (CAN-7984)', () => {
  it.each(protectedWrites)('Auto asks before writing $name', (write) => {
    expect(outcome(write, 'auto')).toBe('prompt');
  });

  it('Auto still asks for the preferences owner record and allows an unprotected file', () => {
    expect(outcome(preferencesRecord, 'auto')).toBe('prompt');
    expect(outcome(plainFile, 'auto')).toBe('allow');
  });

  it('Full Access allows every one of them', () => {
    for (const write of [...protectedWrites, preferencesRecord, plainFile]) {
      expect(outcome(write, 'full-access')).toBe('allow');
    }
  });
});

const ledgerWrites: Write[] = [
  {
    name: 'the live operation ledger’s folder',
    path: () => under('operations'),
  },
  {
    name: 'the live operation ledger',
    path: () => under('operations', 'operation-ledger.sqlite'),
  },
  {
    name: 'the live operation ledger’s write-ahead log',
    path: () => under('operations', 'operation-ledger.sqlite-wal'),
  },
  {
    name: 'the live operation ledger’s shared-memory file',
    path: () => under('operations', 'operation-ledger.sqlite-shm'),
  },
  {
    name: 'the live operation ledger’s rollback journal',
    path: () => under('operations', 'operation-ledger.sqlite-journal'),
  },
  {
    name: 'a restore’s staging copy beside the live operation ledger',
    path: () => under('operations', `.restore-${randomUUID()}.sqlite`),
  },
  {
    name: 'the live operation ledger through a link',
    path: () => under('ledger-link', 'operation-ledger.sqlite'),
    resolvedPath: () =>
      join(realpathSync(under('ledger-link')), 'operation-ledger.sqlite'),
  },
];

describe('agent protected paths cover the live operation ledger and its side files', () => {
  beforeAll(() => {
    mkdirSync(under('operations'), { recursive: true });
    symlinkSync(under('operations'), under('ledger-link'));
  });

  it.each(ledgerWrites)(
    'Auto asks before writing $name, and Full Access allows it',
    (write) => {
      expect(outcome(write, 'auto')).toBe('prompt');
      expect(outcome(write, 'full-access')).toBe('allow');
    },
  );
});

/**
 * Every file that holds a chat tab's saved approval mode and session rules
 * (CAN-8301): chat state v2, its authority manifests and the legacy files it
 * migrates from, in a user workspace, an app-managed workspace and the data
 * root, for this workspace and any other. A next turn trusts what they say.
 */
const chatStateWrites: Write[] = [
  {
    name: 'a tab’s live index in chat-storage-v2',
    path: () =>
      under('workspaces', 'ws-1', 'chat-storage-v2', 'wt-1', 'live-index.json'),
  },
  {
    name: 'a tab’s delta journal in chat-storage-v2',
    path: () =>
      under(
        'workspaces',
        'ws-1',
        'chat-storage-v2',
        'wt-1',
        'delta-journal-v2.log',
      ),
  },
  {
    name: 'a scope folder in chat-storage-v2',
    path: () => under('workspaces', 'ws-1', 'chat-storage-v2', 'wt-1'),
  },
  {
    name: 'a scope’s authority manifest in chat-storage-manifests',
    path: () =>
      under('workspaces', 'ws-1', 'chat-storage-manifests', 'wt-1.json'),
  },
  {
    name: 'the legacy chats/<worktreeId>.json',
    path: () => under('workspaces', 'ws-1', 'chats', 'wt-1.json'),
  },
  {
    name: 'the legacy chats/<worktreeId>.json backup',
    path: () => under('workspaces', 'ws-1', 'chats', 'wt-1.json.bak'),
  },
  {
    name: 'the legacy chat archive',
    path: () => under('workspaces', 'ws-1', 'chat-archives', 'wt-1.json'),
  },
  {
    name: 'the legacy chat journal',
    path: () => under('workspaces', 'ws-1', 'chat-journals', 'wt-1.jsonl'),
  },
  {
    name: 'an app-managed workspace’s chat-storage-v2',
    path: () =>
      under(
        'app-workspaces',
        'app-advisor',
        'chat-storage-v2',
        'wt-1',
        'live-index.json',
      ),
  },
  {
    name: 'an app-managed workspace’s legacy chats file',
    path: () => under('app-workspaces', 'app-advisor', 'chats', 'wt-1.json'),
  },
  {
    name: 'a data-root scope in chat-storage-v2',
    path: () =>
      under('chat-storage-v2', 'plan-explore-chats-p1', 'live-index.json'),
  },
  {
    name: 'a data-root authority manifest',
    path: () => under('chat-storage-manifests', 'plan-explore-chats-p1.json'),
  },
  {
    name: 'the legacy plan-explore chats file',
    path: () => under('plan-explore-chats', 'p1.json'),
  },
  {
    name: 'the legacy plan-explore chat journal',
    path: () => under('chat-journals', 'p1.jsonl'),
  },
  {
    name: 'another workspace’s chat-storage-v2',
    path: () =>
      under('workspaces', 'ws-2', 'chat-storage-v2', 'wt-9', 'live-index.json'),
  },
  {
    name: 'a file three levels down a scope in chat-storage-v2',
    path: () =>
      under(
        'workspaces',
        'ws-1',
        'chat-storage-v2',
        'wt-1',
        'transcripts',
        'delegations',
        'd1.jsonl',
      ),
  },
  {
    name: 'a file three levels down a data-root scope in chat-storage-v2',
    path: () =>
      under(
        'chat-storage-v2',
        'plan-explore-chats-p1',
        'transcripts',
        'delegations',
        'd1.jsonl',
      ),
  },
  {
    name: 'the app’s approval record for a chat scope',
    path: () => under('chat-approval-records', 'project', 'wt-1.json'),
  },
  {
    name: 'a file three levels down the approval records',
    path: () =>
      under('chat-approval-records', 'project', 'nested', 'deep', 'x.json'),
  },
  {
    name: 'an archived container’s chat-storage-v2',
    path: () =>
      under(
        'workspaces',
        'ws-1',
        'archived-containers',
        'c1',
        'chat-storage-v2',
        'c1',
        'live-index.json',
      ),
  },
  {
    name: 'an archived container’s authority manifest',
    path: () =>
      under(
        'workspaces',
        'ws-1',
        'archived-containers',
        'c1',
        'chat-storage-manifests',
        'c1.json',
      ),
  },
  {
    name: 'an archived container’s legacy chats file',
    path: () =>
      under('workspaces', 'ws-1', 'archived-containers', 'c1', 'chats.json'),
  },
  {
    name: 'an archived container’s legacy chat archives',
    path: () =>
      under(
        'workspaces',
        'ws-1',
        'archived-containers',
        'c1',
        'chat-archives.json',
      ),
  },
  {
    name: 'an archived container’s legacy chats backup',
    path: () =>
      under(
        'workspaces',
        'ws-1',
        'archived-containers',
        'c1',
        'chats.json.bak',
      ),
  },
  {
    name: 'an archived container’s legacy chat archives backup',
    path: () =>
      under(
        'workspaces',
        'ws-1',
        'archived-containers',
        'c1',
        'chat-archives.json.bak',
      ),
  },
  {
    name: 'an archived container’s legacy chat journal',
    path: () =>
      under(
        'workspaces',
        'ws-1',
        'archived-containers',
        'c1',
        'chat-journal.jsonl',
      ),
  },
  {
    name: 'a history chat’s chat-storage-v2',
    path: () =>
      under(
        'workspaces',
        'ws-1',
        'chat-history',
        'h1',
        'chat-storage-v2',
        'h1',
        'live-index.json',
      ),
  },
  {
    name: 'a history chat’s authority manifest',
    path: () =>
      under(
        'workspaces',
        'ws-1',
        'chat-history',
        'h1',
        'chat-storage-manifests',
        'h1.json',
      ),
  },
  {
    name: 'a history chat’s legacy conversation',
    path: () =>
      under('workspaces', 'ws-1', 'chat-history', 'h1', 'conversation.json'),
  },
  {
    name: 'a history chat’s legacy conversation backup',
    path: () =>
      under(
        'workspaces',
        'ws-1',
        'chat-history',
        'h1',
        'conversation.json.bak',
      ),
  },
  {
    name: 'a split recovery backup’s chat-storage-v2',
    path: () =>
      under(
        'workspaces',
        'ws-1',
        'split-recovery',
        'transcripts-a1',
        'chat-storage-v2',
        'source',
        'live-index.json',
      ),
  },
  {
    name: 'a split recovery backup’s legacy chats file',
    path: () =>
      under(
        'workspaces',
        'ws-1',
        'split-recovery',
        'transcripts-a1',
        'chats',
        'source.json',
      ),
  },
  {
    name: 'a file in a chats folder linked elsewhere',
    path: () => under('workspaces', 'ws-2', 'chats', 'wt-1.json'),
    resolvedPath: () =>
      join(realpathSync(under('elsewhere', 'chats')), 'wt-1.json'),
  },
  {
    name: 'a workspace’s chats folder itself',
    path: () => under('workspaces', 'ws-1', 'chats'),
  },
  {
    name: 'a linked archived container’s legacy chats file',
    path: () =>
      under('workspaces', 'ws-1', 'archived-containers', 'c2', 'chats.json'),
    resolvedPath: () =>
      join(realpathSync(under('elsewhere', 'c2')), 'chats.json'),
  },
  {
    name: 'a linked chats folder at its target',
    path: () => under('workspaces', 'ws-2', 'chats'),
    resolvedPath: () => realpathSync(under('elsewhere', 'chats')),
  },
  {
    name: 'a linked archived container at its target',
    path: () => under('workspaces', 'ws-1', 'archived-containers', 'c2'),
    resolvedPath: () => realpathSync(under('elsewhere', 'c2')),
  },
  {
    name: 'an archived container’s folder itself',
    path: () => under('workspaces', 'ws-1', 'archived-containers', 'c2'),
  },
  {
    name: 'an app-managed workspace’s archived container chat-storage-v2',
    path: () =>
      under(
        'app-workspaces',
        'app-advisor',
        'archived-containers',
        'c1',
        'chat-storage-v2',
        'c1',
        'live-index.json',
      ),
  },
];

const chatStoreNeighbour: Write = {
  name: 'a worktree attachment beside the chat stores',
  path: () => under('workspaces', 'ws-1', 'attachments', 'wt-1', 'notes.txt'),
};

/** Folders named like a protected subtree, which its '**' entry must not reach. */
const chatStoreSiblings: Write[] = [
  {
    name: 'a sibling folder named like chat-storage-v2',
    path: () =>
      under(
        'workspaces',
        'ws-1',
        'chat-storage-v2-backup',
        'wt-1',
        'live-index.json',
      ),
  },
  {
    name: 'a sibling folder named like chat-approval-records',
    path: () => under('chat-approval-records-archive', 'project', 'wt-1.json'),
  },
];

/** A session grant over the whole data folder, as an agent could hold. */
const dataFolderGrant: ApprovalRule = {
  id: 'allow-data-folder',
  behavior: 'allow',
  target: { kind: 'file-write', path: '**' },
  createdAt: '2026-11-29T00:00:00.000Z',
  origin: 'prompt',
};

function askWithGrant(write: Write): string {
  return evaluateApproval(
    {
      kind: 'file-write',
      path: write.path(),
      resolvedPath: (write.resolvedPath ?? write.path)(),
    },
    {
      mode: 'ask',
      rules: { session: [dataFolderGrant], project: [], global: [] },
      workspaceRoot: root,
      protectedFileWritePaths: protectedPaths,
    },
  ).outcome;
}

describe('agent protected paths cover a chat tab’s saved approval state (CAN-8301)', () => {
  it.each(chatStateWrites)('Auto asks before writing $name', (write) => {
    expect(outcome(write, 'auto')).toBe('prompt');
  });

  it('a session grant over the data folder does not cover a tab’s saved state', () => {
    expect(
      chatStateWrites
        .filter((write) => askWithGrant(write) !== 'prompt')
        .map((write) => write.name),
    ).toEqual([]);
  });

  it('that session grant still covers an unprotected file', () => {
    expect(askWithGrant(plainFile)).toBe('allow');
    expect(askWithGrant(chatStoreNeighbour)).toBe('allow');
  });

  it('Auto still allows a file beside the chat stores and an unprotected file', () => {
    expect(outcome(chatStoreNeighbour, 'auto')).toBe('allow');
    expect(outcome(plainFile, 'auto')).toBe('allow');
  });

  it.each(chatStoreSiblings)('Auto still allows $name', (write) => {
    expect(outcome(write, 'auto')).toBe('allow');
  });

  it('Full Access allows every one of them', () => {
    for (const write of [...chatStateWrites, chatStoreNeighbour]) {
      expect(outcome(write, 'full-access')).toBe('allow');
    }
  });

  it('Auto still allows a write grant for a worktree beside the chat stores', () => {
    expect(grantOutcome(under('workspaces', 'ws-1', 'worktrees', 'wt-1'))).toBe(
      'allow',
    );
    expect(
      grantOutcome(under('workspaces', 'ws-1', 'worktrees', 'wt-1', '**')),
    ).toBe('allow');
  });

  it('Auto asks before a write grant over a whole workspace folder', () => {
    expect(grantOutcome(under('workspaces', 'ws-1'))).toBe('prompt');
  });
});

function grantOutcome(path: string): string {
  return evaluateApproval(
    { kind: 'file-write', path, resolvedPath: path, isGrant: true },
    {
      mode: 'auto',
      rules: { session: [], project: [], global: [] },
      workspaceRoot: root,
      protectedFileWritePaths: protectedPaths,
    },
  ).outcome;
}
