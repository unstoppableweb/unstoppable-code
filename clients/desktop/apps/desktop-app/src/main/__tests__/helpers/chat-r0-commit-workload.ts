import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage';
import { CHAT_STORAGE_WRITER_NAMESPACES } from '@canopy/core-runtime/node/agent/hosting';
import fs, {
  cp,
  mkdtemp,
  readdir,
  rename,
  rm,
  stat,
  truncate,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DelegationChildRow } from '@canopy/agent-transcript';
import type { DelegationTranscriptReceiptEntry } from '@canopy/core-runtime/node/chat/delegation/transcript-port';
import { fitDelegationStopReceipt } from '@canopy/core-runtime/node/chat/delegation/receipt-reply';
import type { ChatCoreMutation } from '@canopy/desktop-shared/types';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import {
  getChatQueueService,
  isMainChatQueueAdmitted,
} from '../../services/chat-queue-service';
import type { ChatMutationOptions } from '../../services/chat-state-contracts';
import type { DeltaJournalBoundary } from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/writer';
import type { ChatStateV2Repository } from '../../services/chat-state-v2-repository';
import { readPopulatedCache, treeDigests } from './chat-delta-journal-harness';
import {
  drainOpenRepositories,
  idle,
  repositoryAt,
  streaming,
  text,
  upsert,
} from './chat-delta-journal-scope';
import type { ChatStateCommit } from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';

export const scope = { projectId: 'project', worktreeId: 'scope' };

export type Format = 'format 3' | 'format 4';
export interface Observed {
  revision: number;
  messages: { id: string; text: string }[];
  status: string | undefined;
  receiptRevision: number | undefined;
}
type OnBoundary = (point: DeltaJournalBoundary) => Promise<void>;
interface CrashCase {
  format: Format;
  step: string;
  boundary: DeltaJournalBoundary;
  image: 'kept' | 'dropped';
}

const step = (
  id: string,
  mutations: ChatCoreMutation[],
  options: Omit<ChatMutationOptions, 'mutationId'> = { source: 'provider' },
): {
  id: string;
  mutations: ChatCoreMutation[];
  options: ChatMutationOptions;
} => ({
  id,
  mutations,
  options: { ...options, mutationId: id },
});
const createChat = (
  messages: Extract<
    ChatCoreMutation,
    { type: 'tab.created' }
  >['tab']['messages'],
): ReturnType<typeof step> =>
  step(
    'create',
    [
      {
        type: 'tab.created',
        tab: { id: 'chat', title: 'Chat', createdAt: '2026-11-17', messages },
      },
    ],
    { source: 'renderer-command', chatIds: ['chat'] },
  );
export const STEPS = [
  createChat([]),
  step(
    'send',
    [
      streaming('chat', 'prompt'),
      upsert('chat', text('prompt', 'Hello', 'user')),
    ],
    {
      source: 'renderer-command',
      commandResult: {
        commandId: 'cmd-send',
        outcome: 'applied',
        messageId: 'prompt',
      },
    },
  ),
  step('stream-1', [upsert('chat', text('answer', 'Part'))]),
  step('stream-2', [upsert('chat', text('answer', 'Part and more'))]),
  step('end', [idle('chat')]),
];

const CHECKPOINT: readonly DeltaJournalBoundary[] = [
  'checkpoint-transcripts-applied',
  'checkpoint-metadata-staged',
  'checkpoint-publishing-marked',
  'checkpoint-indexes-published',
  'checkpoint-journal-rotated',
  'marker-removed',
];
const FORMAT_4_CHECKPOINT: readonly DeltaJournalBoundary[] = [
  'checkpoint-descriptors-published',
  'checkpoint-registries-published',
  'checkpoint-catalog-published',
  'checkpoint-removed-parents',
];
export const crashCases = (format: Format): CrashCase[] => [
  ...['send', 'stream-2'].flatMap((id): CrashCase[] => [
    { format, step: id, boundary: 'record-written', image: 'kept' },
    { format, step: id, boundary: 'record-written', image: 'dropped' },
    { format, step: id, boundary: 'record-synced', image: 'kept' },
  ]),
  ...[...CHECKPOINT, ...(format === 'format 4' ? FORMAT_4_CHECKPOINT : [])].map(
    (boundary): CrashCase => ({
      format,
      step: 'end',
      boundary,
      image: 'kept',
    }),
  ),
];
export const killedCrashCases = (): CrashCase[] =>
  crashCases('format 4').filter(
    ({ boundary, image }) =>
      image === 'kept' && /^(record-|marker-removed)/.test(boundary),
  );

export function useR0Root(): () => string {
  let root = '';
  const previousDataDir = process.env.CANOPY_DATA_DIR;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'r0-chat-'));
    process.env.CANOPY_DATA_DIR = root;
    resetResolvedCanopyDataDirForTests();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    if (isMainChatQueueAdmitted()) getChatQueueService().resetForTests();
    await drainOpenRepositories();
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    resetResolvedCanopyDataDirForTests();
    await rm(root, { recursive: true, force: true });
  });
  return () => root;
}

export function openAt(
  at: string,
  format: Format,
  onBoundary?: OnBoundary,
): ChatStateV2Repository {
  return repositoryAt(at, {
    ownershipRows: STORAGE_OWNERSHIP.filter(
      ({ id }) => !CHAT_STORAGE_WRITER_NAMESPACES.some((chat) => chat === id),
    ),
    ...(format === 'format 4' && {
      enableFormat4: true,
      deltaJournalIncrementalStreamMetadata: true,
    }),
    deltaJournalIdleCheckpointMs: 60_000,
    ...(onBoundary && { deltaJournalOnBoundary: onBoundary }),
  });
}

export async function observe(
  repository: ChatStateV2Repository,
): Promise<Observed> {
  const state = await repository.getState(scope, {
    chatIds: ['chat'],
    fullTranscript: true,
  });
  const tab = state.tabsFile.tabs.find((candidate) => candidate.id === 'chat');
  return {
    revision: await repository.getRevision(scope),
    messages: (tab?.messages ?? []).map((row) => ({
      id: row.id,
      text: row.blocks
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join(''),
    })),
    status: state.runtimeByChatId.chat?.status,
    receiptRevision: (await repository.getReceipt(scope, 'cmd-send'))?.revision,
  };
}

async function statesAfter<T>(
  repository: ChatStateV2Repository,
  steps: readonly ((repository: ChatStateV2Repository) => Promise<unknown>)[],
  look: (repository: ChatStateV2Repository) => Promise<T>,
  first: T,
): Promise<T[]> {
  const states = [first];
  for (const run of steps) {
    await run(repository);
    states.push(await look(repository));
  }
  await repository.drainAll();
  return states;
}
export const referenceStates = (
  at: string,
  format: Format,
): Promise<Observed[]> =>
  statesAfter(
    openAt(at, format),
    STEPS.map(
      ({ mutations, options }) =>
        (repository) =>
          repository.transact(scope, mutations, options),
    ),
    observe,
    {
      revision: 0,
      messages: [],
      status: undefined,
      receiptRevision: undefined,
    },
  );

const isJournal = (path: string): boolean =>
  /(?:^|[/\\])delta-[^/\\]*$/.test(path);
async function journalSizes(at: string): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  for (const path of await readdir(at, { recursive: true }))
    if (isJournal(path)) sizes.set(path, (await stat(join(at, path))).size);
  return sizes;
}

async function crashDuring(
  root: string,
  format: Format,
  boundary: DeltaJournalBoundary,
  steps: readonly ((repository: ChatStateV2Repository) => Promise<unknown>)[],
  beforeLast?: (live: string) => Promise<unknown>,
): Promise<{ live: string; settle: () => Promise<void>; crash: string }> {
  const live = join(root, 'live');
  const crash = join(root, 'crash');
  let last = false;
  let injected = false;
  const repository = openAt(live, format, async (point) => {
    if (injected || !last || point !== boundary) return;
    injected = true;
    await cp(live, crash, { recursive: true });
    throw new Error(`fault:${boundary}`);
  });
  for (const [index, run] of steps.entries()) {
    last = index === steps.length - 1;
    if (last) {
      await beforeLast?.(live);
      await expect(run(repository)).rejects.toThrow(`fault:${boundary}`);
    } else await run(repository);
  }
  expect(injected).toBe(true);
  const settle = async (): Promise<void> => {
    await repository.drainAll();
    await rm(live, { recursive: true, force: true });
    await rename(crash, live);
  };
  return { live, crash, settle };
}

async function expectRecovered(
  live: string,
  { format, step: crashed }: CrashCase,
  expected: readonly Observed[],
  recovered: number,
): Promise<void> {
  const index = STEPS.findIndex(({ id }) => id === crashed);
  let settled: unknown;
  for (const reopening of [1, 2]) {
    const repository = openAt(live, format);
    expect(await observe(repository)).toEqual(expected[recovered]);
    expect(repository.getLifecycle(scope)).toBe('ready');
    expect(await repository.hasMutation(scope, crashed)).toBe(
      recovered > index,
    );
    await repository.drainAll();
    const files = await treeDigests(live, readPopulatedCache);
    if (reopening === 2) expect(files).toEqual(settled);
    settled = files;
  }
  const retried = openAt(live, format);
  const { mutations, options } = STEPS[index];
  expect(await retried.transact(scope, mutations, options)).toMatchObject({
    applied: recovered === index,
    revision: index + 1,
  });
  expect(await observe(retried)).toEqual(expected[index + 1]);
  await retried.drainAll();
}

export async function expectCrashImage(
  root: string,
  crashCase: CrashCase,
  expected: readonly Observed[],
): Promise<void> {
  const { format, step: crashed, boundary, image } = crashCase;
  const index = STEPS.findIndex(({ id }) => id === crashed);
  let confirmed = new Map<string, number>();
  const { live, crash, settle } = await crashDuring(
    root,
    format,
    boundary,
    STEPS.slice(0, index + 1).map(
      ({ mutations, options }) =>
        (repository): Promise<ChatStateCommit> =>
          repository.transact(scope, mutations, options),
    ),
    async (at) => (confirmed = await journalSizes(at)),
  );
  if (image === 'dropped')
    for (const [path, size] of await journalSizes(crash)) {
      const before = confirmed.get(path) ?? 0;
      if (size > before) await truncate(join(crash, path), before);
    }
  await settle();
  await expectRecovered(
    live,
    crashCase,
    expected,
    image === 'dropped' ? index : index + 1,
  );
}

export interface R0KillableWriterHost {
  start(options: {
    at: string;
    pauseStep: string;
    pauseAt: DeltaJournalBoundary;
  }): Promise<{
    send(
      index: number,
    ): Promise<{ step: number; revision: number; applied: boolean }>;
    readonly paused: Promise<string>;
    kill(): Promise<void>;
  }>;
}

export async function expectKilledImage(
  root: string,
  crashCase: CrashCase,
  expected: readonly Observed[],
  host: R0KillableWriterHost,
): Promise<void> {
  const at = join(root, 'killed');
  const index = STEPS.findIndex(({ id }) => id === crashCase.step);
  const writer = await host.start({
    at,
    pauseStep: crashCase.step,
    pauseAt: crashCase.boundary,
  });
  for (let sent = 0; sent < index; sent += 1)
    expect(await writer.send(sent)).toEqual({
      step: sent,
      revision: sent + 1,
      applied: true,
    });
  const pending = writer.send(index);
  pending.catch(() => undefined);
  expect(
    await Promise.race([
      writer.paused,
      pending.then(
        () => 'replied before it was saved',
        () => writer.paused,
      ),
    ]),
  ).toBe(crashCase.boundary);
  await writer.kill();
  await expect(pending).rejects.toThrow(/without replying/);
  await expectRecovered(at, crashCase, expected, index + 1);
}

export async function settledYet(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  for (let turn = 0; turn < 5; turn += 1)
    await new Promise<void>((resolve) => setImmediate(resolve));
  return settled;
}

export function gate(): { wait: Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

export function observeJournalSyncs(events: string[]): void {
  const openFile = fs.open.bind(fs);
  jest
    .spyOn(fs, 'open')
    .mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await openFile(...args);
      if (isJournal(String(args[0]))) {
        const sync = handle.sync.bind(handle);
        handle.sync = async (): Promise<void> => {
          await sync();
          events.push('journal-synced');
        };
      }
      return handle;
    });
}

const DELEGATION_TARGET = {
  kind: 'delegation',
  chatId: 'chat',
  delegationId: 'child',
  runGeneration: 1,
} as const;

function childRow(sequence: number, final: boolean): DelegationChildRow {
  return {
    id: `child-item-${sequence}`,
    role: 'assistant',
    timestamp: sequence,
    blocks: [{ type: 'text', text: `Row ${sequence}` }],
    parentBlockId: 'agent-child',
    delegationSequence: sequence,
    itemRevision: 0,
    final,
  };
}

function stopReceipt(): DelegationTranscriptReceiptEntry {
  const fitted = fitDelegationStopReceipt(
    {
      chatId: 'chat',
      delegationId: 'child',
      runGeneration: 1,
      receiptKind: 'stop',
      key: 'a'.repeat(64),
      requestHash: 'b'.repeat(64),
      operationId: 'abcdef12-3456-7890-abcd-1234567890ab',
      operation: 'stop',
      admittedAt: 3,
    },
    'accepted',
  );
  if (!fitted.ok) throw new Error(fitted.reason);
  return fitted.entry;
}

const AGENT = { chatId: 'chat', delegationId: 'child', runGeneration: 1 };
const LAUNCH = createChat([text('delegated-agent-child', 'Launching')]);
const DELEGATION_STEPS: readonly {
  id: string;
  run: (repository: ChatStateV2Repository) => Promise<unknown>;
}[] = [
  {
    id: 'create',
    run: (repository) =>
      repository.transact(scope, LAUNCH.mutations, LAUNCH.options),
  },
  {
    id: 'register',
    run: (repository) =>
      repository.registerGeneration(scope, {
        ...AGENT,
        createdAt: 1,
        store: 'stream',
        origin: { kind: 'launch', anchorMessageId: 'delegated-agent-child' },
        executionMode: 'background',
      }),
  },
  {
    id: 'open',
    run: (repository) => repository.openChildStream(scope, DELEGATION_TARGET),
  },
  {
    id: 'rows',
    run: (repository) =>
      repository.commitChildStream(scope, DELEGATION_TARGET, 'rows-1', [
        childRow(1, true),
        childRow(2, false),
      ]),
  },
  {
    id: 'settle',
    run: (repository) =>
      repository.settleDelegationResult(scope, {
        target: DELEGATION_TARGET,
        settlementKey: 'settle-1',
        resultIndex: 1,
        outcome: { status: 'completed', finishedAt: 2 },
        finalChanges: [],
        answer: { role: 'final', text: 'Done.' },
        openRows: 'finalize',
      }),
  },
  {
    id: 'receipt',
    run: (repository) =>
      repository.appendDelegationReceipt(scope, stopReceipt()),
  },
  {
    id: 'flush',
    run: (repository) => repository.flushScope(scope),
  },
];

interface DelegationCrashCase {
  step: string;
  boundary: DeltaJournalBoundary;
  durable: boolean;
}
export const delegationCrashCases = (): DelegationCrashCase[] => [
  { step: 'settle', boundary: 'registry-answer-published', durable: false },
  { step: 'settle', boundary: 'finalize-artifact', durable: false },
  { step: 'settle', boundary: 'finalize-journal', durable: false },
  { step: 'settle', boundary: 'registry-settle-admitted', durable: true },
  { step: 'receipt', boundary: 'receipt-effect', durable: false },
  {
    step: 'flush',
    boundary: 'checkpoint-child-append-prepared',
    durable: true,
  },
  { step: 'flush', boundary: 'finalize-checkpoint', durable: true },
];

export interface DelegationObserved {
  revision: number;
  registered: boolean;
  result: { settlementKey: string; status: string; answer: string } | undefined;
  receipt: string | undefined;
  rows: { id: string; itemRevision: number; final: boolean }[];
}

async function observeDelegation(
  repository: ChatStateV2Repository,
): Promise<DelegationObserved> {
  const result = await repository.resultByGeneration(scope, AGENT);
  const receipt = await repository.receipt(scope, {
    chatId: 'chat',
    receiptKind: 'stop',
    key: 'a'.repeat(64),
  });
  const descriptor = await repository.getChildStreamState(
    scope,
    DELEGATION_TARGET,
  );
  const page = descriptor
    ? await repository.getChildStreamPage(
        scope,
        DELEGATION_TARGET,
        descriptor.streamRevision,
      )
    : undefined;
  return {
    revision: await repository.getRevision(scope),
    registered: (await repository.generation(scope, AGENT)) !== undefined,
    result: result && {
      settlementKey: result.settlementKey,
      status: result.outcome.status,
      answer: result.answer.kind,
    },
    receipt: receipt?.receiptKind,
    rows: (page?.rows ?? []).map((row) => ({
      id: row.id,
      itemRevision: row.itemRevision,
      final: row.final,
    })),
  };
}

export const delegationReferenceStates = (
  at: string,
): Promise<DelegationObserved[]> =>
  statesAfter(
    openAt(at, 'format 4'),
    DELEGATION_STEPS.map(({ run }) => run),
    observeDelegation,
    {
      revision: 0,
      registered: false,
      result: undefined,
      receipt: undefined,
      rows: [],
    },
  );

export async function expectDelegationCrashImage(
  root: string,
  { step: crashed, boundary, durable }: DelegationCrashCase,
  expected: readonly DelegationObserved[],
): Promise<void> {
  const index = DELEGATION_STEPS.findIndex(({ id }) => id === crashed);
  const { live, settle } = await crashDuring(
    root,
    'format 4',
    boundary,
    DELEGATION_STEPS.slice(0, index + 1).map(({ run }) => run),
  );
  await settle();
  let settled: Record<string, string> = {};
  for (const reopening of [1, 2, 3]) {
    const repository = openAt(live, 'format 4');
    expect(await observeDelegation(repository)).toEqual(
      expected[durable ? index + 1 : index],
    );
    expect(repository.getLifecycle(scope)).toBe('ready');
    await repository.drainAll();
    const files = await treeDigests(
      live,
      (path) =>
        readPopulatedCache(path) || path.endsWith('/registry.index.json'),
    );
    if (reopening > 1) expect(settled).toMatchObject(files);
    const reclaimed = Object.keys(settled).filter((path) => !(path in files));
    if (durable || reopening === 3) expect(reclaimed).toEqual([]);
    for (const path of reclaimed)
      expect(path).toMatch(/\/transcripts\/tool-output\/chat\/[^/]+\.txt$/);
    settled = files;
  }
  const retried = openAt(live, 'format 4');
  await DELEGATION_STEPS[index].run(retried);
  expect(await observeDelegation(retried)).toEqual(expected[index + 1]);
}
