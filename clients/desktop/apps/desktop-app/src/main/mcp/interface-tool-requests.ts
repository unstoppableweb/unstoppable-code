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

/**
 * Presentation requests an agent tool makes of the chat's interface
 * (CAN-4125). ShowFiles reaches the main window through its interface lease
 * (CAN-4131); the other requests still drive the main window. ShowVisual is
 * not presentation: it stages through `core.chat.visual.stage` (CAN-5996).
 */
export interface InterfaceToolRequests {
  requestUserAnswers(
    request: InterfaceAnswerRequest,
  ): Promise<McpQuestionAnswer[]>;
  showFiles(
    request: InterfaceShowFilesRequest,
    options?: { signal?: AbortSignal },
  ): ReturnType<typeof requestShowFilesThroughLease>;
  /**
   * The chat interface's port: worktree actions run with its runtime, and
   * secret requests go through its broker (CAN-6995 S3-3).
   */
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
