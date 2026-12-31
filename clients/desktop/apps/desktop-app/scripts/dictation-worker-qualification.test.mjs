import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const harness = join(here, 'dictation-worker-qualification-harness.mjs');
const fixture = join(
  root,
  'scripts',
  'fixtures',
  'dictation',
  'librispeech-121-121726-0000.s16le',
);
const qualification = process.env.CANOPY_DICTATION_WORKER_QUALIFICATION === '1';
const modelsDir = process.env.CANOPY_DICTATION_WORKER_MODEL_DIR || '';
const CASE_TIMEOUT_MS = 180_000;

const scratch = mkdtempSync(join(tmpdir(), 'dictation-worker-qualification-'));
const electronDist = join(scratch, 'electron-dist');
after(() => rmSync(scratch, { recursive: true, force: true }));

const harnessEnv = {
  ...process.env,
  ELECTRON_OVERRIDE_DIST_PATH: electronDist,
};

function missing(what) {
  if (qualification) {
    throw new Error(
      `${what} is required when CANOPY_DICTATION_WORKER_QUALIFICATION=1`,
    );
  }
  return `${what} not available`;
}

function modelInstalled() {
  if (!modelsDir) return false;
  const check = spawnSync(
    process.execPath,
    ['--import', 'tsx', harness, modelsDir, 'check'],
    { cwd: root, env: harnessEnv, encoding: 'utf8', timeout: 60_000 },
  );
  if (check.status === 0) return true;
  if (check.status === 3) return false;
  throw new Error(
    `the harness could not check the model: ${check.error ?? check.stderr}`,
  );
}

const modelSkip = modelInstalled()
  ? false
  : missing(
      'a verified speech model (CANOPY_DICTATION_WORKER_MODEL_DIR, from apps/desktop-app/scripts/fetch-speech-model.mjs)',
    );

function take(mode, audio) {
  return new Promise((resolve, reject) => {
    const args = ['--import', 'tsx', harness, modelsDir, mode];
    if (audio) {
      const path = join(scratch, `${mode}-${Date.now()}.s16le`);
      writeFileSync(path, audio);
      args.push(path);
    }
    const child = spawn(process.execPath, args, {
      cwd: root,
      env: harnessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`the ${mode} take did not end: ${stderr}`));
    }, CASE_TIMEOUT_MS);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const lines = stdout.split('\n').filter(Boolean);
      resolve({ code, signal, stderr, events: lines.map(parse) });
    });
  });
}

function parse(line) {
  try {
    return JSON.parse(line);
  } catch {
    assert.fail(`the harness wrote a line that is not JSON: ${line}`);
  }
}

function words(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z' ]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

function wordErrorRate(reference, hypothesis) {
  const ref = words(reference);
  const hyp = words(hypothesis);
  let previous = Array.from({ length: hyp.length + 1 }, (_, j) => j);
  for (let i = 1; i <= ref.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= hyp.length; j += 1) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[hyp.length] / ref.length;
}

const SEGMENT_JOINING = ['linux', 'darwin'];

test(
  'streams interim text, then final and stopped, and joins segments without stray capitals',
  { skip: modelSkip, timeout: CASE_TIMEOUT_MS + 10_000 },
  async (t) => {
    const reference =
      'Also, a popular contrivance whereby love making may be suspended but not stopped during the picnic season.';
    const speech = readFileSync(fixture);
    const pauseAt = 40_000 * 2;
    const audio = Buffer.concat([
      speech.subarray(0, pauseAt),
      Buffer.alloc(16_000 * 2 * 1.5),
      speech.subarray(pauseAt),
    ]);
    const result = await take('speech', audio);
    assert.equal(result.code, 0, result.stderr);

    const types = result.events.map((event) => event.type);
    assert.ok(types.length >= 3, `too few events: ${types.join(', ')}`);
    assert.deepEqual(types.slice(-2), ['final', 'stopped']);
    assert.ok(
      types.slice(0, -2).every((type) => type === 'interim'),
      `unexpected events before final: ${types.join(', ')}`,
    );
    const interims = result.events.filter((event) => event.type === 'interim');
    assert.ok(interims.every((event) => event.text.length > 0));

    const final = result.events.at(-2).text;
    assert.ok(
      wordErrorRate(reference, final) <= 0.2,
      `final text too far from the reference: ${final}`,
    );
    assert.match(final, /^[A-Z]/);
    if (!SEGMENT_JOINING.includes(process.platform)) {
      const reason = `${process.platform} takes don't join segments`;
      if (qualification) assert.fail(`${reason}; qualify on Linux`);
      t.skip(reason);
      return;
    }
    const strayCapitals = final
      .split(/\s+/)
      .slice(1)
      .filter((word) => /^[A-Z]/.test(word) && word !== 'I');
    assert.deepEqual(strayCapitals, [], `stray capitals in: ${final}`);
  },
);

test(
  'a take with no audio sends an empty final and stops',
  { skip: modelSkip, timeout: CASE_TIMEOUT_MS + 10_000 },
  async () => {
    const result = await take('empty');
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.events, [
      { type: 'final', text: '' },
      { type: 'stopped' },
    ]);
  },
);

test(
  'a cancelled take sends no final',
  { skip: modelSkip, timeout: CASE_TIMEOUT_MS + 10_000 },
  async () => {
    const result = await take('cancel');
    assert.equal(result.code, 0, result.stderr);
    assert.ok(
      !result.events.some((event) => event.type === 'final'),
      JSON.stringify(result.events),
    );
  },
);
