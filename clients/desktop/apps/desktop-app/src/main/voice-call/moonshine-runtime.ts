/**
 * Moonshine Voice (`@moonshine-ai/moonshine-wasm`) for the speech worker:
 * loading the WebAssembly binding and reading model files from the verified
 * speech model store. Every model reaches the library as bytes, so it
 * downloads nothing. The worker bundle keeps the package external so it
 * finds its `.wasm` beside itself; packaged builds ship the package
 * unpacked from the app archive (`asarUnpack`), because its engine threads
 * are worker threads that load `moonshine.mjs` from disk.
 */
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

/**
 * Engine threads. The module sizes its thread pool from
 * `navigator.hardwareConcurrency`, which is dozens on a large Mac; beyond four
 * threads neither engine got faster.
 */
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

/** Caps the thread pool the module creates; this process is the worker's. */
function capThreads(): void {
  const nav: unknown = Reflect.get(globalThis, 'navigator');
  if (typeof nav !== 'object' || nav === null) return;
  Object.defineProperty(nav, 'hardwareConcurrency', {
    value: Math.min(ENGINE_THREADS, availableParallelism()),
    configurable: true,
  });
}

/**
 * The binding, loaded like a native addon: with `require`, which loads this
 * ES module (it has no top-level await) in Electron's Node. The package
 * exports only an `import` condition, so its folder is found through the
 * exported `./moonshine.mjs` and its entry required by path. Not `import()`,
 * which packaged builds can't run outside a bundle.
 */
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

/**
 * `path`'s unpacked copy when it is inside a packaged app's archive.
 * Electron reads archived files for `fs`, but a worker thread loads its
 * script from disk, so the engine must start from the unpacked copy.
 */
export function unpackedPath(
  path: string,
  exists: (path: string) => boolean = existsSync,
): string {
  const archive = `${sep}app.asar${sep}`;
  if (!path.includes(archive)) return path;
  const unpacked = path.replace(archive, `${sep}app.asar.unpacked${sep}`);
  return exists(unpacked) ? unpacked : path;
}

/** File names from one of the module's dependency manifests. */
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

/** `name` under `root`, refusing anything that would leave it. */
export function modelPath(root: string, name: string): string {
  const base = resolve(root);
  const path = resolve(base, name);
  if (!path.startsWith(`${base}${sep}`))
    throw new Error('Model file outside its folder');
  return path;
}

/** The manifest's files, read from `root` and keyed by manifest name. */
export async function readModelFiles(
  root: string,
  manifest: string,
): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>();
  for (const name of manifestFileNames(manifest))
    files.set(name, new Uint8Array(await readFile(modelPath(root, name))));
  return files;
}
