// A cloud sandbox woken by a file call over the web core (CAN-6114):
// `worker.filesystem.directory.list`, `.file.read`, `.directory.create`,
// `.entry.delete`, `.entry.move` and a create-only `.file.write` take an
// optional `wake`, and wake as the REST Files routes do
// (`GET files?wake=true`, `GET files/content?wake=true`,
// `POST files/ops?wake=true`): the same-origin wake proof, the chat resolved
// for `wake`, the work owner and spend gate before Core, the call under the
// worktree's execution claim, and Core asked to wake. Each case runs the REST
// service and the operation against one fake of the session edges and Core.
jest.mock('server-only', () => ({}));
// The sandbox state writes (CAN-6766), by the state each one stores.
jest.mock('@/lib/prisma', () => ({
  prisma: {
    $executeRaw: (query: { values: unknown[] }) => {
      mockEdges.sandboxStates.push(String(query.values[0]));
      return Promise.resolve(1);
    },
  },
}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/session-user', () => ({
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
}));
// The record store is a pass-through here: these cases are about the wake.
jest.mock('@/lib/web-core/idempotency', () => ({
  withIdempotency: (
    _session: unknown,
    _operation: unknown,
    _key: unknown,
    _params: unknown,
    run: () => unknown,
  ) => run(),
}));

const mockEdges = {
  /** Every intent a chat was resolved for, REST or web core. */
  intents: [] as string[],
  /** The spend gate's answer: null lets the wake through. */
  spend: null as unknown,
  spendChecks: 0,
  claims: 0,
  /** Core calls, by method, with the options they carried. */
  core: [] as { method: string; args: unknown[] }[],
  /** Replaces the resolved chat, when a case sets it. */
  sessionChat: null as ((intent: string) => unknown) | null,
  /** The sandbox states written for the chat's sandbox (CAN-6766). */
  sandboxStates: [] as string[],
};
const OWNED = {
  accountId: 'account-1',
  coreAgentSessionId: 'session-1',
  ownerOrganization: null,
  sandboxBinding: { key: 'cloud', coreSandboxId: 'sandbox-1' },
  worktreeExternalId: null,
  lifecycleRevision: 1,
};
jest.mock('@/lib/cloud/cloud-session-sandbox-access', () => {
  const actual = jest.requireActual<
    typeof import('@/lib/cloud/cloud-session-sandbox-access')
  >('@/lib/cloud/cloud-session-sandbox-access');
  return {
    ...actual,
    currentSessionChat: async (
      _user: number,
      _chat: string,
      intent: string,
    ) => {
      mockEdges.intents.push(intent);
      return mockEdges.sessionChat?.(intent) ?? { ok: true, value: {} };
    },
    ownedFileSession: () => OWNED,
    ownedSession: async (_user: number, _chat: string, intent: string) => {
      mockEdges.intents.push(intent);
      return { ok: true, session: OWNED };
    },
    sessionFileKey: () => ({ ok: true, key: 'sandbox-key' }),
    wakeSpendabilityFailure: async () => {
      mockEdges.spendChecks += 1;
      return mockEdges.spend;
    },
    withSessionExecutionClaim: async ({
      run,
    }: {
      run: () => Promise<unknown>;
    }) => {
      mockEdges.claims += 1;
      return run();
    },
  };
});

function recordingCore(): Record<string, (...args: unknown[]) => unknown> {
  const answers: Record<string, unknown> = {
    listSessionFiles: {
      path: '.',
      absolutePath: '/vercel/sandbox',
      entries: [],
      truncated: false,
    },
    readSessionFile: {
      path: 'notes.md',
      content: Buffer.from('hi').toString('base64'),
      size: 2,
      mtimeMs: 1_000,
      truncated: false,
    },
    writeSessionFile: {
      path: 'notes.md',
      size: 2,
      mtimeMs: 1_000,
      created: true,
    },
    mkdirSessionPath: { path: 'docs', mtimeMs: 1_000 },
    deleteSessionPath: { path: 'notes.md' },
    renameSessionPath: { fromPath: 'a.md', toPath: 'b.md', mtimeMs: 1_000 },
  };
  return Object.fromEntries(
    Object.entries(answers).map(([method, answer]) => [
      method,
      async (...args: unknown[]) => {
        mockEdges.core.push({ method, args });
        return answer;
      },
    ]),
  );
}
const mockCore = { current: recordingCore() };
jest.mock('@/lib/agentic-core/core-facade', () => ({
  ...jest.requireActual('@/lib/agentic-core/core-facade'),
  getCoreFacade: () => mockCore.current,
}));

import {
  CLOUD_SESSION_WAKE_HEADER,
  CLOUD_SESSION_WAKE_HEADER_VALUE,
} from '@canopy/protocol/cloud-session';
import {
  WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS,
  WORKER_FILESYSTEM_QUERY_DEFINITIONS,
  WORKER_FILESYSTEM_WRITE_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { CoreApiError, type CoreFacade } from '@/lib/agentic-core/core-facade';
import {
  listCloudSessionFiles,
  mutateCloudSessionPath,
  readCloudSessionFile,
} from '@/lib/cloud/cloud-session-files';
import {
  SANDBOX_WRITES,
  WEB_CORE_FILE_WRITE_HANDLERS,
} from '@/lib/web-core/file-writes';
import { resetChatSandboxStateForTests } from '@/lib/web-core/chat-sandbox-state';
import { SANDBOX_FILES, WEB_CORE_FILE_HANDLERS } from '@/lib/web-core/files';
import { outcome, webCoreTestSession } from './outcome';

const PLAIN = webCoreTestSession(7);
const PROVED = {
  ...PLAIN,
  request: new Request('https://example.com', {
    headers: { [CLOUD_SESSION_WAKE_HEADER]: CLOUD_SESSION_WAKE_HEADER_VALUE },
  }),
};
const SCOPE = { chatId: 'chat-1' };
const KEYED = { _meta: { idempotencyKey: 'key-1' } };
const NO_CREDIT = {
  ok: false,
  status: 402,
  body: {
    error: {
      code: 'INSUFFICIENT_CREDITS',
      message: 'Not enough AI credits to continue.',
    },
  },
};

/** The web core operations under test, each with params that wake. */
const OPERATIONS = {
  'worker.filesystem.directory.list': {
    params: {
      scope: SCOPE,
      fileRootId: 'workspace',
      relativePath: '',
      wake: true,
    },
    schema:
      WORKER_FILESYSTEM_QUERY_DEFINITIONS['worker.filesystem.directory.list']
        .params,
    run: (session: typeof PLAIN, params: never): Promise<unknown> =>
      WEB_CORE_FILE_HANDLERS.directoryList(SANDBOX_FILES, session, params),
    coreMethod: 'listSessionFiles',
  },
  'worker.filesystem.file.read': {
    params: {
      scope: SCOPE,
      fileRootId: 'workspace',
      relativePath: 'notes.md',
      maxBytes: 1024,
      wake: true,
    },
    schema:
      WORKER_FILESYSTEM_QUERY_DEFINITIONS['worker.filesystem.file.read'].params,
    run: (session: typeof PLAIN, params: never): Promise<unknown> =>
      WEB_CORE_FILE_HANDLERS.fileRead(SANDBOX_FILES, session, params),
    coreMethod: 'readSessionFile',
  },
  'worker.filesystem.file.write': {
    params: {
      scope: SCOPE,
      fileRootId: 'workspace',
      relativePath: 'notes.md',
      content: 'hi',
      createOnly: true,
      wake: true,
      ...KEYED,
    },
    schema:
      WORKER_FILESYSTEM_WRITE_INSTRUCTION_DEFINITIONS[
        'worker.filesystem.file.write'
      ].params,
    run: (session: typeof PLAIN, params: never): Promise<unknown> =>
      WEB_CORE_FILE_WRITE_HANDLERS.fileWrite(SANDBOX_WRITES, session, params),
    coreMethod: 'writeSessionFile',
  },
  'worker.filesystem.directory.create': {
    params: {
      scope: SCOPE,
      fileRootId: 'workspace',
      relativePath: 'docs',
      createParents: false,
      expectedAbsent: true,
      wake: true,
      ...KEYED,
    },
    schema:
      WORKER_FILESYSTEM_WRITE_INSTRUCTION_DEFINITIONS[
        'worker.filesystem.directory.create'
      ].params,
    run: (session: typeof PLAIN, params: never): Promise<unknown> =>
      WEB_CORE_FILE_WRITE_HANDLERS.directoryCreate(
        SANDBOX_WRITES,
        session,
        params,
      ),
    coreMethod: 'mkdirSessionPath',
  },
  'worker.filesystem.entry.delete': {
    params: {
      scope: SCOPE,
      fileRootId: 'workspace',
      relativePath: 'notes.md',
      expectedVersion: null,
      recursive: false,
      disposition: 'permanent',
      wake: true,
      ...KEYED,
    },
    schema:
      WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS[
        'worker.filesystem.entry.delete'
      ].params,
    run: (session: typeof PLAIN, params: never): Promise<unknown> =>
      WEB_CORE_FILE_WRITE_HANDLERS.entryDelete(SANDBOX_WRITES, session, params),
    coreMethod: 'deleteSessionPath',
  },
  'worker.filesystem.entry.move': {
    params: {
      scope: SCOPE,
      sourceFileRootId: 'workspace',
      destinationFileRootId: 'workspace',
      fromRelativePath: 'a.md',
      toRelativePath: 'b.md',
      expectedSourceVersion: null,
      expectedDestinationAbsent: true,
      conflictPolicy: 'error',
      wake: true,
      ...KEYED,
    },
    schema:
      WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS[
        'worker.filesystem.entry.move'
      ].params,
    run: (session: typeof PLAIN, params: never): Promise<unknown> =>
      WEB_CORE_FILE_WRITE_HANDLERS.entryMove(SANDBOX_WRITES, session, params),
    coreMethod: 'renameSessionPath',
  },
} as const;

/** The REST call each operation answers for, with `?wake=true`. */
function rest(name: keyof typeof OPERATIONS): Promise<unknown> {
  const core = mockCore.current as unknown as CoreFacade;
  const base = 'https://example.com/api/cloud/chats/chat-1/files';
  const identity = { userId: 7, chatId: 'chat-1', core };
  const ops = (body: unknown): Promise<Response> =>
    mutateCloudSessionPath({
      ...identity,
      request: new Request(`${base}/ops?wake=true`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    });
  switch (name) {
    case 'worker.filesystem.directory.list':
      return listCloudSessionFiles({
        ...identity,
        url: new URL(`${base}?wake=true`),
      });
    case 'worker.filesystem.file.read':
      return readCloudSessionFile({
        ...identity,
        query: { path: 'notes.md', wake: true },
      });
    case 'worker.filesystem.file.write':
      return ops({ op: 'create', path: 'notes.md' });
    case 'worker.filesystem.directory.create':
      return ops({ op: 'mkdir', path: 'docs' });
    case 'worker.filesystem.entry.delete':
      return ops({ op: 'delete', path: 'notes.md' });
    case 'worker.filesystem.entry.move':
      return ops({ op: 'rename', fromPath: 'a.md', toPath: 'b.md' });
  }
}

/** The `wake` each recorded Core call asked for, in order. */
function coreWakes(): unknown[] {
  return mockEdges.core.map(({ args }) => {
    const last = args.at(-1);
    return typeof last === 'object' && last !== null
      ? Reflect.get(last, 'wake')
      : undefined;
  });
}

/** The params without `wake`. */
function asleep(params: object): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...params };
  delete copy.wake;
  return copy;
}

function reset(): void {
  mockEdges.intents = [];
  mockEdges.spend = null;
  mockEdges.spendChecks = 0;
  mockEdges.claims = 0;
  mockEdges.core = [];
  mockEdges.sandboxStates = [];
  mockCore.current = recordingCore();
  resetChatSandboxStateForTests();
}

beforeEach(reset);

const NAMES = Object.keys(OPERATIONS) as (keyof typeof OPERATIONS)[];

describe('a cloud sandbox woken over the web core as REST wakes it (CAN-6114)', () => {
  it.each(NAMES)('%s takes an optional wake', (name) => {
    const { params, schema } = OPERATIONS[name];
    expect(schema.safeParse(params).error).toBeUndefined();
    expect(schema.safeParse(asleep(params)).error).toBeUndefined();
  });

  it('an update is not a create: file.write takes wake only with createOnly, as REST saves never wake', () => {
    const { schema, params } = OPERATIONS['worker.filesystem.file.write'];
    expect(
      schema.safeParse({
        ...params,
        createOnly: false,
        expectedVersion: '2:1000',
      }).success,
    ).toBe(false);
    expect(
      schema.safeParse({
        ...asleep(params),
        createOnly: false,
        expectedVersion: '2:1000',
      }).success,
    ).toBe(true);
  });

  it.each(NAMES)(
    '%s wakes only with the same-origin wake proof, before anything is resolved',
    async (name) => {
      const { run, params } = OPERATIONS[name];
      await expect(outcome(run(PLAIN, params as never))).resolves.toMatchObject(
        {
          ok: false,
          error: {
            kind: 'permission_denied',
            details: { reason: 'wake_proof_required' },
          },
        },
      );
      expect(mockEdges.intents).toEqual([]);
      expect(mockEdges.core).toEqual([]);
    },
  );

  it.each(NAMES)(
    '%s resolves the chat for wake, checks the spend gate, and asks Core to wake under the claim',
    async (name) => {
      const { run, params, coreMethod } = OPERATIONS[name];
      await rest(name);
      const restSeen = { ...mockEdges, wakes: coreWakes() };
      reset();

      await expect(
        outcome(run(PROVED, params as never)),
      ).resolves.toMatchObject({
        ok: true,
      });
      expect(mockEdges.intents).toEqual(restSeen.intents);
      expect(mockEdges.intents).toEqual(['wake']);
      expect(mockEdges.spendChecks).toBe(restSeen.spendChecks);
      expect(mockEdges.spendChecks).toBe(1);
      expect(mockEdges.claims).toBe(1);
      expect(restSeen.claims).toBe(1);
      expect(mockEdges.core.map(({ method }) => method)).toContain(coreMethod);
      expect(restSeen.core.map(({ method }) => method)).toContain(coreMethod);
      expect(coreWakes().every((wake) => wake === true)).toBe(true);
      expect(restSeen.wakes.every((wake) => wake === true)).toBe(true);
    },
  );

  it.each(NAMES)(
    '%s without credit is refused before Core, as REST answers 402',
    async (name) => {
      const { run, params } = OPERATIONS[name];
      mockEdges.spend = NO_CREDIT;
      const answer = await rest(name);
      const status =
        answer instanceof Response
          ? answer.status
          : Reflect.get(Object(answer), 'status');
      expect(status).toBe(402);
      expect(mockEdges.core).toEqual([]);
      reset();
      mockEdges.spend = NO_CREDIT;

      const refused = await outcome(run(PROVED, params as never));
      expect(refused).toMatchObject({
        ok: false,
        error: {
          kind: 'failed_precondition',
          message: 'Not enough AI credits to continue.',
          details: {
            reason: 'insufficient_credits',
            cloudCode: 'INSUFFICIENT_CREDITS',
          },
        },
      });
      expect(mockEdges.core).toEqual([]);
      expect(mockEdges.claims).toBe(0);
    },
  );

  // CAN-6093: the browser maps the refusal back to the route's own code, so
  // the Files panel can tell an expired, failed or stopping sandbox apart.
  it.each(
    NAMES.flatMap((name) =>
      (
        [
          // Whether REST lets it wake rides on its details, absent here.
          ['SANDBOX_NOT_READY', undefined],
          ['SANDBOX_STOPPING', true],
          ['SANDBOX_SESSION_EXPIRED', false],
          ['SANDBOX_MATERIALIZATION_FAILED', false],
        ] as const
      ).map(([code, wakeAllowed]) => [name, code, wakeAllowed] as const),
    ),
  )(
    '%s on a not-awake sandbox (%s) keeps the route code',
    async (name, code, wakeAllowed) => {
      const { run, params } = OPERATIONS[name];
      mockCore.current = Object.fromEntries(
        Object.keys(recordingCore()).map((method) => [
          method,
          async () => {
            throw new CoreApiError(409, 'The sandbox is not awake.', code);
          },
        ]),
      );
      await expect(
        outcome(run(PLAIN, asleep(params) as never)),
      ).resolves.toMatchObject({
        ok: false,
        error: {
          kind: 'failed_precondition',
          details: {
            reason: 'sandbox_sleeping',
            cloudCode: code,
            ...(wakeAllowed === undefined ? {} : { wakeAllowed }),
          },
        },
      });
    },
  );

  it.each(NAMES)('%s without wake stays a non-waking call', async (name) => {
    const { run, params } = OPERATIONS[name];
    await expect(
      outcome(run(PLAIN, asleep(params) as never)),
    ).resolves.toMatchObject({
      ok: true,
    });
    expect(mockEdges.intents).not.toContain('wake');
    expect(mockEdges.spendChecks).toBe(0);
    expect(coreWakes().every((wake) => wake === false)).toBe(true);
  });
});

// CAN-6766: a relayed Files read reports the sandbox's state to the web core,
// which the desktop reads as the chat's sandbox state. A plain listing that
// meets a sleeping sandbox is what says it is asleep before any wake starts.
describe("a relayed Files read reports the chat's sandbox state (CAN-6766)", () => {
  const list = OPERATIONS['worker.filesystem.directory.list'];
  const refusing = (code: string): void => {
    mockCore.current = {
      ...recordingCore(),
      listSessionFiles: async () => {
        throw new CoreApiError(409, 'The sandbox is not awake.', code);
      },
      getSandbox: async () => ({ status: 'STOPPED', expiresAt: null }),
    };
  };

  it('a plain listing that succeeds reports ready; a waking one reports waking first', async () => {
    await outcome(list.run(PLAIN, asleep(list.params) as never));
    expect(mockEdges.sandboxStates).toEqual(['READY']);
    reset();
    await outcome(list.run(PROVED, list.params as never));
    expect(mockEdges.sandboxStates).toEqual(['WAKING', 'READY']);
  });

  it("a plain listing answered SANDBOX_NOT_READY reads Core's record, which says asleep", async () => {
    refusing('SANDBOX_NOT_READY');
    await expect(
      outcome(list.run(PLAIN, asleep(list.params) as never)),
    ).resolves.toMatchObject({
      ok: false,
      error: { details: { reason: 'sandbox_sleeping' } },
    });
    expect(mockEdges.sandboxStates).toEqual(['ASLEEP']);
  });

  it.each(['SANDBOX_STOPPING', 'SANDBOX_SESSION_EXPIRED'])(
    'a plain listing answered %s reports asleep without reading the record',
    async (code) => {
      refusing(code);
      await outcome(list.run(PLAIN, asleep(list.params) as never));
      expect(mockEdges.sandboxStates).toEqual(['ASLEEP']);
    },
  );
});

// A worktree whose environment is gone (sandboxRecoveryNeededAt) needs a
// Rebuild, which its banner offers. Files must not offer a Wake that only
// refuses: a wake and a read are the not-awake refusal with no wake, before
// Core, while roots.list still answers so the panel keeps its web core roots.
describe('a worktree whose environment is gone', () => {
  const params = OPERATIONS['worker.filesystem.directory.list'].params;
  const lost = {
    ok: true,
    value: { worktree: { sandboxRecoveryNeededAt: new Date(1) } },
  };
  const unavailable = {
    ok: false,
    error: expect.objectContaining({
      kind: 'failed_precondition',
      details: expect.objectContaining({
        reason: 'sandbox_sleeping',
        wakeAllowed: false,
      }),
    }),
  };
  afterEach(() => {
    mockEdges.sessionChat = null;
    reset();
  });

  it('answers a wake as unavailable with no Wake, not as a changed sandbox', async () => {
    const { CloudWorktreeError } =
      await import('@/lib/cloud/cloud-worktree-errors');
    mockEdges.sessionChat = () => {
      throw new CloudWorktreeError('cloud-worktree-recovery-needed');
    };
    await expect(
      outcome(
        WEB_CORE_FILE_HANDLERS.directoryList(
          SANDBOX_FILES,
          PROVED,
          params as never,
        ),
      ),
    ).resolves.toEqual(unavailable);
    expect(mockEdges.core).toEqual([]);
  });

  it('answers a read the same way, so Wake is never offered', async () => {
    mockEdges.sessionChat = () => lost;
    await expect(
      outcome(
        WEB_CORE_FILE_HANDLERS.directoryList(
          SANDBOX_FILES,
          PLAIN,
          asleep(params) as never,
        ),
      ),
    ).resolves.toEqual(unavailable);
    expect(mockEdges.core).toEqual([]);
  });

  it('refuses a search the same way, before Core', async () => {
    mockEdges.sessionChat = () => lost;
    await expect(
      outcome(
        WEB_CORE_FILE_HANDLERS.search(SANDBOX_FILES, PLAIN, {
          scope: SCOPE,
          fileRootId: 'workspace',
          mode: 'name',
          query: 'notes',
        } as never),
      ),
    ).resolves.toEqual(unavailable);
    expect(mockEdges.core).toEqual([]);
  });

  it('still lists the roots', async () => {
    mockEdges.sessionChat = () => lost;
    const listed = await outcome(
      WEB_CORE_FILE_HANDLERS.rootsList(SANDBOX_FILES, PLAIN, {
        scope: SCOPE,
      } as never),
    );
    expect(listed).toMatchObject({
      ok: true,
      result: { roots: [expect.objectContaining({ fileRootId: 'workspace' })] },
    });
  });
});
