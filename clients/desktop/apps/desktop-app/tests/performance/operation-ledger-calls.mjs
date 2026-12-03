// CAN-8634: what each operation ledger call costs before L5 moves the ledger
// into the daemon. One chat turn's ledger calls run two ways over the same
// fresh, seeded ledger: in process, as Electron main runs them today, and
// through RemoteOperationService over a real daemon owner connection, with
// the ledger row flipped to the daemon by the trusted test seam (CAN-5092).
// The daemon runs in its own process (operation-ledger-calls-host.mjs).
//
//   node --import tsx apps/desktop-app/tests/performance/operation-ledger-calls.mjs
//     [--rounds 7] [--turns 30] [--warmup 20] [--progress 5] [--batch 5]
//     [--seed 1000] [--out <file.json>] [--no-check]
//
// Rounds alternate which arm goes first. It prints p50 and p95 per call and
// per turn for each arm, and fails when a remote p95 is over its ceiling.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { arch, cpus, platform, release, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createCanopyClientLease } from '@canopy/core-client';
import { connectCanopyClient } from '@canopy/core-client/node';
import {
  OperationService,
  RemoteOperationService,
} from '@canopy/core-runtime/node/operations';
import { operationLedgerPath } from '@canopy/core-runtime/node/operations/daemon';
import { OperationLedger } from '@canopy/core-runtime/node/operations/ledger';
import { createCanopyOwnerProof } from '@canopy/core-transport';
import {
  CORE_OPERATION_LEDGER_INSTRUCTION_DEFINITIONS,
  CORE_OPERATION_LEDGER_QUERY_DEFINITIONS,
  CORE_OPERATION_LEDGER_STREAM_DEFINITIONS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { percentile } from './statistics.mjs';

/**
 * Remote p95 ceilings in milliseconds, per call and per turn, set from the
 * first measuring run (recorded on CAN-8634) with headroom for a shared CI
 * runner. A remote p95 over its ceiling fails the run.
 */
export const REMOTE_P95_CEILINGS_MS = {
  admit: 10,
  transition: 10,
  reportProgress: 10,
  finish: 10,
  get: 10,
  list: 15,
  eventDelivery: 15,
  admitInitiatedRuns: 15,
  listUnfinished: 15,
  turn: 60,
};

const CALLS = [
  'admit',
  'transition',
  'reportProgress',
  'finish',
  'get',
  'list',
  'eventDelivery',
  'admitInitiatedRuns',
  'listUnfinished',
];

const KIND = 'core.helper.run';
const SCOPE = { workspaceId: 'bench', worktreeId: 'main' };
const ORIGIN = { kind: 'client', sourceId: 'desktop-window-1' };
const OWNER = { kind: 'principal', id: 'local-user' };
const DOMAIN = {
  domain: 'helpers',
  kinds: [KIND],
  restartClass: 'lost',
  cancel: () => Promise.resolve('cancelled'),
};

const DEFINITIONS = {
  queries: {
    ...CORE_TRANSPORT_QUERY_DEFINITIONS,
    ...CORE_OPERATION_LEDGER_QUERY_DEFINITIONS,
  },
  instructions: {
    ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
    ...CORE_OPERATION_LEDGER_INSTRUCTION_DEFINITIONS,
  },
  streams: CORE_OPERATION_LEDGER_STREAM_DEFINITIONS,
};

const HERE = dirname(fileURLToPath(import.meta.url));

function options() {
  const { values } = parseArgs({
    options: {
      rounds: { type: 'string', default: '7' },
      turns: { type: 'string', default: '30' },
      warmup: { type: 'string', default: '20' },
      progress: { type: 'string', default: '5' },
      batch: { type: 'string', default: '5' },
      seed: { type: 'string', default: '1000' },
      out: { type: 'string' },
      'no-check': { type: 'boolean', default: false },
    },
  });
  const count = (name, min) => {
    const value = Number(values[name]);
    if (!Number.isInteger(value) || value < min)
      throw new Error(`--${name} must be an integer of at least ${min}.`);
    return value;
  };
  return {
    rounds: count('rounds', 7),
    turns: count('turns', 1),
    warmup: count('warmup', 0),
    progress: count('progress', 1),
    batch: count('batch', 1),
    seed: count('seed', 0),
    out: values.out,
    check: !values['no-check'],
  };
}

/** A keyed request, as a chat turn's admission is. */
function keyedRequest(status = 'queued') {
  const idempotencyKey = randomUUID();
  return {
    kind: KIND,
    status,
    receipt: {
      caller: 'operation-ledger-calls',
      idempotencyKey,
      fingerprint: createHash('sha256').update(idempotencyKey).digest('hex'),
    },
    origin: ORIGIN,
    owner: OWNER,
    scope: SCOPE,
  };
}

/** Settled history, so get and list read a ledger that has been used. */
async function seed(service, count) {
  for (let done = 0; done < count; done += 100) {
    const runs = Array.from({ length: Math.min(100, count - done) }, () => ({
      request: keyedRequest('running'),
      finishAs: { status: 'completed' },
    }));
    await service.admitInitiatedRuns({ runs });
  }
}

/**
 * Resolves when the subscriber sees the operation's terminal event: the
 * stream delivering the turn's last event to Electron main.
 */
function terminalEvent(service) {
  const waiting = new Map();
  const unsubscribe = service.subscribe((event) => {
    const resolve = waiting.get(event.operation.operationId);
    if (resolve && event.operation.status === 'completed') {
      waiting.delete(event.operation.operationId);
      resolve(performance.now());
    }
  });
  return {
    wait: (operationId) =>
      new Promise((resolve) => waiting.set(operationId, resolve)),
    close: unsubscribe,
  };
}

async function timed(samples, name, call) {
  const start = performance.now();
  const result = await call();
  samples[name].push(performance.now() - start);
  return result;
}

/** One chat turn's ledger calls, in order, plus a batch and a recovery read. */
async function turn(arm, settings, samples) {
  const { service, events, listUnfinished } = arm;
  const started = performance.now();
  const admitted = await timed(samples, 'admit', () =>
    service.admit(keyedRequest()),
  );
  if (admitted.status !== 'accepted')
    throw new Error(`admit answered ${admitted.status}`);
  const { operationId } = admitted.operation;
  await timed(samples, 'transition', () =>
    service.transition(operationId, 'running'),
  );
  for (let step = 1; step <= settings.progress; step += 1)
    await timed(samples, 'reportProgress', () =>
      service.reportProgress(operationId, step / settings.progress),
    );
  const delivered = events.wait(operationId);
  const finishing = performance.now();
  await timed(samples, 'finish', () =>
    service.finish(operationId, { status: 'completed' }),
  );
  samples.eventDelivery.push((await delivered) - finishing);
  await timed(samples, 'get', () => service.get(operationId));
  await timed(samples, 'list', () => service.list({ scope: SCOPE, limit: 50 }));
  samples.turn.push(performance.now() - started);
  const runs = Array.from({ length: settings.batch }, () => ({
    request: keyedRequest('running'),
    finishAs: { status: 'completed' },
  }));
  await timed(samples, 'admitInitiatedRuns', () =>
    service.admitInitiatedRuns({ runs }),
  );
  await timed(samples, 'listUnfinished', () =>
    listUnfinished({ kinds: [KIND], limit: 500 }),
  );
}

function emptySamples() {
  return Object.fromEntries([...CALLS, 'turn'].map((name) => [name, []]));
}

async function inProcessArm(root, settings) {
  const dataRoot = join(root, 'in-process');
  const ledgerFile = operationLedgerPath(dataRoot);
  await mkdir(dirname(ledgerFile), { recursive: true });
  const service = new OperationService({
    openLedger: () => OperationLedger.open(ledgerFile),
    onError: (error, context) => {
      throw new Error(`in-process ${context}: ${error}`);
    },
  });
  service.registerDomain(DOMAIN);
  await service.ready();
  await seed(service, settings.seed);
  const events = terminalEvent(service);
  return {
    name: 'inProcess',
    service,
    events,
    listUnfinished: (query) => service.listUnfinished(query),
    close: async () => {
      events.close();
      service.close();
    },
  };
}

async function remoteArm(root, settings) {
  const dataRoot = join(root, 'daemon');
  await mkdir(dataRoot, { mode: 0o700 });
  const ownerSecret = randomBytes(32);
  const host = fork(join(HERE, 'operation-ledger-calls-host.mjs'), [], {
    execArgv: ['--import', 'tsx'],
    env: {
      ...process.env,
      CANOPY_OPERATION_LEDGER_CALLS_HOST: JSON.stringify({
        dataRoot,
        ownerSecret: ownerSecret.toString('hex'),
      }),
    },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const exited = new Promise((resolve) => host.once('exit', resolve));
  const ready = await new Promise((resolve, reject) => {
    host.once('message', resolve);
    host.once('exit', (code) =>
      reject(new Error(`the daemon host exited (${code}) before it was ready`)),
    );
  });
  const dataRootHash = createHash('sha256').update(dataRoot).digest('hex');
  const client = await connectCanopyClient({
    endpoint: {
      kind: 'socket',
      path: ready.endpointPath,
      auth: {
        secret: await readFile(ready.tokenRef, 'utf8'),
        dataRootHash,
      },
    },
    clientName: 'operation-ledger-calls',
    clientVersion: '0',
    definitions: DEFINITIONS,
    ownerProof: (connectionId) =>
      createCanopyOwnerProof(ownerSecret, connectionId, dataRootHash),
  });
  // The daemon expires a lease that is not renewed, so the run holds one
  // that renews itself for as long as it measures.
  const lease = createCanopyClientLease({
    client,
    attach: async () => {
      throw new Error('The benchmark lost its daemon connection.');
    },
    identity: {
      clientInstanceId: `operation-ledger-calls:${randomUUID()}`,
      interfaceKind: 'desktop',
      label: 'Operation ledger call benchmark',
    },
    renewalIntervalMs: 15_000,
    presence: () => ({ interactive: false, foreground: false }),
  });
  await lease.acquire();
  const service = new RemoteOperationService({
    transport: () => Promise.resolve(client),
    onError: (error, context) => {
      throw new Error(`remote ${context}: ${error}`);
    },
  });
  service.registerDomain(DOMAIN);
  await service.ready();
  await seed(service, settings.seed);
  const events = terminalEvent(service);
  return {
    name: 'remote',
    daemonPid: ready.pid,
    service,
    events,
    listUnfinished: (query) =>
      client.query('core.operationLedger.listUnfinished', query),
    close: async () => {
      events.close();
      service.close();
      await lease.release('normal_shutdown');
      await client.close();
      host.send({ command: 'stop' });
      await exited;
    },
  };
}

function summarize(samples) {
  return Object.fromEntries(
    Object.entries(samples).map(([name, values]) => {
      const round = (value) => Math.round(value * 1000) / 1000;
      return [
        name,
        {
          n: values.length,
          p50_ms: round(percentile(values, 0.5)),
          p95_ms: round(percentile(values, 0.95)),
        },
      ];
    }),
  );
}

function report(result) {
  const rows = [...CALLS, 'turn'].map((name) => {
    const local = result.arms.inProcess[name];
    const remote = result.arms.remote[name];
    const ceiling = REMOTE_P95_CEILINGS_MS[name];
    return [
      name.padEnd(19),
      `${local.p50_ms.toFixed(3)} / ${local.p95_ms.toFixed(3)}`.padStart(19),
      `${remote.p50_ms.toFixed(3)} / ${remote.p95_ms.toFixed(3)}`.padStart(19),
      String(ceiling).padStart(8),
    ].join('  ');
  });
  console.log(
    [
      `call                 in-process p50/p95      remote p50/p95  ceiling`,
      ...rows,
      `(ms; ${result.settings.rounds} rounds x ${result.settings.turns} turns per arm, ${result.settings.progress} progress reports, batches of ${result.settings.batch}, ${result.settings.seed} settled rows seeded)`,
    ].join('\n'),
  );
}

async function main() {
  const settings = options();
  // A socket path stays under the Unix limit only in a short directory.
  const base = platform() === 'win32' ? tmpdir() : '/tmp';
  const root = await realpath(await mkdtemp(join(base, 'oplc-')));
  const arms = [];
  try {
    arms.push(
      await inProcessArm(root, settings),
      await remoteArm(root, settings),
    );
    const samples = { inProcess: emptySamples(), remote: emptySamples() };
    for (const arm of arms) {
      const discard = emptySamples();
      for (let index = 0; index < settings.warmup; index += 1)
        await turn(arm, settings, discard);
    }
    for (let round = 0; round < settings.rounds; round += 1) {
      const order = round % 2 === 0 ? arms : [...arms].reverse();
      for (const arm of order)
        for (let index = 0; index < settings.turns; index += 1)
          await turn(arm, settings, samples[arm.name]);
    }
    const result = {
      schema: 'canopy.operation-ledger-calls.v1',
      generatedAt: new Date().toISOString(),
      environment: {
        platform: platform(),
        release: release(),
        arch: arch(),
        cpus: cpus().length,
        cpuModel: cpus()[0]?.model ?? null,
        node: process.version,
        ci: Boolean(process.env.CI),
      },
      settings,
      arms: {
        inProcess: summarize(samples.inProcess),
        remote: summarize(samples.remote),
      },
      ceilings: REMOTE_P95_CEILINGS_MS,
    };
    result.overCeiling = Object.entries(REMOTE_P95_CEILINGS_MS)
      .filter(([name, ceiling]) => result.arms.remote[name].p95_ms > ceiling)
      .map(([name, ceiling]) => ({
        call: name,
        p95_ms: result.arms.remote[name].p95_ms,
        ceiling_ms: ceiling,
      }));
    report(result);
    if (settings.out) {
      await mkdir(dirname(settings.out), { recursive: true });
      await writeFile(settings.out, `${JSON.stringify(result, null, 2)}\n`);
    }
    if (settings.check && result.overCeiling.length) {
      for (const over of result.overCeiling)
        console.error(
          `${over.call}: remote p95 ${over.p95_ms} ms is over its ${over.ceiling_ms} ms ceiling`,
        );
      process.exitCode = 1;
    }
  } finally {
    for (const arm of arms) await arm.close();
    await rm(root, { recursive: true, force: true });
  }
}

await main();
