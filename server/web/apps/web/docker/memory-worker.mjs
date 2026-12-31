import { existsSync } from 'node:fs';

import { DEFAULT_SECRET_FILES_DIR, loadSecretFiles } from './database-url.mjs';

const KEY_SETTING = 'MEMORY_AI_GATEWAY_API_KEY';

loadSecretFiles(
  process.env,
  process.env.CANOPY_SECRET_FILES_DIR ?? DEFAULT_SECRET_FILES_DIR,
);

if (!process.env[KEY_SETTING]?.trim()) {
  process.stdout.write(
    `Memory worker not started: ${KEY_SETTING} is not set. Set it to turn on memory.\n`,
  );
  process.exit(0);
}

const candidates = [
  new URL('../../../dist/memory-worker.js', import.meta.url),
  new URL('../dist/memory-worker.js', import.meta.url),
];
const bundle = candidates.find((url) => existsSync(url));
if (!bundle) {
  process.stderr.write(
    'The memory worker bundle is missing. Run pnpm run build:public first.\n',
  );
  process.exit(1);
}

await import(bundle.href);
