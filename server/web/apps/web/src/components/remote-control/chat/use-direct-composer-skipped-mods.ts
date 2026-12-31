'use client';

import { useEffect, useState } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import type {
  ClaudeModsChatContext,
  ClaudeModsState,
} from '@canopy/protocol/claude-mods';
import type { ClaudeModsSkippedMod } from '@canopy/ui-shared/components';
import { directSkippedMods } from './direct-composer-client';

const NO_MODS: readonly ClaudeModsSkippedMod[] = [];

const RETURN_COALESCE_MS = 1000;

interface SkippedModsSnapshot {
  readonly chatKey: string;
  readonly modsKey: string;
  readonly mods: readonly ClaudeModsSkippedMod[];
}

function chatKeyOf(context: ClaudeModsChatContext): string {
  return JSON.stringify([
    context.projectId,
    context.worktreeId,
    context.chatId,
    context.repoId ?? null,
  ]);
}

function modsKeyOf(mods: readonly ClaudeModsSkippedMod[]): string {
  return JSON.stringify(mods.map((mod) => [mod.pluginId, mod.reason]));
}

function allowedNow(state: ClaudeModsState): boolean {
  return (
    !state.modsDisabled &&
    !state.authorityUnreadable &&
    state.plugin?.status === 'allowed'
  );
}

async function stillSkipped(
  client: CanopyClient,
  context: ClaudeModsChatContext,
  mods: readonly ClaudeModsSkippedMod[],
): Promise<readonly ClaudeModsSkippedMod[]> {
  if (mods.length === 0) return NO_MODS;
  try {
    const states = await Promise.all(
      mods.map((mod) =>
        client.query('claudeMods.get', { pluginId: mod.pluginId, context }),
      ),
    );
    if (states.some((state) => !state.enabled)) return NO_MODS;
    return mods.filter((_, index) => {
      const state = states[index];
      return state !== undefined && !allowedNow(state);
    });
  } catch {
    return NO_MODS;
  }
}

export function useDirectComposerSkippedMods(input: {
  readonly client: CanopyClient | null;
  readonly context: ClaudeModsChatContext | null;
  readonly selectionsKey: string;
}): readonly ClaudeModsSkippedMod[] {
  const { client, context, selectionsKey } = input;
  const enabled =
    client !== null &&
    context !== null &&
    client.capabilities.claudeModAdmission === true;
  const chatKey = context !== null ? chatKeyOf(context) : '';
  const [snapshot, setSnapshot] = useState<SkippedModsSnapshot | null>(null);

  const projectId = context?.projectId;
  const worktreeId = context?.worktreeId;
  const chatId = context?.chatId;
  const repoId = context?.repoId;

  useEffect(() => {
    if (
      !enabled ||
      client === null ||
      projectId === undefined ||
      worktreeId === undefined ||
      chatId === undefined
    ) {
      return undefined;
    }
    const readContext: ClaudeModsChatContext = {
      projectId,
      worktreeId,
      chatId,
      ...(repoId !== undefined ? { repoId } : {}),
    };
    let active = true;
    let inFlight = false;
    let again = false;

    const read = async (): Promise<void> => {
      if (!active) return;
      if (inFlight) {
        again = true;
        return;
      }
      inFlight = true;
      try {
        const forecast = await directSkippedMods(
          client,
          { workspaceLocalId: projectId, worktreeLocalId: worktreeId },
          { kind: 'worktree', chatId },
        );
        const mods = await stillSkipped(client, readContext, forecast);
        if (!active) return;
        const modsKey = modsKeyOf(mods);
        setSnapshot((current) =>
          current?.chatKey === chatKey && current.modsKey === modsKey
            ? current
            : { chatKey, modsKey, mods },
        );
      } finally {
        inFlight = false;
        if (again && active) {
          again = false;
          void read();
        }
      }
    };

    let lastReturnAt = Number.NEGATIVE_INFINITY;
    const onReturn = (): void => {
      const now = Date.now();
      if (now - lastReturnAt < RETURN_COALESCE_MS) return;
      lastReturnAt = now;
      void read();
    };
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') onReturn();
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onVisibilityChange);
    void read();
    return (): void => {
      active = false;
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [
    chatId,
    chatKey,
    client,
    enabled,
    projectId,
    repoId,
    selectionsKey,
    worktreeId,
  ]);

  if (!enabled || snapshot === null || snapshot.chatKey !== chatKey) {
    return NO_MODS;
  }
  return snapshot.mods;
}
