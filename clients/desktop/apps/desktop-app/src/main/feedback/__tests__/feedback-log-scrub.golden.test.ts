import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type * as FileSystem from 'node:fs/promises';
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  symlink,
  truncate,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { Readable } from 'node:stream';
import { open as openZip, type Entry } from 'yauzl';
import { BRAND } from '@canopy/brand/current';
import {
  chatEventBacklogMemoryReading,
  chatEventBacklogObserver,
  chatEventBacklogTestExports,
  noteChatEventBacklogCapped,
} from '@canopy/core-runtime/node/heap-guard/chat-event-backlog';
import { deriveWorktreeUuid } from '@canopy/core-runtime/node/w5/worktree-identity';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { toAppError } from '@canopy/protocol/app-errors';
import { FeedbackDiagnosticsTooLargeError } from '@canopy/protocol/feedback-report';
import type { MainLogFlushResult } from '../../lib/async-main-log-sink';

const mockHistorySession = jest.fn<
  Promise<ReturnType<typeof historyDaemonForGolden>>,
  []
>();
jest.mock('../../canopy-runtime/daemon-chat-session', () => ({
  ...jest.requireActual<object>('../../canopy-runtime/daemon-chat-session'),
  openDaemonChatSession: (): ReturnType<typeof mockHistorySession> =>
    mockHistorySession(),
}));
const mockSystem = { name: 'linux' };
const mockPaths: Record<string, string> = { logs: '', crashDumps: '', exe: '' };
jest.mock('electron', () => ({
  app: {
    getPath: (name: string): string => mockPaths[name] ?? tmpdir(),
    getVersion: (): string => '0.0.0-test',
    isPackaged: false,
  },
  BrowserWindow: { getAllWindows: (): never[] => [] },
}));
jest.mock('@canopy/core-platform', () => ({
  ...jest.requireActual<object>('@canopy/core-platform'),
  hostPlatformOperatingSystem: (): string => mockSystem.name,
}));
jest.mock('../../ipc/app-error-policy', () => ({
  ipcShowsRawErrorDetail: (): boolean => false,
}));
const mockReadHookRunHistory = jest.fn<Promise<unknown[]>, [unknown]>();
jest.mock('../../canopy-runtime/daemon-hooks-route', () => ({
  readHookRunHistoryInDaemon: (request: unknown): Promise<unknown[]> =>
    mockReadHookRunHistory(request),
}));
const mockCloudRequests: { path: string; body?: unknown }[] = [];
jest.mock('../../canopy-cloud/client', () => ({
  ...jest.requireActual<object>('../../canopy-cloud/client'),
  resolveCanopyCloudCredentialContext: (): Promise<object> =>
    Promise.resolve({}),
  requestCanopyCloudJson: (
    path: string,
    { body }: { body?: string },
  ): Promise<unknown> => {
    mockCloudRequests.push({ path, ...(body && { body: JSON.parse(body) }) });
    return Promise.resolve({
      ok: true,
      reportId: 'report-1',
      uploadUrl: 'https://uploads.invalid/report-1.zip',
      filePath: 'reports/report-1.zip',
    });
  },
}));
jest.mock('../../lib/main-process-logging', () => ({
  ...jest.requireActual<object>('../../lib/main-process-logging'),
  flushMainProcessLogging: (): Promise<MainLogFlushResult> =>
    Promise.resolve({
      throughSequence: 0,
      writtenRecords: 0,
      failedRecords: 0,
      droppedRecords: 0,
      failedGapNotices: 0,
    }),
}));

import { createDesktopFeedbackReportClient } from '../../../renderer/src/client/feedback-report-client';
import { historyDaemonForGolden } from '../../__tests__/helpers/chat-history-daemon';
import { getCrashReports } from '../../crash-reports';
import { CRASH_REPORT_DECISIONS_FILE } from '../../crash-reports/crash-reports';
import { toIpcRejection } from '../../ipc/app-error-rejection';
import { TSX_EXEC_ARGV } from '../../ledger/__tests__/fixtures/tsx-worker-threads';
import { generateUniqueAnimalName } from '../../lib/animals';
import {
  getAgentObservabilityAppEventsDayFilePath,
  getAgentObservabilityAuditDayFilePath,
  getAgentObservabilitySessionEventsDayFilePath,
  getAgentObservabilitySnapshotPath,
  getDataDir,
  getWorkspaceScriptRunDir,
  getWorktreeDataDir,
  w5RecordReadPaths,
} from '../../lib/paths';
import { createMemoryLog } from '../../memory-log/memory-log';
import {
  FeedbackArchiveSizeLimitError,
  FeedbackBundleBuilder,
  MAX_FEEDBACK_MANIFEST_BYTES,
} from '../feedback-archive';
import { feedbackLogsForTests } from '../feedback-bundle';
import { includeStandaloneChatHistory } from '../feedback-history';
import {
  createFeedbackScrub,
  feedbackScrubForTests,
  withheldIfCredential,
  type FeedbackScrubMode,
} from '../feedback-scrub';
import {
  prepareFeedbackDiagnostics,
  releaseFeedbackDiagnostics,
} from '../feedback-snapshots';
import { submitFeedback } from '../feedback-submit';

const including = (...items: unknown[]): unknown =>
  expect.arrayContaining(items);

const MEMORY_LOG = `system-logs/${BRAND.internalName}-ui/memory.log`;
const KiB = 1024;
const MiB = 1024 * KiB;
const LINE_LIMIT = 256 * KiB;
const ESC = '\u001b';
const BEL = '\u0007';
const AT = '2026-11-23T00:00:00.000Z';
const WORKSPACE = 'ws-feedback';
const WORKTREE = 'wt-feedback';
const SELECTION = [{ workspaceId: WORKSPACE, worktreeIds: [WORKTREE] }];
const MANIFEST: Parameters<FeedbackBundleBuilder['addManifest']>[0] = {
  version: 1,
  preparedAt: AT,
  description: 'log scrub golden',
  area: 'overview',
  workspaceSelections: [],
  chatProjectIds: [],
  includeChatDetails: false,
  includePipelineExecutions: false,
  app: {
    version: '0.0.0-test',
    runtimeMode: 'dev',
    platform: 'linux',
    arch: 'arm64',
    electron: undefined,
    node: process.versions.node,
  },
  machine: {
    hostname: 'golden',
    osType: 'Linux',
    osRelease: '0',
    osVersion: '0',
    totalMemoryBytes: 0,
    cpuCount: 1,
  },
  modelHarnessAssignments: {
    persistenceSchemaVersion: 1,
    revision: 0,
    assignments: {},
  },
};

const VALUE = 'Z9x8C7v6B5n4';
const PASSWORD = `pass${'word'}`;
const FAKES = {
  githubPat: `github${'_pat_'}${VALUE.repeat(2)}`,
  githubToken: `gh${'p_'}${VALUE.repeat(3)}`,
  slackToken: `xox${'b-'}2468-${VALUE}`,
  npmToken: `npm${'_'}${VALUE.repeat(3)}`,
  awsKey: `AK${'IA'}J9K8L7M6N5P4Q3R2`,
  apiKey: `s${'k-'}${VALUE.repeat(2)}`,
  authHeader: `Authori${'zation'}: Basic ${VALUE}`,
  bearer: `Bear${'er'} ${VALUE.repeat(2)}`,
  assignment: `${PASSWORD}=${VALUE}`,
  field: `"tok${'en'}": "${VALUE}abcd"`,
  env: `API${'_KEY'}=${VALUE}`,
  url: `postgres://admin:${VALUE}@db.example.test/app`,
  jwt: `ey${'J'}${VALUE}.ey${'J'}${VALUE}.${VALUE}`,
};
const PRIVATE = 'PRIVATE';
const KEY_BODY = ['MIIEvQ' + 'r5S6'.repeat(10), 't7U8'.repeat(12)];
const PEM = [
  `-----BEGIN RSA ${PRIVATE} KEY-----`,
  ...KEY_BODY,
  `-----END RSA ${PRIVATE} KEY-----`,
];
const [HEADER, ...AFTER_HEADER] = PEM;
const KEY_BLOCKS = {
  PEM,
  PGP: [
    `-----BEGIN PGP ${PRIVATE} KEY BLOCK-----`,
    '',
    ...KEY_BODY,
    `-----END PGP ${PRIVATE} KEY BLOCK-----`,
  ],
  SSH2: [
    `---- BEGIN SSH2 ENCRYPTED ${PRIVATE} KEY ----`,
    ...KEY_BODY,
    `---- END SSH2 ENCRYPTED ${PRIVATE} KEY ----`,
  ],
  PuTTY: [
    `PuTTY-User-${'Key'}-File-3: ssh-ed25519`,
    'Encryption: none',
    ...KEY_BODY,
    'Private-MAC: 0f1e2d3c4b5a69788796a5b4c3d2e1f0',
  ],
};
const leaks = (text: string): boolean =>
  [VALUE, FAKES.awsKey, ...KEY_BODY].some((secret) => text.includes(secret));

const ENTRY_WITHHELD =
  'Log entry withheld because it looks like it holds a credential';
const FIELD_WITHHELD = 'Withheld because it looks like it holds a credential';
const FILE_WITHHELD =
  'This file was withheld from the feedback bundle because it looks like it holds a credential.\n';
const RECORD_WITHHELD = { withheld: 'looks like it holds a credential' };
const RECORD_TOO_LONG = { withheld: 'too long to check for credentials' };
const jsonl = (...records: unknown[]): string =>
  records.map((record) => `${JSON.stringify(record)}\n`).join('');
const withheldFile = (path: string): string => {
  const file = basename(path);
  return /\.jsonl?(\.|$)/.test(file)
    ? jsonl({ file, withheld: 'may hold a credential' })
    : `[${file} withheld: may hold a credential]\n`;
};

interface ElectronLogFormat {
  format(input: {
    message: { data: unknown[]; date: Date; level: string };
    logger: object;
    transport: { format: string };
  }): unknown[];
  concatFirstStringElements(input: { data: unknown[] }): unknown[];
}
function logged(level: string, text: string): string {
  const formatter = jest.requireActual<ElectronLogFormat>(
    'electron-log/src/core/transforms/format.js',
  );
  const data = formatter.format({
    message: {
      data: [text],
      date: new Date(2026, 10, 23, 0, 31, 2, 123),
      level,
    },
    logger: {},
    transport: { format: '[{y}-{m}-{d} {h}:{i}:{s}.{ms}] [{level}] {text}' },
  });
  return `${String(formatter.concatFirstStringElements({ data })[0])}\n`;
}
const HEAD = logged('info', 'x').slice(0, -2);

interface Kind {
  mode: FeedbackScrubMode;
  path: string;
  write: (lines: readonly string[]) => string;
  stub: string;
}
const records = (lines: readonly string[]): string =>
  jsonl(...lines.map((text) => ({ text })));
const output = (path: string, write: Kind['write']): Kind => ({
  mode: 'process-output',
  path,
  write,
  stub: withheldFile(path),
});
const TEXT = output('script-runs/wt/run.log', (l) => `${l.join('\n')}\n`);
const LOG: Kind = {
  mode: 'log-entries',
  path: 'logs/main.log',
  write: (lines) => `${HEAD}${lines.join('\n')}\n`,
  stub: FILE_WITHHELD,
};
const JSONL: Kind = {
  mode: 'jsonl-records',
  path: 'diagnostics/events.jsonl',
  write: records,
  stub: jsonl(RECORD_WITHHELD),
};
const SNAPSHOT: Kind = {
  mode: 'json-document',
  path: 'diagnostics/snapshot.json',
  write: (lines) => JSON.stringify({ lines }, null, 1),
  stub: jsonl(RECORD_WITHHELD),
};
const WORKTREES: Kind = {
  mode: 'worktrees-discovery',
  path: 'workspaces/w/worktrees.json',
  write: (lines) =>
    JSON.stringify({ worktrees: [{ id: 'wt', discovery: { lines } }] }),
  stub: jsonl(RECORD_WITHHELD),
};
const RUN_JSON = output('script-runs/wt/run.json', (lines) =>
  JSON.stringify({ lines }, null, 1),
);
const RUN_JSONL = output('executions/e/run.jsonl', records);
const KINDS: readonly (readonly [string, Kind])[] = [
  ['main.log', LOG],
  ['the diagnostics JSONL', JSONL],
  ['the diagnostics snapshot', SNAPSHOT],
  ['worktrees.json', WORKTREES],
  ['a text log', TEXT],
  ['a JSON file', RUN_JSON],
  ['a JSONL file', RUN_JSONL],
  [
    'a binary file',
    output('host/blob.bin', (lines) => `\u0000${lines.join('\n')}\n`),
  ],
];

async function scrubParts(
  { mode, path }: Pick<Kind, 'mode' | 'path'>,
  contents: string | Buffer,
  chunkBytes = 64 * KiB,
  stream = createFeedbackScrub(mode, { path }),
): Promise<Buffer[]> {
  const bytes = Buffer.from(contents);
  const parts: Buffer[] = [];
  for (let start = 0; start < bytes.length; start += chunkBytes)
    parts.push(bytes.subarray(start, start + chunkBytes));
  const out: Buffer[] = [];
  for await (const chunk of Readable.from(parts).pipe(stream)) {
    if (!Buffer.isBuffer(chunk)) throw new TypeError('expected bytes');
    out.push(chunk);
  }
  return out;
}
const scrubbed = async (
  ...args: Parameters<typeof scrubParts>
): Promise<string> => Buffer.concat(await scrubParts(...args)).toString('utf8');

let root: string;
const previousDataDir = process.env.CANOPY_DATA_DIR;
const previousHomeDir = process.env.FEEDBACK_BUNDLE_HOME_DIR_FOR_TEST;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'feedback-log-scrub-'));
  Object.assign(mockPaths, {
    logs: join(root, 'logs'),
    crashDumps: join(root, 'crash-dumps'),
    exe: join(root, 'app', 'Canopy'),
  });
  mockCloudRequests.length = 0;
  process.env.CANOPY_DATA_DIR = join(root, 'data');
  process.env.FEEDBACK_BUNDLE_HOME_DIR_FOR_TEST = join(root, 'home');
  resetResolvedCanopyDataDirForTests();
  mockReadHookRunHistory.mockReset().mockResolvedValue([]);
});

afterEach(async () => {
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  if (previousHomeDir === undefined)
    delete process.env.FEEDBACK_BUNDLE_HOME_DIR_FOR_TEST;
  else process.env.FEEDBACK_BUNDLE_HOME_DIR_FOR_TEST = previousHomeDir;
  resetResolvedCanopyDataDirForTests();
  await rm(root, { recursive: true, force: true });
});

async function put(path: string, bytes: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
}
async function sized(path: string, bytes: number): Promise<void> {
  await put(path, '');
  await truncate(path, bytes);
}
const zipPathOf = (path: string): string =>
  relative(getDataDir(), path).split(sep).join('/');

function readZip(path: string): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) =>
    openZip(path, { lazyEntries: true }, (failure, zip) => {
      if (failure || !zip) {
        reject(failure ?? new Error('Bundle could not be opened'));
        return;
      }
      const files = new Map<string, Buffer>();
      zip.on('error', reject);
      zip.on('entry', (item: Entry) =>
        zip.openReadStream(item, (error, stream) => {
          if (error || !stream) {
            reject(error ?? new Error('Bundle entry could not be read'));
            return;
          }
          const chunks: Buffer[] = [];
          stream.on('data', (chunk: Buffer) => chunks.push(chunk));
          stream.on('error', reject);
          stream.on('end', () => {
            files.set(item.fileName, Buffer.concat(chunks));
            zip.readEntry();
          });
        }),
      );
      zip.once('end', () => resolve(files));
      zip.readEntry();
    }),
  );
}
async function bundle(
  collect: (builder: FeedbackBundleBuilder) => Promise<void> | void,
  bounded = false,
): Promise<Map<string, Buffer>> {
  const builder = new FeedbackBundleBuilder(bounded, bounded);
  await collect(builder);
  builder.addManifest(MANIFEST);
  const zipPath = join(root, 'bundle.zip');
  await builder.writeTo(await open(zipPath, 'w'), bounded);
  return readZip(zipPath);
}
const bundledText = (files: Map<string, Buffer>, path: string): string =>
  files.get(path)?.toString('utf8') ?? `${path} is not in the bundle`;
const everything = (files: Map<string, Buffer>): string =>
  Buffer.concat([...files.values()]).toString('utf8');
const workspace = (chats: boolean): Promise<Map<string, Buffer>> =>
  bundle((builder) =>
    feedbackLogsForTests.includeWorkspaceDiagnostics(builder, SELECTION, chats),
  );

describe('credentials in the files a feedback bundle copies', () => {
  const twice = JSON.stringify(JSON.stringify({ [PASSWORD]: VALUE }));
  const dashes = '\\u002d'.repeat(5);
  const escapedHeader = `{"text":"${dashes}BEGIN RSA ${PRIVATE} KEY${dashes}"}`;
  let deepHeader = escapedHeader;
  for (let level = 0; level < 6; level += 1)
    deepHeader = JSON.stringify(deepHeader);
  const token = FAKES.githubToken;
  const HIDDEN: Record<string, readonly string[]> = {
    ...Object.fromEntries(
      Object.entries(FAKES).map(([name, text]) => [name, ['ok', `> ${text}`]]),
    ),
    ...KEY_BLOCKS,
    'a key cut short': PEM.slice(0, -1),
    'a key header in prose': [`error: expected ${HEADER}`, ...AFTER_HEADER],
    'two joined keys': [...PEM.slice(0, -1), `${PEM[3]}${HEADER}`, ...KEY_BODY],
    'a colored key header': [
      `${HEADER.slice(0, 11)}${ESC}[31m${HEADER.slice(11)}${ESC}[0m`,
      ...AFTER_HEADER,
    ],
    'an escaped key header': [`stdout: ${escapedHeader}`, ...AFTER_HEADER],
    'a key header nested very deep': [deepHeader, ...AFTER_HEADER],
    'a color code before a token': [`${ESC}[32mok${ESC}[0m${token}`],
    'a color code inside a token': [
      `${token.slice(0, 2)}${ESC}[1m${token.slice(2)}`,
    ],
    'a color code written as text': [`ok\\u001b[0m${token}`],
    'a progress line': [`Uploading 10%\rUploading 60%\r${token}`],
    'JSON in a string': [twice],
    'JSON in a string in a string': [JSON.stringify(twice)],
    'JSON in a string after a prefix': [`stdout: ${twice}`],
    'a colored JSON line': [
      `${ESC}[32m${JSON.stringify({ content: JSON.stringify({ [PASSWORD]: VALUE }) })}${ESC}[0m`,
    ],
    'a value in a list': [JSON.stringify({ [PASSWORD]: [VALUE] })],
  };

  it.each(KINDS)('never reach %s', async (_name, kind) => {
    const leaked: unknown[] = [];
    for (const [form, lines] of Object.entries(HIDDEN))
      for (const chunkBytes of [7, 64 * KiB]) {
        const out = await scrubbed(kind, kind.write(lines), chunkBytes);
        const whole = kind.mode === 'process-output';
        if (leaks(out) || (whole && out !== kind.stub))
          leaked.push([form, chunkBytes]);
      }
    expect(leaked).toEqual([]);
  });

  const CLEAN = [
    `${ESC}[32m✔${ESC}[39m installed 214 packages in 3.2s`,
    'Downloading [=====>    ] 52%\rDownloading [==========] 100%',
    "src/auth.ts(3,5): error TS2339: Property 'token' does not exist.",
    '  --password <value>  the password to use',
    "Switched to a new branch 'feature/token-refresh'",
    'commit 0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c',
    '#5 [2/4] RUN pnpm install --frozen-lockfile',
    `${ESC}]0;title${BEL}build ok`,
    'bad byte \uFFFD here and \uFFFD\uFFFD there',
  ];
  it.each([
    ...KINDS.map(
      ([name, kind]) =>
        [name, kind, kind.write(Array(300).fill(CLEAN).flat())] as const,
    ),
    ['a log of blank lines', TEXT, '\n'.repeat(192 * KiB)] as const,
    ['many tiny records', JSONL, '{}\n'.repeat(64 * KiB)] as const,
  ])(
    'leave %s without them as written, held in few parts',
    async (_name, kind, text) => {
      const parts = await scrubParts(kind, text, 7);
      expect(Buffer.concat(parts).equals(Buffer.from(text))).toBe(true);
      expect(parts.length).toBeLessThanOrEqual(
        Math.ceil(Buffer.byteLength(text) / (64 * KiB)) + 1,
      );
    },
  );

  it('are replaced one by one in JSON, or with the file when they cannot be placed', async () => {
    const row = (discovery: unknown): string =>
      JSON.stringify({ worktrees: [{ id: 'wt', discovery }] });
    const servers = (error: string): object => ({
      mcpServers: [
        { name: 'a', error },
        { name: 'b', error: 'refused' },
      ],
    });
    const cases: [Kind, string, string][] = [
      [WORKTREES, row(servers(token)), row(servers(FIELD_WITHHELD))],
      [WORKTREES, row({ env: { [PASSWORD]: [VALUE] } }), row(FIELD_WITHHELD)],
      [WORKTREES, `{"broken": ${token}`, withheldFile(WORKTREES.path)],
      [RUN_JSON, `{"a":"${token}","a":"npm run dev"}`, RUN_JSON.stub],
      [RUN_JSON, JSON.stringify({ secret: { value: VALUE } }), RUN_JSON.stub],
    ];
    for (const [kind, text, expected] of cases)
      expect(await scrubbed(kind, text)).toBe(expected);
  });

  it('are assumed in what is too long or too large to check', async () => {
    const tooLarge = (kind: Kind): string =>
      jsonl({
        file: basename(kind.path),
        withheld: 'too large to check for credentials',
      });
    const pad = (bytes: number, tail = '"ok"'): string =>
      `[${'"ok",\n'.repeat((bytes - 40 - tail.length) / 6)}${tail}]`.padEnd(
        bytes,
      );
    const lines = (bytes: number, tail = ''): string =>
      `${'{"a":"ok"}\n'.repeat((bytes - tail.length) / 11)}${tail}`.padStart(
        bytes,
      );
    const secret = JSON.stringify(token);
    const big = 'ok\n'.repeat(MiB);
    const cases: [string, Kind, string, string?][] = [
      ['line at the limit', TEXT, `${'x'.repeat(LINE_LIMIT)}\nnext\n`],
      ['line', TEXT, `${'x'.repeat(LINE_LIMIT + 1)}\nnext\n`, TEXT.stub],
      [
        'document line',
        SNAPSHOT,
        JSON.stringify('x'.repeat(LINE_LIMIT)),
        jsonl(RECORD_TOO_LONG),
      ],
      ['JSON under the cap', RUN_JSON, pad(2 * MiB - 1)],
      ['JSON', RUN_JSON, pad(2 * MiB + 1), tooLarge(RUN_JSON)],
      ['JSON with a secret', RUN_JSON, pad(2 * MiB - 1, secret), RUN_JSON.stub],
      ['JSONL under the cap', RUN_JSONL, lines(2 * MiB - 1)],
      ['JSONL', RUN_JSONL, lines(2 * MiB + 1), tooLarge(RUN_JSONL)],
      [
        'JSONL with a secret',
        RUN_JSONL,
        lines(2 * MiB - 1, secret),
        RUN_JSONL.stub,
      ],
      ['log over the cap', TEXT, big],
      ['log with a secret', TEXT, `${big}${token}\n`, TEXT.stub],
    ];
    for (const [name, kind, text, expected = text] of cases)
      expect([name, (await scrubbed(kind, text)) === expected]).toEqual([
        name,
        true,
      ]);
    for (const padding of [LINE_LIMIT + 10, LINE_LIMIT - 10]) {
      const long = records([`${'x'.repeat(padding)}${HEADER}`]);
      const out = await scrubbed(
        JSONL,
        `${records(['before'])}${long}${records(AFTER_HEADER)}`,
        4096,
      );
      expect(leaks(out)).toBe(false);
      expect(out.startsWith(records(['before']))).toBe(true);
    }
  });

  it('are found behind every terminal control string', async () => {
    const c1 = (code: number): string => String.fromCharCode(code);
    const ST = `${ESC}\\`;
    const strings: [string, string, BufferEncoding][] = [
      [`${ESC}]0;`, BEL, 'utf8'],
      [`${ESC}P`, ST, 'utf8'],
      [`${ESC}X`, ST, 'utf8'],
      [`${ESC}^`, ST, 'utf8'],
      [`${ESC}_`, BEL, 'utf8'],
      [c1(0x9d), BEL, 'utf8'],
      ...[0x90, 0x98, 0x9e, 0x9f].map(
        (code): [string, string, BufferEncoding] => [
          c1(code),
          c1(0x9c),
          'utf8',
        ],
      ),
      [c1(0x9d), c1(0x9c), 'latin1'],
      [c1(0x90), c1(0x9c), 'latin1'],
      [c1(0x9f), BEL, 'latin1'],
    ];
    const missed: unknown[] = [];
    const clean = 'step ok\n'.repeat(8 * KiB);
    for (const [opener, end, encoding] of strings) {
      const header = (middle: string): string =>
        `-----BEGIN ${opener}payload${middle}RSA ${PRIVATE} KEY-----`;
      const split = [header(end), header(`\n${end}`)];
      if (encoding === 'utf8') split.push(header(''), `${header('')}${ESC}[0m`);
      for (const first of split)
        for (const chunkBytes of [7, 64 * KiB]) {
          const text = [first, ...AFTER_HEADER].join('\n');
          const log = Buffer.from(`${clean}${text}\nafter\n`, encoding);
          if ((await scrubbed(TEXT, log, chunkBytes)) !== TEXT.stub)
            missed.push(['log', first, chunkBytes]);
          const entry = Buffer.from(`${HEAD}${text}\n${HEAD}next\n`, encoding);
          if (
            (await scrubbed(LOG, entry, chunkBytes)) !==
            `${HEAD}${ENTRY_WITHHELD}\n${HEAD}next\n`
          )
            missed.push(['entry', first, chunkBytes]);
        }
      const ended = Buffer.from(`${opener}title${end} ok\n`, encoding);
      expect(await scrubbed(TEXT, ended)).toBe(ended.toString('utf8'));
    }
    expect(missed).toEqual([]);
    expect(await scrubbed(TEXT, `ok\n${ESC}]0;still open\nok\n`)).toBe(
      TEXT.stub,
    );
  });

  it('are caught at the output when a check misses them', async () => {
    type Factory = typeof feedbackScrubForTests.createScrubber;
    const gated = (kind: Kind, units: string[]): Promise<string> => {
      const factory: Factory = (mode, path, emit, tally) => {
        const real = feedbackScrubForTests.createScrubber(
          mode,
          path,
          emit,
          tally,
        );
        return {
          reportedMode: real.reportedMode,
          checksEachUnit: real.checksEachUnit,
          ...(real.stub && { stub: real.stub.bind(real) }),
          write: (chunk) => real.write(chunk),
          end: () => {
            real.end();
            for (const unit of units) emit(Buffer.from(unit));
          },
        };
      };
      return scrubbed(
        kind,
        kind.write(['ok']),
        undefined,
        feedbackScrubForTests.createGatedScrub(
          kind.mode,
          { path: kind.path },
          factory,
        ),
      );
    };
    for (const [, kind] of KINDS) {
      for (const units of [
        [`${HEADER}\n`],
        [HEADER.slice(0, 18), `${HEADER.slice(18)}\n`],
        [`${'step ok\n'.repeat(9 * KiB)}${HEADER}\n`],
      ])
        expect(await gated(kind, units)).toBe(kind.stub);
      if (kind.mode !== 'process-output')
        expect(await gated(kind, [`${token}\n`])).toBe(kind.stub);
      expect(await gated(kind, ['clean\n'])).toBe(
        `${kind.write(['ok'])}clean\n`,
      );
    }
  });
});

describe('a placeholder where a credential would be', () => {
  const D = '$';
  const word = `hunter${'two'}`;
  const npm = `np${'m'}_${'a'.repeat(31)}`;
  const aws = `AKI${'A'}${'Q'.repeat(11)}TOKEN`;
  const verdicts = async (lines: string[]): Promise<string[]> => {
    const withheld: string[] = [];
    for (const line of lines) {
      const text = `step started\n${line}\nstep done\n`;
      const out = await scrubbed(TEXT, text);
      expect([text, TEXT.stub]).toContain(out);
      if (out !== text) withheld.push(line);
    }
    return withheld;
  };

  it('stays readable in a pipeline log', async () => {
    expect(
      await verdicts([
        'token: <your token>',
        `  TOKEN: ${D}{{ secrets.DEPLOY_TOKEN }}`,
        'api_key: $API_KEY',
        `token: ${ESC}[1m<your token>${ESC}[0m`,
        `TOKEN: "${D}{{ secrets.DEPLOY_TOKEN }}"`,
        `{"token":"${D}{{ secrets.DEPLOY_TOKEN }}"}`,
        '{"token":"<your token>","b":1}',
        'token: $DEPLOY_PAT',
        'NPM_TOKEN=$NPM_TOKEN',
        'export TOKEN=$TOKEN; next',
        `step ${ESC}[1m${ESC}[32mtoken: <your token>`,
        '--token=$TOKEN',
        `token: <x> ${'a'.repeat(250_000)}`,
        `${'a'.repeat(250_000)} token=$TOKEN`,
      ]),
    ).toEqual([]);
  });

  it('does not vouch for a value beside, inside or glued to it', async () => {
    const lines = [
      `token: <your token> ${FAKES.githubToken}`,
      `TOKEN: ${D}{{ secrets.X }} ${FAKES.assignment}`,
      `${PASSWORD}=<pw>${VALUE}`,
      `token=${D}{TOKEN}${VALUE}`,
      `token: <${FAKES.githubToken}>`,
      `api_key: $API_KEY ${FAKES.apiKey}`,
      `token: $API_KEY${VALUE}`,
      `token: $API_KEY${ESC}[0m${VALUE}`,
      `token: $TOKEN${FAKES.awsKey}`,
      'token: $API_KEYABCDEFGH',
      `token: <t> pwd = ${VALUE}`,
      `token=${D}{{ secrets.X }} token = ${VALUE} {`,
      `{"token":"${D}{{ secrets.X }}","${PASSWORD}":"${VALUE}"}`,
      `{"${PASSWORD}":"<your ${PASSWORD}> ${word}"}`,
      `TOKEN: "${D}{{ secrets.X }} ${word}"`,
      `token: "${word} <t>"`,
      `token: ${D}{{ secrets.TOKEN || '${word}' }}`,
      `token: {{ inputs.token | default('${word}') }}`,
      `token: ${D}(printf ${word})`,
      `token: <pw=${word}>`,
      `token: <${PASSWORD}: ${word}>`,
      `token: process.env.TOKENNPM_TOKEN = "${word} <t>"`,
      `https://token:$API_KEY;${word}@host`,
      `https://token:<your token>,${word}@host`,
      `https://token:${D}{{ secrets.T }})${word}@host`,
      ...[';', ',', ')', ']', '}', '@', '.'].map(
        (glue) => `token: $API_KEY${glue}${word}`,
      ),
      `${PASSWORD}: "$API_KEY";${word}`,
      `${PASSWORD}: '<x>',${word}`,
      `api_key: $API_KEY;'${word}'`,
      `token: <your token>)"${word}"`,
      `{"token":"<x>","${word}"}`,
      '{"token":$TOKEN,"b":1}',
      `{"a":{"token":"${D}{{ secrets.X }}"}},`,
      'f(token=$TOKEN)',
      `${PASSWORD}: ********`,
      '    Received: {"token": undefined}',
      '> Authorization: [redacted]',
    ];
    expect(await verdicts(lines)).toEqual(lines);
  });

  it('does not vouch for a key name that itself ends a secret', async () => {
    const lines = [
      `${npm}token: <your token>`,
      `${npm}token: $API_KEY`,
      `${npm}token: ${D}{{ secrets.X }}`,
      `${npm}_token: <x>`,
      `${npm}-token: <x>`,
      `${npm},token: <x>`,
      `${npm}(token: <x>`,
      `${npm}9token: <x>`,
      `${npm}${ESC}[0mtoken: <x>`,
      `${aws}: <your token>`,
      `${aws}: $API_KEY`,
      `AKI${'A'}${'Q'.repeat(16)}_TOKEN: <x>`,
      `ASI${'A'}${'Q'.repeat(11)}TOKEN: <x>`,
      `gh${'p'}_${'a1B2'.repeat(9)}.token: <x>`,
      `${word}token: <x>`,
      'hunter_token: <x>',
      `github${'Token'}: ${D}{{ secrets.X }}`,
      `DEPLOY_TOKEN: ${D}{{ secrets.DEPLOY_TOKEN }}`,
      '1126token: <x>',
      '1126TOKEN: $API_KEY',
      `${word}${ESC}[1m${ESC}[0mtoken: ${D}{{ secrets.X }}`,
      `1126${ESC}[0m${PASSWORD}=$API_KEY`,
    ];
    expect(await verdicts(lines)).toEqual(lines);
  });
});

it('replaces Windows account names and SIDs in main.log only, without changing what is withheld', async () => {
  const sid = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
  const token = FAKES.githubToken;
  const names = ['Alexander Smith', token];
  const run = async (
    kind: Kind,
    text: string,
    redactPathUserNames?: string[],
  ): Promise<[string, unknown]> => {
    let summary: unknown;
    const stream = createFeedbackScrub(kind.mode, {
      path: kind.path,
      report: (next) => {
        summary = next;
      },
      redactPathUserNames,
    });
    return [await scrubbed(kind, text, 7, stream), summary];
  };
  const paths = (long: string, short: string): string =>
    `opened C:\\Users\\${long}\\app, \\\\host\\Users\\${long}\\x, C:\\\\Users\\\\${long}\\\\y and C:\\Users\\${short}\\z.\n`;
  const windows = paths('Alexander Smith', 'ALEXAN~1');
  const cases = [
    [windows, paths('<user>', '<user>')],
    [
      `${sid} and S-1-12-1-111-222; S-1-5-11 stays\n`,
      `<account-sid> and <account-sid>; S-1-5-11 stays\n`,
    ],
    [
      `[worktree /Users/alexander smith/proj] token=${token}\n`,
      `[worktree /Users/<user>/proj] ${ENTRY_WITHHELD}\n`,
    ],
    [`open C:\\Users\\${token}\\app\n`, `${ENTRY_WITHHELD}\n`],
    [`${sid} token=${token}\n`, `${ENTRY_WITHHELD}\n`],
    [
      `C:\\Users\\Alexander Smith\\id ${PEM.join('\n')}\n`,
      `${ENTRY_WITHHELD}\n`,
    ],
  ];
  const [out, summary] = await run(
    LOG,
    cases.map(([text]) => `${HEAD}${text}`).join(''),
    names,
  );
  expect(out).toBe(cases.map(([, text]) => `${HEAD}${text}`).join(''));
  const [unnamed, unnamedSummary] = await run(
    LOG,
    cases.map(([text]) => `${HEAD}${text}`).join(''),
  );
  expect(unnamed).toContain(windows);
  expect(unnamed).not.toContain(sid);
  expect(summary).toEqual(unnamedSummary);
  for (const kind of [TEXT, JSONL, SNAPSHOT]) {
    const text = kind.write([`${windows}${sid}`]);
    expect((await run(kind, text, names))[0]).toBe(text);
  }
});

describe('what a feedback bundle holds', () => {
  it('copies main.log entry by entry, with a marker for each one it withholds', async () => {
    const scope = '[shared-containers]';
    const entries: [string, string?][] = [
      [`left over ${FAKES.assignment}\nstray\n`, `${ENTRY_WITHHELD}\n`],
      [logged('info', "logging initialized { logPath: '/home/x/main.log' }")],
      [logged('warn', `${scope} failed Error: ENOENT\n    at async open`)],
      [
        logged('info', `${scope} refreshed ${FAKES.bearer}`),
        logged('info', `${scope} ${ENTRY_WITHHELD}`),
      ],
      [
        logged('warn', `${scope} could not parse a key\n${PEM.join('\n')}`),
        logged('warn', `${scope} ${ENTRY_WITHHELD}`),
      ],
      [
        logged('error', `Enter the ${PASSWORD}:\n${VALUE}`),
        logged('error', ENTRY_WITHHELD),
      ],
      [
        logged('debug', `${scope} dump\n${'y'.repeat(300 * KiB)}`),
        logged(
          'debug',
          `${scope} Log entry withheld because it is too long to check for credentials`,
        ),
      ],
      [logged('verbose', 'windows line, bad bytes \xff\xfe\r')],
      [
        logged('silly', `${scope} ${FAKES.awsKey}`).trimEnd(),
        logged('silly', `${scope} ${ENTRY_WITHHELD}`).trimEnd(),
      ],
    ];
    await put(
      join(mockPaths.logs, 'main.log'),
      Buffer.from(entries.map(([text]) => text).join(''), 'latin1'),
    );
    const files = await bundle(feedbackLogsForTests.includeAppLogs);
    expect(
      files
        .get(`system-logs/${BRAND.internalName}-ui/main.log`)
        ?.toString('latin1'),
    ).toBe(entries.map(([text, kept = text]) => kept).join(''));
  });

  it('copies the log of failed background service starts on Windows', async () => {
    const log = `system-logs/${BRAND.internalName}-ui/background-service.log`;
    const saved = jsonl({
      v: 1,
      kind: 'attempt',
      startReason: 'commit_log_timeout',
    });
    await put(join(mockPaths.logs, 'background-service.log'), saved);
    mockSystem.name = 'win32';
    try {
      const files = await bundle(feedbackLogsForTests.includeAppLogs);
      expect(bundledText(files, log)).toBe(saved);
    } finally {
      mockSystem.name = 'linux';
    }
  });

  it('copies diagnostics record by record, and nothing after a private key begins', async () => {
    const day = '2026-11-23';
    const record = { version: 1, timestamp: AT, kind: 'note' };
    const failed = { ...record, kind: 'main_error_detail' };
    const session: [unknown, unknown?][] = [
      [record],
      [
        { ...failed, error: `answered {"${PASSWORD}": "${VALUE}"}` },
        { ...RECORD_WITHHELD, timestamp: AT, kind: failed.kind },
      ],
      [
        { ...record, kind: FAKES.githubToken },
        { ...RECORD_WITHHELD, timestamp: AT },
      ],
      [{ ...record, note: 'z'.repeat(300 * KiB) }, RECORD_TOO_LONG],
      [{ ...record, text: HEADER }, RECORD_WITHHELD],
      [{ ...record, kind: KEY_BODY[0] }, RECORD_WITHHELD],
      [{ ...record, timestamp: KEY_BODY[1] }, RECORD_WITHHELD],
      [{ ...record, text: 'later' }, RECORD_WITHHELD],
    ];
    const appEvent = (frame: string): object => ({
      ...record,
      frames: [frame],
    });
    const audit = { id: 'audit-1', label: 'Ünïcode label' };
    const snapshot = { recentEntries: [{ error: `bad ${FAKES.env}` }] };
    const contents: [string, string, string][] = [
      [
        getAgentObservabilitySessionEventsDayFilePath(day),
        jsonl(...session.map(([given]) => given)),
        jsonl(...session.map(([given, kept = given]) => kept)),
      ],
      [
        getAgentObservabilityAppEventsDayFilePath(day),
        jsonl(appEvent('at a (/app/main.js:1:2)'), appEvent(FAKES.slackToken)),
        jsonl(appEvent('at a (/app/main.js:1:2)'), {
          ...RECORD_WITHHELD,
          timestamp: AT,
          kind: 'note',
        }),
      ],
      [
        getAgentObservabilityAuditDayFilePath(day),
        `${jsonl(audit, { ...audit, error: FAKES.apiKey })}\n{"id":"a"}`,
        `${jsonl(audit, RECORD_WITHHELD)}\n{"id":"a"}`,
      ],
      [
        getAgentObservabilitySnapshotPath(),
        JSON.stringify(snapshot, null, 2),
        jsonl(RECORD_WITHHELD),
      ],
    ];
    for (const [path, given] of contents) await put(path, given);
    const files = await bundle(feedbackLogsForTests.includeCoreDiagnostics);
    for (const [path, , kept] of contents)
      expect(bundledText(files, zipPathOf(path))).toBe(kept);
  });

  const script = (name: string): string =>
    join(getWorkspaceScriptRunDir(WORKSPACE, WORKTREE), name);

  it('copies clean script output byte for byte', async () => {
    const clean: [string, Buffer][] = [
      [script('dev.log'), Buffer.from('ok\r\ncaf\xe9\n', 'latin1')],
      [script('dev.json'), Buffer.from('{\n  "command": "npm run dev"\n}\n')],
    ];
    for (const [path, bytes] of clean) await put(path, bytes);
    const files = await workspace(true);
    for (const [path, bytes] of clean)
      expect(files.get(zipPathOf(path))?.equals(bytes)).toBe(true);
    expect(JSON.parse(bundledText(files, 'feedback.json'))).not.toHaveProperty(
      'withheldContent',
    );
  });

  it.each([false, true])(
    'withholds script output, discovery errors and hook output, and lists the files (chat details: %s)',
    async (chats) => {
      const scripts: [string, string, string][] = [
        ['dev-1.json', JSON.stringify({ command: FAKES.env }), 'credential'],
        [
          'dev-1.json.unreadable-1700000000000',
          JSON.stringify({ command: FAKES.assignment }),
          'credential',
        ],
        ['dev-1.log', `ok\n${FAKES.npmToken}\nok\n`, 'credential'],
        [
          'dev-1.log.unreadable-1700000000000',
          `${FAKES.bearer}\nok\n`,
          'credential',
        ],
        ['key.log', KEY_BLOCKS.PGP.join('\n'), 'private-key-block'],
        ['long.log', 'x'.repeat(LINE_LIMIT + 1), 'too-long'],
      ];
      for (const [name, text] of scripts) await put(script(name), text);
      await put(script('clean.log'), 'ok\n');
      const worktrees = (error: string): object => ({
        version: 1,
        worktrees: [
          { id: WORKTREE, discovery: { mcpServers: [{ name: 'a', error }] } },
        ],
      });
      const worktreesPath = w5RecordReadPaths.worktrees(WORKSPACE);
      await put(worktreesPath, JSON.stringify(worktrees(FAKES.githubToken)));
      const legacy = join(
        getWorktreeDataDir(WORKSPACE, WORKTREE),
        'hook-invocations/run-old/output.log',
      );
      await put(legacy, 'legacy output\n');
      await put(
        join(legacy, '..', 'meta.json'),
        JSON.stringify({ runId: 'run-old' }),
      );
      const run = {
        projectId: WORKSPACE,
        worktreeId: WORKTREE,
        runId: 'run-1',
        invocation: 'automatic',
        operationId: 'op-1',
        hook: {
          hookKey: 'project:pr:create',
          triggerName: 'pr:create',
          label: `Deploy ${FAKES.githubPat}`,
          actions: [{ type: 'command', command: `curl '${FAKES.authHeader}'` }],
          target: 'project',
        },
        status: 'success',
        outputLines: ['running', 'done'],
        exitCode: 0,
        timedOut: false,
        durationMs: 3,
        startedAt: AT,
        completedAt: AT,
      };
      mockReadHookRunHistory.mockResolvedValue([
        run,
        { ...run, runId: 'run-2', outputLines: ['running', FAKES.slackToken] },
      ]);

      const files = await workspace(chats);
      expect(leaks(everything(files))).toBe(false);
      expect(everything(files)).not.toContain('legacy output');
      expect(mockReadHookRunHistory).toHaveBeenCalledWith({
        projectId: WORKSPACE,
        worktreeId: WORKTREE,
        maxLines: 1_000,
      });
      expect(
        [...files.keys()].filter((name): boolean =>
          name.includes('hook-invocations'),
        ),
      ).toEqual([]);
      for (const escape of [ESC, '\\u001b'])
        expect(withheldIfCredential(`ok${escape}[0m${FAKES.githubToken}`)).toBe(
          FIELD_WITHHELD,
        );
      for (const [name] of scripts)
        expect(bundledText(files, zipPathOf(script(name)))).toBe(
          withheldFile(name),
        );
      expect(
        JSON.parse(bundledText(files, zipPathOf(worktreesPath))),
      ).toMatchObject(worktrees(FIELD_WITHHELD));
      const hookRuns = `hook-runs/${WORKSPACE}/${WORKTREE}.json`;
      expect(JSON.parse(bundledText(files, hookRuns))).toMatchObject({
        runs: [
          {
            runId: 'run-1',
            label: FIELD_WITHHELD,
            actions: ['command'],
            outputLines: ['running', 'done'],
          },
          { runId: 'run-2', outputLines: [FIELD_WITHHELD] },
        ],
      });
      const withheldContent: unknown = expect.arrayContaining(
        scripts.map(([name, , reason]) => ({
          path: zipPathOf(script(name)),
          mode: 'whole-file',
          units: 1,
          reasons: [reason],
        })),
      );
      expect(JSON.parse(bundledText(files, 'feedback.json'))).toMatchObject({
        withheldContent,
      });
      expect(
        bundledText(files, 'feedback.json').split('"withheldContent"')[1],
      ).not.toContain('clean.log');

      mockReadHookRunHistory.mockRejectedValue(new Error('daemon down'));
      expect(JSON.parse(bundledText(await workspace(chats), hookRuns))).toEqual(
        { unavailable: true, reason: 'background_service_unavailable' },
      );
      mockReadHookRunHistory.mockResolvedValue([]);
      expect((await workspace(chats)).has(hookRuns)).toBe(false);
    },
  );

  it("leaves the background service's own record of a run out, and says so", async () => {
    const definition = 'the definition the run was started with';
    const host = 'pipeline-executions/exec-1/host';
    const own = [
      `${host}/no-app-run.json`,
      `${host}/no-app-run.json.3f2b9c1e-0d4a-4c1e-9a7b-2b8f0e6d1a42.tmp`,
    ];
    for (const path of own)
      await put(join(getDataDir(), path), JSON.stringify({ definition }));
    await put(join(getDataDir(), host, 'daemon-run.json'), '{"version":1}\n');
    let skipped: unknown;
    const files = await bundle(async (builder) => {
      await feedbackLogsForTests.includePipelineDiagnostics(builder);
      skipped = builder.skippedFiles();
    });
    expect(skipped).toEqual(
      expect.arrayContaining(
        own.map((path) => ({ path, reason: 'policy-excluded' })),
      ),
    );
    expect(everything(files)).not.toContain(definition);
    expect(files.has(`${host}/daemon-run.json`)).toBe(true);
  });

  it.each<[string, (builder: FeedbackBundleBuilder) => Promise<void>]>([
    [
      'the Pipelines page',
      (builder): Promise<void> =>
        feedbackLogsForTests.includePipelineDiagnostics(builder),
    ],
    [
      'a workspace',
      (builder): Promise<void> =>
        feedbackLogsForTests.includeWorktreePipelineDiagnostics(
          builder,
          SELECTION,
          true,
        ),
    ],
  ])('checks every file of a pipeline run, from %s', async (_name, collect) => {
    const executions = join(getDataDir(), 'pipeline-executions');
    const dirty: Record<string, string> = {
      'logs/build.log': `step 1\n${FAKES.apiKey}\n${PEM.join('\n')}\nstep 2\n`,
      'transcript.jsonl': jsonl({ text: 'hi' }, { text: FAKES.jwt }),
      'report.md': `# Report\n\nUsed ${FAKES.githubPat}\n`,
      'report.json': JSON.stringify({ link: FAKES.url }),
      'pipeline-package/pipeline.yaml': `env:\n  TOKEN: ${FAKES.githubToken}\n`,
      'host/blob.bin': `\u0000\u0001${FAKES.npmToken}\u0000`,
    };
    const clean: Record<string, Buffer> = {
      'logs/clean.log': Buffer.from(`step 1\r\n${ESC}[33mwarn${ESC}[0m\r\n`),
      'host/clean.bin': Buffer.from([0, 1, 2, 3, 0xff, 0]),
    };
    for (const [name, bytes] of Object.entries({ ...dirty, ...clean }))
      await put(join(executions, 'exec-1', name), bytes);
    const state = (error: string): object => ({
      version: 1,
      id: 'exec-1',
      pipeline_id: 'deploy',
      status: 'failed',
      started_at: AT,
      project_id: WORKSPACE,
      worktree_id: WORKTREE,
      error,
      jobs: {
        build: {
          status: 'failed',
          steps: { a: { error }, b: { error: 'exit 1' } },
        },
      },
    });
    await put(
      join(executions, 'exec-1.json'),
      JSON.stringify(state(FAKES.jwt)),
    );
    const files = await bundle(collect);
    expect(leaks(everything(files))).toBe(false);
    expect(
      JSON.parse(bundledText(files, 'pipeline-executions/exec-1.json')),
    ).toEqual(state(FIELD_WITHHELD));
    for (const name of Object.keys(dirty))
      expect(bundledText(files, `pipeline-executions/exec-1/${name}`)).toBe(
        withheldFile(name),
      );
    for (const [name, bytes] of Object.entries(clean))
      expect(files.get(`pipeline-executions/exec-1/${name}`)).toEqual(bytes);
  });

  it('shortens a long list of withheld files and counts what it left out', async () => {
    const files = await bundle((builder) => {
      for (let index = 0; index < 6000; index += 1)
        builder.recordWithheld(`runs/${'r'.repeat(200)}-${index}.log`, {
          mode: 'whole-file',
          units: 1,
          reasons: [index % 3 === 0 ? 'too-long' : 'credential'],
        });
    }, true);
    const text = bundledText(files, 'feedback.json');
    expect(text.length).toBeLessThanOrEqual(MAX_FEEDBACK_MANIFEST_BYTES);
    const kept = text.split('"mode"').length - 1;
    expect(kept).toBeGreaterThan(0);
    expect(JSON.parse(text)).toMatchObject({
      inventorySummary: {
        includedFilesOmitted: 0,
        skippedFilesOmitted: 0,
        withheldContentOmitted: 6000 - kept,
        withheldContentReasons: { credential: 4000, 'too-long': 2000 },
      },
    });
  });

  it('copies the memory log, which names no chat, project or process', async () => {
    const chatKey = 'project-acme-payroll::q3-layoffs::salary-review';
    const label = 'claude: review acme payroll';
    const usage = {
      cpuPercent: 12,
      memoryRssBytes: 300 * MiB,
      processCount: 2,
    };
    const log = createMemoryLog({
      directory: mockPaths.logs,
      resourceSnapshot: () => ({
        ...usage,
        version: 1,
        sampledAt: AT,
        appPid: 1,
        pressure: {
          level: 'ok',
          reasons: [`${label} is large`],
          warningMemoryBytes: 0,
          criticalMemoryBytes: 0,
        },
        groups: [
          {
            ...usage,
            id: 'claude',
            label,
            items: [
              {
                ...usage,
                id: 'process-1',
                kind: 'chat-provider',
                groupId: 'claude',
                label,
                pid: 4242,
                status: 'running',
                metadata: { type: 'generic' },
              },
            ],
          },
        ],
        guards: {
          chatTurns: {
            activeTurns: 1,
            pendingMessages: 0,
            maxConcurrentTurns: null,
            blocked: false,
          },
          pipelines: {
            activeExecutions: 0,
            maxConcurrentExecutions: null,
            blocked: false,
          },
          codexPools: {
            activeConnections: 0,
            liveProcesses: 0,
            activeTurns: 0,
          },
        },
      }),
      heapGuard: () => ({ level: 'warn', shedEvents: 1 }),
      components: { chatEventBacklog: chatEventBacklogMemoryReading },
      warn: () => undefined,
    });
    try {
      await log.sample();
      chatEventBacklogTestExports.setLimits({
        perChatBytes: KiB,
        totalBytes: 64 * KiB,
      });
      const observer = chatEventBacklogObserver(chatKey, 'claude');
      observer.onCharge(4096, 3);
      noteChatEventBacklogCapped(chatKey, 'chat', 'claude');
      observer.onCharge(-4096, -3);
      await log.sample();
    } finally {
      log.stop();
      chatEventBacklogTestExports.reset();
    }
    const files = await bundle(feedbackLogsForTests.includeAppLogs);
    const text = bundledText(files, MEMORY_LOG);
    expect(text).toBe(
      await readFile(join(mockPaths.logs, 'memory.log'), 'utf8'),
    );
    expect(text).not.toMatch(/acme|payroll|layoffs|salary|4242/);
    const group = { rssMiB: 300, processes: 2 };
    const anyNumber: unknown = expect.any(Number);
    const hashed: unknown = expect.stringMatching(/^[0-9a-f]{12}$/);
    expect(
      text
        .trimEnd()
        .split('\n')
        .map((line): unknown => JSON.parse(line)),
    ).toMatchObject([
      {
        kind: 'sample',
        v: 1,
        main: {
          heapUsedMiB: anyNumber,
          heapLimitMiB: anyNumber,
          spaces: { old_space: anyNumber },
          guard: { level: 'warn', shedEvents: 1 },
        },
        components: { chatEventBacklog: { MiB: 0, items: 0 } },
        processes: {
          rssMiB: 300,
          groups: { claude: group },
          kinds: { 'chat-provider': group },
        },
      },
      {
        kind: 'chat_backlog_capped',
        chat: hashed,
        provider: 'claude',
        scope: 'chat',
      },
      { kind: 'chat_backlog_drained' },
      { kind: 'sample' },
    ]);
  });
});

describe('the worktree list in a report on one worktree', () => {
  const at = '2026-07-01T09:00:00.000Z';
  const earlier = '2026-06-01T09:00:00.000Z';
  const state = {
    createdAt: at,
    lastTouchedAt: '2026-07-02T09:00:00.000Z',
    status: 'active',
    setupPhase: 'git-ready',
    hidden: true,
  };
  const [firstUuid, secondUuid] = [
    '0193a1b2-1111-4000-8000-000000000001',
    '0193a1b2-1111-4000-8000-000000000002',
  ];
  const firstName = generateUniqueAnimalName(new Set());
  const secondName = generateUniqueAnimalName(new Set([firstName]));
  const shownName = generateUniqueAnimalName(new Set([firstName, secondName]));
  const wordsOf = (name: string): Record<string, unknown> => ({
    branchName: `${name}-branch`,
    trackedBaseBranch: `${name}-base`,
    label: `${name}-label`,
    ...state,
    chatBadges: {
      version: 2,
      chatName: `${name}-chat`,
      unreadChats: [
        {
          chatId: 'unread',
          providerType: 'codex',
          markedUnread: true,
          title: `${name}-title`,
          preview: `${name}-preview`,
        },
      ],
      approvalChats: [{ chatId: 'waiting', title: `${name}-waiting` }],
      needsHydration: true,
      updatedAt: at,
    },
    lastKnownPrStatus: {
      repos: [
        {
          repoId: 'repo',
          repoName: 'repo',
          status: { prNumber: 1, title: `${name}-pr`, body: `${name}-body` },
        },
      ],
      lastCheckedAt: at,
    },
    discovery: {
      mcpServers: [{ name: `${name}-server`, error: `${name}-error` }],
    },
  });
  const badgesWithoutWords = {
    version: 2,
    unreadChats: [
      { chatId: 'unread', providerType: 'codex', markedUnread: true },
    ],
    approvalChats: [{ chatId: 'waiting' }],
    needsHydration: true,
    updatedAt: at,
  };
  const second = {
    uuid: secondUuid,
    storageKey: secondName,
    displayName: secondName,
  };
  const chosen = {
    uuid: firstUuid,
    displayName: firstName,
    ...wordsOf('first'),
  };
  const savedList = JSON.stringify({
    version: 2,
    worktrees: [{ ...second, ...wordsOf('second') }, chosen],
  });

  const NO_WORKTREES = '{"version":2,"worktrees":[]}';
  const listPath = (): string => w5RecordReadPaths.worktrees(WORKSPACE);

  async function saveOver(list: string): Promise<void> {
    await put(`${listPath()}.new`, list);
    await rename(`${listPath()}.new`, listPath());
  }
  const save = (): Promise<void> => saveOver(savedList);

  async function listIn(
    worktreeId: string,
    list: string,
    chats = true,
    savedMeanwhile = list,
  ): Promise<{ list: string; files: Map<string, Buffer> }> {
    await put(listPath(), list);
    const files = await bundle(async (builder) => {
      await feedbackLogsForTests.includeWorkspaceDiagnostics(
        builder,
        [{ workspaceId: WORKSPACE, worktreeIds: [worktreeId] }],
        chats,
      );
      await saveOver(savedMeanwhile);
    });
    return { files, list: bundledText(files, zipPathOf(listPath())) };
  }

  async function listOpenedAfter(
    beforeEachOpen: readonly (() => Promise<void>)[],
    chats = true,
  ): ReturnType<typeof listIn> {
    const fs = jest.requireActual<typeof FileSystem>('node:fs/promises');
    const openFile = fs.open;
    const waiting = [...beforeEachOpen];
    const opened = jest
      .spyOn(fs, 'open')
      .mockImplementation(async (path, flags, mode) => {
        if (path === listPath()) await waiting.shift()?.();
        return openFile(path, flags, mode);
      });
    try {
      return await listIn(firstUuid, NO_WORKTREES, chats);
    } finally {
      opened.mockRestore();
    }
  }
  const manifestOf = (files: Map<string, Buffer>): unknown =>
    JSON.parse(bundledText(files, 'feedback.json'));

  it.each<[string, string, Record<string, unknown>, boolean]>([
    ['UUID', firstUuid, { uuid: firstUuid, displayName: firstName }, true],
    ['old ID', firstName, { id: firstName }, true],
    [
      'storage key',
      firstName,
      { uuid: firstUuid, storageKey: firstName, displayName: shownName },
      true,
    ],
    [
      'UUID calculated from its old ID, without chat details',
      deriveWorktreeUuid(WORKSPACE, firstName, at),
      { id: firstName },
      false,
    ],
  ])(
    'holds the words of that worktree and only the state of the others: known by its %s',
    async (_, worktreeId, keys, chats) => {
      const first = { ...keys, ...wordsOf('first') };
      const [version, other] =
        'uuid' in keys ? [2, second] : [1, { id: secondName }];
      const { files, list } = await listIn(
        worktreeId,
        JSON.stringify({
          version,
          worktrees: [{ ...other, ...wordsOf('second') }, first],
        }),
        chats,
      );
      expect(JSON.parse(list)).toEqual({
        version,
        worktrees: [
          { ...other, ...state },
          chats ? first : { ...first, chatBadges: badgesWithoutWords },
        ],
      });
      for (const [name, bytes] of files)
        expect([name, bytes.toString('utf8').includes('second-')]).toEqual([
          name,
          false,
        ]);
    },
  );

  it.each<[string, string, Record<string, unknown>[], unknown[]]>([
    [
      'leaves out a folder name of another worktree that is not one of the names the app gives',
      firstUuid,
      [
        {
          uuid: secondUuid,
          id: 'fix-the-invoice',
          storageKey: 'fix-the-invoice',
          displayName: 'fix-the-invoice',
          ...wordsOf('second'),
        },
      ],
      [{ uuid: secondUuid, ...state }],
    ],
    [
      'has only the state of a worktree whose storage key is the UUID of the report',
      firstUuid,
      [{ ...second, storageKey: firstUuid, ...wordsOf('second') }],
      [{ uuid: secondUuid, displayName: secondName, ...state }],
    ],
    [
      'leaves out a field of another worktree that holds an object',
      firstUuid,
      [
        {
          uuid: secondUuid,
          displayName: { toString: null },
          createdAt: at,
          status: { text: 'second-words' },
        },
      ],
      [{ uuid: secondUuid, createdAt: at }],
    ],
    [
      'has only the state of both when two have the ID of the report',
      firstName,
      [
        { id: firstName, ...wordsOf('first') },
        { id: firstName, ...wordsOf('second'), createdAt: earlier },
      ],
      [
        { id: firstName, ...state },
        { id: firstName, ...state, createdAt: earlier },
      ],
    ],
    [
      'takes the one with the UUID of the report before an older one that has it as its old ID',
      firstUuid,
      [
        { id: firstName, uuid: firstUuid, ...wordsOf('first') },
        { id: firstUuid, ...wordsOf('second'), createdAt: earlier },
      ],
      [
        { id: firstName, uuid: firstUuid, ...wordsOf('first') },
        { ...state, createdAt: earlier },
      ],
    ],
  ])('%s', async (_, worktreeId, saved, worktrees) => {
    const version = saved.some(({ id }) => id === firstName) ? 1 : 2;
    const { list } = await listIn(
      worktreeId,
      JSON.stringify({ version, worktrees: saved }),
    );
    expect(JSON.parse(list)).toEqual({ version, worktrees });
  });

  it.each([true, false])(
    'is withheld as a whole when a credential stands outside the tool settings (chat details: %s)',
    async (chats) => {
      const { files, list } = await listIn(
        firstUuid,
        JSON.stringify({
          version: 2,
          worktrees: [{ ...chosen, label: FAKES.githubToken }],
        }),
        chats,
      );
      expect(list).toBe('{"withheld":"looks like it holds a credential"}\n');
      expect(manifestOf(files)).toHaveProperty('withheldContent', [
        {
          path: zipPathOf(listPath()),
          mode: 'json-fields',
          units: 1,
          reasons: ['credential'],
        },
      ]);
    },
  );

  it('is whole when it grows while the report is made', async () => {
    const saved = { version: 2, worktrees: [chosen] };
    const { list } = await listIn(
      firstUuid,
      NO_WORKTREES,
      true,
      JSON.stringify(saved),
    );
    expect(JSON.parse(list)).toEqual(saved);
  });

  it.each([true, false])(
    'is whole when it is saved while the archive opens it (chat details: %s)',
    async (chats) => {
      const { list } = await listOpenedAfter([save], chats);
      expect(JSON.parse(list)).toEqual({
        version: 2,
        worktrees: [
          { ...second, ...state },
          chats ? chosen : { ...chosen, chatBadges: badgesWithoutWords },
        ],
      });
    },
  );

  const refuse = (code: string) => (): Promise<void> =>
    Promise.reject(Object.assign(new Error('refused'), { code }));

  it.each<[string, string, (() => Promise<void>)[]]>([
    ['the archive may not open it', 'inaccessible', [refuse('EACCES')]],
    ['it is busy when the archive opens it', 'inaccessible', [refuse('EBUSY')]],
    [
      'it is saved at the first open and busy at the second one',
      'inaccessible',
      [save, refuse('EBUSY')],
    ],
    ['it is saved at each of two opens', 'changed', [save, save]],
  ])(
    'has a note in its place, and its path in the skipped files, when %s',
    async (_, reason, beforeEachOpen) => {
      const { files, list } = await listOpenedAfter(beforeEachOpen);
      expect(list).toBe('{"withheld":"could not be read"}\n');
      expect(manifestOf(files)).toMatchObject({
        skippedFiles: including({ path: zipPathOf(listPath()), reason }),
      });
    },
  );

  it('has a note in its place, and no path in the skipped files, when its text is broken JSON', async () => {
    const { files, list } = await listIn(
      firstUuid,
      '{"worktrees": [second-words',
    );
    expect(list).toBe('{"withheld":"could not be read"}\n');
    expect(manifestOf(files)).not.toMatchObject({
      skippedFiles: including(
        expect.objectContaining({ path: zipPathOf(listPath()) }),
      ),
    });
  });
});

describe('an earlier chat history in a feedback bundle', () => {
  const chatId = 'archived';
  const base = `workspaces/${WORKSPACE}/chat-history/${chatId}`;
  const storage = `${base}/chat-storage-v2/${chatId}`;

  it('holds the files as they are, without links, databases, files still being written or changed, or a broken secret check', async () => {
    const host = join(root, 'daemon');
    mockHistorySession.mockResolvedValue(historyDaemonForGolden(host));
    const kept = {
      [`${base}/meta.json`]: '{"title":"Old title"}',
      [`${base}/summary.md`]: 'summary',
      [`${base}/chat-storage-manifests/${chatId}.json`]: 'manifest',
      [`${storage}/nested/empty`]: '',
    };
    const original = Buffer.alloc(256 * KiB + 8, 0xcd);
    const binary = `${storage}/rows.bin`;
    await put(join(host, binary), original);
    const changed = `${base}/conversation.json`;
    const torn = `${storage}/torn.json`;
    for (const [path, text] of Object.entries({
      ...kept,
      [changed]: 'legacy',
      [torn]: '{"antigravityVerification":',
      [`${storage}/visual-staging/private`]: 'staged',
      [`${storage}/other.sqlite`]: 'excluded',
    }))
      await put(join(host, path), text);
    await symlink(host, join(host, storage, 'linked'), 'junction');
    const files = await bundle(async (builder) => {
      await includeStandaloneChatHistory(builder, WORKSPACE);
      expect(builder.includedFileSizes().get(binary)).toBe(original.length);
      await put(join(host, changed), 'changed after admission');
    });
    expect(files.get(binary)).toEqual(original);
    files.delete(binary);
    const report = bundledText(files, 'feedback.json');
    files.delete('feedback.json');
    expect(
      Object.fromEntries(
        [...files].map(([path, bytes]) => [path, bytes.toString()]),
      ),
    ).toEqual({ ...kept, [changed]: '', [torn]: '' });
    const skippedFiles: unknown = expect.arrayContaining([
      { path: changed, reason: 'changed' },
      { path: torn, reason: 'policy-excluded' },
      { path: `${storage}/linked`, reason: 'symlink' },
    ]);
    expect(JSON.parse(report)).toMatchObject({ skippedFiles });
  });

  it('is read a page at a time, only by the app itself and only within the one chat', async () => {
    const host = join(root, 'daemon');
    const daemon = historyDaemonForGolden(host);
    const page = 'core.chat.history.zip.page';
    const scope = { workspaceId: WORKSPACE, worktreeId: 'home' };
    const params = { scope, chatId, source: 'storage', members: [] };
    await expect(daemon.untrustedQuery(page, params)).rejects.toMatchObject({
      payload: { kind: 'permission_denied' },
    });
    await expect(
      daemon.query(page, { ...params, members: ['..'] }),
    ).rejects.toThrow();
    await put(join(host, base, 'private'), 'private');
    expect(
      await daemon.query(page, {
        ...params,
        source: 'summary',
        members: ['private'],
      }),
    ).toMatchObject({ kind: 'skip' });
    const names = Array.from({ length: 65 }, (_, i) => `file-${100 + i}`);
    for (const name of names) await put(join(host, storage, name), '');
    const next = names[63];
    expect(await daemon.query(page, params)).toEqual({
      kind: 'directory',
      entries: names.slice(0, 64),
      next,
    });
    const cursor = { kind: 'entries', after: next };
    expect(await daemon.query(page, { ...params, cursor })).toEqual({
      kind: 'directory',
      entries: names.slice(64),
    });
  });

  it('is listed as unreadable while the background service is down', async () => {
    await put(join(getDataDir(), base, 'conversation.json'), 'desktop');
    mockHistorySession.mockRejectedValue(new Error('offline'));
    const builder = new FeedbackBundleBuilder();
    await includeStandaloneChatHistory(builder, WORKSPACE);
    expect(builder.includedFiles()).toEqual([]);
    expect(builder.skippedFiles()).toEqual([
      { path: dirname(base), reason: 'inaccessible' },
    ]);
  });
});

function minidump(executablePath: string, processType: string): Buffer {
  const text = (value: string): Buffer => {
    const bytes = Buffer.from(`${value}\0`);
    const length = Buffer.alloc(4);
    length.writeUInt32LE(bytes.length - 1);
    return Buffer.concat([length, bytes]);
  };
  const [modules, info, annotations, strings] = [56, 168, 220, 232];
  const key = text('ptype');
  const value = text(processType);
  const path = Buffer.from(executablePath, 'utf16le');
  const pathLength = Buffer.alloc(4);
  pathLength.writeUInt32LE(path.length);
  const header = Buffer.alloc(strings);
  const valueAt = strings + key.length;
  const words: [number, number][] = [
    [0, 0x504d444d],
    [4, 0xa793],
    [8, 2],
    [12, 32],
    [32, 4],
    [36, 112],
    [40, modules],
    [44, 0x43500001],
    [48, 52],
    [52, info],
    [modules, 1],
    [modules + 24, valueAt + value.length],
    [info, 1],
    [info + 36, 12],
    [info + 40, annotations],
    [annotations, 1],
    [annotations + 4, strings],
    [annotations + 8, valueAt],
  ];
  for (const [at, word] of words) header.writeUInt32LE(word, at);
  return Buffer.concat([header, key, value, pathLength, path]);
}

describe('a crash dump', () => {
  const DUMPS = 'system-logs/crash-dumps/';
  const reports = getCrashReports();
  const uploads: Buffer[] = [];
  let upload: jest.SpyInstance<Promise<Response>, Parameters<typeof fetch>>;
  let crashes = 0;
  const accept: typeof fetch = (_url, init) => {
    if (init?.body instanceof Uint8Array) uploads.push(Buffer.from(init.body));
    return Promise.resolve(new Response(null, { status: 200 }));
  };
  const refuseOnce = (): unknown =>
    upload.mockResolvedValueOnce(new Response(null, { status: 503 }));

  async function crash({ type = 'browser', extra = 0 } = {}): Promise<{
    id: string;
    name: string;
    bytes: Buffer;
  }> {
    crashes += 1;
    const id = `${String(crashes).padStart(8, '0')}-0000-4000-8000-000000000000.dmp`;
    const name = `pending/${id}`;
    const path = join(mockPaths.crashDumps, name);
    const dump = minidump(mockPaths.exe, type);
    const bytes = Buffer.concat([dump, Buffer.alloc(extra)]);
    await put(path, bytes);
    const at = new Date(Date.UTC(2026, 11, 20, 12, 0, crashes));
    await utimes(path, at, at);
    return { id, name, bytes };
  }
  const asked = async (): Promise<string[]> =>
    (await reports.pending()).crashes.map(({ id }) => id).sort();
  const dumpsIn = (paths: Iterable<string>): string[] =>
    [...paths].filter((path) => path.startsWith(DUMPS) && /\.dmp$/.test(path));
  async function uploaded(): Promise<Map<string, Buffer>> {
    const path = join(root, 'uploaded.zip');
    await writeFile(path, uploads.at(-1) ?? '');
    return readZip(path);
  }
  const done = { ok: true, referenceId: null, tooLarge: 0, remaining: 0 };
  const gone = { ok: false, reason: 'not-found' };

  beforeEach(async () => {
    uploads.length = 0;
    await put(mockPaths.exe, '');
    upload = jest.spyOn(globalThis, 'fetch').mockImplementation(accept);
  });
  afterEach(() => {
    upload.mockRestore();
    Object.assign(globalThis, { __CANOPY_LOCAL_ONLY__: false });
  });

  it('goes with a feedback report only when the person adds it, and is not asked about again', async () => {
    await reports.prime();
    const main = await crash();
    const context = { activePage: 'overview' } as const;
    const plain = await prepareFeedbackDiagnostics('owner', { context });
    const added = await prepareFeedbackDiagnostics('owner', {
      context,
      includeCrashReport: true,
    });
    const submit = (diagnosticsSnapshotId: string): Promise<unknown> =>
      submitFeedback(
        {
          type: 'bug',
          description: 'It crashed',
          context,
          includeDiagnostics: true,
          diagnosticsSnapshotId,
          includeCrashReport: true,
          submissionId: '6f1d7c1e-2b3a-4c5d-8e9f-0a1b2c3d4e5f',
        },
        { owner: 'owner', exact: true },
        (names) => reports.recordSent(names),
      );
    try {
      expect(dumpsIn(plain.entries.map(({ path }) => path))).toEqual([]);
      expect(dumpsIn(added.entries.map(({ path }) => path))).toEqual([
        DUMPS + main.name,
      ]);
      await expect(submit(plain.id)).rejects.toThrow('Report context changed');
      expect([mockCloudRequests, uploads]).toEqual([[], []]);
      expect(await submit(added.id)).toMatchObject({
        submitted: true,
        diagnosticsStatus: 'attached',
      });
    } finally {
      for (const { id } of [plain, added])
        await releaseFeedbackDiagnostics('owner', id);
    }
    expect(dumpsIn((await uploaded()).keys())).toEqual([DUMPS + main.name]);
    expect(await asked()).toEqual([]);
    expect(await reports.decide([main.id], 'send')).toMatchObject(gone);
    expect(uploads).toHaveLength(1);
  });

  it('is asked about once, for later crashes of the app itself, and sent only on yes, with the memory log and nothing else', async () => {
    await crash();
    await reports.prime();
    expect(await asked()).toEqual([]);
    const declined = await crash();
    await crash({ type: 'renderer' });
    expect(await asked()).toEqual([declined.id]);
    expect(await reports.decide([declined.id], 'decline')).toEqual({
      ...done,
      sent: 0,
    });
    expect([mockCloudRequests, uploads]).toEqual([[], []]);
    expect(await asked()).toEqual([]);

    const memory = jsonl({ v: 1, kind: 'sample', at: AT });
    await put(join(mockPaths.logs, 'memory.log'), memory);
    await put(join(mockPaths.logs, 'main.log'), logged('info', 'ready'));
    const main = await crash();
    refuseOnce();
    expect(await reports.decide([main.id], 'send')).toMatchObject({
      ok: false,
      reason: 'not-attached',
    });
    expect(await asked()).toEqual([main.id]);
    const [first] = mockCloudRequests.splice(0);
    const sent = { ...done, sent: 1 };
    expect(await reports.decide([main.id], 'send')).toEqual(sent);
    const size: unknown = expect.any(Number);
    const repeated: unknown = Object.assign({}, first?.body, {
      diagnosticsSizeBytes: size,
    });
    expect(mockCloudRequests).toEqual([
      { ...first, body: repeated },
      expect.objectContaining({
        path: '/api/v1/feedback/reports/attachment-commit',
      }),
    ]);
    const submissionId: unknown = expect.any(String);
    expect(first).toMatchObject({
      path: '/api/v1/feedback/reports',
      body: {
        title: 'Crash report',
        submissionId,
        attachDiagnostics: true,
      },
    });
    const files = await uploaded();
    expect(dumpsIn(files.keys())).toEqual([DUMPS + main.name]);
    expect(files.get(DUMPS + main.name)).toEqual(main.bytes);
    expect(bundledText(files, MEMORY_LOG)).toBe(memory);
    expect([...files.keys()].join()).not.toContain('main.log');
    expect(await asked()).toEqual([]);
    expect(await reports.decide([main.id], 'send')).toMatchObject(gone);
  });

  it('is called too large, never sent, when it could not go out', async () => {
    await reports.prime();
    const large = await crash({ extra: 17 * MiB });
    const small = await crash();
    const both = [large.id, small.id];
    refuseOnce();
    expect(await reports.decide(both, 'send')).toMatchObject({
      reason: 'not-attached',
    });
    expect(await asked()).toEqual(both);
    expect(await reports.decide(both, 'send')).toEqual({
      ...done,
      sent: 1,
      tooLarge: 1,
    });
    expect(dumpsIn((await uploaded()).keys())).toEqual([DUMPS + small.name]);
    const alone = await crash({ extra: 17 * MiB });
    uploads.length = 0;
    mockCloudRequests.length = 0;
    expect(await reports.decide([alone.id], 'send')).toMatchObject({
      ok: false,
      reason: 'too-large',
    });
    expect([mockCloudRequests, uploads]).toEqual([[], []]);
    expect(await asked()).toEqual([]);
    expect(
      JSON.parse(
        await readFile(
          join(mockPaths.crashDumps, CRASH_REPORT_DECISIONS_FILE),
          'utf8',
        ),
      ),
    ).toMatchObject({
      decided: {
        [small.id]: 'sent',
        [large.id]: 'too-large',
        [alone.id]: 'too-large',
      },
    });
  });

  it('is remembered as sent when another one goes out at the same time', async () => {
    await reports.prime();
    const prompted = await crash();
    const other = await crash();
    let recorded: Promise<void> | undefined;
    upload.mockImplementationOnce((...args) => {
      recorded = reports.recordSent([other.name]);
      return accept(...args);
    });
    expect(await reports.decide([prompted.id], 'send')).toMatchObject({
      sent: 1,
    });
    await recorded;
    expect(await asked()).toEqual([]);
  });

  (process.platform === 'win32' || process.getuid?.() === 0 ? it.skip : it)(
    'is not asked about again when it went out but that could not be saved',
    async () => {
      await reports.prime();
      const main = await crash();
      upload.mockImplementationOnce(async (...args) => {
        await chmod(mockPaths.crashDumps, 0o500);
        await expect(
          writeFile(join(mockPaths.crashDumps, 'probe'), ''),
        ).rejects.toThrow();
        return accept(...args);
      });
      try {
        expect(await reports.decide([main.id], 'send')).toMatchObject({
          ok: true,
          sent: 1,
        });
      } finally {
        await chmod(mockPaths.crashDumps, 0o700);
      }
      expect(await asked()).toEqual([]);
      expect(await reports.decide([main.id], 'send')).toMatchObject(gone);
      expect(uploads).toHaveLength(1);
    },
  );

  it('is not asked about when it was there before the saved answers were damaged', async () => {
    const before = await crash();
    await put(
      join(mockPaths.crashDumps, CRASH_REPORT_DECISIONS_FILE),
      '{"v":1,"decided":',
    );
    expect(await asked()).toEqual([]);
    await reports.prime();
    expect(await asked()).toEqual([]);
    const later = await crash();
    expect(await asked()).toEqual([later.id]);
    expect(await reports.decide([before.id], 'send')).toMatchObject(gone);
    expect(uploads).toEqual([]);
  });

  it('is never asked about or sent in a local-only build', async () => {
    Object.assign(globalThis, { __CANOPY_LOCAL_ONLY__: true });
    await crash();
    await reports.prime();
    const main = await crash();
    expect(await asked()).toEqual([]);
    expect(await reports.decide([main.id], 'send')).toMatchObject({
      ok: false,
      reason: 'local-only-build',
    });
    await expect(
      readFile(join(mockPaths.crashDumps, CRASH_REPORT_DECISIONS_FILE)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect([mockCloudRequests, uploads]).toEqual([[], []]);
  });
});

it('after the app runs out of memory, the memory log names the function that filled it and holds none of its data', async () => {
  const leaked = 'acme-payroll-row';
  const child = spawn(
    process.execPath,
    [
      '--max-old-space-size=256',
      '--max-semi-space-size=1',
      ...TSX_EXEC_ARGV,
      join(__dirname, 'fixtures', 'heap-crash-child.ts'),
      mockPaths.logs,
      leaked,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    if (stderr.length < 4 * KiB) stderr += chunk.toString();
  });
  await once(child, 'close');
  expect(child.exitCode).not.toBe(0);
  expect(stderr).toContain('JavaScript heap out of memory');

  const text = await readFile(join(mockPaths.logs, 'memory.log'), 'utf8');
  expect(text).not.toContain(leaked);
  const allocations = text
    .trimEnd()
    .split('\n')
    .filter((line) => line.includes('"trigger":"high-heap"'));
  const pressure = text.search(/"level":"(?!normal")/);
  expect(pressure).toBeGreaterThan(0);
  expect(text.indexOf('"kind":"allocations"')).toBeGreaterThan(pressure);
  const place: unknown = expect.stringMatching(
    /^retainCustomerLedgerRows \(heap-crash-child\.ts:/,
  );
  const anyNumber: unknown = expect.any(Number);
  const last: unknown = JSON.parse(allocations.at(-1) ?? '{}');
  expect(last).toHaveProperty(
    'largest',
    expect.arrayContaining([expect.objectContaining({ KiB: anyNumber })]),
  );
  expect(last).toHaveProperty(
    ['sites', 0, 'stack'],
    expect.arrayContaining([place]),
  );
}, 30_000);

describe('a history too large for one report', () => {
  jest.setTimeout(120_000);
  const DAYS = [
    '2026-11-25',
    '2026-11-26',
    '2026-11-27',
    '2026-11-28',
    '2026-11-29',
    '2026-11-30',
    '2026-12-01',
  ];
  const STREAMS = {
    session: getAgentObservabilitySessionEventsDayFilePath,
    app: getAgentObservabilityAppEventsDayFilePath,
    audit: getAgentObservabilityAuditDayFilePath,
  };
  const fill = async (
    sizes: Partial<Record<keyof typeof STREAMS, number>>,
    days = DAYS,
  ): Promise<void> => {
    for (const day of days) {
      if (sizes.session) await sized(STREAMS.session(day), sizes.session * MiB);
      if (sizes.app) await sized(STREAMS.app(day), sizes.app * MiB);
      if (sizes.audit) await sized(STREAMS.audit(day), sizes.audit * MiB);
    }
  };
  const all = (days: string[], names = Object.values(STREAMS)): string[] =>
    days.flatMap((day) => names.map((path) => zipPathOf(path(day)))).sort();
  const collected = async (
    collect: (builder: FeedbackBundleBuilder) => Promise<void>,
    bounded = true,
  ): Promise<{ included: string[]; skipped: string[] }> => {
    const builder = new FeedbackBundleBuilder(bounded);
    await collect(builder);
    return {
      included: [...builder.includedFiles()].sort(),
      skipped: builder
        .skippedFiles()
        .filter(({ reason }) => reason !== 'missing')
        .map(({ path, reason }) => `${reason} ${path}`)
        .sort(),
    };
  };
  const tooLarge = (paths: string[]): string[] =>
    paths.map((path) => `too-large ${path}`).sort();
  const reported = async (
    activePage: 'usage' | 'pipelines',
  ): Promise<{ included: string[]; skipped: string[] }> => {
    const snapshot = await prepareFeedbackDiagnostics('golden', {
      context: { activePage },
    });
    await releaseFeedbackDiagnostics('golden', snapshot.id);
    return {
      included: snapshot.entries.map(({ path }) => path),
      skipped: snapshot.skippedEntries.map(
        ({ path, reason }) => `${reason} ${path}`,
      ),
    };
  };

  it('keeps the newest whole days and lists the older ones, or keeps all in a saved bundle', async () => {
    await fill({ session: 16, app: 1, audit: 5 });
    const { included, skipped } = await reported('usage');
    expect(included).toEqual(expect.arrayContaining(all(DAYS.slice(5))));
    for (const path of all(DAYS.slice(0, 5)))
      expect(included).not.toContain(path);
    expect(skipped).toEqual(
      expect.arrayContaining(tooLarge(all(DAYS.slice(0, 5)))),
    );
    expect(
      await collected(feedbackLogsForTests.includeCoreDiagnostics, false),
    ).toEqual({ included: all(DAYS), skipped: [] });
  });

  it('leaves out a whole day when only part of it fits', async () => {
    await fill({ session: 20, audit: 20 }, [DAYS[6]]);
    await fill({ session: 15, app: 5, audit: 1 }, [DAYS[5]]);
    await fill({ audit: 1 }, [DAYS[4]]);
    expect(
      await collected(feedbackLogsForTests.includeCoreDiagnostics),
    ).toEqual({
      included: all([DAYS[6]], [STREAMS.session, STREAMS.audit]),
      skipped: tooLarge([
        ...all([DAYS[5]]),
        ...all([DAYS[4]], [STREAMS.audit]),
      ]),
    });
  });

  it('spends nothing on a half-written copy, a linked folder or an unreadable one', async () => {
    const { includeCoreDiagnostics } = feedbackLogsForTests;
    const current = STREAMS.session(DAYS[6]);
    await sized(current, 25 * MiB);
    await sized(`${current}.tmp`, 25 * MiB);
    await fill({ session: 10 }, [DAYS[5]]);
    const audit = dirname(STREAMS.audit(DAYS[0]));
    for (const day of DAYS)
      await sized(join(root, 'elsewhere', `${day}.jsonl`), 20 * MiB);
    await symlink(join(root, 'elsewhere'), audit, 'dir');
    const kept = all(DAYS.slice(5), [STREAMS.session]);
    expect(await collected(includeCoreDiagnostics)).toEqual({
      included: kept,
      skipped: [
        `symlink ${zipPathOf(audit)}`,
        ...tooLarge([`${zipPathOf(current)}.tmp`]),
      ],
    });
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    await fill({ app: 16 });
    await chmod(dirname(current), 0o000);
    try {
      const { included, skipped } = await collected(includeCoreDiagnostics);
      expect(included).toEqual(all(DAYS.slice(4), [STREAMS.app]));
      expect(skipped).toContain(`inaccessible ${zipPathOf(dirname(current))}`);
    } finally {
      await chmod(dirname(current), 0o755);
    }
  });

  it('keeps the newest pipeline runs within the size and file limits, or keeps all in a saved bundle', async () => {
    const { includePipelineDiagnostics } = feedbackLogsForTests;
    const executions = join(getDataDir(), 'pipeline-executions');
    const seed = async (
      index: number,
      bytes: number,
      steps = 0,
    ): Promise<void> => {
      const id = `exec-${index}`;
      await put(
        join(executions, `${id}.json`),
        JSON.stringify({
          id,
          pipeline_id: 'deploy',
          status: 'completed',
          started_at: `${DAYS[index]}T00:00:00.000Z`,
        }),
      );
      await sized(join(executions, id, 'output.log'), bytes);
      for (let step = 0; step < steps; step += 1)
        await put(join(executions, id, 'steps', `${step}.log`), 'ok\n');
    };
    const paths = (index: number): string[] => [
      `pipeline-executions/exec-${index}.json`,
      `pipeline-executions/exec-${index}/output.log`,
    ];
    const omitted = (index: number): string[] =>
      tooLarge([
        `pipeline-executions/exec-${index}.json`,
        `pipeline-executions/exec-${index}`,
      ]);
    for (const index of DAYS.keys()) await seed(index, 15 * MiB);
    const { included, skipped } = await reported('pipelines');
    expect(included).toEqual(expect.arrayContaining(paths(6)));
    for (const index of [0, 1, 2, 3, 4, 5]) {
      expect(included).not.toContain(paths(index)[1]);
      expect(skipped).toEqual(expect.arrayContaining(omitted(index)));
    }
    expect(await collected(includePipelineDiagnostics, false)).toEqual({
      included: [...DAYS.keys()].flatMap(paths).sort(),
      skipped: [],
    });

    await rm(executions, { recursive: true });
    await seed(6, 1, 599);
    await seed(5, 1, 599);
    const byCount = await collected(includePipelineDiagnostics);
    expect(byCount.included).toHaveLength(601);
    expect(byCount.included).toEqual(expect.arrayContaining(paths(6)));
    expect(byCount.skipped).toEqual(omitted(5));
  });

  it('tells the report dialog that the diagnostics are too large', async () => {
    const channel = IPC_CHANNELS.feedbackDiagnosticsPrepare;
    const error = new FeedbackArchiveSizeLimitError('contents');
    expect(toAppError(error)?.detail).toMatchObject({
      name: 'FeedbackArchiveSizeLimitError',
      message: 'Diagnostics contents exceed the size limit',
    });
    const invoked = new Error(
      `Error invoking remote method '${channel}': ${String(toIpcRejection(channel, error))}`,
    );
    Object.assign(globalThis, {
      window: {
        api: {
          prepareFeedbackDiagnostics: () => Promise.reject(invoked),
        },
      },
    });
    try {
      await expect(
        createDesktopFeedbackReportClient().prepareDiagnostics?.({
          context: { activePage: 'usage' },
        }),
      ).rejects.toBeInstanceOf(FeedbackDiagnosticsTooLargeError);
    } finally {
      Reflect.deleteProperty(globalThis, 'window');
    }
  });
});
