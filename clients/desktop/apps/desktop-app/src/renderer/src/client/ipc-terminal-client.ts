import type { TerminalClient } from '@canopy/app-core';
import { ipcCanopyClient } from './ipc-canopy-client';

export const ipcTerminalClient: TerminalClient = ipcCanopyClient;
