#!/usr/bin/env node
// Bundled beside the pure reader for Node-in-container and CI compatibility checks.
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { readPacmanRepository } from '../../src/main/updater/linux-pacman-repository.ts';
import { selfCheckPacmanSigningKey } from '../../src/main/updater/pacman-signature.ts';
import {
  pacmanVercmp,
  pkgverFromAppVersion,
} from '../../src/main/updater/pacman-version.ts';
export { pacmanVercmp };

const usage =
  'Usage: repo-availability.js --base-url <https-url> --brand <id> --repo <name> --package <name> --channel <stable|rc|internal> --keyring-dir <dir> --running-version <version> [--db-file <file> --sig-file <file>] [--self-check-key --signing-config <file>]';

async function main() {
  const { values } = parseArgs({
    options: {
      'base-url': { type: 'string' },
      brand: { type: 'string' },
      repo: { type: 'string' },
      package: { type: 'string' },
      channel: { type: 'string' },
      'keyring-dir': { type: 'string' },
      'running-version': { type: 'string' },
      'db-file': { type: 'string' },
      'sig-file': { type: 'string' },
      'self-check-key': { type: 'boolean', default: false },
      'signing-config': { type: 'string' },
    },
    strict: true,
  });
  if (
    values['self-check-key'] &&
    (!values['keyring-dir'] || !values['signing-config'])
  )
    throw new Error(usage);
  if (values['self-check-key']) {
    const config = JSON.parse(await readFile(values['signing-config'], 'utf8'));
    const repo = values.repo ?? 'unstoppable-code';
    const files = {
      key: path.join(values['keyring-dir'], `${repo}.gpg`),
      trusted: path.join(values['keyring-dir'], `${repo}-trusted`),
      revoked: path.join(values['keyring-dir'], `${repo}-revoked`),
    };
    const result = await selfCheckPacmanSigningKey(
      files,
      config.fingerprint,
      new Date(),
      config.overlapFingerprints ?? [],
    );
    console.log(JSON.stringify(result));
    process.exitCode = result.kind === 'verified' ? 0 : 1;
    return;
  }
  for (const name of [
    'base-url',
    'brand',
    'repo',
    'package',
    'channel',
    'keyring-dir',
    'running-version',
  ]) {
    if (!values[name]) throw new Error(usage);
  }
  if (!['stable', 'rc', 'internal'].includes(values.channel))
    throw new Error(usage);
  if (Boolean(values['db-file']) !== Boolean(values['sig-file']))
    throw new Error(usage);
  const running = pkgverFromAppVersion(
    values['running-version'],
    values.channel,
  );
  if (!running)
    throw new Error(
      `Invalid running version for ${values.channel}: ${values['running-version']}`,
    );
  const files = {
    key: path.join(values['keyring-dir'], `${values.repo}.gpg`),
    trusted: path.join(values['keyring-dir'], `${values.repo}-trusted`),
    revoked: path.join(values['keyring-dir'], `${values.repo}-revoked`),
  };
  let fetchImpl;
  if (values['db-file']) {
    const [db, sig] = await Promise.all([
      readFile(values['db-file']),
      readFile(values['sig-file']),
    ]);
    fetchImpl = async (url) =>
      new Response(url.toString().endsWith('.db.sig') ? sig : db);
  }
  const result = await readPacmanRepository({
    baseUrl: values['base-url'],
    brandId: values.brand,
    repoName: values.repo,
    packageName: values.package,
    channel: values.channel,
    keyringFiles: files,
    signal: new AbortController().signal,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  const output =
    result.kind === 'entry'
      ? { ...result, available: pacmanVercmp(result.pkgver, running) > 0 }
      : result;
  console.log(JSON.stringify(output));
  process.exitCode = result.kind === 'unusable' ? 1 : 0;
}

const invokedPath = process.argv[1]
  ? await realpath(process.argv[1]).catch(() => null)
  : null;
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 2;
  });
}
