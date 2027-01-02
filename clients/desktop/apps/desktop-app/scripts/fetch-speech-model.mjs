#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, mkdtempSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const [target] = process.argv.slice(2);
if (!target) {
  process.stderr.write('usage: fetch-speech-model.mjs <models dir>\n');
  process.exit(2);
}

const RELAUNCHED = 'CANOPY_FETCH_SPEECH_MODEL_TSX';
if (process.env[RELAUNCHED] !== '1') {
  const electronDist = mkdtempSync(join(tmpdir(), 'fetch-speech-model-'));
  try {
    const run = spawnSync(
      process.execPath,
      ['--import', 'tsx', fileURLToPath(import.meta.url), target],
      {
        stdio: 'inherit',
        env: {
          ...process.env,
          [RELAUNCHED]: '1',
          ELECTRON_OVERRIDE_DIST_PATH: electronDist,
        },
      },
    );
    if (run.error) throw run.error;
    process.exitCode = run.status ?? 1;
  } finally {
    rmSync(electronDist, { recursive: true, force: true });
  }
} else {
  await install(resolve(target));
}

async function install(modelsDir) {
  const { DEFAULT_SPEECH_MODEL } =
    await import('../../../packages/core-runtime/src/dictation/manifest.ts');
  const { createSpeechModelStoreHost, RELEASE_SPEECH_MODEL_BASE_URL } =
    await import('../../../packages/core-runtime/src/node/dictation.ts');

  async function sha256Of(path) {
    const hash = createHash('sha256');
    try {
      await pipeline(createReadStream(path), hash);
    } catch {
      return null;
    }
    return hash.digest('hex');
  }

  const host = createSpeechModelStoreHost({
    supported: () => true,
    modelsDir,
    baseUrl: RELEASE_SPEECH_MODEL_BASE_URL,
    fetch: (url, init) => fetch(url, { ...init, redirect: 'error' }),
  });
  const model = DEFAULT_SPEECH_MODEL;
  const directory = join(modelsDir, model.id);

  if (await host.isInstalled(model)) {
    for (const file of model.files) {
      const name = file.path.split('/').pop();
      if ((await sha256Of(join(directory, name))) !== file.sha256) {
        process.stderr.write(
          `fetch-speech-model: ${name} differs from its pinned sha256; installing again\n`,
        );
        await rm(directory, { recursive: true, force: true });
        break;
      }
    }
  }
  if (!(await host.isInstalled(model))) {
    let reported = 0;
    await host.install(model, {
      signal: AbortSignal.timeout(30 * 60_000),
      onProgress: ({ phase, receivedBytes, totalBytes }) => {
        const percent = Math.floor((receivedBytes / totalBytes) * 100);
        if (percent >= reported + 10 || phase === 'verifying') {
          reported = percent;
          process.stderr.write(`fetch-speech-model: ${phase} ${percent}%\n`);
        }
      },
    });
  }
  if (!(await host.isInstalled(model))) {
    process.stderr.write(`fetch-speech-model: ${model.id} did not install\n`);
    process.exit(1);
  }
  process.stdout.write(`${directory}\n`);
}
