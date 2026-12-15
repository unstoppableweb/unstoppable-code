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
import {
  SpeechModelInstallError,
  type CoreDictationHost,
  type SpeechModelFile,
  type SpeechModelInstallProgress,
  type StoredSpeechModel,
} from '../dictation';

/*
 * Stores speech models: one recognition model for dictation and voice mode
 * (CAN-8627), legacy Linux helper copies during migration (CAN-7231), and
 * the synthesis model voice features speak with (CAN-8467):
 *
 *   <models dir>/<model id>/            a verified model, with .verified.json
 *   <models dir>/.staging/<model id>/   a download in progress
 *
 * Files download into staging, each is checked against its pinned sha256,
 * and only then does the directory move into place in one rename. A
 * recognition model's files sit directly in its directory; a synthesis
 * model's keep their paths (`kokoro/...`, `en_us/...`). Nothing is ever given
 * a directory whose marker doesn't match this version's manifest, so a
 * partial or corrupt download never reaches the helper or the engine.
 *
 * core-daemon is the single writer of `<dataRoot>/dictation/models` (CAN-9909).
 * Electron main imports only the read-only verifier (`isVerifiedSpeechModelInstalled`)
 * when handing verified directories to native speech/synthesis workers.
 */

/** The marker that says a directory holds a verified copy of one model. */
export const VERIFIED_MARKER = '.verified.json';
const STAGING_DIR = '.staging';
const PARTIAL_SUFFIX = '.partial';
const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Report download progress at most this often. */
const PROGRESS_INTERVAL_MS = 250;

/**
 * Where release builds download the speech recognition model from.
 *
 * Moonshine's own server is an interim exception to D5 of
 * docs/planning/2026-11-13-linux-dictation (CAN-7286, 2026-11-18). Every
 * file is still checked against the size and sha256 pinned in the manifest,
 * and redirects from this location are refused (`speechModelRedirectMode`).
 */
export const RELEASE_SPEECH_MODEL_BASE_URL: string | null =
  'https://download.moonshine.ai/model';

/**
 * Where the voices (the synthesis model) download from: Moonshine's own
 * `tts/` location, under the same interim exception and with the same
 * checks as the recognition model (CAN-8467). Redirects are refused.
 */
export const RELEASE_VOICE_MODEL_BASE_URL = 'https://download.moonshine.ai/tts';

/** The development-only override, named `<BRAND>_DEV_SPEECH_MODEL_BASE_URL`. */
export const DEV_SPEECH_MODEL_BASE_URL_SUFFIX = 'DEV_SPEECH_MODEL_BASE_URL';

const ALLOWED_OVERRIDE_SCHEMES = new Set(['https:', 'http:', 'file:']);

export type SpeechModelFetch = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<Response>;

export interface SpeechModelStoreHostOptions {
  /** Whether a feature on this host needs the store's model now. */
  readonly supported: () => boolean;
  /** Canonical app data root containing `modelsDir`, used to anchor symlink checks. */
  readonly dataRoot?: string;
  /** `<data dir>/dictation/models`, shared by every speech model. */
  readonly modelsDir: string;
  /** The download location, or null when this build has none. */
  readonly baseUrl: string | null;
  /** Fetches with the host's network and egress settings. */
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

/**
 * The speech model's download location. Unpackaged builds and internal
 * builds honor the development override (`<BRAND>_DEV_SPEECH_MODEL_BASE_URL`),
 * which may be an `https:`, `http:` or `file:` URL laid out like Moonshine's
 * own (`<model>/<version>/<file>`). Stable and RC builds ignore it.
 */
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
    } catch {
      // Not a URL: ignore it.
    }
  }
  return RELEASE_SPEECH_MODEL_BASE_URL;
}

/**
 * How the speech model download treats redirects. The release location
 * refuses them, so the download never leaves that HTTPS host. Development
 * overrides keep following them.
 */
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

/**
 * Where `file` sits in the model's directory: its name alone for a
 * recognition model, its whole path for a synthesis model. Every path
 * segment must be a plain file name, so nothing lands outside the
 * directory.
 */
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
    // Absent file is fine.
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

/** A `file:` download location, for local development only. */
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
  } catch {
    // Missing or unreadable: not verified.
  }
  return null;
}

/**
 * Read-only check that `<modelsDir>/<entry.id>` holds a verified copy of
 * `entry` matching its manifest sizes and marker. Performs zero writes; safe
 * for Electron main to call before handing a directory to native speech
 * engines while `core-daemon` owns all mutations.
 */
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
    // The marker's own check stands for the content; a missing or
    // truncated file still disqualifies the directory.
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
    onBytes: (count: number, restarted: boolean) => void,
  ): Promise<void> {
    let append: boolean;
    let chunks: AsyncGenerator<Uint8Array>;
    let responseBody: ReadableStream<Uint8Array> | null = null;
    // A failed write also stops the read: the pipeline can't settle while
    // the source waits on a stalled network read, and only cancelling the
    // reader releases it.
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
        response = await options.fetch(url, { headers, signal });
      } catch (error) {
        if (isAbort(error, signal)) throw abortError();
        // The fetch adapter's own refusal (a local-only build) already says
        // what to do.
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
        // A range from somewhere else: drop it and fetch the whole file.
        await response.body?.cancel().catch(() => {});
        const relParent = relative(modelsDir, dirname(partial));
        const parentSegments =
          relParent && !relParent.startsWith('..')
            ? relParent.split(/[/\\]/).filter(Boolean)
            : [];
        await assertNoSymlinksFromRoot(modelsDir, dataRoot, parentSegments);
        await rm(partial, { force: true });
        onBytes(-offset, true);
        await download(url, partial, 0, fileSize, signal, onBytes);
        return;
      } else if (
        response.status === 200 ||
        (response.status === 206 && rangeStart === 0)
      ) {
        // The whole file: a server that ignored the range starts it again.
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
      // A captive portal or proxy page answers with something else entirely;
      // catch it before it is written over the partial file.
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
    // A failure reading the download is a network failure; anything the
    // pipeline reports otherwise came from writing the file.
    // Never write past the file's pinned size, whatever the source sends.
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
      // Re-verify ancestor links and open without following symlinks right
      // before writing, and reject hard-linked staging targets BEFORE any
      // truncation happens.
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
        // The pipeline settles on a write error (a full disk, say) or an
        // abort as well as at the end, so an install can always be cancelled.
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
    { signal, onProgress }: Parameters<CoreDictationHost['install']>[1],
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

    // Count what an earlier attempt already has, so progress and resume
    // start from there.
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
    // A report held back by the interval still goes out when the interval
    // ends, so a download that stalls after a burst shows what it has.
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
        // Re-verify any previously staged single-link regular file before reusing
        // it so local tampering or external hard links cannot bypass sha256.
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
          // Start the file over next time; never keep bytes that failed.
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
        // A directory left at the target without a matching marker is stale.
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
      // A directory counts only when its marker names it: a model some
      // version verified, not a leftover.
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
