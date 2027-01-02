import { createHash } from 'node:crypto';
import { constants as fsConstants, createReadStream } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { dirname, join, posix, relative } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import type { SpeechModelProxy } from '@canopy/protocol/canopy-core';
import {
  DEV_SPEECH_MODEL_BASE_URL_SUFFIX,
  RELEASE_SPEECH_MODEL_BASE_URL,
  RELEASE_VOICE_MODEL_BASE_URL,
  SpeechModelInstallError,
  type CoreDictationHost,
  type SpeechModelFile,
  type SpeechModelInstallProgress,
  type StoredSpeechModel,
} from '../dictation';

export const VERIFIED_MARKER = '.verified.json';
const STAGING_DIR = '.staging';
const PARTIAL_SUFFIX = '.partial';
const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PROGRESS_INTERVAL_MS = 250;

export {
  DEV_SPEECH_MODEL_BASE_URL_SUFFIX,
  RELEASE_SPEECH_MODEL_BASE_URL,
  RELEASE_VOICE_MODEL_BASE_URL,
};

const ALLOWED_OVERRIDE_SCHEMES = new Set(['https:', 'http:', 'file:']);

export type SpeechModelFetch = (
  url: string,
  init: {
    headers: Record<string, string>;
    signal: AbortSignal;
    proxies?: readonly SpeechModelProxy[];
  },
) => Promise<Response>;

export interface SpeechModelStoreHostOptions {
  readonly supported: () => boolean;
  readonly dataRoot?: string;
  readonly modelsDir: string;
  readonly baseUrl: string | null;
  readonly fetch: SpeechModelFetch;
}

interface VerifiedMarker {
  readonly id: string;
  readonly files: readonly {
    readonly path: string;
    readonly sizeBytes: number;
    readonly sha256: string;
  }[];
  readonly verifiedAt: string;
}

export function resolveSpeechModelBaseUrl(
  input: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly envPrefixes?: readonly string[];
    readonly isPackaged?: boolean;
    readonly flavor?: string;
  } = {},
): string | null {
  const env = input.env ?? {};
  const isPackaged = input.isPackaged ?? false;
  const flavor = input.flavor ?? 'development';
  const prefixes = input.envPrefixes ?? [];
  let override: string | undefined;
  for (const prefix of prefixes) {
    const candidate =
      env[`${prefix}_${DEV_SPEECH_MODEL_BASE_URL_SUFFIX}`]?.trim();
    if (candidate) {
      override = candidate;
      break;
    }
  }
  if (
    override &&
    (!isPackaged || flavor === 'development' || flavor === 'internal')
  ) {
    try {
      const parsed = new URL(override);
      if (
        ALLOWED_OVERRIDE_SCHEMES.has(parsed.protocol) &&
        (parsed.protocol !== 'file:' ||
          parsed.hostname === '' ||
          parsed.hostname.toLowerCase() === 'localhost')
      ) {
        return override;
      }
    } catch {}
  }
  return RELEASE_SPEECH_MODEL_BASE_URL;
}

export function speechModelRedirectMode(
  baseUrl: string | null,
): 'error' | 'follow' {
  return baseUrl === RELEASE_SPEECH_MODEL_BASE_URL ||
    baseUrl === RELEASE_VOICE_MODEL_BASE_URL
    ? 'error'
    : 'follow';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkName(name: string): string {
  if (!FILE_NAME.test(name)) {
    throw new SpeechModelInstallError(
      'storage',
      `The speech model lists an unusable file name: ${name}`,
    );
  }
  return name;
}

function installedPath(
  model: Pick<StoredSpeechModel, 'source'>,
  file: Pick<SpeechModelFile, 'path'>,
): string {
  if (model.source === 'recognition') {
    return checkName(posix.basename(file.path));
  }
  return join(...file.path.split('/').map(checkName));
}

function checkId(id: string): string {
  if (!MODEL_ID.test(id)) {
    throw new SpeechModelInstallError(
      'storage',
      `The speech model has an unusable id: ${id}`,
    );
  }
  return id;
}

async function sizeOf(path: string): Promise<number | null> {
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : null;
  } catch {
    return null;
  }
}

async function regularFileSizeOf(path: string): Promise<number | null> {
  try {
    const info = await lstat(path);
    return info.isFile() && !info.isSymbolicLink() && info.nlink <= 1
      ? info.size
      : null;
  } catch {
    return null;
  }
}

async function isUnsafeStagedFile(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isSymbolicLink() || !info.isFile() || info.nlink > 1;
  } catch {
    return false;
  }
}

async function isSymbolicLinkPath(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch {
    return false;
  }
}

async function assertNoSymlinksFromRoot(
  modelsDir: string,
  dataRoot: string | undefined,
  segments: readonly string[],
): Promise<void> {
  const anchor = dataRoot ?? dirname(modelsDir);
  const relToModels = relative(anchor, modelsDir);
  const prefixSegments =
    relToModels && !relToModels.startsWith('..')
      ? relToModels.split(/[/\\]/).filter((part) => part && part !== '.')
      : [];
  let current = anchor;
  if (await isSymbolicLinkPath(current)) {
    throw new SpeechModelInstallError(
      'storage',
      'Refusing to write or remove through a symbolic link in the speech model store.',
    );
  }
  for (const segment of [...prefixSegments, ...segments]) {
    if (!segment || segment === '.') continue;
    current = join(current, segment);
    if (await isSymbolicLinkPath(current)) {
      throw new SpeechModelInstallError(
        'storage',
        'Refusing to write or remove through a symbolic link in the speech model store.',
      );
    }
  }
}

async function assertNotHardLinkedOrSymlink(path: string): Promise<void> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1) {
      throw new SpeechModelInstallError(
        'storage',
        'Refusing to write to a linked or non-regular file in the speech model store.',
      );
    }
  } catch (error) {
    if (error instanceof SpeechModelInstallError) throw error;
  }
}

async function sha256Of(path: string, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) {
    if (chunk instanceof Buffer) hash.update(chunk);
  }
  return hash.digest('hex');
}

function abortError(): Error {
  const error = new Error('The download was stopped.');
  error.name = 'AbortError';
  return error;
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted || (error instanceof Error && error.name === 'AbortError')
  );
}

async function* fileChunks(
  path: string,
  start: number,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  for await (const chunk of createReadStream(path, { start, signal })) {
    if (chunk instanceof Buffer) yield chunk;
  }
}

async function* responseChunks(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  const cancel = (): void => {
    void reader.cancel().catch(() => {});
  };
  let completed = false;
  signal.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        return;
      }
      yield value;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!completed) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}/${path.split('/').map(encodeURIComponent).join('/')}`;
}

async function readMarker(directory: string): Promise<VerifiedMarker | null> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(join(directory, VERIFIED_MARKER), 'utf8'),
    );
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'id' in parsed &&
      'files' in parsed &&
      typeof parsed.id === 'string' &&
      Array.isArray(parsed.files)
    ) {
      const files: unknown[] = parsed.files;
      return {
        id: parsed.id,
        files: files.flatMap((file) =>
          isRecord(file) &&
          typeof file.path === 'string' &&
          typeof file.sizeBytes === 'number' &&
          typeof file.sha256 === 'string'
            ? [
                {
                  path: file.path,
                  sizeBytes: file.sizeBytes,
                  sha256: file.sha256,
                },
              ]
            : [],
        ),
        verifiedAt: 'verifiedAt' in parsed ? String(parsed.verifiedAt) : '',
      };
    }
  } catch {}
  return null;
}

export async function isVerifiedSpeechModelInstalled(
  modelsDir: string,
  entry: StoredSpeechModel,
): Promise<boolean> {
  if (!MODEL_ID.test(entry.id)) return false;
  const directory = join(modelsDir, entry.id);
  const marker = await readMarker(directory);
  if (!marker || marker.id !== entry.id) return false;
  if (marker.files.length !== entry.files.length) return false;
  for (const [index, file] of entry.files.entries()) {
    const recorded = marker.files[index];
    if (
      !recorded ||
      recorded.path !== file.path ||
      recorded.sizeBytes !== file.sizeBytes ||
      recorded.sha256 !== file.sha256
    ) {
      return false;
    }
    if (
      (await sizeOf(join(directory, installedPath(entry, file)))) !==
      file.sizeBytes
    ) {
      return false;
    }
  }
  return true;
}

export function createSpeechModelStoreHost(
  options: SpeechModelStoreHostOptions,
): CoreDictationHost {
  const { modelsDir, baseUrl, dataRoot } = options;
  const stagingRoot = join(modelsDir, STAGING_DIR);

  async function isInstalled(entry: StoredSpeechModel): Promise<boolean> {
    return isVerifiedSpeechModelInstalled(modelsDir, entry);
  }

  async function listIds(directory: string): Promise<string[]> {
    try {
      const entries = await readdir(directory, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isDirectory() && MODEL_ID.test(entry.name))
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  async function download(
    url: string,
    partial: string,
    offset: number,
    fileSize: number,
    signal: AbortSignal,
    proxies: readonly SpeechModelProxy[] | undefined,
    onBytes: (count: number, restarted: boolean) => void,
  ): Promise<void> {
    let append: boolean;
    let chunks: AsyncGenerator<Uint8Array>;
    let responseBody: ReadableStream<Uint8Array> | null = null;
    const stopReading = new AbortController();
    const readSignal = AbortSignal.any([signal, stopReading.signal]);
    if (url.startsWith('file:')) {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new SpeechModelInstallError(
          'network',
          `The speech model download has an invalid file URL: ${url}.`,
        );
      }
      if (
        parsed.hostname !== '' &&
        parsed.hostname.toLowerCase() !== 'localhost'
      ) {
        throw new SpeechModelInstallError(
          'network',
          `The speech model download refuses network file URLs (${url}).`,
        );
      }
      const path = fileURLToPath(parsed);
      if (path.startsWith('\\\\')) {
        throw new SpeechModelInstallError(
          'network',
          `The speech model download refuses UNC file paths (${url}).`,
        );
      }
      if ((await sizeOf(path)) === null) {
        throw new SpeechModelInstallError(
          'network',
          `The speech model download has no file at ${url}.`,
        );
      }
      append = offset > 0;
      chunks = fileChunks(path, offset, readSignal);
    } else {
      const headers: Record<string, string> =
        offset > 0 ? { Range: `bytes=${offset}-` } : {};
      let response: Response;
      try {
        response = await options.fetch(url, {
          headers,
          signal,
          ...(proxies && { proxies }),
        });
      } catch (error) {
        if (isAbort(error, signal)) throw abortError();
        if (error instanceof SpeechModelInstallError) throw error;
        throw new SpeechModelInstallError(
          'network',
          `Couldn't reach the speech model download: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const rangeStart = Number(
        /^bytes (\d+)-/.exec(response.headers.get('content-range') ?? '')?.[1],
      );
      if (offset > 0 && response.status === 206 && rangeStart === offset) {
        append = true;
      } else if (offset > 0 && response.status === 206) {
        await response.body?.cancel().catch(() => {});
        const relParent = relative(modelsDir, dirname(partial));
        const parentSegments =
          relParent && !relParent.startsWith('..')
            ? relParent.split(/[/\\]/).filter(Boolean)
            : [];
        await assertNoSymlinksFromRoot(modelsDir, dataRoot, parentSegments);
        await rm(partial, { force: true });
        onBytes(-offset, true);
        await download(url, partial, 0, fileSize, signal, proxies, onBytes);
        return;
      } else if (
        response.status === 200 ||
        (response.status === 206 && rangeStart === 0)
      ) {
        append = false;
        onBytes(-offset, true);
      } else {
        await response.body?.cancel().catch(() => {});
        throw new SpeechModelInstallError(
          'network',
          `The speech model download answered HTTP ${response.status}.`,
        );
      }
      if (!response.body) {
        throw new SpeechModelInstallError(
          'network',
          'The speech model download returned no data.',
        );
      }
      const length = response.headers.get('content-length');
      const remaining = fileSize - (append ? offset : 0);
      if (length !== null && Number(length) !== remaining) {
        await response.body.cancel().catch(() => {});
        throw new SpeechModelInstallError(
          'network',
          `The speech model download sent ${length} bytes where ${remaining} were expected. Check the network connection and try again.`,
        );
      }
      responseBody = response.body;
      chunks = responseChunks(response.body, readSignal);
    }
    const limit = fileSize - (append ? offset : 0);
    async function* counted(): AsyncGenerator<Uint8Array> {
      let written = 0;
      try {
        for await (const chunk of chunks) {
          const room = limit - written;
          const piece =
            chunk.byteLength > room ? chunk.subarray(0, room) : chunk;
          written += piece.byteLength;
          onBytes(piece.byteLength, false);
          yield piece;
          if (piece.byteLength < chunk.byteLength) {
            throw new SpeechModelInstallError(
              'network',
              'The speech model download sent more data than expected.',
            );
          }
        }
      } catch (error) {
        if (error instanceof SpeechModelInstallError) throw error;
        if (isAbort(error, signal)) throw abortError();
        throw new SpeechModelInstallError(
          'network',
          `The speech model download stopped: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    let pipelineStarted = false;
    try {
      const relParent = relative(modelsDir, dirname(partial));
      const parentSegments =
        relParent && !relParent.startsWith('..')
          ? relParent.split(/[/\\]/).filter(Boolean)
          : [];
      await assertNoSymlinksFromRoot(modelsDir, dataRoot, parentSegments);
      await assertNotHardLinkedOrSymlink(partial);
      const noFollow = fsConstants.O_NOFOLLOW ?? 0;
      const flags =
        (append
          ? fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND
          : fsConstants.O_WRONLY | fsConstants.O_CREAT) | noFollow;
      const handle = await open(partial, flags, 0o600);
      let output: ReturnType<typeof handle.createWriteStream>;
      try {
        const openedInfo = await handle.stat();
        if (!openedInfo.isFile() || openedInfo.nlink > 1) {
          throw new SpeechModelInstallError(
            'storage',
            'Refusing to write to a linked or non-regular file in the speech model store.',
          );
        }
        if (!append && openedInfo.size > 0) {
          await handle.truncate(0);
        }
        output = handle.createWriteStream({ autoClose: true });
      } catch (openError) {
        await handle.close().catch(() => {});
        throw openError;
      }
      output.once('error', () => stopReading.abort());
      pipelineStarted = true;
      await pipeline(Readable.from(counted()), output, { signal });
    } catch (error) {
      if (!pipelineStarted && responseBody !== null) {
        await responseBody.cancel().catch(() => {});
      }
      if (isAbort(error, signal)) throw abortError();
      if (error instanceof SpeechModelInstallError) throw error;
      throw new SpeechModelInstallError(
        'storage',
        `Couldn't save the speech model: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async function install(
    entry: StoredSpeechModel,
    {
      signal,
      proxies,
      onProgress,
    }: Parameters<CoreDictationHost['install']>[1],
  ): Promise<void> {
    if (!baseUrl) {
      throw new SpeechModelInstallError(
        'sourceUnavailable',
        'This build has no download location for the speech model.',
      );
    }
    const id = checkId(entry.id);
    const staging = join(stagingRoot, id);
    const target = join(modelsDir, id);
    await assertNoSymlinksFromRoot(modelsDir, dataRoot, [STAGING_DIR, id]);
    try {
      await mkdir(staging, { recursive: true });
    } catch (error) {
      throw new SpeechModelInstallError(
        'storage',
        `Couldn't create the speech model folder: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    let received = 0;
    for (const file of entry.files) {
      const name = installedPath(entry, file);
      const done = await regularFileSizeOf(join(staging, name));
      const partial = await regularFileSizeOf(
        join(staging, name + PARTIAL_SUFFIX),
      );
      received +=
        done === file.sizeBytes ? done : Math.min(partial ?? 0, file.sizeBytes);
    }
    let progress: SpeechModelInstallProgress = {
      phase: 'downloading',
      receivedBytes: received,
      totalBytes: entry.sizeBytes,
    };
    let reportedAt = 0;
    let trailing: ReturnType<typeof setTimeout> | null = null;
    const flush = (): void => {
      if (trailing) clearTimeout(trailing);
      trailing = null;
      reportedAt = Date.now();
      onProgress(progress);
    };
    const report = (
      phase: SpeechModelInstallProgress['phase'],
      force: boolean,
    ): void => {
      const now = Date.now();
      progress = {
        phase,
        receivedBytes: received,
        totalBytes: entry.sizeBytes,
      };
      if (force || now - reportedAt >= PROGRESS_INTERVAL_MS) {
        flush();
      } else {
        trailing ??= setTimeout(
          flush,
          PROGRESS_INTERVAL_MS - (now - reportedAt),
        );
      }
    };
    report('downloading', true);

    try {
      for (const file of entry.files) {
        if (signal.aborted) throw abortError();
        const name = installedPath(entry, file);
        const relDir = dirname(name);
        const parentSegments =
          relDir === '.' ? [] : relDir.split(/[/\\]/).filter(Boolean);
        await assertNoSymlinksFromRoot(modelsDir, dataRoot, [
          STAGING_DIR,
          id,
          ...parentSegments,
        ]);
        const finished = join(staging, name);
        if (await isUnsafeStagedFile(finished)) {
          await rm(finished, { force: true });
        }
        if ((await regularFileSizeOf(finished)) === file.sizeBytes) {
          let existingDigest: string | null = null;
          try {
            existingDigest = await sha256Of(finished, signal);
          } catch (error) {
            if (isAbort(error, signal)) throw abortError();
            existingDigest = null;
          }
          if (
            existingDigest === file.sha256 &&
            !(await isUnsafeStagedFile(finished))
          ) {
            continue;
          }
          await rm(finished, { force: true });
          received = Math.max(0, received - file.sizeBytes);
          report('downloading', true);
        }
        const partial = finished + PARTIAL_SUFFIX;
        if (await isUnsafeStagedFile(partial)) {
          await rm(partial, { force: true });
        }
        let offset = (await regularFileSizeOf(partial)) ?? 0;
        if (offset > file.sizeBytes) {
          received -= file.sizeBytes;
          await rm(partial, { force: true });
          offset = 0;
        }
        if (offset < file.sizeBytes) {
          await mkdir(dirname(partial), { recursive: true });
          await download(
            joinUrl(baseUrl, file.path),
            partial,
            offset,
            file.sizeBytes,
            signal,
            proxies,
            (count) => {
              received += count;
              report('downloading', false);
            },
          );
        }
        await assertNotHardLinkedOrSymlink(partial);
        const size = await regularFileSizeOf(partial);
        if (size !== file.sizeBytes) {
          if (size !== null && size > file.sizeBytes) {
            await rm(partial, { force: true });
            received -= size;
          }
          throw new SpeechModelInstallError(
            'network',
            `The speech model download of ${name} ended early.`,
          );
        }
        report('verifying', true);
        let digest: string;
        try {
          digest = await sha256Of(partial, signal);
        } catch (error) {
          if (isAbort(error, signal)) throw abortError();
          throw new SpeechModelInstallError(
            'storage',
            `Couldn't read ${name} to check it: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (digest !== file.sha256) {
          await rm(partial, { force: true });
          received -= file.sizeBytes;
          report('downloading', true);
          throw new SpeechModelInstallError(
            'checksum',
            `${name} didn't match its expected checksum, so it was deleted. Try again.`,
          );
        }
        await assertNotHardLinkedOrSymlink(partial);
        await rename(partial, finished);
        report('downloading', true);
      }

      try {
        await assertNoSymlinksFromRoot(modelsDir, dataRoot, [STAGING_DIR, id]);
        const markerPath = join(staging, VERIFIED_MARKER);
        const markerTmp = `${markerPath}.${process.pid}.${Date.now()}.tmp`;
        if (await isSymbolicLinkPath(markerPath)) {
          await rm(markerPath, { force: true });
        }
        const marker: VerifiedMarker = {
          id,
          files: entry.files.map(({ path, sizeBytes, sha256 }) => ({
            path,
            sizeBytes,
            sha256,
          })),
          verifiedAt: new Date().toISOString(),
        };
        const noFollow = fsConstants.O_NOFOLLOW ?? 0;
        const markerHandle = await open(
          markerTmp,
          fsConstants.O_WRONLY |
            fsConstants.O_CREAT |
            fsConstants.O_EXCL |
            noFollow,
          0o600,
        );
        try {
          await markerHandle.writeFile(
            `${JSON.stringify(marker, null, 2)}\n`,
            'utf8',
          );
        } finally {
          await markerHandle.close();
        }
        await rename(markerTmp, markerPath);
        await assertNoSymlinksFromRoot(modelsDir, dataRoot, []);
        await rm(target, { recursive: true, force: true });
        await rename(staging, target);
      } catch (error) {
        if (error instanceof SpeechModelInstallError) throw error;
        throw new SpeechModelInstallError(
          'storage',
          `Couldn't install the speech model: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } finally {
      if (trailing) clearTimeout(trailing);
    }
  }

  return {
    supported: () => options.supported(),
    sourceConfigured: () => options.supported() && baseUrl !== null,
    isInstalled,
    installedModelIds: async () => {
      const ids: string[] = [];
      for (const id of await listIds(modelsDir)) {
        if ((await readMarker(join(modelsDir, id)))?.id === id) ids.push(id);
      }
      return ids;
    },
    storedModelIds: async () => [
      ...new Set([
        ...(await listIds(modelsDir)),
        ...(await listIds(stagingRoot)),
      ]),
    ],
    install,
    remove: async (modelId) => {
      const id = checkId(modelId);
      await assertNoSymlinksFromRoot(modelsDir, dataRoot, []);
      await assertNoSymlinksFromRoot(modelsDir, dataRoot, [STAGING_DIR]);
      await rm(join(modelsDir, id), { recursive: true, force: true });
      await rm(join(stagingRoot, id), { recursive: true, force: true });
    },
  };
}
