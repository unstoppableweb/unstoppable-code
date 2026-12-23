import { spawn } from 'node:child_process';
import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import { CursorModelAuthenticationError } from './model-discovery-error';
import { getObservabilityService } from '../observability';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { connectAcp, type AcpClient } from '@canopy/desktop-shared/node/acp';
import { isCursorLoginRefusal } from '@canopy/desktop-shared/node/cursor/acp-failure';
import { cursorStatusHidesExpiredLogin } from '@canopy/core-platform/cursor-credentials';
import type { CursorModelEntry } from '@canopy/desktop-shared/types';
import {
  CURSOR_MODEL_NAMES_METHOD,
  cursorModelNamesFromAcp,
  cursorModelsFromAcp,
} from '@canopy/execution-engine/lib/cursor-models';
import { cursorModelConfigOptionsFromListing } from '@canopy/execution-engine/lib/cursor-thinking';
import {
  forgetCachedCursorAccount,
  getCursorAccountGeneration,
  getManagedCursorRuntime,
} from './connection';
import {
  beginCursorSignInObservation,
  isCursorSignInObservationCurrent,
  peekCursorSignInRequired,
  settleCursorSignIn,
} from './sign-in-state';
import { cursorConnectionStatus } from './runtime-status';
import {
  runCursorRuntimeCommand,
  stopCursorProcessGroup,
} from '@canopy/desktop-shared/node/cursor/runtime-process';

/** Catalog discovery never prompts, opens a repo, or runs a tool. */
export async function discoverCursorModels(
  signal: AbortSignal,
): Promise<CursorModelEntry[]> {
  signal.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), 'cursor-models-'));
  let client: AcpClient | undefined;
  let stop: (() => Promise<void>) | undefined;
  const abort = (): void => {
    client?.close();
    void stop?.();
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    // Discovery runs inside the managed profile Connect signed in to, with
    // HOME swapped for a private overlay under the temp directory, the same
    // layering chats and delegation use. A profile built from scratch here
    // only worked on macOS, where the Keychain is reachable from any HOME;
    // the CLI keeps its Windows sign-in in `%APPDATA%\Cursor\auth.json`, so a
    // fresh APPDATA reported signed out and emptied the picker. The CLI's
    // config and data directories are throwaway too: `session/new` writes a
    // session record and per-project worker state under them, and those die
    // with the temp directory instead of piling up in the shared profile.
    const managed = await getManagedCursorRuntime(signal, undefined, {
      homeOverlay: join(directory, 'home'),
      stateOverlay: join(directory, 'state'),
    });
    const env = managed.env;
    // Never initiate interactive sign-in from the model picker.
    const status = await runCursorRuntimeCommand(
      managed.launch,
      ['status', '--format', 'json'],
      env,
      signal,
    );
    let auth: unknown;
    try {
      auth = JSON.parse(status.stdout);
    } catch {
      throw new Error('Reconnect Cursor in Settings to load models.');
    }
    if (
      typeof auth === 'object' &&
      auth !== null &&
      'isAuthenticated' in auth &&
      auth.isAuthenticated === false
    ) {
      throw new CursorModelAuthenticationError();
    }
    if (
      status.code !== 0 ||
      typeof auth !== 'object' ||
      auth === null ||
      !('isAuthenticated' in auth) ||
      auth.isAuthenticated !== true
    ) {
      throw new Error('Reconnect Cursor in Settings to load models.');
    }
    // An expired browser login still reads as authenticated, and ACP would
    // refuse it at `authenticate`; fail closed before spawning a session.
    if (await cursorStatusHidesExpiredLogin(auth, env, signal))
      throw new CursorModelAuthenticationError();
    signal.throwIfAborted();
    const child = spawn(
      managed.launch.command,
      [...managed.launch.prefix, '--disable-auto-update', 'acp'],
      {
        cwd: directory,
        env,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    const closed = new Promise<void>((resolve) => {
      child.once('close', () => resolve());
      child.once('error', () => resolve());
    });
    let stopping: Promise<void> | undefined;
    stop = (): Promise<void> =>
      (stopping ??= stopCursorProcessGroup(child.pid, closed));
    child.stderr.resume();
    client = await connectAcp({
      transport: {
        input: Readable.toWeb(child.stdout),
        output: Writable.toWeb(child.stdin),
        close: (): void => {
          void stop?.();
        },
      },
      clientInfo: { name: 'canopy-cursor-models', version: '1' },
      resourceGeneration: 1,
      onUpdate: (): void => {},
      onPermission: () => Promise.resolve('deny'),
      timeouts: { initializeMs: 15_000, requestMs: 30_000 },
    });
    signal.throwIfAborted();
    if (
      client
        .getInitialization()
        .authMethods?.some((method) => method.id === 'cursor_login')
    ) {
      // Cursor refuses a stored login it can't use by trying to open a
      // browser, which managed launches forbid; that refusal is an expired
      // sign-in, not a discovery failure to retry.
      await client
        .authenticate({ methodId: 'cursor_login' }, signal)
        .catch((error: unknown) => {
          signal.throwIfAborted();
          throw isCursorLoginRefusal(error)
            ? new CursorModelAuthenticationError()
            : error;
        });
    }
    const session = await client.newSession({ cwd: directory, mcpServers: [] });
    signal.throwIfAborted();
    // The vendor listing supplies display names and per-model thinking options.
    // Discovery still succeeds when an older runtime cannot answer it.
    let names = new Map<string, string>();
    let listing: Map<string, SessionConfigOption[]> | undefined;
    try {
      const response = await client.extMethod(
        CURSOR_MODEL_NAMES_METHOD,
        {},
        signal,
        5_000,
      );
      names = cursorModelNamesFromAcp(response);
      listing = cursorModelConfigOptionsFromListing(response);
    } catch (error) {
      // Unknown support hides the composer control. Record the failed vendor
      // request so an absent effort control can be diagnosed.
      signal.throwIfAborted();
      getObservabilityService().recordAppDiagnostic({
        version: 1,
        timestamp: new Date().toISOString(),
        kind: 'cursor_model_listing_unavailable',
        reason: `${CURSOR_MODEL_NAMES_METHOD}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      });
    }
    signal.throwIfAborted();
    return cursorModelsFromAcp(session.configOptions ?? [], names, listing);
  } finally {
    signal.removeEventListener('abort', abort);
    client?.close();
    await stop?.();
    await rm(directory, { recursive: true, force: true });
  }
}

const CACHE_MS = 60_000;
let revision = 0;
/** Counts invalidations other than a chat's login refusal. */
let stops = 0;
/** The revision a verified login refusal started, if the current one. */
let loginRefusedRevision: number | undefined;
let cached: { models: CursorModelEntry[]; expiresAt: number } | undefined;
let pending:
  | { controller: AbortController; done: Promise<CursorModelEntry[]> }
  | undefined;

/** One bounded discovery process for all pickers; refresh on reopen after a minute. */
/** A discovery that a newer observation of the login overtook. */
class StaleCursorDiscovery extends Error {
  constructor() {
    super('Cursor model discovery stopped.');
    this.name = 'StaleCursorDiscovery';
  }
}

/**
 * A discovery that a newer observation of the login overtook says nothing
 * about the current login, so its models and its error are both dropped and
 * it runs once more against the current login.
 */
export async function listCursorModels(): Promise<CursorModelEntry[]> {
  const stopsBefore = stops;
  try {
    return await listCursorModelsOnce();
  } catch (error) {
    if (!(error instanceof StaleCursorDiscovery)) throw error;
  }
  // A window closing, a disconnect or a setup stopped discovery meanwhile:
  // nobody waits for the retry, so none starts.
  if (stops !== stopsBefore) throw new Error('Cursor model discovery stopped.');
  return listCursorModelsOnce();
}

async function listCursorModelsOnce(): Promise<CursorModelEntry[]> {
  const generation = revision;
  const status = await cursorConnectionStatus();
  if (generation !== revision) {
    if (loginRefusedRevision !== revision)
      throw new Error('Cursor model discovery stopped.');
    // A chat's refusal stopped this request. It still says sign in only
    // while the login needs one; a newer read that restored it means
    // discovering again against the current login.
    throw peekCursorSignInRequired()
      ? new CursorModelAuthenticationError()
      : new StaleCursorDiscovery();
  }
  if (!(status.enabled && status.supported && status.installed)) {
    await invalidateCursorModels();
    return [];
  }
  // A login known to need a sign-in never serves the cache: only a fresh,
  // authenticated discovery may list models again (and clear the flag).
  if (cached && Date.now() < cached.expiresAt && !peekCursorSignInRequired())
    return structuredClone(cached.models);
  if (!pending) {
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(45_000),
    ]);
    const accountGeneration = getCursorAccountGeneration();
    // Ordered with account reads, refusals and sign-ins: a result lands only
    // if nothing that observed the login after this discovery started has.
    const observation = beginCursorSignInObservation();
    const done = discoverCursorModels(signal).then(
      (models) => {
        signal.throwIfAborted();
        if (!isCursorSignInObservationCurrent(observation))
          throw new StaleCursorDiscovery();
        cached = { models, expiresAt: Date.now() + CACHE_MS };
        // Discovery authenticated over ACP, so the login works again.
        // A login that works again also retires a cached signed-out answer.
        if (
          accountGeneration === getCursorAccountGeneration() &&
          settleCursorSignIn(observation, false)
        )
          forgetCachedCursorAccount(true);
        return models;
      },
      (error: unknown) => {
        // A chat's refusal that stopped this discovery, or its own.
        const refusal =
          controller.signal.reason instanceof CursorModelAuthenticationError
            ? controller.signal.reason
            : error instanceof CursorModelAuthenticationError
              ? error
              : undefined;
        if (!refusal) throw error;
        // Its own expired-login finding marks the login for every caller
        // (startup, registry, pickers), in order with every other
        // observation, unless it was cancelled or the account changed.
        if (
          refusal === error &&
          !controller.signal.aborted &&
          accountGeneration === getCursorAccountGeneration() &&
          settleCursorSignIn(observation, true)
        )
          forgetCachedCursorAccount(false);
        // Whatever the login was serving is revoked with it: once a sign-in
        // clears the flag, only a fresh discovery may list models again.
        if (peekCursorSignInRequired()) cached = undefined;
        // A refusal reports sign-in only while the login, as the newest
        // observation left it, still needs one; so every waiting picker asks
        // to reconnect. If a newer observation found the login working, the
        // refusal is stale and discovery runs again against it.
        if (
          peekCursorSignInRequired() &&
          accountGeneration === getCursorAccountGeneration()
        )
          throw refusal;
        throw new StaleCursorDiscovery();
      },
    );
    const operation = { controller, done };
    pending = operation;
    void done
      .finally(() => {
        if (pending === operation) pending = undefined;
      })
      .catch(() => {});
  }
  const operation = pending;
  try {
    return structuredClone(await operation.done);
  } catch (error) {
    // Let the retry start a fresh discovery instead of rejoining this one.
    if (error instanceof StaleCursorDiscovery && pending === operation)
      pending = undefined;
    throw error;
  }
}

/**
 * Drops the cached catalog and stops discovery. With `loginRefused`, a chat
 * verified the login expired: discovery in flight rejects as signed out.
 */
export async function invalidateCursorModels(
  options: { loginRefused?: boolean } = {},
): Promise<void> {
  revision++;
  if (!options.loginRefused) stops++;
  cached = undefined;
  loginRefusedRevision = options.loginRefused ? revision : undefined;
  const operation = pending;
  operation?.controller.abort(
    options.loginRefused ? new CursorModelAuthenticationError() : undefined,
  );
  await operation?.done.catch(() => undefined);
}
