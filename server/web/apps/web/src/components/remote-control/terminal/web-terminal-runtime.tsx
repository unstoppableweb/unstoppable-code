'use client';
import { useEffect, useLayoutEffect } from 'react';
import type { TerminalClient } from '@canopy/app-core';
import {
  bindTerminalClient,
  subscribeTerminalActivityFeed,
} from '@canopy/app-state/terminal';
import { initTerminalPanelSync } from '../panels/terminal-panel-sync';

export function WebTerminalRuntime({
  client,
  accountKey,
  authGeneration,
}: {
  client: TerminalClient;
  accountKey?: string;
  authGeneration?: string;
}): null {
  useLayoutEffect(() => {
    const dispose = bindTerminalClient(client);
    const stopSync = initTerminalPanelSync(client);
    return () => {
      stopSync();
      dispose();
    };
  }, [client, accountKey, authGeneration]);
  useEffect(subscribeTerminalActivityFeed, []);
  return null;
}
