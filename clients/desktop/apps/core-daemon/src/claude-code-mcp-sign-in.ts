import {
  type ClaudeSettingsGate,
  withheldForStep,
} from '@canopy/core-runtime/node/agent/agent-settings';
import type { McpOAuthClaudeCodeSignIn } from '@canopy/core-runtime/node/mcp-oauth';
import type { CoreIntegrationMcpOAuthClaudeCodeSignInRunResult } from '@canopy/protocol/canopy-core';
import type { UserEnvironmentInjectorPort } from '@canopy/core-runtime/node/vault';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { dirname } from 'node:path';
import {
  buildClaudeDiscoveryEnvironment,
  resolveDaemonDiscoveryBinaries,
} from './home-environment-discovery';
import type { DaemonManagedTerminalPort } from './terminals';

export const CLAUDE_CODE_MCP_SIGN_IN_TTL_MS = 10 * 60_000;
const SIGN_IN_TERMINAL_SCOPE = 'claude-code-mcp-sign-in';

let signInsDone = 0;

export const claudeCodeMcpSignInsDone = (): number => signInsDone;

type SignInStatus = CoreIntegrationMcpOAuthClaudeCodeSignInRunResult['status'];

export interface ClaudeCodeMcpSignInOptions {
  readonly agentSettings: () => ClaudeSettingsGate | undefined;
  readonly terminals: () =>
    | Pick<DaemonManagedTerminalPort, 'spawn' | 'release'>
    | undefined;
  readonly command: (
    workspaceId: string | undefined,
    signal: AbortSignal,
  ) => Promise<{
    readonly executable: string;
    readonly env: Readonly<Record<string, string>>;
  }>;
  readonly homeDirectory: () => string;
  readonly worktreeRoot: (
    workspaceId: string,
    worktreeId: string,
  ) => Promise<string | null | undefined>;
  readonly onSignedIn?: () => void;
  readonly onReleaseFailed: (error: unknown) => void;
  readonly ttlMs?: number;
}

export async function claudeCodeMcpCommand(options: {
  readonly os: PlatformOperatingSystem;
  readonly arch: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly brandId: string;
  readonly injector: UserEnvironmentInjectorPort | undefined;
  readonly workspaceId: string | undefined;
  readonly signal: AbortSignal;
}): Promise<{ executable: string; env: Record<string, string> }> {
  const { os, environment, injector, workspaceId } = options;
  const { claudeBinaryPath } = await resolveDaemonDiscoveryBinaries({
    os,
    arch: options.arch,
    environment,
    brandId: options.brandId,
  });
  await injector?.prime(options.signal);
  const childEnvironment = buildClaudeDiscoveryEnvironment({
    baseEnv: environment,
    os,
    binDir: dirname(claudeBinaryPath),
    safeProjectDiscovery: false,
    ...(injector && {
      userEnvironment: injector.inject({
        runtime: 'agent',
        ...(workspaceId !== undefined && { workspaceId }),
      }),
    }),
  });
  const env: Record<string, string> = { TERM: 'xterm-256color' };
  for (const [name, value] of Object.entries(childEnvironment))
    if (value !== undefined) env[name] = value;
  return { executable: claudeBinaryPath, env };
}

async function checkProjectSettings(
  options: ClaudeCodeMcpSignInOptions,
  folder: string,
  signal: AbortSignal,
): Promise<'settings_unavailable' | 'settings_changed' | null> {
  let stop: () => void = () => undefined;
  const interrupted = new Promise<undefined>((resolve) => {
    stop = (): void => resolve(undefined);
  });
  const timer = setTimeout(stop, 10_000);
  timer.unref();
  signal.addEventListener('abort', stop, { once: true });
  try {
    const gate = options.agentSettings();
    if (!gate) return 'settings_unavailable';
    const withheld = await Promise.race([
      withheldForStep(gate, folder),
      interrupted,
    ]);
    if (withheld === null) return null;
    return withheld && !withheld.unsearched && withheld.files.length > 0
      ? 'settings_changed'
      : 'settings_unavailable';
  } catch {
    return 'settings_unavailable';
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

export function createClaudeCodeMcpSignIn(
  options: ClaudeCodeMcpSignInOptions,
): McpOAuthClaudeCodeSignIn {
  const active = new Map<
    string,
    { readonly serverName: string; readonly cancel: () => void }
  >();

  return {
    async run({ signInId, serverName, worktree }, signal) {
      if (
        active.has(signInId) ||
        [...active.values()].some(
          (attempt) => attempt.serverName === serverName,
        )
      )
        return { status: 'busy' };
      const terminals = options.terminals();
      if (!terminals) return { status: 'failed' };

      const controller = new AbortController();
      let stopped: SignInStatus | undefined;
      const stop = (status: SignInStatus): void => {
        stopped ??= status;
        controller.abort();
      };
      const cancel = (): void => stop('cancelled');
      active.set(signInId, { serverName, cancel });
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      const timer = setTimeout(
        () => stop('expired'),
        options.ttlMs ?? CLAUDE_CODE_MCP_SIGN_IN_TTL_MS,
      );
      timer.unref();

      let terminalId: string | undefined;
      let exited = false;
      try {
        const root = worktree
          ? await options.worktreeRoot(
              worktree.workspaceId,
              worktree.worktreeId,
            )
          : undefined;
        const cwd = root || options.homeDirectory();
        const { executable, env } = await options.command(
          worktree?.workspaceId,
          controller.signal,
        );
        if (stopped) return { status: stopped };
        let finish: (exitCode: number | null) => void = () => undefined;
        const finished = new Promise<number | null>((resolve) => {
          finish = resolve;
        });
        if (root) {
          const refusal = await checkProjectSettings(
            options,
            root,
            controller.signal,
          );
          if (stopped) return { status: stopped };
          if (refusal) return { status: refusal };
        }
        const spawned = await terminals.spawn({
          projectId: SIGN_IN_TERMINAL_SCOPE,
          worktreeId: signInId,
          cwd,
          executable,
          args: ['mcp', 'login', serverName],
          env,
          title: SIGN_IN_TERMINAL_SCOPE,
          signal: controller.signal,
          onExit: ({ exitCode }) => {
            exited = true;
            finish(exitCode);
          },
        });
        terminalId = spawned.terminalId;
        controller.signal.addEventListener('abort', () => finish(null), {
          once: true,
        });
        if (controller.signal.aborted) finish(null);
        const exitCode = await finished;
        spawned.unsubscribeExit?.();
        if (stopped) return { status: stopped };
        if (exitCode !== 0) return { status: 'failed' };
        signInsDone += 1;
        options.onSignedIn?.();
        return { status: 'signed_in' };
      } catch (error) {
        if (stopped) return { status: stopped };
        throw error;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        try {
          if (terminalId !== undefined && !exited)
            await terminals
              .release(terminalId)
              .catch((error: unknown) => options.onReleaseFailed(error));
        } finally {
          active.delete(signInId);
        }
      }
    },
    cancel(signInId) {
      const attempt = active.get(signInId);
      attempt?.cancel();
      return attempt !== undefined;
    },
  };
}
