import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import { existsSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type {
  loadMoonshineModule as MoonshineLoadModule,
  ModelArch as MoonshineModelArch,
  TextToSpeech as MoonshineTextToSpeech,
  Transcriber as MoonshineTranscriber,
} from '@moonshine-ai/moonshine-wasm';

const ENGINE_THREADS = 4;

export interface MoonshineBinding {
  readonly loadMoonshineModule: typeof MoonshineLoadModule;
  readonly TextToSpeech: typeof MoonshineTextToSpeech;
  readonly Transcriber: typeof MoonshineTranscriber;
  readonly ModelArch: typeof MoonshineModelArch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isMoonshineBinding(value: unknown): value is MoonshineBinding {
  return (
    isRecord(value) &&
    typeof value.loadMoonshineModule === 'function' &&
    typeof value.TextToSpeech === 'function' &&
    typeof value.Transcriber === 'function' &&
    isRecord(value.ModelArch)
  );
}

function capThreads(): void {
  const nav: unknown = Reflect.get(globalThis, 'navigator');
  if (typeof nav !== 'object' || nav === null) return;
  Object.defineProperty(nav, 'hardwareConcurrency', {
    value: Math.min(ENGINE_THREADS, availableParallelism()),
    configurable: true,
  });
}

export function loadMoonshine(): MoonshineBinding {
  capThreads();
  const require = createRequire(__filename);
  const dist = unpackedPath(
    dirname(require.resolve('@moonshine-ai/moonshine-wasm/moonshine.mjs')),
  );
  const loaded: unknown = require(join(dist, 'index.js'));
  if (!isMoonshineBinding(loaded))
    throw new Error('@moonshine-ai/moonshine-wasm has an unexpected shape');
  return loaded;
}

export function unpackedPath(path: string): string {
  const archive = `${sep}app.asar${sep}`;
  if (!path.includes(archive)) return path;
  const unpacked = path.replace(archive, `${sep}app.asar.unpacked${sep}`);
  return existsSync(unpacked) ? unpacked : path;
}

export function manifestFileNames(manifest: string): string[] {
  const parsed: unknown = JSON.parse(manifest);
  if (!isRecord(parsed) || !Array.isArray(parsed.groups))
    throw new Error('Unexpected model manifest');
  const names: string[] = [];
  for (const group of parsed.groups) {
    if (!isRecord(group) || !Array.isArray(group.files))
      throw new Error('Unexpected model manifest');
    for (const file of group.files) {
      if (!isRecord(file) || typeof file.name !== 'string')
        throw new Error('Unexpected model manifest');
      names.push(file.name);
    }
  }
  return names;
}

export function modelPath(root: string, name: string): string {
  const base = resolve(root);
  const path = resolve(base, name);
  if (!path.startsWith(`${base}${sep}`))
    throw new Error('Model file outside its folder');
  return path;
}

export async function readModelFiles(
  root: string,
  manifest: string,
): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>();
  for (const name of manifestFileNames(manifest))
    files.set(name, new Uint8Array(await readFile(modelPath(root, name))));
  return files;
}
