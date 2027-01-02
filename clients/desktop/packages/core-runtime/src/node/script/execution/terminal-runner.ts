import { TERMINAL_USER_CLOSE_SIGNAL } from '@canopy/protocol/terminal';

import type { WorkerTerminalPort } from '../../terminal/ports';
import type { ScriptOutputMask } from './output-masking';
import {
  MAX_SCRIPT_OUTPUT_BYTES,
  type ScriptProcessHost,
  type ScriptProcessOutcome,
} from './process-runner';
import type {
  ActiveScriptRun,
  ScriptProcessResult,
  ScriptRunRegistry,
  ScriptRunTracking,
} from './run-registry';
import {
  buildScriptShellCommand,
  type ScriptCommandShell,
  type ScriptShellCommand,
} from './shell-command';

export type ScriptTerminalPort = Pick<
  WorkerTerminalPort,
  'create' | 'kill' | 'release' | 'lowerPriority' | 'addEventListener'
>;

export type ScriptTerminalHost = Pick<
  ScriptProcessHost,
  | 'platform'
  | 'findExecutable'
  | 'windowsGitBash'
  | 'cmdCommandLine'
  | 'loginShell'
  | 'comSpec'
  | 'prepareLaunch'
  | 'assertStartAllowed'
> & {
  revealTerminal?(tracking: ScriptRunTracking): boolean;
};

export interface RunScriptTerminalOptions {
  script: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  shell?: ScriptCommandShell;
  shellStartup?: 'interactive' | 'login';
  timeoutMs?: number | null;
  onChunk?: (lines: string[]) => void;
  mask?: ScriptOutputMask;
  signal?: AbortSignal;
  tracking?: ScriptRunTracking;
  backgroundPriority?: boolean;
  title?: string;
  focus?: boolean;
  onProcessStarted?: () => void;
}

function definedVariables(
  env: NodeJS.ProcessEnv | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

function failedBeforeStart(
  output: string,
  startTime: number,
  failure: ScriptProcessOutcome['failure'],
  onChunk: RunScriptTerminalOptions['onChunk'],
): ScriptProcessOutcome {
  onChunk?.(output.split('\n'));
  return {
    success: false,
    exitCode: 1,
    output,
    timedOut: false,
    durationMs: Date.now() - startTime,
    outputBytes: Buffer.byteLength(output, 'utf8'),
    outputTruncated: false,
    failure,
  };
}

export async function runScriptTerminal(
  host: ScriptTerminalHost,
  loadTerminals: () => Promise<ScriptTerminalPort>,
  registry: ScriptRunRegistry,
  options: RunScriptTerminalOptions,
): Promise<ScriptProcessOutcome> {
  const startTime = Date.now();
  const { mask } = options;
  const tracking = options.tracking;
  if (!tracking?.projectId || !tracking.worktreeId) {
    return failedBeforeStart(
      'Interactive scripts require projectId and worktreeId tracking ownership.',
      startTime,
      'spawn-failed',
      options.onChunk,
    );
  }
  host.assertStartAllowed?.(tracking.projectId, tracking.worktreeId);
  const terminals = await loadTerminals();
  let shell: ScriptShellCommand;
  try {
    shell = buildScriptShellCommand(host, options.script, options.shell, {
      interactive: options.shellStartup !== 'login',
      environment: options.env,
    });
  } catch (error) {
    return failedBeforeStart(
      mask?.text(String(error)) ?? String(error),
      startTime,
      'shell-unavailable',
      options.onChunk,
    );
  }
  const background = options.backgroundPriority === true;
  const launch = host.prepareLaunch(shell.command, shell.args, background);

  return new Promise((resolve) => {
    let terminalId: string | null = null;
    let settled = false;
    let stoppedManually = false;
    let aborted = false;
    let timedOut = false;
    let output = '';
    let outputBytes = 0;
    let lineBuffer = '';
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let abortListener: (() => void) | undefined;
    const exit: { resolve: (result: ScriptProcessResult) => void } = {
      resolve: (): void => undefined,
    };
    const waitForExit = new Promise<ScriptProcessResult>((done) => {
      exit.resolve = done;
    });

    const decoder = new TextDecoder();
    const masked = mask?.stream();
    const appendText = (text: string): void => {
      if (Buffer.byteLength(output, 'utf8') < MAX_SCRIPT_OUTPUT_BYTES) {
        output = `${output}${text}`;
        if (Buffer.byteLength(output, 'utf8') > MAX_SCRIPT_OUTPUT_BYTES) {
          output = Buffer.from(output, 'utf8')
            .subarray(0, MAX_SCRIPT_OUTPUT_BYTES)
            .toString('utf8');
        }
      }
      lineBuffer += text;
      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop() ?? '';
      if (Buffer.byteLength(lineBuffer, 'utf8') > MAX_SCRIPT_OUTPUT_BYTES) {
        lineBuffer = Buffer.from(lineBuffer, 'utf8')
          .subarray(0, MAX_SCRIPT_OUTPUT_BYTES)
          .toString('utf8');
      }
      if (lines.length > 0) options.onChunk?.(lines);
    };
    const emitChunk = (chunk: Buffer): void => {
      outputBytes += chunk.length;
      appendText(decoder.decode(chunk, { stream: true }));
    };

    const finish = (exitCode: number | null, signal: string | null): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (masked) emitChunk(masked.end(exitCode !== 0 || signal !== null));
      appendText(decoder.decode());
      if (lineBuffer.length > 0) options.onChunk?.([lineBuffer]);
      unsubscribeEvents();
      shell.cleanup?.();
      if (options.signal && abortListener) {
        options.signal.removeEventListener('abort', abortListener);
      }
      registry.delete(activeScript);
      const cancelled =
        stoppedManually || aborted || signal === TERMINAL_USER_CLOSE_SIGNAL;
      const result: ScriptProcessResult = {
        success:
          !timedOut &&
          !aborted &&
          !stoppedManually &&
          exitCode === 0 &&
          signal === null,
        exitCode: cancelled ? null : exitCode,
        output,
        timedOut,
        durationMs: Date.now() - startTime,
      };
      exit.resolve(result);
      resolve({
        ...result,
        outputBytes: Math.min(outputBytes, MAX_SCRIPT_OUTPUT_BYTES),
        outputTruncated: outputBytes > MAX_SCRIPT_OUTPUT_BYTES,
        failure: null,
      });
    };

    const unsubscribeEvents = terminals.addEventListener((event): void => {
      if (terminalId === null) return;
      if (event.type === 'output') {
        if (event.payload.terminalId === terminalId) {
          const chunk = Buffer.from(event.payload.data);
          emitChunk(masked ? masked.write(chunk) : chunk);
        }
      } else if (
        event.type === 'exit' &&
        event.payload.terminalId === terminalId
      ) {
        finish(event.payload.exitCode, event.payload.signal);
      }
    });

    const stop = (reason: 'manual' | 'abort' | 'timeout' = 'manual'): void => {
      if (settled || terminalId === null) return;
      if (reason === 'manual') stoppedManually = true;
      if (reason === 'abort') aborted = true;
      if (reason === 'timeout') timedOut = true;
      terminals.kill(terminalId);
    };
    const activeScript: ActiveScriptRun = {
      stop,
      drain: async () => {
        stoppedManually = true;
        if (terminalId !== null) await terminals.release(terminalId);
        await waitForExit;
      },
      waitForExit,
      tracking,
    };

    try {
      const session = terminals.create({
        projectId: tracking.projectId,
        worktreeId: tracking.worktreeId,
        cols: 80,
        rows: 24,
        managedCommand: {
          executable: launch.command,
          args: launch.args,
          env: definedVariables(options.env),
          title:
            options.title ?? tracking.script?.label ?? 'Interactive command',
          kind: 'script',
          focusOnSpawn:
            options.focus ?? host.revealTerminal?.(tracking) ?? false,
        },
        cwd: options.cwd,
        ...(options.env ? { environment: options.env } : {}),
      });
      terminalId = session.id;
      if (background && host.platform() !== 'darwin') {
        terminals.lowerPriority(session.id);
      }
    } catch (error) {
      unsubscribeEvents();
      shell.cleanup?.();
      const failed = failedBeforeStart(
        mask?.text(String(error)) ?? String(error),
        startTime,
        'spawn-failed',
        options.onChunk,
      );
      exit.resolve(failed);
      resolve(failed);
      return;
    }

    registry.add(activeScript);
    options.onProcessStarted?.();
    if (options.signal) {
      abortListener = (): void => stop('abort');
      if (options.signal.aborted) abortListener();
      else
        options.signal.addEventListener('abort', abortListener, { once: true });
    }
    if (typeof options.timeoutMs === 'number' && options.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => stop('timeout'), options.timeoutMs);
    }
  });
}
