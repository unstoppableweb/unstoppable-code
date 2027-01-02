'use client';

import { useEffect, useRef } from 'react';
import {
  useTerminalActivityStore,
  isEnvironmentTerminalShutdown,
  isIntentionalTerminalShutdown,
  normalizeTerminalExitSignal,
  isShellProcessName,
  registerTerminalClientLifecycle,
  TOAST_THRESHOLD_MS,
} from '@canopy/app-state/terminal';
import type { TerminalKind } from '@canopy/protocol/terminal';

export interface TerminalCompletionNotice {
  terminalId: string;
  projectId: string;
  worktreeId: string;
  type: 'success' | 'error';
  message: string;
}
export interface TerminalCompletionNoticesOptions {
  isClaudeCodeTerminal: (event: {
    terminalId: string;
    kind?: TerminalKind;
  }) => boolean;
  onNotice: (notice: TerminalCompletionNotice) => void;
}

interface RunningTerminalSnapshot {
  processName: string | null;
  processStartedAt: number;
}

function describeCommandEnd(
  processName: string | null,
  exitCode: number | undefined,
): Pick<TerminalCompletionNotice, 'type' | 'message'> {
  const subject = processName ? `Command "${processName}"` : 'Command';
  if (exitCode !== undefined && exitCode !== 0) {
    return {
      type: 'error',
      message: `${subject} failed (exit ${String(exitCode)})`,
    };
  }
  return { type: 'success', message: `${subject} completed` };
}

export function useTerminalCompletionNotices(
  options: TerminalCompletionNoticesOptions,
): void {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  useEffect(
    () =>
      registerTerminalClientLifecycle(({ client, isCurrent }): (() => void) => {
        const runningTerminals = new Map<string, RunningTerminalSnapshot>();
        const releases: Array<() => void> = [];
        const release = (): void => {
          const errors: unknown[] = [];
          for (const unsubscribe of releases.splice(0)) {
            try {
              unsubscribe();
            } catch (error: unknown) {
              errors.push(error);
            }
          }
          runningTerminals.clear();
          if (errors.length > 0) throw errors[0];
        };
        try {
          releases.push(
            client.subscribe('terminal.running-changed', (event): void => {
              if (!isCurrent()) return;
              if (event.kind === 'script') {
                runningTerminals.delete(event.terminalId);
                return;
              }
              if (optionsRef.current.isClaudeCodeTerminal(event)) {
                if (!event.running) {
                  runningTerminals.delete(event.terminalId);
                }
                return;
              }

              if (event.running) {
                const existingEntry = runningTerminals.get(event.terminalId);
                runningTerminals.set(event.terminalId, {
                  processName: event.processName,
                  processStartedAt:
                    existingEntry?.processStartedAt ?? Date.now(),
                });
                return;
              }

              const previousEntry = runningTerminals.get(event.terminalId);
              runningTerminals.delete(event.terminalId);

              const activity = useTerminalActivityStore.getState();
              if (
                activity.userInitiatedCloseTerminalIds.has(event.terminalId)
              ) {
                return;
              }

              if (event.interruptedByUser === true) {
                return;
              }

              if (!previousEntry) {
                return;
              }
              const ranMs = Date.now() - previousEntry.processStartedAt;
              if (ranMs < TOAST_THRESHOLD_MS) return;

              const processName = previousEntry.processName;
              if (
                event.exitCode === undefined &&
                isShellProcessName(processName)
              ) {
                return;
              }

              if (event.exitCode === null) {
                return;
              }

              optionsRef.current.onNotice({
                terminalId: event.terminalId,
                projectId: event.projectId,
                worktreeId: event.worktreeId,
                ...describeCommandEnd(processName, event.exitCode),
              });
            }),
          );

          releases.push(
            client.subscribe('terminal.exit', (event): void => {
              if (!isCurrent()) return;
              runningTerminals.delete(event.terminalId);
              if (event.kind === 'script') return;
              const signal = normalizeTerminalExitSignal(event.signal);
              if (isIntentionalTerminalShutdown(signal)) return;
              if (isEnvironmentTerminalShutdown(signal)) return;

              if (
                optionsRef.current.isClaudeCodeTerminal(event) &&
                signal === null &&
                event.exitCode === 0
              ) {
                return;
              }

              const activity = useTerminalActivityStore.getState();
              if (
                activity.userInitiatedCloseTerminalIds.has(event.terminalId)
              ) {
                return;
              }
              const worktreeKey = `${event.projectId}/${event.worktreeId}`;
              const existingEntry =
                activity.entriesByWorktree[worktreeKey]?.[event.terminalId];
              if (!existingEntry && signal !== null) {
                return;
              }

              let message: string;
              let type: 'success' | 'error';
              if (signal === null && event.exitCode === 0) {
                message = 'Terminal exited cleanly';
                type = 'success';
              } else if (signal !== null) {
                message = `Terminal killed (${signal})`;
                type = 'error';
              } else if (event.exitCode !== null && event.exitCode !== 0) {
                message = `Terminal exited with code ${String(event.exitCode)}`;
                type = 'error';
              } else {
                return;
              }

              optionsRef.current.onNotice({
                terminalId: event.terminalId,
                projectId: event.projectId,
                worktreeId: event.worktreeId,
                type,
                message,
              });
            }),
          );
        } catch (error: unknown) {
          try {
            release();
          } catch {}
          throw error;
        }
        return release;
      }),
    [],
  );
}
