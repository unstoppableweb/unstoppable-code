import {
  mkdir,
  open,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { dirname } from 'node:path';
import { open as openZip, type Entry, type ZipFile } from 'yauzl';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  type AgentAuditEntry,
} from '@canopy/desktop-shared/types';
import { defaultToolCounts } from '@canopy/core-runtime/observability';
import { FeedbackBundleBuilder, MAX_FILE_BYTES } from '../feedback-archive';
import {
  feedbackChatDetailsForTests,
  prepareFeedbackBundle,
  releaseTemporaryFeedbackBundle,
} from '../feedback-bundle';
import type * as DaemonAccess from '../../canopy-runtime/electron-daemon-access';
import type * as DaemonHealth from '../../canopy-runtime/electron-daemon-health';
import {
  appendWorkflowTranscript,
  auditTranscriptPath,
  workflowTranscriptIdentity,
} from '../../observability/workflow-transcripts';
import { setChatScopeSealedStorageForTesting } from '../../lib/chat-scope-file-codec';
import { createWorkflowSealedStorage } from '../../pipeline-editor/workflow-sealed-storage';
import {
  getAgentObservabilityTranscriptFilePath,
  getAgentObservabilityAuditDayFilePath,
  getDataDir,
  getMcpServersIndexFilePath,
} from '../../lib/paths';
// CAN-4171 capture golden: turn, product and org-memory feedback as the
// desktop serves them today, pinned before preparation and delivery move
// behind the core boundary. It drives the real IPC handlers, client, outbox
// file and encrypted account store on the suite's own data roots; only IPC
// registration, the cloud base URL, the work-owner lookup, the replica fences
// and fetch are replaced. Every credential here is a fake. Since B3a the IPC
// handlers are projections over core.feedback.* on a real dispatcher, which
// owns the local-only refusal and the memory access gate for every caller.
import { app, safeStorage } from 'electron';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  createCanopyDispatcher,
} from '@canopy/core-runtime';
import {
  CORE_FEEDBACK_INSTRUCTION_DEFINITIONS,
  CORE_FEEDBACK_QUERY_DEFINITIONS,
  FEEDBACK_GRANTS,
} from '@canopy/protocol/canopy-core/core';
import {
  CORE_CATALOG_MCP_SERVER_SCHEMA_REVISIONS,
  CORE_CATALOG_MCP_SERVER_STORED_VALUES_REVISION,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import type * as FeedbackAdapter from '../../canopy-runtime/core-feedback-adapter';
import type { FeedbackDispatcher } from '../../ipc/turn-feedback';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { BRAND } from '@canopy/brand/current';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { AI_CREDITS_WORK_OWNER_HEADER } from '@canopy/protocol/llm-gateway';
import { MEMORY_SEARCH_CAPABILITY } from '@canopy/protocol/memory';
import {
  cloudAccountCredentialDigest,
  createCloudAccountAuthority,
  createCloudAccountRequestPort,
  readCloudAccountRecord,
  type CloudAccountAuthority,
  type CloudAccountCustody,
  type CloudAccountCustodyDocument,
  type CloudAccountRecord,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  createDaemonFeedbackModule,
  createDaemonTurnFeedbackOutbox,
  type DaemonFeedbackModule,
} from '@canopy/core-runtime/node/feedback';
import {
  DAEMON_FEEDBACK_PLATFORMS,
  type FeedbackDaemonClient,
} from '../../canopy-runtime/daemon-feedback-route';
import type * as CloudConfig from '../../canopy-cloud/config';
import {
  clearCanopyCloudAccount,
  invalidateCanopyCloudAccountCache,
  saveCanopyCloudAccount,
  type CanopyCloudAccountEntry,
} from '../../lib/canopy-cloud-account-store';
import { getTurnFeedbackOutboxFilePath } from '../../lib/paths';
import { resetCanopyCloudSessionCredential } from '../../canopy-cloud/session-status';
import { registerTurnFeedbackHandlers } from '../../ipc/turn-feedback';
import { RENDERER_RELAY_GRANTS } from '../../ipc/canopy-core-relay';
import { RENDERER_RELAY_LIMITS } from '../../canopy-runtime/renderer-relay/relay';
import { registerFeedbackHandlers } from '../../ipc/feedback';
import { registerOrgMemoryHandlers } from '../../ipc/org-memory';
import {
  flushTurnFeedbackOutbox,
  subscribeTurnFeedbackFlush,
} from '../turn-feedback-client';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
jest.mock('../../ipc/register', () => ({
  registerIpcHandler: (channel: string, handler: Handler): void => {
    handlers.set(channel, handler);
  },
}));
const BASE = 'https://cloud.golden.invalid';
jest.mock('../../canopy-cloud/config', () => ({
  ...jest.requireActual<typeof CloudConfig>('../../canopy-cloud/config'),
  getCanopyCloudBaseUrl: (): string => BASE,
}));
const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '77777777-7777-4777-8777-777777777777';
// A test may hold the work-owner lookup open to act while a rating waits on it.
const mockWorkOwnerHold: { value: Promise<void>; reached: boolean } = {
  value: Promise.resolve(),
  reached: false,
};

// The build profile the daemon feedback owner and the cloud chokepoint read.
const mockLocalOnly = { value: false };
jest.mock('../../local-only/profile', () => ({
  ...jest.requireActual<object>('../../local-only/profile'),
  isLocalOnlyBuild: (): boolean => mockLocalOnly.value,
}));

// In-memory daemon Cloud-account custody + request port + feedback module for
// the golden suite, wired behind the production desktop adapter and route.
let daemonCustodyDoc: CloudAccountCustodyDocument | null = null;
let daemonCustodyRevision = 0;
let daemonAuthority: CloudAccountAuthority | null = null;
let daemonFeedback: DaemonFeedbackModule | null = null;
let daemonFlushOnAccountChange = false;
let daemonSessionOverride: (() => Promise<FeedbackDaemonClient>) | null = null;

function buildDaemonFeedbackHarness(): {
  authority: CloudAccountAuthority;
  feedback: DaemonFeedbackModule;
  client: FeedbackDaemonClient;
} {
  let revision = daemonCustodyRevision;
  const currentPin = (): {
    pin: { ref: { vaultId: string; entryId: string }; revision: number };
  } => ({
    pin: { ref: { vaultId: 'golden', entryId: 'cloud-account' }, revision },
  });
  const custody: CloudAccountCustody = {
    read: () => {
      if (daemonCustodyDoc === null) {
        return Promise.resolve({ kind: 'absent' });
      }
      return Promise.resolve({
        kind: 'ok',
        document: daemonCustodyDoc,
        pin: currentPin(),
      });
    },
    commit: (input) => {
      revision += 1;
      daemonCustodyRevision = revision;
      daemonCustodyDoc = {
        version: 1,
        endpointAuthority: null,
        state: input.state,
        credentialGeneration: input.credentialGeneration,
        record: input.record,
        ...(input.provenance ? { provenance: input.provenance } : {}),
        ...(input.connectReceipts
          ? { connectReceipts: input.connectReceipts }
          : {}),
      };
      return Promise.resolve({
        kind: 'committed',
        document: daemonCustodyDoc,
        pin: currentPin(),
      });
    },
    resetUnreadable: (credentialGeneration) => {
      revision += 1;
      daemonCustodyRevision = revision;
      daemonCustodyDoc = {
        version: 1,
        endpointAuthority: null,
        state: 'active',
        credentialGeneration,
        record: null,
      };
      return Promise.resolve({
        kind: 'committed',
        document: daemonCustodyDoc,
        pin: currentPin(),
      });
    },
  };
  const authority = createCloudAccountAuthority({
    custody,
    events: {
      onChange: (record) => {
        if (record !== null && daemonFlushOnAccountChange) {
          daemonFeedback?.triggerFlush();
        }
      },
      onConfirm: () => {
        if (daemonFlushOnAccountChange) {
          daemonFeedback?.triggerFlush();
        }
      },
    },
  });
  const cloud = {
    baseUrl: BASE,
    wellKnownNamespace: BRAND.web.wellKnownNamespace,
    apiNamespace: BRAND.web.apiNamespace,
  };
  const requests = createCloudAccountRequestPort({
    authority,
    baseUrl: BASE,
    fetch: (...args) => globalThis.fetch(...args),
  });
  const feedback = createDaemonFeedbackModule({
    dataRoot: ISOLATED_DIRS.CANOPY_DATA_DIR,
    platform: 'linux',
    buildVersion: app.getVersion(),
    localOnly: () => mockLocalOnly.value,
    cloud,
    cloudAccount: { authority, requests },
    resolveWorkOwner: async () => {
      mockWorkOwnerHold.reached = true;
      await mockWorkOwnerHold.value;
      return `org:${ORG}`;
    },
  });
  const daemonDispatcher = createCanopyDispatcher({
    profile: 'core',
    definitions: {
      queries: CORE_FEEDBACK_QUERY_DEFINITIONS,
      instructions: CORE_FEEDBACK_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: feedback.module.handlers.queries,
      instructions: feedback.module.handlers.instructions,
      streams: {},
    },
  });
  const daemonCaller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:feedback',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [FEEDBACK_GRANTS.read, FEEDBACK_GRANTS.write],
  };
  const servedOps = new Set<string>([
    ...Object.keys(CORE_FEEDBACK_QUERY_DEFINITIONS),
    ...Object.keys(CORE_FEEDBACK_INSTRUCTION_DEFINITIONS),
  ]);
  const client: FeedbackDaemonClient = {
    manifest: {
      has: (kind, name) => kind === 'operations' && servedOps.has(name),
    } as FeedbackDaemonClient['manifest'],
    query: ((name, params, options) =>
      daemonDispatcher.query(
        name as keyof typeof CORE_FEEDBACK_QUERY_DEFINITIONS,
        params as never,
        {
          caller: daemonCaller,
          ...(options?.metadata ? { metadata: options.metadata } : {}),
          ...(options?.signal ? { signal: options.signal } : {}),
        },
      )) as FeedbackDaemonClient['query'],
    instruction: ((name, params, options) =>
      daemonDispatcher.instruction(
        name as keyof typeof CORE_FEEDBACK_INSTRUCTION_DEFINITIONS,
        params as never,
        {
          caller: daemonCaller,
          ...(options?.metadata ? { metadata: options.metadata } : {}),
          ...(options?.signal ? { signal: options.signal } : {}),
        },
      )) as FeedbackDaemonClient['instruction'],
  };
  daemonAuthority = authority;
  daemonFeedback = feedback;
  return { authority, feedback, client };
}

let dispatcher: FeedbackDispatcher | null = null;
/** core.feedback.* on a real desktop dispatcher routed to the daemon module. */
function feedbackDispatcher(): FeedbackDispatcher {
  const harness = buildDaemonFeedbackHarness();
  const { createCoreFeedbackAdapter } = jest.requireActual<
    typeof FeedbackAdapter
  >('../../canopy-runtime/core-feedback-adapter');
  const owner = createCoreFeedbackAdapter({
    platform: 'darwin',
    session: () =>
      daemonSessionOverride
        ? daemonSessionOverride()
        : Promise.resolve(harness.client),
  });
  return createCanopyDispatcher({
    profile: 'core',
    definitions: {
      queries: CORE_FEEDBACK_QUERY_DEFINITIONS,
      instructions: CORE_FEEDBACK_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: owner.queries,
      instructions: owner.instructions,
      streams: {},
    },
  });
}
// The IPC projections get this one dispatcher; it is built on first use.
const projected = {
  query: ((...args: Parameters<FeedbackDispatcher['query']>) =>
    (dispatcher ??= feedbackDispatcher()).query(
      ...args,
    )) as FeedbackDispatcher['query'],
  instruction: ((...args: Parameters<FeedbackDispatcher['instruction']>) =>
    (dispatcher ??= feedbackDispatcher()).instruction(
      ...args,
    )) as FeedbackDispatcher['instruction'],
};

// The IPC window caller's grants (desktop-ipc-caller.ts): no feedback grant.
const WINDOW_GRANTS: CanopyCallerDescriptor['grants'] = [
  'worker.filesystem.read',
  'core.workspace.read',
  'core.chat.read',
  'core.chat.write',
  'core.worktree.read',
];
function relayCaller(
  grants: CanopyCallerDescriptor['grants'],
): CanopyCallerDescriptor {
  return {
    principalId: 'local-desktop-renderer:main',
    clientInstanceId: 'renderer-relay:golden',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants,
  };
}
// The main window's relay caller: unnarrowed, it holds every grant the relay's
// operations require (ipc/canopy-core-relay.ts, renderer-relay/relay.ts).
const FEEDBACK_CALLER = relayCaller([...RENDERER_RELAY_GRANTS]);

async function refusal(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (error) {
    if (error instanceof CanopyOperationError) return error.payload.kind;
    throw error;
  }
  throw new Error('expected a refusal');
}

const suiteRoot = realpathSync(mkdtempSync(join(tmpdir(), 'feedback-golden-')));
const ISOLATED_DIRS = {
  CANOPY_DATA_DIR: join(suiteRoot, 'data'),
  CANOPY_SECURE_DATA_DIR: join(suiteRoot, 'secure'),
};
const inherited = Object.fromEntries(
  Object.keys(ISOLATED_DIRS).map((name) => [name, process.env[name]]),
);

function account(
  id: string,
  extra: Partial<CanopyCloudAccountEntry> = {},
): CanopyCloudAccountEntry {
  return {
    apiKey: `golden-key-${id}`,
    authMode: 'api_key',
    credentialSource: 'manual',
    capabilities: ['account-v1', MEMORY_SEARCH_CAPABILITY],
    memorySearchOrganizationExternalIds: [ORG],
    account: { id, name: id, email: `${id}@example.test`, role: 'DEVELOPER' },
    organizations: [],
    createdAt: '2026-11-20T00:00:00.000Z',
    updatedAt: '2026-11-20T00:00:00.000Z',
    ...extra,
  };
}
const ACCOUNT_A = account('account-a');
const ACCOUNT_B = account('account-b');
const GUEST = account('guest-device', {
  authMode: 'guest',
  credentialSource: 'guest',
});

function seal(value: string): Buffer {
  return Buffer.from(`sealed:${Buffer.from(value).toString('base64')}`);
}
function unseal(value: Buffer): string {
  const sealed = value.toString('utf8');
  if (!sealed.startsWith('sealed:')) throw new Error('Unable to decrypt');
  return Buffer.from(sealed.slice('sealed:'.length), 'base64').toString();
}

interface Sent {
  method: string;
  path: string;
  body: unknown;
  authorization: string | null;
  workOwner: string | null;
}
type Reply = { status: number; json?: unknown } | 'offline';
let sent: Sent[] = [];
// A reply may be held open to run a step while that request is in flight.
let serve: (
  request: Sent,
  signal?: AbortSignal | null,
) => Reply | Promise<Reply> = () => 'offline';

async function provisionDaemonAccount(
  entry: CanopyCloudAccountEntry | null,
): Promise<void> {
  if (!daemonAuthority) {
    dispatcher ??= feedbackDispatcher();
  }
  const authority = daemonAuthority;
  if (!authority) return;
  const current = await authority.read();
  const generation = current.kind === 'ok' ? current.credentialGeneration : 0;
  const expectedDigest =
    current.kind === 'ok' && current.record
      ? cloudAccountCredentialDigest(current.record.apiKey)
      : null;
  const record: CloudAccountRecord | null = entry
    ? readCloudAccountRecord(entry)
    : null;
  const result = await authority.provision(
    record ? record.entry : null,
    expectedDigest,
    undefined,
    generation,
  );
  if (
    result.kind !== 'provisioned' &&
    result.kind !== 'unchanged' &&
    result.kind !== 'cleared'
  ) {
    throw new Error(`Unexpected daemon provision outcome: ${result.kind}`);
  }
}

async function signIn(entry: CanopyCloudAccountEntry | null): Promise<void> {
  await clearCanopyCloudAccount();
  resetCanopyCloudSessionCredential();
  invalidateCanopyCloudAccountCache();
  if (entry) await saveCanopyCloudAccount(entry);
  await provisionDaemonAccount(null);
  if (entry) await provisionDaemonAccount(entry);
}

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`No handler for ${channel}`);
  return (await handler({ sender: { id: 7 } }, ...args)) as T;
}

interface OutboxFile {
  version: number;
  entries: Array<Record<string, unknown>>;
}
function outbox(): OutboxFile | null {
  const file = getTurnFeedbackOutboxFilePath();
  return existsSync(file)
    ? (JSON.parse(readFileSync(file, 'utf8')) as OutboxFile)
    : null;
}
function resetOutbox(): void {
  const file = getTurnFeedbackOutboxFilePath();
  if (relative(suiteRoot, file).startsWith('..'))
    throw new Error(`Refusing to delete ${file} outside the suite root`);
  rmSync(file, { force: true });
}
// Yields to pending I/O until `done` holds, failing after a short deadline.
async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting');
    await new Promise((resolve) => setImmediate(resolve));
  }
}

// Hosted feedback ids are row UUIDs.
const FEEDBACK_ID = '2d0b9e3a-4f5c-4a7b-8c8d-9e0f1a2b3c4d';
const UNBOUND_FEEDBACK_ID = '3e1c0f4b-5a6d-4b8c-9d9e-0f1a2b3c4d5e';
const RATE = {
  clientUserMessageId: 'msg-1-1795150000000',
  clientChatId: 'chat-golden',
  rating: 'down' as const,
  provider: 'claude',
  model: 'claude-golden',
  eventType: 'worktree_chat',
  chatMode: 'canopy',
  projectId: 'project-golden',
  worktreeId: 'worktree-golden',
};
const POSTED_RATING = {
  clientUserMessageId: RATE.clientUserMessageId,
  clientChatId: RATE.clientChatId,
  rating: 'down',
  provider: 'claude',
  model: 'claude-golden',
  eventType: 'worktree_chat',
  chatMode: 'canopy',
  appVersion: app.getVersion(),
};

beforeAll(() => {
  for (const [name, dir] of Object.entries(ISOLATED_DIRS)) {
    mkdirSync(dir, { recursive: true });
    process.env[name] = dir;
  }
  jest.spyOn(safeStorage, 'encryptString').mockImplementation(seal);
  jest.spyOn(safeStorage, 'decryptString').mockImplementation(unseal);
  jest.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    const headers = new Headers(init?.headers);
    const request: Sent = {
      method: init?.method ?? 'GET',
      path: url.origin === BASE ? `${url.pathname}${url.search}` : url.href,
      body:
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as unknown)
          : null,
      authorization: headers.get('authorization'),
      workOwner: headers.get(AI_CREDITS_WORK_OWNER_HEADER),
    };
    sent.push(request);
    return Promise.resolve(serve(request, init?.signal)).then((reply) => {
      if (reply === 'offline') throw new TypeError('fetch failed');
      return new Response(JSON.stringify(reply.json ?? {}), {
        status: reply.status,
        headers: { 'content-type': 'application/json' },
      });
    });
  });
  registerTurnFeedbackHandlers(projected);
  registerFeedbackHandlers();
  registerOrgMemoryHandlers(projected);
});

beforeEach(async () => {
  mockLocalOnly.value = false;
  daemonSessionOverride = null;
  daemonFlushOnAccountChange = false;
  sent = [];
  serve = (): Reply => 'offline';
  resetOutbox();
  await signIn(ACCOUNT_A);
});

afterAll(() => {
  jest.restoreAllMocks();
  for (const [name, value] of Object.entries(inherited)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(suiteRoot, { recursive: true, force: true });
});

describe('turn feedback as the desktop serves it (CAN-4171)', () => {
  it('records a rating with its work owner, and amends and retracts it on the server', async () => {
    serve = ({ method }): Reply => ({
      status: 200,
      json:
        method === 'DELETE'
          ? { deleted: true }
          : {
              feedbackId: FEEDBACK_ID,
              clientUserMessageId: RATE.clientUserMessageId,
              rating: 'down',
              hasComment: true,
              createdAt: '2026-11-20T00:00:00.000Z',
              updatedAt: '2026-11-20T00:00:00.000Z',
            },
    });
    expect(await invoke(IPC_CHANNELS.turnFeedbackRate, RATE)).toEqual({
      recorded: true,
      queued: false,
      feedbackId: FEEDBACK_ID,
    });
    expect(
      await invoke(IPC_CHANNELS.turnFeedbackDetail, {
        clientUserMessageId: RATE.clientUserMessageId,
        feedbackId: FEEDBACK_ID,
        reason: 'got-stuck',
        comment: 'wrong file',
      }),
    ).toEqual({ recorded: true, queued: false });
    expect(
      await invoke(IPC_CHANNELS.turnFeedbackClear, {
        clientUserMessageId: RATE.clientUserMessageId,
        feedbackId: FEEDBACK_ID,
      }),
    ).toEqual({ cleared: true });

    expect(sent).toEqual([
      {
        method: 'POST',
        path: '/api/v1/feedback/turns',
        body: POSTED_RATING,
        authorization: `Bearer ${ACCOUNT_A.apiKey}`,
        workOwner: `org:${ORG}`,
      },
      {
        method: 'PATCH',
        path: `/api/v1/feedback/turns/${FEEDBACK_ID}`,
        body: { reason: 'got-stuck', comment: 'wrong file' },
        authorization: `Bearer ${ACCOUNT_A.apiKey}`,
        workOwner: null,
      },
      {
        method: 'DELETE',
        path: `/api/v1/feedback/turns/${FEEDBACK_ID}`,
        body: null,
        authorization: `Bearer ${ACCOUNT_A.apiKey}`,
        workOwner: null,
      },
    ]);
    expect(outbox()?.entries).toEqual([]);
  });

  it('queues a rating the server cannot take now, bound to the signed-in account, and drops a rejected one', async () => {
    for (const reply of [
      'offline',
      { status: 401 },
      { status: 429 },
      { status: 503 },
    ] as const) {
      resetOutbox();
      serve = (): Reply => reply;
      expect(await invoke(IPC_CHANNELS.turnFeedbackRate, RATE)).toEqual({
        recorded: false,
        queued: true,
      });
      const [queued] = outbox()?.entries ?? [];
      expect(typeof queued?.queuedAt).toBe('number');
      expect({ ...queued, queuedAt: 'set' }).toEqual({
        ...POSTED_RATING,
        accountId: ACCOUNT_A.account?.id,
        workOwner: `org:${ORG}`,
        queuedAt: 'set',
      });
    }
    // The 401 above evicted the daemon's Cloud session; re-authenticate before
    // testing that a live session drops a permanent 400 instead of queueing it.
    await signIn(ACCOUNT_A);
    resetOutbox();
    serve = (): Reply => ({ status: 400 });
    expect(await invoke(IPC_CHANNELS.turnFeedbackRate, RATE)).toEqual({
      recorded: false,
      queued: false,
    });
    expect(outbox()).toBeNull();
  });

  it('queues unbound while signed out or as a guest, and refuses malformed requests without a call', async () => {
    for (const entry of [null, GUEST]) {
      resetOutbox();
      await signIn(entry);
      serve = (): Reply => 'offline';
      expect(await invoke(IPC_CHANNELS.turnFeedbackRate, RATE)).toEqual({
        recorded: false,
        queued: true,
      });
      expect(outbox()?.entries.map((queued) => queued.accountId)).toEqual([
        undefined,
      ]);
    }
    sent = [];
    expect(
      await invoke(IPC_CHANNELS.turnFeedbackRate, {
        ...RATE,
        rating: 'sideways',
      }),
    ).toEqual({ recorded: false, queued: false });
    expect(
      await invoke(IPC_CHANNELS.turnFeedbackDetail, {
        clientUserMessageId: RATE.clientUserMessageId,
      }),
    ).toEqual({ recorded: false, queued: false });
    expect(await invoke(IPC_CHANNELS.turnFeedbackClear, {})).toEqual({
      cleared: false,
    });
    expect(await invoke(IPC_CHANNELS.turnFeedbackList, {})).toEqual({
      feedback: [],
    });
    expect(sent).toEqual([]);
  });

  it('keeps detail with the queued rating, lists it over the server rows, and clears it locally', async () => {
    serve = (): Reply => 'offline';
    await invoke(IPC_CHANNELS.turnFeedbackRate, RATE);
    sent = [];
    expect(
      await invoke(IPC_CHANNELS.turnFeedbackDetail, {
        clientUserMessageId: RATE.clientUserMessageId,
        reason: 'got-stuck',
        comment: 'queued note',
      }),
    ).toEqual({ recorded: false, queued: true });
    expect(sent).toEqual([]);

    const queuedAt = outbox()?.entries[0]?.queuedAt;
    serve = ({ method }): Reply =>
      method === 'GET'
        ? {
            status: 200,
            json: {
              feedback: [
                {
                  feedbackId: '0b8f7c1e-2d3a-4e5f-8a6b-7c8d9e0f1a2b',
                  clientUserMessageId: RATE.clientUserMessageId,
                  rating: 'up',
                  hasComment: false,
                  createdAt: '2026-11-19T00:00:00.000Z',
                  updatedAt: '2026-11-19T00:00:00.000Z',
                },
                {
                  feedbackId: '1c9a8d2f-3e4b-4f6a-9b7c-8d9e0f1a2b3c',
                  clientUserMessageId: 'msg-2',
                  rating: 'up',
                  hasComment: false,
                  createdAt: '2026-11-19T00:00:00.000Z',
                  updatedAt: '2026-11-19T00:00:00.000Z',
                },
              ],
            },
          }
        : 'offline';
    const at = new Date(Number(queuedAt)).toISOString();
    expect(
      await invoke(IPC_CHANNELS.turnFeedbackList, {
        clientChatId: RATE.clientChatId,
      }),
    ).toEqual({
      feedback: [
        {
          feedbackId: '',
          clientUserMessageId: RATE.clientUserMessageId,
          rating: 'down',
          reason: 'got-stuck',
          hasComment: true,
          createdAt: at,
          updatedAt: at,
        },
        {
          feedbackId: '1c9a8d2f-3e4b-4f6a-9b7c-8d9e0f1a2b3c',
          clientUserMessageId: 'msg-2',
          rating: 'up',
          hasComment: false,
          createdAt: '2026-11-19T00:00:00.000Z',
          updatedAt: '2026-11-19T00:00:00.000Z',
        },
      ],
    });
    expect(sent.map(({ method, path }) => `${method} ${path}`)).toEqual([
      `GET /api/v1/feedback/turns?clientChatId=${RATE.clientChatId}`,
    ]);

    // Another account on this machine neither sees, amends nor clears it.
    await signIn(ACCOUNT_B);
    serve = (): Reply => ({ status: 200, json: { feedback: [] } });
    expect(
      await invoke(IPC_CHANNELS.turnFeedbackList, {
        clientChatId: RATE.clientChatId,
      }),
    ).toEqual({ feedback: [] });
    const queuedEntry = outbox()?.entries;
    expect(
      await invoke(IPC_CHANNELS.turnFeedbackDetail, {
        clientUserMessageId: RATE.clientUserMessageId,
        comment: 'not mine',
      }),
    ).toEqual({ recorded: false, queued: false });
    expect(
      await invoke(IPC_CHANNELS.turnFeedbackClear, {
        clientUserMessageId: RATE.clientUserMessageId,
      }),
    ).toEqual({ cleared: true });
    expect(outbox()?.entries).toEqual(queuedEntry);
    await signIn(ACCOUNT_A);
    expect(
      await invoke(IPC_CHANNELS.turnFeedbackClear, {
        clientUserMessageId: RATE.clientUserMessageId,
      }),
    ).toEqual({ cleared: true });
    expect(outbox()?.entries).toEqual([]);
  });

  it('flushes on sign-in in order, keeps other accounts and failures for later, and survives a restart', async () => {
    serve = (): Reply => 'offline';
    await signIn(null);
    await invoke(IPC_CHANNELS.turnFeedbackRate, {
      ...RATE,
      clientUserMessageId: 'msg-unbound',
    });
    await invoke(IPC_CHANNELS.turnFeedbackDetail, {
      clientUserMessageId: 'msg-unbound',
      comment: 'from offline',
    });
    await signIn(ACCOUNT_B);
    await invoke(IPC_CHANNELS.turnFeedbackRate, {
      ...RATE,
      clientUserMessageId: 'msg-b',
    });
    await signIn(ACCOUNT_A);
    await invoke(IPC_CHANNELS.turnFeedbackRate, {
      ...RATE,
      clientUserMessageId: 'msg-a1',
    });
    await invoke(IPC_CHANNELS.turnFeedbackRate, {
      ...RATE,
      clientUserMessageId: 'msg-a2',
    });
    await invoke(IPC_CHANNELS.turnFeedbackRate, {
      ...RATE,
      clientUserMessageId: 'msg-a3',
    });

    // A restart reads the same file: the queue lives on disk, not in memory.
    const freshOutbox = createDaemonTurnFeedbackOutbox({
      dataRoot: ISOLATED_DIRS.CANOPY_DATA_DIR,
      platform: 'linux',
    });
    const onDisk = (await freshOutbox.read()).map(
      (entry) => entry.clientUserMessageId,
    );
    expect(onDisk).toEqual([
      'msg-unbound',
      'msg-b',
      'msg-a1',
      'msg-a2',
      'msg-a3',
    ]);

    // Signing in flushes via the daemon's Cloud-account change hook:
    // a 400 drops that entry, a 503 stops the run there.
    sent = [];
    let posts = 0;
    serve = ({ method, body }): Reply => {
      if (method === 'PATCH') return { status: 200, json: {} };
      posts += 1;
      const id = (body as { clientUserMessageId: string }).clientUserMessageId;
      if (id === 'msg-a1') return { status: 400 };
      if (id === 'msg-a2') return { status: 503 };
      return { status: 200, json: { feedbackId: UNBOUND_FEEDBACK_ID } };
    };
    await signIn(null);
    daemonFlushOnAccountChange = true;
    const unsubscribe = subscribeTurnFeedbackFlush();
    try {
      await signIn(ACCOUNT_A);
      // Only the account listener starts this flush; it settles the outbox in
      // one write, so three entries left means the run has ended.
      await until(() => {
        try {
          return posts === 3 && outbox()?.entries.length === 3;
        } catch {
          return false;
        }
      });
    } finally {
      daemonFlushOnAccountChange = false;
      unsubscribe();
    }
    expect(
      sent.map(({ method, path, body, workOwner }) => [
        method,
        path,
        (body as { clientUserMessageId?: string; comment?: string })
          .clientUserMessageId ?? (body as { comment?: string }).comment,
        workOwner,
      ]),
    ).toEqual([
      ['POST', '/api/v1/feedback/turns', 'msg-unbound', `org:${ORG}`],
      [
        'PATCH',
        `/api/v1/feedback/turns/${UNBOUND_FEEDBACK_ID}`,
        'from offline',
        null,
      ],
      ['POST', '/api/v1/feedback/turns', 'msg-a1', `org:${ORG}`],
      ['POST', '/api/v1/feedback/turns', 'msg-a2', `org:${ORG}`],
    ]);
    expect(
      outbox()?.entries.map((entry) => [
        entry.clientUserMessageId,
        entry.accountId,
      ]),
    ).toEqual([
      ['msg-b', ACCOUNT_B.account?.id],
      ['msg-a2', ACCOUNT_A.account?.id],
      ['msg-a3', ACCOUNT_A.account?.id],
    ]);
  });

  it('stops a flush when the account changes mid-run, so no later entry uploads under the new account', async () => {
    serve = (): Reply => 'offline';
    await signIn(null);
    for (const id of ['msg-s1', 'msg-s2'])
      await invoke(IPC_CHANNELS.turnFeedbackRate, {
        ...RATE,
        clientUserMessageId: id,
      });
    await signIn(ACCOUNT_A);

    // The first upload is held open while another account signs in.
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    sent = [];
    serve = async (): Promise<Reply> => {
      await held;
      return { status: 200, json: { feedbackId: UNBOUND_FEEDBACK_ID } };
    };
    // Electron main's legacy flush helper is a no-op; core-daemon owns flushes.
    await expect(flushTurnFeedbackOutbox()).resolves.toBeUndefined();
    if (!daemonFeedback) {
      throw new Error('Expected daemonFeedback harness to be initialized.');
    }
    const flush = daemonFeedback.flush();
    await until(() => sent.length === 1);
    await signIn(ACCOUNT_B);
    release();
    await flush;

    expect(
      sent.map(({ method, body }) => [
        method,
        (body as { clientUserMessageId: string }).clientUserMessageId,
      ]),
    ).toEqual([['POST', 'msg-s1']]);
    expect(outbox()?.entries.map((entry) => entry.clientUserMessageId)).toEqual(
      ['msg-s2'],
    );
  });
});

describe('product and org-memory feedback as the desktop serves them (CAN-4171)', () => {
  const REPORT = {
    type: 'bug',
    description: '  The diff panel stays empty.  ',
    title: 'Empty diff',
    context: { activePage: 'chat', appVersion: '0.0.0-test' },
    includeDiagnostics: false,
    submissionId: '22222222-2222-4222-8222-222222222222',
  };

  it('files a report once per submission, without diagnostics, and names a conflict', async () => {
    serve = (): Reply => ({
      status: 201,
      json: { reportId: 'internal-issue', referenceId: 'REP-0123ABCD' },
    });
    const first = invoke(IPC_CHANNELS.feedbackReportSubmit, REPORT);
    const again = invoke(IPC_CHANNELS.feedbackReportSubmit, REPORT);
    expect(await first).toEqual({
      submitted: true,
      diagnosticsStatus: 'not-requested',
      referenceId: 'REP-0123ABCD',
    });
    expect(await again).toEqual(await first);
    expect(sent).toEqual([
      {
        method: 'POST',
        path: '/api/v1/feedback/reports',
        body: {
          type: 'bug',
          submissionId: REPORT.submissionId,
          description: 'The diff panel stays empty.',
          context: REPORT.context,
          attachDiagnostics: false,
          title: 'Empty diff',
        },
        authorization: `Bearer ${ACCOUNT_A.apiKey}`,
        workOwner: null,
      },
    ]);
    const conflict = { name: 'FeedbackSubmissionConflictError' };
    await expect(
      invoke(IPC_CHANNELS.feedbackReportSubmit, {
        ...REPORT,
        description: 'Changed',
      }),
    ).rejects.toMatchObject(conflict);
    await expect(
      invoke(IPC_CHANNELS.feedbackReportSubmit, {
        ...REPORT,
        submissionId: undefined,
      }),
    ).rejects.toThrow('A submission ID is required.');

    serve = (): Reply => ({ status: 409, json: {} });
    await expect(
      invoke(IPC_CHANNELS.feedbackSubmit, {
        ...REPORT,
        submissionId: undefined,
      }),
    ).rejects.toMatchObject(conflict);
  });

  it('files an error report only for a signed-in account', async () => {
    await signIn(null);
    const signedOutAt = Date.now();
    // The account fence gives an error in the same millisecond to the earlier account.
    await until(() => Date.now() > signedOutAt);
    const errorReport = {
      ...REPORT,
      submissionId: '44444444-4444-4444-8444-444444444444',
      error: {
        referenceId: 'ERR-0123ABCD',
        code: 'renderer.crash',
        kind: 'defect',
        occurredAt: Date.now(),
        copy: { title: 'Something went wrong' },
        detail: { message: 'Boom' },
      },
    };
    for (const entry of [null, GUEST]) {
      await signIn(entry);
      sent = [];
      await expect(
        invoke(IPC_CHANNELS.feedbackReportSubmit, errorReport),
      ).rejects.toThrow('Sign in to report this error.');
      expect(sent).toEqual([]);
    }

    await signIn(ACCOUNT_A);
    sent = [];
    // The hosted service files an error report under its ERR- reference.
    serve = (): Reply => ({
      status: 201,
      json: {
        reportId: 'internal-issue',
        referenceId: errorReport.error.referenceId,
      },
    });
    expect(
      await invoke(IPC_CHANNELS.feedbackReportSubmit, errorReport),
    ).toEqual({
      submitted: true,
      diagnosticsStatus: 'not-requested',
      referenceId: 'ERR-0123ABCD',
    });
    expect(
      sent.map(({ method, path, body, authorization }) => [
        method,
        path,
        (body as { error?: { referenceId?: string } }).error?.referenceId,
        authorization,
      ]),
    ).toEqual([
      [
        'POST',
        '/api/v1/feedback/reports',
        'ERR-0123ABCD',
        `Bearer ${ACCOUNT_A.apiKey}`,
      ],
    ]);
  });

  it('records memory feedback only for an organization the account can search', async () => {
    const request = {
      organizationExternalId: ORG,
      searchId: '55555555-5555-4555-8555-555555555555',
      factId: '66666666-6666-4666-8666-666666666666',
      rating: 'dislike',
      comment: '  stale  ',
    };
    serve = (): Reply => ({ status: 200, json: { recorded: true } });
    expect(await invoke(IPC_CHANNELS.orgMemoryFeedbackSubmit, request)).toEqual(
      { recorded: true },
    );
    expect(sent).toEqual([
      {
        method: 'POST',
        path: `/api/v1/${BRAND.web.apiNamespace}/memory/feedback`,
        body: {
          organizationExternalId: ORG,
          searchId: request.searchId,
          factId: request.factId,
          rating: 'dislike',
          comment: 'stale',
        },
        authorization: `Bearer ${ACCOUNT_A.apiKey}`,
        workOwner: null,
      },
    ]);

    sent = [];
    await signIn(
      account('account-c', {
        memorySearchOrganizationExternalIds: [OTHER_ORG],
      }),
    );
    expect(await invoke(IPC_CHANNELS.orgMemoryFeedbackSubmit, request)).toEqual(
      { recorded: false },
    );
    expect(
      await invoke(IPC_CHANNELS.orgMemoryFeedbackSubmit, {
        ...request,
        organizationExternalId: undefined,
      }),
    ).toEqual({ recorded: false });
    expect(sent).toEqual([]);
  });
});

describe('core.feedback.* on the desktop dispatcher (CAN-4171 B3a)', () => {
  const MEMORY = {
    kind: 'memory_fact',
    organizationExternalId: ORG,
    searchId: '55555555-5555-4555-8555-555555555555',
    factId: '66666666-6666-4666-8666-666666666666',
    rating: 'like',
  } as const;
  const owner = (): FeedbackDispatcher => (dispatcher ??= feedbackDispatcher());

  it('serves every operation with the IPC results, and lists only the contract fields', async () => {
    serve = ({ method }): Reply => {
      if (method === 'DELETE') return { status: 200, json: { deleted: true } };
      if (method === 'GET')
        return {
          status: 200,
          json: {
            feedback: [
              {
                feedbackId: FEEDBACK_ID,
                clientUserMessageId: RATE.clientUserMessageId,
                rating: 'down',
                hasComment: true,
                comment: 'server-only text',
                accountId: 'server-only id',
                createdAt: '2026-11-20T00:00:00.000Z',
                updatedAt: '2026-11-20T00:00:00.000Z',
              },
            ],
          },
        };
      return { status: 200, json: { feedbackId: FEEDBACK_ID, recorded: true } };
    };
    const caller = { caller: FEEDBACK_CALLER };
    expect(
      await owner().instruction('core.feedback.turn.rate', RATE, caller),
    ).toEqual({ recorded: true, queued: false, feedbackId: FEEDBACK_ID });
    expect(
      await owner().instruction(
        'core.feedback.turn.update',
        {
          clientUserMessageId: RATE.clientUserMessageId,
          feedbackId: FEEDBACK_ID,
          reason: 'got-stuck',
        },
        caller,
      ),
    ).toEqual({ recorded: true, queued: false });
    expect(
      await owner().query(
        'core.feedback.turn.list',
        { clientChatId: RATE.clientChatId },
        caller,
      ),
    ).toEqual({
      feedback: [
        {
          feedbackId: FEEDBACK_ID,
          clientUserMessageId: RATE.clientUserMessageId,
          rating: 'down',
          hasComment: true,
          createdAt: '2026-11-20T00:00:00.000Z',
          updatedAt: '2026-11-20T00:00:00.000Z',
        },
      ],
    });
    expect(
      await owner().instruction(
        'core.feedback.turn.delete',
        {
          clientUserMessageId: RATE.clientUserMessageId,
          feedbackId: FEEDBACK_ID,
        },
        caller,
      ),
    ).toEqual({ cleared: true });
    expect(
      await owner().instruction('core.feedback.submit', MEMORY, {
        ...caller,
        metadata: { idempotencyKey: '88888888-8888-4888-8888-888888888888' },
      }),
    ).toEqual({ recorded: true });
    expect(sent.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'POST /api/v1/feedback/turns',
      `PATCH /api/v1/feedback/turns/${FEEDBACK_ID}`,
      `GET /api/v1/feedback/turns?clientChatId=${RATE.clientChatId}`,
      `DELETE /api/v1/feedback/turns/${FEEDBACK_ID}`,
      `POST /api/v1/${BRAND.web.apiNamespace}/memory/feedback`,
    ]);
  });

  it('keeps a long list within the row cap and the relay reply limit, dropping the first server rows before a queued rating', async () => {
    await invoke(IPC_CHANNELS.turnFeedbackRate, RATE);
    const list = async (
      rows: number,
      id: (n: number) => string,
    ): Promise<{ clientUserMessageId: string }[]> => {
      serve = (): Reply => ({
        status: 200,
        json: {
          feedback: Array.from({ length: rows }, (_, n) => ({
            feedbackId: id(n),
            clientUserMessageId: id(n),
            rating: 'up',
            hasComment: false,
            createdAt: '2026-11-20T00:00:00.000Z',
            updatedAt: '2026-11-20T00:00:00.000Z',
          })),
        },
      });
      const { feedback } = await owner().query(
        'core.feedback.turn.list',
        { clientChatId: RATE.clientChatId },
        { caller: FEEDBACK_CALLER },
      );
      expect(feedback.at(-1)?.clientUserMessageId).toBe(
        RATE.clientUserMessageId,
      );
      expect(
        Buffer.byteLength(JSON.stringify({ feedback })),
      ).toBeLessThanOrEqual(RENDERER_RELAY_LIMITS.maxReplyBytes);
      return feedback;
    };
    // Short rows: the row cap binds.
    const short = await list(6_000, (n) => `msg-server-${n}`);
    expect(short).toHaveLength(5_000);
    expect(short[0]?.clientUserMessageId).toBe('msg-server-1001');
    // Longest ids: the relay's reply limit binds first.
    const long = await list(5_000, (n) => `${n}-`.padEnd(128, 'x'));
    expect(long.length).toBeLessThan(5_000);
  });

  it('settles a rating for the account it was sent as, when another account signs in mid-request', async () => {
    await invoke(IPC_CHANNELS.turnFeedbackRate, RATE);
    expect(outbox()?.entries).toHaveLength(1);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    sent = [];
    serve = async (): Promise<Reply> => {
      await held;
      return { status: 200, json: { feedbackId: FEEDBACK_ID } };
    };
    const rated = invoke(IPC_CHANNELS.turnFeedbackRate, RATE);
    await until(() => sent.length === 1);
    await signIn(ACCOUNT_B);
    release();
    expect(await rated).toEqual({
      recorded: true,
      queued: false,
      feedbackId: FEEDBACK_ID,
    });
    expect(outbox()?.entries).toEqual([]);
  });

  it('neither sends nor queues a rating whose call was cancelled', async () => {
    let release = (): void => undefined;
    mockWorkOwnerHold.reached = false;
    mockWorkOwnerHold.value = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cancel = new AbortController();
    const rated = owner().instruction('core.feedback.turn.rate', RATE, {
      caller: FEEDBACK_CALLER,
      signal: cancel.signal,
    });
    await until(() => mockWorkOwnerHold.reached);
    cancel.abort();
    expect(await refusal(rated)).toBe('cancelled');
    release();
    mockWorkOwnerHold.value = Promise.resolve();
    // The handler runs on after the refusal; wait out an offline send and
    // queue in full, so nothing it does lands in a later test.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(sent).toEqual([]);
    expect(outbox()).toBeNull();
  });

  it('gives the main relay caller both feedback grants, and refuses a caller without them', async () => {
    expect(RENDERER_RELAY_GRANTS).toEqual(
      expect.arrayContaining([FEEDBACK_GRANTS.read, FEEDBACK_GRANTS.write]),
    );
    const window = { caller: relayCaller(WINDOW_GRANTS) };
    const read = { caller: relayCaller([FEEDBACK_GRANTS.read]) };
    for (const call of [
      owner().instruction('core.feedback.turn.rate', RATE, window),
      owner().instruction('core.feedback.turn.rate', RATE, read),
      owner().instruction(
        'core.feedback.turn.delete',
        { clientUserMessageId: RATE.clientUserMessageId },
        window,
      ),
      owner().query(
        'core.feedback.turn.list',
        { clientChatId: RATE.clientChatId },
        window,
      ),
      owner().instruction('core.feedback.submit', MEMORY, {
        ...window,
        metadata: { idempotencyKey: '99999999-9999-4999-8999-999999999999' },
      }),
    ])
      expect(await refusal(call)).toBe('permission_denied');
    expect(sent).toEqual([]);
    expect(outbox()).toBeNull();
  });

  it('refuses turn feedback in a local-only build at the owner, for IPC and the relay alike', async () => {
    mockLocalOnly.value = true;
    serve = (): Reply => ({ status: 200, json: { feedbackId: FEEDBACK_ID } });
    expect(await invoke(IPC_CHANNELS.turnFeedbackRate, RATE)).toEqual({
      recorded: false,
      queued: false,
    });
    expect(
      await refusal(
        owner().instruction('core.feedback.turn.rate', RATE, {
          caller: FEEDBACK_CALLER,
        }),
      ),
    ).toBe('failed_precondition');
    expect(sent).toEqual([]);
    expect(outbox()).toBeNull();
  });

  it('ends the hosted list request of a cancelled list call (CAN-9910)', async () => {
    let request: AbortSignal | undefined;
    jest.mocked(globalThis.fetch).mockImplementationOnce(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          request = init?.signal ?? undefined;
          request?.addEventListener(
            'abort',
            () => {
              reject(new DOMException('aborted', 'AbortError'));
            },
            { once: true },
          );
        }),
    );
    const cancel = new AbortController();
    const listed = owner().query(
      'core.feedback.turn.list',
      { clientChatId: RATE.clientChatId },
      { caller: FEEDBACK_CALLER, signal: cancel.signal },
    );
    await until(() => request !== undefined);
    cancel.abort();
    expect(await refusal(listed)).toBe('cancelled');
    // Not left running until the client's own 10 s request timeout.
    expect(request?.aborted).toBe(true);
  });

  it('neither amends nor queues a detail update whose call was cancelled mid-request', async () => {
    await invoke(IPC_CHANNELS.turnFeedbackRate, RATE);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    sent = [];
    serve = async (): Promise<Reply> => {
      await held;
      return { status: 503 };
    };
    const cancel = new AbortController();
    const updated = owner().instruction(
      'core.feedback.turn.update',
      {
        clientUserMessageId: RATE.clientUserMessageId,
        feedbackId: FEEDBACK_ID,
        comment: 'late note',
      },
      { caller: FEEDBACK_CALLER, signal: cancel.signal },
    );
    await until(() => sent.length === 1);
    cancel.abort();
    expect(await refusal(updated)).toBe('cancelled');
    release();
    // Wait out the 503 and its fallback in full, so nothing lands in a later test.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(outbox()?.entries[0]?.comment).toBeUndefined();
  });

  it('neither clears a queued rating nor deletes the hosted one for a cancelled delete', async () => {
    serve = (): Reply => 'offline';
    await invoke(IPC_CHANNELS.turnFeedbackRate, RATE);
    expect(outbox()?.entries).toHaveLength(1);
    sent = [];
    const cancel = new AbortController();
    const cleared = owner().instruction(
      'core.feedback.turn.delete',
      {
        clientUserMessageId: RATE.clientUserMessageId,
        feedbackId: FEEDBACK_ID,
      },
      { caller: FEEDBACK_CALLER, signal: cancel.signal },
    );
    cancel.abort();
    expect(await refusal(cleared)).toBe('cancelled');
    // The handler runs on after the refusal; wait it out in full.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(sent).toEqual([]);
    expect(outbox()?.entries).toHaveLength(1);
  });

  it('answers cleared for a delete retried after the rating is gone, and not for another failure', async () => {
    let deletes = 0;
    serve = ({ method }): Reply =>
      method !== 'DELETE'
        ? 'offline'
        : deletes++ === 0
          ? { status: 200, json: { deleted: true } }
          : { status: 404, json: { error: 'Not found' } };
    const clear = (): Promise<unknown> =>
      owner().instruction(
        'core.feedback.turn.delete',
        {
          clientUserMessageId: RATE.clientUserMessageId,
          feedbackId: FEEDBACK_ID,
        },
        { caller: FEEDBACK_CALLER },
      );
    expect(await clear()).toEqual({ cleared: true });
    expect(await clear()).toEqual({ cleared: true });
    serve = (): Reply => ({ status: 403, json: {} });
    expect(await clear()).toEqual({ cleared: false });
  });

  it('checks organization access again on a same-key submit retry', async () => {
    serve = (): Reply => ({ status: 200, json: { recorded: true } });
    const retry = {
      caller: FEEDBACK_CALLER,
      metadata: { idempotencyKey: '13131313-1313-4131-8131-131313131313' },
    };
    expect(
      await owner().instruction('core.feedback.submit', MEMORY, retry),
    ).toEqual({ recorded: true });
    // The same account loses memory search in the organization.
    await signIn(
      account('account-a', {
        memorySearchOrganizationExternalIds: [OTHER_ORG],
      }),
    );
    sent = [];
    expect(
      await owner().instruction('core.feedback.submit', MEMORY, retry),
    ).toEqual({ recorded: false });
    expect(sent).toEqual([]);
  });

  it('refuses memory feedback for an organization the account cannot search, at the owner', async () => {
    await signIn(
      account('account-c', {
        memorySearchOrganizationExternalIds: [OTHER_ORG],
      }),
    );
    serve = (): Reply => ({ status: 200, json: { recorded: true } });
    expect(
      await owner().instruction('core.feedback.submit', MEMORY, {
        caller: FEEDBACK_CALLER,
        metadata: { idempotencyKey: '12121212-1212-4121-8121-121212121212' },
      }),
    ).toEqual({ recorded: false });
    expect(sent).toEqual([]);
  });

  it('routes core.feedback.* on darwin, linux and win32 and fails closed without a local fallback when the daemon is unavailable (CAN-9905)', async () => {
    expect(DAEMON_FEEDBACK_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    serve = (): Reply => ({ status: 200, json: { feedbackId: FEEDBACK_ID } });
    daemonSessionOverride = (): Promise<FeedbackDaemonClient> =>
      Promise.reject(new Error('daemon down'));
    expect(
      await refusal(
        owner().instruction('core.feedback.turn.rate', RATE, {
          caller: FEEDBACK_CALLER,
        }),
      ),
    ).toBe('unavailable');
    expect(await invoke(IPC_CHANNELS.turnFeedbackRate, RATE)).toEqual({
      recorded: false,
      queued: false,
    });
    expect(
      await invoke(IPC_CHANNELS.turnFeedbackList, {
        clientChatId: RATE.clientChatId,
      }),
    ).toEqual({ feedback: [] });
    expect(
      await invoke(IPC_CHANNELS.turnFeedbackClear, {
        clientUserMessageId: RATE.clientUserMessageId,
      }),
    ).toEqual({ cleared: false });
    expect(
      await invoke(IPC_CHANNELS.orgMemoryFeedbackSubmit, {
        organizationExternalId: ORG,
        searchId: MEMORY.searchId,
        factId: MEMORY.factId,
        rating: 'like',
      }),
    ).toEqual({ recorded: false });
    expect(sent).toEqual([]);
    expect(outbox()).toBeNull();
  });

  it('refuses memory feedback when the organization teams billing is lapsed (CAN-9905)', async () => {
    await signIn(
      account('account-lapsed', {
        orgBillingStates: [
          {
            organizationId: ORG,
            organizationName: 'Golden Org',
            teamsEntitled: false,
          },
        ],
      }),
    );
    serve = (): Reply => ({ status: 200, json: { recorded: true } });
    expect(
      await owner().instruction('core.feedback.submit', MEMORY, {
        caller: FEEDBACK_CALLER,
        metadata: { idempotencyKey: '14141414-1414-4141-8141-141414141414' },
      }),
    ).toEqual({ recorded: false });
    expect(sent).toEqual([]);
  });

  it('preserves CanopyClientError safety refusals across the daemon route (CAN-9905)', async () => {
    const clientRefusal = (
      kind: 'failed_precondition' | 'permission_denied',
      message: string,
    ): FeedbackDaemonClient => ({
      manifest: {
        has: (): boolean => true,
        operations: new Set<string>(),
        events: new Set<string>(),
        streams: new Set<string>(),
      },
      query: (): never => {
        throw new CanopyClientError({
          kind,
          message,
          retry: { kind: 'never' },
        });
      },
      instruction: (): never => {
        throw new CanopyClientError({
          kind,
          message,
          retry: { kind: 'never' },
        });
      },
    });
    daemonSessionOverride = (): Promise<FeedbackDaemonClient> =>
      Promise.resolve(
        clientRefusal(
          'failed_precondition',
          'Turn feedback is off in a local-only build.',
        ),
      );
    expect(
      await refusal(
        owner().instruction('core.feedback.turn.rate', RATE, {
          caller: FEEDBACK_CALLER,
        }),
      ),
    ).toBe('failed_precondition');
    expect(
      await refusal(
        owner().query(
          'core.feedback.turn.list',
          { clientChatId: RATE.clientChatId },
          { caller: FEEDBACK_CALLER },
        ),
      ),
    ).toBe('failed_precondition');

    daemonSessionOverride = (): Promise<FeedbackDaemonClient> =>
      Promise.resolve(clientRefusal('permission_denied', 'Peer required.'));
    expect(
      await refusal(
        owner().instruction('core.feedback.submit', MEMORY, {
          caller: FEEDBACK_CALLER,
          metadata: { idempotencyKey: '15151515-1515-4151-8151-151515151515' },
        }),
      ),
    ).toBe('permission_denied');
  });

  it('fences flush POST and PATCH to the owning account when custody switches mid-POST (CAN-9905)', async () => {
    await signIn(ACCOUNT_A);
    serve = (): Reply => ({ status: 503 });
    expect(
      await invoke(IPC_CHANNELS.turnFeedbackRate, {
        ...RATE,
        clientUserMessageId: 'msg-detail-switch',
      }),
    ).toEqual({ recorded: false, queued: true });
    expect(
      await invoke(IPC_CHANNELS.turnFeedbackDetail, {
        clientUserMessageId: 'msg-detail-switch',
        reason: 'got-stuck',
        comment: 'private comment for account A',
      }),
    ).toEqual({ recorded: false, queued: true });

    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    sent = [];
    serve = async (request): Promise<Reply> => {
      if (request.method === 'POST') {
        await held;
        return { status: 200, json: { feedbackId: FEEDBACK_ID } };
      }
      return { status: 404 };
    };
    if (!daemonFeedback) {
      throw new Error('Expected daemonFeedback harness to be initialized.');
    }
    const flushPromise = daemonFeedback.flush();
    await until(() => sent.length === 1);
    // Switch from Account A to Account B while Account A's POST is in flight.
    await signIn(ACCOUNT_B);
    release();
    await flushPromise;

    // Account B's credential must never be used for Account A's follow-up PATCH,
    // and Account A's queued entry must remain preserved in the outbox.
    expect(sent.map((r) => [r.method, r.authorization])).toEqual([
      ['POST', `Bearer ${ACCOUNT_A.apiKey}`],
    ]);
    expect(outbox()?.entries.map((e) => e.clientUserMessageId)).toEqual([
      'msg-detail-switch',
    ]);
  });

  it('withholds delayed memory-feedback and turn-list responses when custody switches mid-request (CAN-9905)', async () => {
    await signIn(ACCOUNT_A);
    let releaseMemory!: () => void;
    const heldMemory = new Promise<void>((resolve) => {
      releaseMemory = resolve;
    });
    sent = [];
    serve = async (): Promise<Reply> => {
      await heldMemory;
      return {
        status: 200,
        json: {
          recorded: false,
          feedback: {
            rating: 'like',
            comment: 'account-A secret duplicate comment',
            createdAt: '2026-12-18T10:00:00.000Z',
          },
        },
      };
    };
    const submitPromise = owner().instruction('core.feedback.submit', MEMORY, {
      caller: FEEDBACK_CALLER,
      metadata: { idempotencyKey: '16161616-1616-4161-8161-161616161616' },
    });
    await until(() => sent.length === 1);
    await signIn(ACCOUNT_B);
    releaseMemory();
    expect(await submitPromise).toEqual({ recorded: false });

    let releaseList!: () => void;
    const heldList = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    sent = [];
    serve = async (): Promise<Reply> => {
      await heldList;
      return {
        status: 200,
        json: {
          feedback: [
            {
              feedbackId: FEEDBACK_ID,
              clientUserMessageId: 'msg-belonging-to-B',
              rating: 'up',
              hasComment: true,
              createdAt: '2026-12-18T10:00:00.000Z',
              updatedAt: '2026-12-18T10:00:00.000Z',
            },
          ],
        },
      };
    };
    const listPromise = owner().query(
      'core.feedback.turn.list',
      { clientChatId: RATE.clientChatId },
      { caller: FEEDBACK_CALLER },
    );
    await until(() => sent.length === 1);
    await signIn(ACCOUNT_A);
    releaseList();
    expect(await listPromise).toEqual({ feedback: [] });
  });

  it('cancels and settles an active flush before draining outbox writes on daemon stop (CAN-9905)', async () => {
    await signIn(ACCOUNT_A);
    serve = (): Reply => ({ status: 503 });
    expect(
      await invoke(IPC_CHANNELS.turnFeedbackRate, {
        ...RATE,
        clientUserMessageId: 'msg-stop-1',
      }),
    ).toEqual({ recorded: false, queued: true });
    expect(
      await invoke(IPC_CHANNELS.turnFeedbackDetail, {
        clientUserMessageId: 'msg-stop-1',
        reason: 'got-stuck',
        comment: 'held during shutdown',
      }),
    ).toEqual({ recorded: false, queued: true });

    let releasePost!: () => void;
    const heldPost = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    let abortedDuringFlush = false;
    sent = [];
    serve = async (_request, signal): Promise<Reply> => {
      if (signal) {
        signal.addEventListener('abort', () => {
          abortedDuringFlush = true;
          releasePost();
        });
      }
      await heldPost;
      return { status: 200, json: { feedbackId: FEEDBACK_ID } };
    };
    if (!daemonFeedback) {
      throw new Error('Expected daemonFeedback harness to be initialized.');
    }
    const stopService = daemonFeedback.module.services?.[0];
    if (!stopService?.stop?.[3]) {
      throw new Error('Expected core.feedback.outbox phase-3 stop service.');
    }
    const flushPromise = daemonFeedback.flush();
    await until(() => sent.length === 1);
    await stopService.stop[3](new AbortController().signal);
    await flushPromise;
    // Release any lingering promise and verify ZERO follow-up PATCH or disk
    // removal occurred after shutdown settled.
    releasePost();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(abortedDuringFlush).toBe(true);
    expect(sent.map((r) => r.method)).toEqual(['POST']);
    expect(outbox()?.entries.map((e) => e.clientUserMessageId)).toEqual([
      'msg-stop-1',
    ]);
  });
});

async function readWorkflowFeedbackZip(
  path: string,
): Promise<Map<string, Buffer>> {
  const zip = await new Promise<ZipFile>((resolve, reject) => {
    openZip(path, { lazyEntries: true }, (error, result) => {
      if (error || !result) reject(error ?? new Error('Cannot open bundle'));
      else resolve(result);
    });
  });
  return new Promise((resolve, reject) => {
    const files = new Map<string, Buffer>();
    zip.on('error', reject);
    zip.on('entry', (entry: Entry) => {
      zip.openReadStream(entry, (error, stream) => {
        if (error || !stream) {
          reject(error ?? new Error('Cannot open entry'));
          return;
        }
        const chunks: Buffer[] = [];
        stream.on('data', (chunk: Buffer) => chunks.push(chunk));
        stream.on('error', reject);
        stream.on('end', () => {
          files.set(entry.fileName, Buffer.concat(chunks));
          zip.readEntry();
        });
      });
    });
    zip.once('end', () => resolve(files));
    zip.readEntry();
  });
}

// Before 01e1 the selected workflow chat_summary is sought as plaintext and
// not policy-excluded; the archive also admits its sealed tree when requested.
it.each(['sealed', 'legacy'] as const)(
  'policy-excludes %s workflow audit transcripts unread while bundling ordinary transcript bytes',
  async (format) => {
    const secret = 'workflow-feedback-secret-01e1';
    const ordinaryText = 'ordinary-feedback-transcript-01e1';
    const startedAt = '2026-11-28T10:00:00.000Z';
    const workflow: AgentAuditEntry = {
      id: 'feedback-workflow-title',
      eventType: 'chat_summary',
      status: 'success',
      provider: 'claude',
      label: 'Title',
      startedAt,
      hasTranscript: true,
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'pipeline-editor',
      tokens: {
        input: 1,
        output: 1,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
      messageCount: 1,
      assistantMessageCount: 1,
      toolUseCount: 0,
      subAgentCount: 0,
      toolCounts: defaultToolCounts(),
    };
    const ordinary: AgentAuditEntry = {
      ...workflow,
      id: 'feedback-ordinary-turn',
      eventType: 'worktree_chat',
      projectId: 'project-feedback-audit',
      worktreeId: 'ordinary-feedback',
    };
    const identity = workflowTranscriptIdentity(workflow);
    if (!identity) throw new Error('Workflow identity missing');
    const auditPath = getAgentObservabilityAuditDayFilePath(
      startedAt.slice(0, 10),
    );
    const sealedPath = auditTranscriptPath(workflow);
    const legacyPath = getAgentObservabilityTranscriptFilePath(workflow);
    const ordinaryPath = auditTranscriptPath(ordinary);
    setChatScopeSealedStorageForTesting(
      createWorkflowSealedStorage({
        keysFilePath: join(suiteRoot, 'feedback-test-vault.bin'),
        encryption: {
          assertCanRead: (): void => undefined,
          assertCanWrite: (): void => undefined,
          encrypt: seal,
          decrypt: unseal,
        },
      }),
    );
    try {
      if (format === 'sealed') {
        await appendWorkflowTranscript(identity, [
          JSON.stringify({ type: 'result', result: secret }),
        ]);
      } else {
        await mkdir(dirname(legacyPath), { recursive: true });
        await writeFile(
          legacyPath,
          JSON.stringify({ type: 'result', result: secret }) + '\n',
        );
      }
      await mkdir(dirname(ordinaryPath), { recursive: true });
      await writeFile(ordinaryPath, ordinaryText + '\n');
      await mkdir(dirname(auditPath), { recursive: true });
      await writeFile(
        auditPath,
        [workflow, ordinary].map((entry) => JSON.stringify(entry)).join('\n') +
          '\n',
      );
      const builder = new FeedbackBundleBuilder();
      await feedbackChatDetailsForTests.includeWorktreeChatDetails(builder, [
        {
          workspaceId: PIPELINE_EDITOR_PROJECT_ID,
          worktreeIds: ['pipeline-editor'],
        },
        {
          workspaceId: 'project-feedback-audit',
          worktreeIds: ['ordinary-feedback'],
        },
      ]);
      const sealedZipPath = relative(getDataDir(), sealedPath)
        .split('\\')
        .join('/');
      // Also pin the archive's unconditional deny rule, even with all content
      // opt-ins, so another collector cannot accidentally include ciphertext.
      await builder.addFileIfSafe(sealedPath, sealedZipPath, {
        sourceRoot: getDataDir(),
        allowTranscript: true,
        allowChatContent: true,
      });
      expect(builder.skippedFiles()).toEqual(
        expect.arrayContaining([
          {
            path: 'workflow-assistant-chats-v1/audit-transcripts/pipeline-editor',
            reason: 'policy-excluded',
          },
          { path: sealedZipPath, reason: 'policy-excluded' },
        ]),
      );
      builder.addManifest({
        version: 1,
        preparedAt: startedAt,
        description: 'workflow audit sink golden',
        area: 'worktrees',
        workspaceSelections: [],
        chatProjectIds: [],
        includeChatDetails: true,
        includePipelineExecutions: false,
        app: {
          version: 'test',
          runtimeMode: 'dev',
          platform: 'darwin',
          arch: 'arm64',
          electron: undefined,
          node: process.versions.node,
        },
        machine: {
          hostname: 'test',
          osType: 'test',
          osRelease: 'test',
          osVersion: 'test',
          totalMemoryBytes: 0,
          cpuCount: 1,
        },
        modelHarnessAssignments: {
          persistenceSchemaVersion: 1,
          revision: 0,
          assignments: {},
        },
      });
      const zipPath = join(suiteRoot, 'workflow-audit-feedback.zip');
      const handle = await open(zipPath, 'w');
      try {
        await builder.writeTo(handle);
      } finally {
        await handle.close().catch(() => undefined);
      }
      const files = await readWorkflowFeedbackZip(zipPath);
      const ordinaryZipPath = relative(getDataDir(), ordinaryPath)
        .split('\\')
        .join('/');
      expect(files.get(ordinaryZipPath)?.toString('utf8')).toBe(
        ordinaryText + '\n',
      );
      expect(
        files.has(relative(getDataDir(), legacyPath).split('\\').join('/')),
      ).toBe(false);
      for (const [name, bytes] of files) {
        expect(name.endsWith('.cwfenc')).toBe(false);
        expect(bytes.includes(Buffer.from(secret))).toBe(false);
        expect(bytes.includes(Buffer.from(secret, 'utf16le'))).toBe(false);
      }
      expect(files.get('feedback.json')?.toString('utf8')).toContain(
        'policy-excluded',
      );
    } finally {
      setChatScopeSealedStorageForTesting(null);
      rmSync(auditPath, { force: true });
      rmSync(ordinaryPath, { force: true });
      rmSync(sealedPath, { force: true });
      rmSync(legacyPath, { force: true });
    }
  },
);

// CAN-10371: a Plugins bundle carries the MCP index as the daemon lists it,
// never the file main read before. An outage or a reply that fails its schema
// writes a marker and the bundle is still made; a symlinked or oversized
// index file is never sent to the daemon to read.
describe('the MCP index in a Plugins diagnostics bundle (CAN-10371)', () => {
  const INDEX_ZIP_PATH = 'mcp-servers/index.json';
  const SERVER = {
    id: 'golden-mcp',
    name: 'Golden MCP',
    description: 'A saved server',
    type: 'http' as const,
    configs: [{ id: 'default', name: 'Default', enabled: true }],
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
  let query: jest.Mock<Promise<unknown>, [string, unknown]>;
  let latched: boolean;
  const spies: jest.SpyInstance[] = [];

  beforeEach(async () => {
    latched = false;
    query = jest.fn<Promise<unknown>, [string, unknown]>(() =>
      Promise.resolve({
        version: 1,
        servers: [SERVER],
        backfilled: false,
        state: 'valid',
      }),
    );
    const client = {
      manifest: {
        has: (): boolean => true,
        schemaRevisions: new Map(
          Object.entries(CORE_CATALOG_MCP_SERVER_SCHEMA_REVISIONS),
        ),
      },
      signal: new AbortController().signal,
      query,
    };
    const access = jest.requireActual<typeof DaemonAccess>(
      '../../canopy-runtime/electron-daemon-access',
    );
    const { getElectronDaemonHealth } = jest.requireActual<typeof DaemonHealth>(
      '../../canopy-runtime/electron-daemon-health',
    );
    spies.push(
      jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue({
        get: () => Promise.resolve({ client }),
      } as unknown as ReturnType<typeof access.getElectronDaemonConnections>),
      jest.spyOn(access, 'getElectronDaemonFilesContext').mockResolvedValue({
        authorityId: 'local-authority',
        canonicalDataRoot: getDataDir(),
      }),
      jest
        .spyOn(getElectronDaemonHealth(), 'isLatched')
        .mockImplementation(() => latched),
      jest.spyOn(app, 'getPath').mockReturnValue(join(suiteRoot, 'out')),
    );
    await rm(getMcpServersIndexFilePath(), { force: true });
    await mkdir(dirname(getMcpServersIndexFilePath()), { recursive: true });
    await writeFile(
      getMcpServersIndexFilePath(),
      JSON.stringify({ version: 1, servers: [SERVER] }),
    );
  });

  afterEach(async () => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    await rm(getMcpServersIndexFilePath(), { force: true });
  });

  async function pluginsBundle(): Promise<{
    index: unknown;
    skipped: unknown;
  }> {
    const prepared = await prepareFeedbackBundle(
      { description: 'MCP index golden', area: 'plugins' },
      { destination: 'temp' },
    );
    try {
      const files = await readWorkflowFeedbackZip(prepared.absolutePath);
      const manifest: unknown = JSON.parse(
        files.get('feedback.json')?.toString('utf8') ?? 'null',
      );
      const entry = files.get(INDEX_ZIP_PATH);
      return {
        index: entry === undefined ? undefined : JSON.parse(entry.toString()),
        skipped:
          typeof manifest === 'object' &&
          manifest !== null &&
          'skippedFiles' in manifest
            ? manifest.skippedFiles
            : undefined,
      };
    } finally {
      releaseTemporaryFeedbackBundle(prepared.absolutePath);
      await rm(prepared.absolutePath, { force: true });
    }
  }

  it("writes the daemon's index listing in place of the file", async () => {
    const bundle = await pluginsBundle();
    expect(bundle.index).toEqual({
      version: 1,
      state: 'valid',
      servers: [SERVER],
    });
    expect(query).toHaveBeenCalledWith('core.catalog.mcpServer.index.list', {
      revision: CORE_CATALOG_MCP_SERVER_STORED_VALUES_REVISION,
    });
  });

  it('notes an outage instead of failing the bundle, without reading the file', async () => {
    latched = true;
    await expect(pluginsBundle()).resolves.toMatchObject({
      index: { unavailable: true, reason: 'background_service_unavailable' },
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('notes a reply that fails its schema apart from an outage', async () => {
    query.mockRejectedValue(
      new CanopyClientError({
        kind: 'internal',
        message: 'Invalid reply.',
        retry: { kind: 'never' },
      }),
    );
    await expect(pluginsBundle()).resolves.toMatchObject({
      index: { unavailable: true, reason: 'background_service_reply_invalid' },
    });
  });

  it('never asks the daemon for a symlinked index', async () => {
    const target = join(suiteRoot, 'linked-index.json');
    await writeFile(target, JSON.stringify({ version: 1, servers: [SERVER] }));
    await rm(getMcpServersIndexFilePath(), { force: true });
    await symlink(target, getMcpServersIndexFilePath());
    await expect(pluginsBundle()).resolves.toMatchObject({
      index: { unavailable: true, reason: 'unconfirmed_source' },
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('skips an index over the per-file cap as too large, without asking the daemon', async () => {
    await truncate(getMcpServersIndexFilePath(), MAX_FILE_BYTES + 1);
    const bundle = await pluginsBundle();
    expect(bundle.index).toBeUndefined();
    expect(bundle.skipped).toEqual(
      expect.arrayContaining([{ path: INDEX_ZIP_PATH, reason: 'too-large' }]),
    );
    expect(query).not.toHaveBeenCalled();
  });

  it('still lists an index exactly at the per-file cap', async () => {
    await truncate(getMcpServersIndexFilePath(), MAX_FILE_BYTES);
    await expect(pluginsBundle()).resolves.toMatchObject({
      index: { version: 1, state: 'valid', servers: [SERVER] },
    });
  });
});
