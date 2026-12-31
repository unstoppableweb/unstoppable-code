import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DIRECTORY = path.resolve(
  import.meta.dirname,
  '../../../../../.playwright/work-after-quit-stand-in/evidence',
);
const PRIVATE = [
  /sk-[A-Za-z0-9_-]{8,}/,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /bearer\s+\S+/i,
  /(?:access|refresh|id)_?token/i,
  /[\w.+-]+@[\w-]+\.[\w.-]+/,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
  /(?:account|organization|org)_?(?:uu)?id/i,
];

export function holdsPrivateData(text) {
  return PRIVATE.some((pattern) => pattern.test(text));
}

export function saveEvidence(name, evidence, userDataDir) {
  const text = JSON.stringify(evidence, null, 2)
    .replaceAll(userDataDir, '<data>')
    .replaceAll(os.userInfo().homedir, '<home>');
  if (holdsPrivateData(text)) {
    process.stdout.write(
      `[quit-check] ${name}: privacy check FAILED, not saved\n`,
    );
    throw new Error('The evidence failed the privacy check and was not saved.');
  }
  mkdirSync(DIRECTORY, { recursive: true });
  writeFileSync(path.join(DIRECTORY, `${name}.json`), `${text}\n`);
  process.stdout.write(`[quit-check] ${name}: privacy check passed\n${text}\n`);
}
