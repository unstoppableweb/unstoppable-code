import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

const [modelsDir, mode, audioPath] = process.argv.slice(2);
if (
  !modelsDir ||
  !['check', 'speech', 'empty', 'cancel'].includes(mode ?? '')
) {
  process.stderr.write(
    'usage: dictation-worker-qualification-harness.mjs <models dir> <check|speech|empty|cancel> [audio file]\n',
  );
  process.exit(2);
}

const { DictationTakes } = await import(
  join(
    root,
    'packages',
    'core-runtime',
    'src',
    'node',
    'dictation-session',
    'index.ts',
  )
);
const { runDictation } = await import(
  join(
    root,
    'packages',
    'execution-engine',
    'src',
    'node',
    'speech-engine',
    'dictation-worker.ts',
  )
);
const { DEFAULT_SPEECH_MODEL } = await import(
  join(root, 'packages', 'core-runtime', 'src', 'dictation', 'manifest.ts')
);
const { createSpeechModelStoreHost } = await import(
  join(root, 'packages', 'core-runtime', 'src', 'node', 'dictation.ts')
);

const store = createSpeechModelStoreHost({
  supported: () => true,
  modelsDir,
  baseUrl: null,
  fetch: () => Promise.reject(new Error('the harness downloads nothing')),
});
const installed = await store.isInstalled(DEFAULT_SPEECH_MODEL);
if (mode === 'check') process.exit(installed ? 0 : 3);
if (!installed) {
  process.stderr.write(`${DEFAULT_SPEECH_MODEL.id} is not installed\n`);
  process.exit(3);
}

const TAKE_END_MS = 60_000;
const CHUNK_BYTES = 3_200;
const asr = {
  root: join(modelsDir, DEFAULT_SPEECH_MODEL.id),
  model:
    DEFAULT_SPEECH_MODEL.architecture === 'small-streaming'
      ? 'small'
      : 'medium',
};

let engineReady;
const readyOnce = new Promise((resolve) => {
  engineReady = resolve;
});
let inFlight = 0;

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

async function drained() {
  await readyOnce;
  while (inFlight > 0) await nextTurn();
  await nextTurn();
}

function forkInProcess(model) {
  const toWorker = new Set();
  const toHost = new Set();
  const exitListeners = new Set();
  let exited = false;
  const deliver = (listeners, data, onDelivered = () => undefined) => {
    setImmediate(() => {
      onDelivered();
      if (exited) return;
      for (const listener of listeners) listener({ data, ports: [] });
    });
  };
  const parent = {
    on(channel, listener) {
      if (channel === 'message') toWorker.add(listener);
      return parent;
    },
    postMessage(event) {
      deliver(toHost, event);
    },
  };
  const worker = {
    post(command) {
      inFlight += 1;
      deliver(toWorker, command, () => {
        inFlight -= 1;
      });
    },
    transfer() {
      throw new Error('dictation never transfers a port');
    },
    onEvent(listener) {
      toHost.add(({ data }) => listener(data));
    },
    onExit(listener) {
      exitListeners.add(listener);
    },
    kill() {
      if (exited) return;
      exited = true;
      for (const listener of exitListeners) listener();
    },
  };
  const ready = new Promise((resolve, reject) => {
    worker.onEvent((event) => {
      if (event.type === 'ready') resolve();
      else if (event.type === 'error' && event.take === undefined)
        reject(new Error(`dictation worker failed: ${event.code}`));
    });
  });
  ready.then(engineReady, () => undefined);
  runDictation(parent, model).catch((error) => {
    parent.postMessage({ type: 'error', code: 'model_load_failed' });
    process.stderr.write(`${error?.stack ?? error}\n`);
  });
  return { worker, ready };
}

const events = [];
let settle;
const over = new Promise((resolve) => {
  settle = resolve;
});
const dictation = new DictationTakes({
  resolveModel: async () => asr,
  fork: forkInProcess,
  emit(event) {
    const { sessionId: _sessionId, ...rest } = event;
    events.push(rest);
    process.stdout.write(`${JSON.stringify(rest)}\n`);
    if (event.type === 'stopped' || event.type === 'error') settle();
  },
});

const sessionId = 'qualification';
await dictation.start(sessionId);
const input =
  mode === 'speech' ? readFileSync(audioPath) : Buffer.alloc(32_000);
if (mode !== 'empty') {
  for (let at = 0; at < input.length; at += CHUNK_BYTES)
    dictation.pushAudio(sessionId, input.subarray(at, at + CHUNK_BYTES));
}
if (mode === 'cancel') {
  await readyOnce;
  dictation.cancel(sessionId);
  await new Promise((resolve) => setTimeout(resolve, 2_000));
} else {
  await drained();
  dictation.stop(sessionId);
  await Promise.race([
    over,
    new Promise((resolve) => setTimeout(resolve, TAKE_END_MS)),
  ]);
}
dictation.shutdown();
process.stderr.write(`events: ${events.length}\n`);
process.exit(0);
