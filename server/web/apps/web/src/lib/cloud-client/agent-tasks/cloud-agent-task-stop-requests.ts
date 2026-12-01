/**
 * The browser's calls to the cloud task stop routes (CAN-5205). Chat ids are
 * the cloud local ids the shared UI holds; the routes take the external id.
 * With a web core connection they go over its operations (CAN-6107).
 */
import { z } from 'zod';
import type { BackgroundTaskStopOutcome } from '@canopy/app-core';
import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { AGENT_TASK_NOT_STOPPABLE } from '@/lib/cloud/agent-task-stop-wire';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import {
  readAgentTaskControlsOverWebCore,
  stopAgentTasksOverWebCore,
} from './web-core-agent-tasks';

export interface CloudAgentTaskControls {
  readonly stop: boolean;
  readonly stopAll: boolean;
}

export interface CloudAgentTaskStopAllReceipt {
  readonly stopped: readonly string[];
  readonly sessionEnded: boolean;
}

/** A stop the server refused; `code` is Core's when it named one. */
export class CloudAgentTaskStopError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'CloudAgentTaskStopError';
    this.status = status;
    if (code !== undefined) this.code = code;
  }
}

const outcomeSchema = z.object({
  outcome: z.enum(['stopped', 'already-finished', 'session-ended']),
});
const stopAllSchema = z.object({
  stopped: z.array(z.string()),
  sessionEnded: z.boolean(),
});
const controlsSchema = z.object({ stop: z.boolean(), stopAll: z.boolean() });
const errorSchema = z.object({
  error: z.string().optional(),
  code: z.string().optional(),
});

const NOT_STOPPED = "The task wasn't stopped.";
const UNREADABLE = 'The server sent an unexpected answer.';

function chatPath(chatId: string): string {
  return `/cloud/chats/${encodeURIComponent(cloudExternalIdOf(chatId))}/agent-tasks`;
}

async function refusal(response: Response): Promise<CloudAgentTaskStopError> {
  const body: unknown = await response.json().catch(() => null);
  const parsed = errorSchema.safeParse(body);
  const detail = parsed.success ? parsed.data : {};
  return new CloudAgentTaskStopError(
    response.status,
    response.status === 404 ? NOT_STOPPED : (detail.error ?? NOT_STOPPED),
    detail.code,
  );
}

/** A web core refusal as the stop route's: its words and Core's old code. */
const webCoreRefusal =
  (notStoppable: string) =>
  (status: number, error: CanopyErrorPayload): CloudAgentTaskStopError =>
    error.code === 'core.chat.agentTask.notStoppable'
      ? new CloudAgentTaskStopError(
          status,
          notStoppable,
          AGENT_TASK_NOT_STOPPABLE,
        )
      : new CloudAgentTaskStopError(
          status,
          status === 404 ? NOT_STOPPED : error.message,
        );

async function postJson(path: string, body?: unknown): Promise<unknown> {
  const response = await fetchBackendUrl(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  if (!response.ok) throw await refusal(response);
  return response.json();
}

export async function requestCloudAgentTaskStop(
  chatId: string,
  taskId: string,
  webCore?: WebCoreConnection | null,
): Promise<BackgroundTaskStopOutcome> {
  const parsed = outcomeSchema.safeParse(
    webCore
      ? await stopAgentTasksOverWebCore(
          webCore,
          cloudExternalIdOf(chatId),
          taskId,
          webCoreRefusal("This task can't be stopped."),
        )
      : await postJson(
          `${chatPath(chatId)}/${encodeURIComponent(taskId)}/stop`,
        ),
  );
  if (!parsed.success) throw new CloudAgentTaskStopError(502, UNREADABLE);
  return parsed.data.outcome;
}

export async function requestCloudAgentTaskStopAll(
  chatId: string,
  webCore?: WebCoreConnection | null,
): Promise<CloudAgentTaskStopAllReceipt> {
  const parsed = stopAllSchema.safeParse(
    webCore
      ? await stopAgentTasksOverWebCore(
          webCore,
          cloudExternalIdOf(chatId),
          undefined,
          webCoreRefusal("This work can't be stopped."),
        )
      : await postJson(`${chatPath(chatId)}/stop-all`),
  );
  if (!parsed.success) throw new CloudAgentTaskStopError(502, UNREADABLE);
  return parsed.data;
}

export async function readCloudAgentTaskControls(
  chatId: string,
  webCore?: WebCoreConnection | null,
): Promise<CloudAgentTaskControls> {
  const parsed = controlsSchema.safeParse(
    webCore
      ? await readAgentTaskControlsOverWebCore(
          webCore,
          cloudExternalIdOf(chatId),
          webCoreRefusal(NOT_STOPPED),
        )
      : await readControlsRoute(chatId),
  );
  if (!parsed.success) throw new CloudAgentTaskStopError(502, UNREADABLE);
  return parsed.data;
}

async function readControlsRoute(chatId: string): Promise<unknown> {
  const response = await fetchBackendUrl(`${chatPath(chatId)}/controls`, {
    cache: 'no-store',
  });
  if (!response.ok) throw await refusal(response);
  return response.json();
}
