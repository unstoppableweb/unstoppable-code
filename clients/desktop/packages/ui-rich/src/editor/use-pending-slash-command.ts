import { useCallback, useEffect, useRef, useState } from 'react';
import type { SlashCommandOption, SlashCommandPreparation } from '../types';

export type SlashCommandSelectionOutcome = 'inserted' | 'failed' | 'stale';

export interface PendingSlashCommandGate {
  pendingCommand: SlashCommandOption | null;
  selectCommand: (
    cmd: SlashCommandOption,
    insert: (cmd: SlashCommandOption) => boolean | void,
    isStale?: () => boolean,
    signal?: AbortSignal,
  ) => Promise<SlashCommandSelectionOutcome> | undefined;
}

function preparedCommand(
  cmd: SlashCommandOption,
  ready: unknown,
): SlashCommandOption | null {
  if (
    typeof ready === 'object' &&
    ready !== null &&
    'insertText' in ready &&
    typeof ready.insertText === 'string' &&
    ready.insertText.trim().length > 0
  ) {
    return { ...cmd, insertText: ready.insertText };
  }
  return ready === true && cmd.requiresResolution !== true ? cmd : null;
}

export function usePendingSlashCommand(
  prepare?: (
    cmd: SlashCommandOption,
  ) => SlashCommandPreparation | Promise<SlashCommandPreparation>,
): PendingSlashCommandGate {
  const pendingRef = useRef<symbol | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
      pendingRef.current = null;
    };
  }, []);
  const [pendingCommand, setPendingCommand] =
    useState<SlashCommandOption | null>(null);

  const selectCommand = useCallback(
    (
      cmd: SlashCommandOption,
      insert: (cmd: SlashCommandOption) => boolean | void,
      isStale?: () => boolean,
      signal?: AbortSignal,
    ): Promise<SlashCommandSelectionOutcome> | undefined => {
      if (!mounted.current || pendingRef.current !== null) return undefined;
      if (signal?.aborted) return undefined;
      if (cmd.section !== 'available' && cmd.requiresResolution !== true) {
        insert(cmd);
        return undefined;
      }
      if (prepare === undefined) return undefined;
      const token = Symbol('pending-slash-command');
      pendingRef.current = token;
      setPendingCommand(cmd);
      const release = (): void => {
        if (mounted.current && pendingRef.current === token) {
          pendingRef.current = null;
          setPendingCommand(null);
        }
      };
      signal?.addEventListener('abort', release, { once: true });
      return Promise.resolve()
        .then(() => prepare(cmd))
        .catch(() => false)
        .then((ready): SlashCommandSelectionOutcome => {
          if (!mounted.current || pendingRef.current !== token) return 'stale';
          const prepared = preparedCommand(cmd, ready);
          if (!prepared) return 'failed';
          if (isStale?.() ?? false) return 'stale';
          return insert(prepared) === false ? 'stale' : 'inserted';
        })
        .finally(() => {
          signal?.removeEventListener('abort', release);
          release();
        });
    },
    [prepare],
  );

  return { pendingCommand, selectCommand };
}
