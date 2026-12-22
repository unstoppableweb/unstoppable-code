/**
 * The CAN-4475 R0 chat commit workload and its crash images (CAN-7176),
 * shared by the in-app suites and, later, the daemon writer's own pass.
 *
 * A fixed five-step workload (create, a receipt-bearing send, two
 * journal-only stream records, and the turn's end with its checkpoint) runs
 * against a real repository. A crash case stops it at one delta journal
 * boundary of one step, images the scope, and reopens the image.
 */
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
import { join, relative } from 'node:path';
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
import type { DeltaJournalBoundary } from '../../lib/chat-delta-journal/writer';
import type {
  ChatStateV2Repository,
  ChatStateV2RepositoryOptions,
} from '../../services/chat-state-v2-repository';
import { readPopulatedCache, treeDigests } from './chat-delta-journal-harness';
import {
  drainOpenRepositories,
  idle,
  repositoryAt,
  streaming,
  text,
  upsert,
} from './chat-delta-journal-scope';

export const scope = { projectId: 'project', worktreeId: 'scope' };

/**
 * The compiled rows less the two chat writer rows, as a host that keeps chats
 * in process reads them: Electron main writes its own chats.
 */
const CHAT_WRITER_ROW_IDS = new Set<string>(CHAT_STORAGE_WRITER_NAMESPACES);
export const IN_PROCESS_CHAT_ROWS = STORAGE_OWNERSHIP.filter(
  ({ id }) => !CHAT_WRITER_ROW_IDS.has(id),
);

export type Format = 'format 3' | 'format 4';
export const FORMATS: Record<Format, ChatStateV2RepositoryOptions> = {
  'format 3': {},
  'format 4': {
    enableFormat4: true,
    deltaJournalIncrementalStreamMetadata: true,
  },
};

export interface Step {
  id: string;
  mutations: ChatCoreMutation[];
  options: ChatMutationOptions;
}

/** Revision after step i is i + 1. */
export const STEPS: readonly Step[] = [
  {
    id: 'create',
    mutations: [
      {
        type: 'tab.created',
        tab: {
          id: 'chat',
          title: 'Chat',
          createdAt: '2026-11-17',
          messages: [],
        },
      },
    ],
    options: {
      source: 'renderer-command',
      mutationId: 'create',
      chatIds: ['chat'],
    },
  },
  {
    id: 'send',
    mutations: [
      streaming('chat', 'prompt'),
      upsert('chat', text('prompt', 'Hello', 'user')),
    ],
    options: {
      source: 'renderer-command',
      mutationId: 'send',
      commandResult: {
        commandId: 'cmd-send',
        outcome: 'applied',
        messageId: 'prompt',
      },
    },
  },
  {
    id: 'stream-1',
    mutations: [upsert('chat', text('answer', 'Part'))],
    options: { source: 'provider', mutationId: 'stream-1' },
  },
  {
    id: 'stream-2',
    mutations: [upsert('chat', text('answer', 'Part and more'))],
    options: { source: 'provider', mutationId: 'stream-2' },
  },
  {
    id: 'end',
    mutations: [idle('chat')],
    options: { source: 'provider', mutationId: 'end' },
  },
];

export const RECORD = ['record-written', 'record-synced'] as const;
export const CHECKPOINT = {
  'format 3': [
    'checkpoint-transcripts-applied',
    'checkpoint-metadata-staged',
    'checkpoint-publishing-marked',
    'checkpoint-indexes-published',
    'checkpoint-journal-rotated',
    'marker-removed',
  ],
  'format 4': [
    'checkpoint-transcripts-applied',
    'checkpoint-metadata-staged',
    'checkpoint-publishing-marked',
    'checkpoint-descriptors-published',
    'checkpoint-registries-published',
    'checkpoint-catalog-published',
    'checkpoint-indexes-published',
    'checkpoint-journal-rotated',
    'checkpoint-removed-parents',
    'marker-removed',
  ],
} as const satisfies Record<Format, readonly DeltaJournalBoundary[]>;

/**
 * Delegation registry, receipt and child-stream boundaries, crashed by the
 * delegation workload below. Format 4 only: the registry needs its journal.
 */
export const DELEGATION = {
  settle: [
    'registry-answer-published',
    'finalize-artifact',
    'finalize-journal',
    'registry-settle-admitted',
  ],
  receipt: ['receipt-effect'],
  flush: ['checkpoint-child-append-prepared', 'finalize-checkpoint'],
} as const satisfies Record<string, readonly DeltaJournalBoundary[]>;
type DelegationBoundary = (typeof DELEGATION)[keyof typeof DELEGATION][number];

/**
 * Every boundary is either crashed by a workload or names where it is
 * covered, so a boundary added to the writer fails to compile until it is
 * placed.
 */
export const ELSEWHERE: Record<
  Exclude<
    DeltaJournalBoundary,
    | (typeof RECORD)[number]
    | (typeof CHECKPOINT)['format 4'][number]
    | DelegationBoundary
  >,
  string
> = {
  'tail-quarantined': 'recovery only: reached by reopening a dropped image',
  'echo-quarantined': 'recovery only (CAN-6902 final-form echo golden)',
  'tail-truncated': 'recovery only: reached by reopening a dropped image',
  'checkpoint-live-segments-written':
    'large live index only (CAN-9870 chat-delta-journal-replay-equivalence golden)',
  'catalog-temp-written': 'promotion (format 4 promotion qualification)',
  'catalog-temp-synced': 'promotion (format 4 promotion qualification)',
  'segment-temp-written': 'promotion (format 4 promotion qualification)',
  'segment-temp-synced': 'promotion (format 4 promotion qualification)',
  'segment-renamed': 'promotion (format 4 promotion qualification)',
  'segment-directory-synced': 'promotion (format 4 promotion qualification)',
  'manifest-published': 'promotion (format 4 promotion qualification)',
  'manifest-temp-written': 'promotion (format 4 promotion qualification)',
  'manifest-temp-synced': 'promotion (format 4 promotion qualification)',
  'manifest-directory-synced': 'promotion (format 4 promotion qualification)',
  'writer-reopened': 'promotion (format 4 promotion qualification)',
};

/** Boundaries some workload crashes. */
const CRASHED = new Set<string>([
  ...RECORD,
  ...CHECKPOINT['format 4'],
  ...Object.values(DELEGATION).flat(),
]);

export type Image = 'kept' | 'dropped';
export interface CrashCase {
  format: Format;
  step: string;
  boundary: DeltaJournalBoundary;
  image: Image;
}

/**
 * The receipt-bearing send and a journal-only stream record crash at the
 * record boundaries; the turn's end crashes through its checkpoint, which
 * folds every pending record. Only record-written has unsynced journal bytes
 * to drop.
 */
export function crashCases(format: Format): CrashCase[] {
  const result: CrashCase[] = [];
  for (const step of ['send', 'stream-2'])
    for (const boundary of RECORD) {
      result.push({ format, step, boundary, image: 'kept' });
      if (boundary === 'record-written')
        result.push({ format, step, boundary, image: 'dropped' });
    }
  for (const boundary of CHECKPOINT[format])
    result.push({ format, step: 'end', boundary, image: 'kept' });
  return result;
}

/**
 * How each format 4 boundary of a kept crash case is proven against a writer
 * in its own process: SIGKILLed there by the always-run golden, or proven by
 * the image copy alone. A SIGKILL keeps the page cache, so a dropped image
 * (lost unsynced bytes) has no killed counterpart. Each record boundary is
 * killed; the turn's end is killed at its last checkpoint boundary only, to
 * bound the golden's runtime. A boundary added to RECORD or to format 4's
 * CHECKPOINT fails to compile until it is placed here. In-app SIGKILL, POSIX.
 */
export const KILLED_PROOF: Record<
  (typeof RECORD)[number] | (typeof CHECKPOINT)['format 4'][number],
  'killed' | 'image copy only'
> = {
  'record-written': 'killed',
  'record-synced': 'killed',
  'checkpoint-transcripts-applied': 'image copy only',
  'checkpoint-metadata-staged': 'image copy only',
  'checkpoint-publishing-marked': 'image copy only',
  'checkpoint-descriptors-published': 'image copy only',
  'checkpoint-registries-published': 'image copy only',
  'checkpoint-catalog-published': 'image copy only',
  'checkpoint-indexes-published': 'image copy only',
  'checkpoint-journal-rotated': 'image copy only',
  'checkpoint-removed-parents': 'image copy only',
  'marker-removed': 'killed',
};

/** Every kept format 4 crash case, each a candidate for a killed writer. */
export function keptCrashCases(): CrashCase[] {
  return crashCases('format 4').filter((crash) => crash.image === 'kept');
}

function isKilledProofBoundary(
  boundary: string,
): boundary is keyof typeof KILLED_PROOF {
  return Object.hasOwn(KILLED_PROOF, boundary);
}

/** How a kept format 4 crash case is proven, or undefined if unplaced. */
export function killedProof(
  crash: CrashCase,
): (typeof KILLED_PROOF)[keyof typeof KILLED_PROOF] | undefined {
  return isKilledProofBoundary(crash.boundary)
    ? KILLED_PROOF[crash.boundary]
    : undefined;
}

/** The kept format 4 crash cases the always-run golden kills a writer at. */
export function killedCrashCases(): CrashCase[] {
  return keptCrashCases().filter((crash) => killedProof(crash) === 'killed');
}

export interface Observed {
  revision: number;
  messages: { id: string; text: string }[];
  status: string | undefined;
  receiptRevision: number | undefined;
}

/**
 * The writer the crash workload drives. The in-app host binds the desktop
 * repository; the daemon writer's pass supplies a host that drives the daemon
 * over a client session instead.
 */
export interface R0Writer {
  command(step: Step): Promise<{ applied: boolean; revision: number }>;
  observe(): Promise<Observed>;
  holds(mutationId: string): Promise<boolean>;
  lifecycle(): ReturnType<ChatStateV2Repository['getLifecycle']>;
  drain(): Promise<void>;
}

export interface R0WriterHost {
  open(
    at: string,
    format: Format,
    onBoundary?: (point: DeltaJournalBoundary) => Promise<void>,
  ): R0Writer;
}

export const inAppWriterHost: R0WriterHost = {
  open(at, format, onBoundary) {
    const repository = openAt(at, format, onBoundary);
    return {
      command: (step) =>
        repository.transact(scope, step.mutations, step.options),
      observe: () => observe(repository),
      holds: (mutationId) => repository.hasMutation(scope, mutationId),
      lifecycle: () => repository.getLifecycle(scope),
      drain: () => repository.drainAll(),
    };
  },
};

/** A fresh data root per test, with every repository drained after it. */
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
    // Main builds its chat queue only while chats stay in process (CAN-6995).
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
  onBoundary?: (point: DeltaJournalBoundary) => Promise<void>,
): ChatStateV2Repository {
  return repositoryAt(at, {
    // CAN-6995: R0 qualifies the in-app writer, which writes chats only on a
    // host that keeps them in process; the compiled rows hand them to
    // core-daemon, whose R0 golden is core-daemon's own.
    ownershipRows: IN_PROCESS_CHAT_ROWS,
    ...FORMATS[format],
    deltaJournalIdleCheckpointMs: 60_000,
    ...(onBoundary ? { deltaJournalOnBoundary: onBoundary } : {}),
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

/** The no-crash state after each revision (index = revision). */
export async function referenceStates(
  at: string,
  format: Format,
  host: R0WriterHost = inAppWriterHost,
): Promise<Observed[]> {
  const writer = host.open(at, format);
  const states: Observed[] = [
    {
      revision: 0,
      messages: [],
      status: undefined,
      receiptRevision: undefined,
    },
  ];
  for (const step of STEPS) {
    await writer.command(step);
    states.push(await writer.observe());
  }
  await writer.drain();
  return states;
}

async function* files(directory: string): AsyncGenerator<string> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else if (entry.isFile()) yield path;
  }
}

function isJournal(path: string): boolean {
  return /(?:^|[/\\])delta-[^/\\]*$/.test(path);
}

/** Delta journal files under `at`, by path relative to it, with their sizes. */
async function journalSizes(at: string): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  for await (const path of files(at))
    if (isJournal(path)) sizes.set(relative(at, path), (await stat(path)).size);
  return sizes;
}

/**
 * Every boundary the crash cases name is reached at its step, and every
 * boundary the workload reaches is crashed or placed in {@link ELSEWHERE}.
 */
export async function expectCoverage(
  at: string,
  format: Format,
  host: R0WriterHost = inAppWriterHost,
): Promise<void> {
  const hits: { step: string; point: DeltaJournalBoundary }[] = [];
  let current = '';
  const writer = host.open(at, format, (point) => {
    hits.push({ step: current, point });
    return Promise.resolve();
  });
  for (const step of STEPS) {
    current = step.id;
    await writer.command(step);
  }
  for (const crash of crashCases(format))
    expect(hits).toContainEqual({ step: crash.step, point: crash.boundary });
  for (const { point } of hits)
    expect(CRASHED.has(point) || point in ELSEWHERE).toBe(true);
}

/**
 * Runs the workload to the crash, images the scope at the boundary, and
 * proves the image: acknowledged commands survive, the in-flight one is
 * wholly present or absent, a second reopen changes no byte, and a retry
 * of the in-flight step reaches the no-crash state.
 */
export async function expectCrashImage(
  root: string,
  { format, step: crashStep, boundary, image }: CrashCase,
  expected: readonly Observed[],
  host: R0WriterHost = inAppWriterHost,
): Promise<void> {
  const live = join(root, 'live');
  const crash = join(root, 'crash');
  const stepIndex = STEPS.findIndex((step) => step.id === crashStep);
  let current = '';
  let injected = false;
  let sizesAtStepStart = new Map<string, number>();
  const writer = host.open(live, format, async (point) => {
    if (injected || current !== crashStep || point !== boundary) return;
    injected = true;
    await cp(live, crash, { recursive: true });
    throw new Error(`fault:${boundary}`);
  });

  let acknowledged = 0;
  for (const step of STEPS.slice(0, stepIndex + 1)) {
    current = step.id;
    if (step.id === crashStep) {
      sizesAtStepStart = await journalSizes(live);
      await expect(writer.command(step)).rejects.toThrow(`fault:${boundary}`);
    } else {
      acknowledged = (await writer.command(step)).revision;
    }
  }
  expect(injected).toBe(true);
  expect(acknowledged).toBe(stepIndex);

  if (image === 'dropped')
    for (const [path, size] of await journalSizes(crash)) {
      const before = sizesAtStepStart.get(path) ?? 0;
      if (size > before) await truncate(join(crash, path), before);
    }
  // The crashed process is gone; its image reopens where it was written,
  // since format 4 checkpoint markers name absolute paths.
  await writer.drain().catch(() => undefined);
  await rm(live, { recursive: true, force: true });
  await rename(crash, live);

  // A dropped image loses the in-flight record. A kept image holds it whole:
  // complete at record-written, durable from record-synced on.
  const recovered = image === 'dropped' ? acknowledged : acknowledged + 1;
  const first = host.open(live, format);
  expect(await first.observe()).toEqual(expected[recovered]);
  expect(first.lifecycle()).toBe('ready');
  expect(await first.holds(crashStep)).toBe(recovered > acknowledged);
  await first.drain();
  const settled = await treeDigests(live, readPopulatedCache);

  const second = host.open(live, format);
  expect(await second.observe()).toEqual(expected[recovered]);
  await second.drain();
  expect(await treeDigests(live, readPopulatedCache)).toEqual(settled);

  const retried = host.open(live, format);
  const commit = await retried.command(STEPS[stepIndex]);
  expect(commit.applied).toBe(recovered === acknowledged);
  expect(commit.revision).toBe(acknowledged + 1);
  expect(await retried.observe()).toEqual(expected[acknowledged + 1]);
}

/** A writer in its own process, driven step by step and killed with SIGKILL. */
export interface R0KillableWriter {
  /** Sends step `index`; resolves with its reply, rejects if the writer dies first. */
  send(
    index: number,
  ): Promise<{ step: number; revision: number; applied: boolean }>;
  /** Resolves with the boundary once the writer pauses there. */
  readonly paused: Promise<string>;
  /** SIGKILLs the writer and waits for it to exit. */
  kill(): Promise<void>;
}

/** Starts a format 4 writer over `at` that pauses at one step's boundary. */
export interface R0KillableWriterHost {
  start(options: {
    at: string;
    pauseStep: string;
    pauseAt: DeltaJournalBoundary;
  }): Promise<R0KillableWriter>;
}

/**
 * Runs the workload through a writer in its own process, pauses it at the
 * case's boundary, SIGKILLs it there and reopens what it left on disk. A kept
 * image is the state a SIGKILL leaves: the in-flight step was never
 * acknowledged, yet its bytes reached the file, so it reopens whole. The
 * reopened scope holds every acknowledged step and the in-flight one, a
 * second reopen changes no byte, and a same-key retry is already applied.
 */
export async function expectKilledImage(
  root: string,
  crash: CrashCase,
  expected: readonly Observed[],
  killed: R0KillableWriterHost,
  reopen: R0WriterHost = inAppWriterHost,
): Promise<void> {
  expect(crash).toMatchObject({ format: 'format 4', image: 'kept' });
  const live = join(root, 'killed');
  const stepIndex = STEPS.findIndex((step) => step.id === crash.step);
  expect(stepIndex).toBeGreaterThan(0);
  const writer = await killed.start({
    at: live,
    pauseStep: crash.step,
    pauseAt: crash.boundary,
  });
  let acknowledged = 0;
  for (let index = 0; index < stepIndex; index += 1) {
    const reply = await writer.send(index);
    expect(reply).toEqual({ step: index, revision: index + 1, applied: true });
    acknowledged = reply.revision;
  }
  expect(acknowledged).toBe(stepIndex);
  const pending = writer.send(stepIndex);
  pending.catch(() => undefined);
  const repliedFirst = pending.then(
    (reply): never => {
      throw new Error(
        `${crash.step} replied at revision ${reply.revision} before pausing at ${crash.boundary}`,
      );
    },
    (): Promise<never> => new Promise<never>(() => undefined),
  );
  expect(await Promise.race([writer.paused, repliedFirst])).toBe(
    crash.boundary,
  );
  await writer.kill();
  await expect(pending).rejects.toThrow(/without replying/);

  const recovered = acknowledged + 1;
  const first = reopen.open(live, 'format 4');
  expect(await first.observe()).toEqual(expected[recovered]);
  expect(first.lifecycle()).toBe('ready');
  expect(await first.holds(crash.step)).toBe(true);
  await first.drain();
  const settled = await treeDigests(live, readPopulatedCache);

  const second = reopen.open(live, 'format 4');
  expect(await second.observe()).toEqual(expected[recovered]);
  await second.drain();
  expect(await treeDigests(live, readPopulatedCache)).toEqual(settled);

  const retried = reopen.open(live, 'format 4');
  const commit = await retried.command(STEPS[stepIndex]);
  expect(commit.applied).toBe(false);
  expect(commit.revision).toBe(recovered);
  expect(await retried.observe()).toEqual(expected[recovered]);
  await retried.drain();
}

/** Whether `promise` settles once pending I/O callbacks have run. */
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

export interface Gate {
  wait: Promise<void>;
  open: () => void;
}

export function gate(): Gate {
  let open = (): void => undefined;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

/**
 * Records `journal-synced` each time a delta journal file's `sync()`
 * completes, through the module object the writer opens files with.
 */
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

/**
 * Derived files whose bytes follow read history: turn pages, and the
 * delegation registry locator, which a load rebuilds whenever it is stale.
 */
function derivedFile(relativePath: string): boolean {
  return (
    readPopulatedCache(relativePath) ||
    relativePath.endsWith('/registry.index.json')
  );
}

/** The delegated run the delegation workload settles. */
export const DELEGATION_TARGET = {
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

export interface DelegationStep {
  id: string;
  run: (repository: ChatStateV2Repository) => Promise<unknown>;
}

/**
 * A delegated run from launch to its checkpoint: the chat with its launch
 * card, the run's registration and child stream, one final and one open
 * child row, a settle that publishes an answer body and finalizes the open
 * row, a stop receipt, and the checkpoint that appends the child stream.
 */
export const DELEGATION_STEPS: readonly DelegationStep[] = [
  {
    id: 'create',
    run: (repository) =>
      repository.transact(
        scope,
        [
          {
            type: 'tab.created',
            tab: {
              id: 'chat',
              title: 'Chat',
              createdAt: '2026-11-17',
              messages: [
                {
                  id: 'delegated-agent-child',
                  role: 'assistant',
                  timestamp: 1,
                  blocks: [{ type: 'text', text: 'Launching' }],
                },
              ],
            },
          },
        ],
        { source: 'renderer-command', mutationId: 'create', chatIds: ['chat'] },
      ),
  },
  {
    id: 'register',
    run: (repository) =>
      repository.registerGeneration(scope, {
        chatId: 'chat',
        delegationId: 'child',
        runGeneration: 1,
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

export interface DelegationCrashCase {
  step: keyof typeof DELEGATION;
  boundary: DelegationBoundary;
  /** Whether the crashed step's journal record was durable at the crash. */
  durable: boolean;
}

/**
 * Settle and receipt boundaries before the record is written leave the step
 * absent; settle admission follows the synced record. The checkpoint folds
 * records that were already durable, so its boundaries change no state.
 */
export function delegationCrashCases(): DelegationCrashCase[] {
  return (
    Object.entries(DELEGATION) as [
      keyof typeof DELEGATION,
      readonly DelegationBoundary[],
    ][]
  ).flatMap(([step, boundaries]) =>
    boundaries.map((boundary) => ({
      step,
      boundary,
      durable: boundary === 'registry-settle-admitted' || step === 'flush',
    })),
  );
}

export interface DelegationObserved {
  revision: number;
  registered: boolean;
  result: { settlementKey: string; status: string; answer: string } | undefined;
  receipt: string | undefined;
  rows: { id: string; itemRevision: number; final: boolean }[];
}

export async function observeDelegation(
  repository: ChatStateV2Repository,
): Promise<DelegationObserved> {
  const identity = {
    chatId: 'chat',
    delegationId: 'child',
    runGeneration: 1,
  };
  const result = await repository.resultByGeneration(scope, identity);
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
    registered: (await repository.generation(scope, identity)) !== undefined,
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

/** The no-crash state after each delegation step (index = step count). */
export async function delegationReferenceStates(
  at: string,
): Promise<DelegationObserved[]> {
  const repository = openAt(at, 'format 4');
  // The registry refuses reads for a chat the scope doesn't have yet.
  const states: DelegationObserved[] = [
    {
      revision: 0,
      registered: false,
      result: undefined,
      receipt: undefined,
      rows: [],
    },
  ];
  for (const step of DELEGATION_STEPS) {
    await step.run(repository);
    states.push(await observeDelegation(repository));
  }
  await repository.drainAll();
  return states;
}

/**
 * Every delegation boundary is reached at the step its crash case names,
 * and every boundary the delegation workload reaches is crashed or placed.
 */
export async function expectDelegationCoverage(at: string): Promise<void> {
  const hits: { step: string; point: DeltaJournalBoundary }[] = [];
  let current = '';
  const repository = openAt(at, 'format 4', (point) => {
    hits.push({ step: current, point });
    return Promise.resolve();
  });
  for (const step of DELEGATION_STEPS) {
    current = step.id;
    await step.run(repository);
  }
  for (const crash of delegationCrashCases())
    expect(hits).toContainEqual({ step: crash.step, point: crash.boundary });
  for (const { point } of hits)
    expect(CRASHED.has(point) || point in ELSEWHERE).toBe(true);
}

/**
 * Runs the delegation workload to the crash, images the scope at the
 * boundary, and proves the image: every acknowledged step survives, the
 * in-flight step is wholly present or absent, the second reopen only
 * reclaims an unreferenced answer body and later reopens change no byte,
 * and a retry of the in-flight step reaches the no-crash state.
 */
export async function expectDelegationCrashImage(
  root: string,
  { step: crashStep, boundary, durable }: DelegationCrashCase,
  expected: readonly DelegationObserved[],
): Promise<void> {
  const live = join(root, 'live');
  const crash = join(root, 'crash');
  const stepIndex = DELEGATION_STEPS.findIndex((step) => step.id === crashStep);
  let current = '';
  let injected = false;
  const repository = openAt(live, 'format 4', async (point) => {
    if (injected || current !== crashStep || point !== boundary) return;
    injected = true;
    await cp(live, crash, { recursive: true });
    throw new Error(`fault:${boundary}`);
  });
  for (const step of DELEGATION_STEPS.slice(0, stepIndex + 1)) {
    current = step.id;
    if (step.id === crashStep)
      await expect(step.run(repository)).rejects.toThrow(`fault:${boundary}`);
    else await step.run(repository);
  }
  expect(injected).toBe(true);
  await repository.drainAll().catch(() => undefined);
  await rm(live, { recursive: true, force: true });
  await rename(crash, live);

  const recovered = durable ? stepIndex + 1 : stepIndex;
  const first = openAt(live, 'format 4');
  expect(await observeDelegation(first)).toEqual(expected[recovered]);
  expect(first.getLifecycle(scope)).toBe('ready');
  await first.drainAll();
  const afterFirst = await treeDigests(live, derivedFile);

  const second = openAt(live, 'format 4');
  expect(await observeDelegation(second)).toEqual(expected[recovered]);
  await second.drainAll();
  const settled = await treeDigests(live, derivedFile);
  // The second open reclaims the answer body a crashed settle wrote before
  // its record, and changes nothing else.
  for (const [path, digest] of Object.entries(settled))
    expect(afterFirst[path]).toBe(digest);
  const reclaimed = Object.keys(afterFirst).filter(
    (path) => !(path in settled),
  );
  if (durable) expect(reclaimed).toEqual([]);
  for (const path of reclaimed)
    expect(path).toMatch(/\/transcripts\/tool-output\/chat\/[^/]+\.txt$/);

  const third = openAt(live, 'format 4');
  expect(await observeDelegation(third)).toEqual(expected[recovered]);
  await third.drainAll();
  expect(await treeDigests(live, derivedFile)).toEqual(settled);

  const retried = openAt(live, 'format 4');
  await DELEGATION_STEPS[stepIndex].run(retried);
  expect(await observeDelegation(retried)).toEqual(expected[stepIndex + 1]);
}
