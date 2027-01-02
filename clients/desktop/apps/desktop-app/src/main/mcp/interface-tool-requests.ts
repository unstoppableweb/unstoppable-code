import type { BrowserWindow } from 'electron';
import type { McpQuestionAnswer } from '@canopy/desktop-shared/types';
import { requestAnswersFromRenderer } from '../canopy-tools/session-runtime';
import { requestShowFilesThroughLease } from '../canopy-tools/show-files-runtime';
import { type AgentInterfacePort } from '../agents/agent-interface-port';
import { windowAgentInterfacePort } from '../agent-host-adapters/window-agent-interface-port';

export type InterfaceAnswerRequest = Omit<
  Parameters<typeof requestAnswersFromRenderer>[0],
  'getWindow'
>;
export type InterfaceShowFilesRequest = Parameters<
  typeof requestShowFilesThroughLease
>[0];

export interface InterfaceToolRequests {
  requestUserAnswers(
    request: InterfaceAnswerRequest,
  ): Promise<McpQuestionAnswer[]>;
  showFiles(
    request: InterfaceShowFilesRequest,
    options?: { signal?: AbortSignal },
  ): ReturnType<typeof requestShowFilesThroughLease>;
  readonly interfacePort: AgentInterfacePort;
}

export function createWindowInterfaceToolRequests(
  getWindow: () => BrowserWindow | null,
): InterfaceToolRequests {
  return {
    requestUserAnswers: (request) =>
      requestAnswersFromRenderer({ ...request, getWindow }),
    showFiles: (request, options) =>
      requestShowFilesThroughLease(request, options),
    interfacePort: windowAgentInterfacePort(getWindow),
  };
}
