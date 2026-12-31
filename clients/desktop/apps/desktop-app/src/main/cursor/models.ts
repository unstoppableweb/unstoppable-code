import { spawn } from 'node:child_process';
import type { SessionConfigOption } from '@agentclientprotocol/sdk/unstable';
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
    const managed = await getManagedCursorRuntime(signal, undefined, {
      homeOverlay: join(directory, 'home'),
      stateOverlay: join(directory, 'state'),
    });
    const env = managed.env;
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
let stops = 0;
let loginRefusedRevision: number | undefined;
let cached: { models: CursorModelEntry[]; expiresAt: number } | undefined;
let pending:
  | { controller: AbortController; done: Promise<CursorModelEntry[]> }
  | undefined;

class StaleCursorDiscovery extends Error {
  constructor() {
    super('Cursor model discovery stopped.');
    this.name = 'StaleCursorDiscovery';
  }
}

export async function listCursorModels(): Promise<CursorModelEntry[]> {
  const stopsBefore = stops;
  try {
    return await listCursorModelsOnce();
  } catch (error) {
    if (!(error instanceof StaleCursorDiscovery)) throw error;
  }
  if (stops !== stopsBefore) throw new Error('Cursor model discovery stopped.');
  return listCursorModelsOnce();
}

async function listCursorModelsOnce(): Promise<CursorModelEntry[]> {
  const generation = revision;
  const status = await cursorConnectionStatus();
  if (generation !== revision) {
    if (loginRefusedRevision !== revision)
      throw new Error('Cursor model discovery stopped.');
    throw peekCursorSignInRequired()
      ? new CursorModelAuthenticationError()
      : new StaleCursorDiscovery();
  }
  if (!(status.enabled && status.supported && status.installed)) {
    await invalidateCursorModels();
    return [];
  }
  if (cached && Date.now() < cached.expiresAt && !peekCursorSignInRequired())
    return structuredClone(cached.models);
  if (!pending) {
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(45_000),
    ]);
    const accountGeneration = getCursorAccountGeneration();
    const observation = beginCursorSignInObservation();
    const done = discoverCursorModels(signal).then(
      (models) => {
        signal.throwIfAborted();
        if (!isCursorSignInObservationCurrent(observation))
          throw new StaleCursorDiscovery();
        cached = { models, expiresAt: Date.now() + CACHE_MS };
        if (
          accountGeneration === getCursorAccountGeneration() &&
          settleCursorSignIn(observation, false)
        )
          forgetCachedCursorAccount(true);
        return models;
      },
      (error: unknown) => {
        const refusal =
          controller.signal.reason instanceof CursorModelAuthenticationError
            ? controller.signal.reason
            : error instanceof CursorModelAuthenticationError
              ? error
              : undefined;
        if (!refusal) throw error;
        if (
          refusal === error &&
          !controller.signal.aborted &&
          accountGeneration === getCursorAccountGeneration() &&
          settleCursorSignIn(observation, true)
        )
          forgetCachedCursorAccount(false);
        if (peekCursorSignInRequired()) cached = undefined;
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
    if (error instanceof StaleCursorDiscovery && pending === operation)
      pending = undefined;
    throw error;
  }
}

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
