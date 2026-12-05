/**
 * Electron main sends its unwired hook pauses to the daemon on macOS and
 * Linux (CAN-8885). Windows, a daemon latched or found unreachable before the
 * send and one that doesn't offer the operation keep the change in process.
 * After the send nothing falls back: a lost answer is refused as "may have
 * completed" after one send. Main's list effects run once on a change that
 * landed or may have, and never on no change or a refusal; a settings
 * refusal keeps the in-process boundary's type.
 */
import { CanopyClientError } from '@canopy/core-client';
import { canopyPermissionDeniedError } from '@canopy/core-runtime';
import { ScriptHookSettingsRefusedError } from '@canopy/core-runtime/node/w5/workspace-metadata/settings';
import type { CoreWorktreeHooksSetPausedParams } from '@canopy/protocol/canopy-core';
import {
  createDaemonHookPauseRoute,
  DAEMON_HOOK_PAUSE_PLATFORMS,
  type DaemonHookPauseClient,
  type DaemonHookPauseRouteOptions,
} from '../daemon-hook-pause-route';

const KEY = 'golden-key';
const PARAMS: CoreWorktreeHooksSetPausedParams = {
  workspaceId: 'golden-ws',
  worktreeId: 'golden-wt',
  change: { kind: 'pause', hookKeys: ['setup'] },
  _meta: { idempotencyKey: KEY },
};
const answer = (changed: boolean): unknown => ({
  worktree: {
    id: 'golden-wt',
    branchName: 'topic',
    createdAt: 'now',
    displayName: 'Topic',
    pausedHookKeys: ['setup'],
  },
  pausedHookKeys: ['setup'],
  changed,
});

interface Harness {
  readonly run: () => Promise<unknown>;
  readonly instruction: jest.Mock;
  readonly session: jest.Mock;
  readonly afterWrite: jest.Mock;
  readonly onFallback: jest.Mock;
  readonly connection: AbortController;
}

function harness(
  reply: () => Promise<unknown>,
  overrides: Partial<DaemonHookPauseRouteOptions> & { offered?: boolean } = {},
): Harness {
  const connection = new AbortController();
  const instruction = jest.fn<Promise<unknown>, [string, unknown, unknown]>(
    () => reply(),
  );
  const client = {
    instruction,
    signal: connection.signal,
    manifest: {
      has: (kind: string, name: string): boolean =>
        kind === 'operations' &&
        name === 'core.worktree.hooks.setPaused' &&
        overrides.offered !== false,
    },
  } as unknown as DaemonHookPauseClient;
  const session = jest.fn<Promise<DaemonHookPauseClient>, []>(() =>
    Promise.resolve(client),
  );
  const afterWrite = jest.fn<Promise<void>, [string]>(() => Promise.resolve());
  const onFallback = jest.fn();
  const route = createDaemonHookPauseRoute({
    platform: 'darwin',
    session,
    unreachableReason: (error) =>
      error instanceof Error && error.message === 'unreachable'
        ? 'connection_lost'
        : null,
    onFallback,
    afterWrite,
    ...overrides,
  });
  return {
    run: () => route.run(PARAMS),
    instruction,
    session,
    afterWrite,
    onFallback,
    connection,
  };
}

const caught = (pending: Promise<unknown>): Promise<unknown> =>
  pending.then(
    () => 'answered',
    (error: unknown) => error,
  );

it('selects macOS and Linux, and keeps Windows in process', () => {
  expect(DAEMON_HOOK_PAUSE_PLATFORMS).toEqual({
    darwin: true,
    linux: true,
    win32: false,
  });
});

it('sends a selected change once with its key and answers the daemon outcome, running the list effects once', async () => {
  const h = harness(() => Promise.resolve(answer(true)));
  await expect(h.run()).resolves.toMatchObject({
    pausedHookKeys: ['setup'],
    changed: true,
    worktree: { id: 'golden-wt', pausedHookKeys: ['setup'] },
  });
  expect(h.instruction).toHaveBeenCalledTimes(1);
  expect(h.instruction).toHaveBeenCalledWith(
    'core.worktree.hooks.setPaused',
    PARAMS,
    { signal: h.connection.signal },
  );
  expect(h.afterWrite.mock.calls).toEqual([['golden-ws']]);
});

it('runs no list effects when the daemon changed nothing', async () => {
  const h = harness(() => Promise.resolve(answer(false)));
  await expect(h.run()).resolves.toMatchObject({ changed: false });
  expect(h.afterWrite).not.toHaveBeenCalled();
});

it('keeps the change in process on Windows, on an unknown platform and while the daemon is latched, never opening a session', async () => {
  for (const overrides of [
    { platform: 'win32' as const },
    { platform: null },
    { reachable: (): boolean => false },
  ]) {
    const h = harness(() => Promise.resolve(answer(true)), overrides);
    await expect(h.run()).resolves.toBeUndefined();
    expect(h.session).not.toHaveBeenCalled();
    expect(h.afterWrite).not.toHaveBeenCalled();
  }
});

it('keeps the change in process when the daemon is unreachable before the send, noting the fallback', async () => {
  const h = harness(() => Promise.resolve(answer(true)), {
    session: () => Promise.reject(new Error('unreachable')),
  });
  await expect(h.run()).resolves.toBeUndefined();
  expect(h.onFallback.mock.calls).toEqual([['connection_lost']]);
  expect(h.instruction).not.toHaveBeenCalled();
});

it('keeps the change in process when the daemon does not offer the hook pause', async () => {
  const h = harness(() => Promise.resolve(answer(true)), { offered: false });
  await expect(h.run()).resolves.toBeUndefined();
  expect(h.instruction).not.toHaveBeenCalled();
});

it('answers a session failure that is not unreachable, running nothing in process', async () => {
  const h = harness(() => Promise.resolve(answer(true)), {
    session: () => Promise.reject(canopyPermissionDeniedError('denied')),
  });
  await expect(caught(h.run())).resolves.toMatchObject({
    payload: { kind: 'permission_denied' },
  });
  expect(h.instruction).not.toHaveBeenCalled();
});

it('refuses a lost answer as "may have completed" after one send, running the list effects', async () => {
  for (const reply of [
    (): Promise<unknown> => Promise.reject(new Error('socket closed')),
    (): Promise<unknown> =>
      Promise.reject(
        new CanopyClientError({
          kind: 'unavailable',
          message: 'lost',
          retry: { kind: 'same_idempotency_key' },
        }),
      ),
  ]) {
    const h = harness(reply);
    await expect(caught(h.run())).resolves.toMatchObject({
      payload: {
        kind: 'unavailable',
        details: { idempotencyKey: KEY },
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(h.instruction).toHaveBeenCalledTimes(1);
    expect(h.afterWrite.mock.calls).toEqual([['golden-ws']]);
  }
});

it('answers a settings refusal as the in-process boundary types it, and any other refusal as typed, running no list effects', async () => {
  const notFound = harness(() =>
    Promise.reject(
      new CanopyClientError({
        kind: 'not_found',
        code: 'core.worktree.notFound',
        message: 'Worktree golden-wt not found in project golden-ws',
        details: { reason: 'not-found' },
        retry: { kind: 'never' },
      }),
    ),
  );
  const refused = await caught(notFound.run());
  expect(refused).toBeInstanceOf(ScriptHookSettingsRefusedError);
  expect(refused).toMatchObject({
    reason: 'not-found',
    message: 'Worktree golden-wt not found in project golden-ws',
  });
  expect(notFound.afterWrite).not.toHaveBeenCalled();

  const held = harness(() =>
    Promise.reject(
      new CanopyClientError({
        kind: 'failed_precondition',
        message: 'This worktree is being changed.',
        details: { fence: 'held' },
        retry: { kind: 'never' },
      }),
    ),
  );
  await expect(caught(held.run())).resolves.toMatchObject({
    payload: { kind: 'failed_precondition', details: { fence: 'held' } },
  });
  expect(held.afterWrite).not.toHaveBeenCalled();

  // A settings refusal that may be retried with its key still changed nothing.
  const unavailable = harness(() =>
    Promise.reject(
      new CanopyClientError({
        kind: 'unavailable',
        code: 'core.worktree.listUnavailable',
        message: "This worktree's paused hooks weren't changed.",
        details: { reason: 'worktrees-unavailable' },
        retry: { kind: 'same_idempotency_key' },
      }),
    ),
  );
  const listRefused = await caught(unavailable.run());
  expect(listRefused).toBeInstanceOf(ScriptHookSettingsRefusedError);
  expect(listRefused).toMatchObject({ reason: 'worktrees-unavailable' });
  expect(unavailable.afterWrite).not.toHaveBeenCalled();
});
