import 'server-only';
import { randomUUID } from 'node:crypto';
import type { EnvelopeCodec } from './crypto';
import type { WorkflowWebhookComputerConnector } from './computer';
import type { WorkflowWebhookGate } from './gate';
import type { WorkflowWebhookStore } from './store';

export interface WorkflowWebhookDeps {
  readonly store: WorkflowWebhookStore;
  readonly codec: EnvelopeCodec;
  readonly gate: WorkflowWebhookGate;
  readonly connector: WorkflowWebhookComputerConnector;
  isOnline(userId: number, relayDeviceId: string): Promise<boolean>;
  wake(bindingExternalId: string): Promise<void>;
  now(): Date;
  newId(): string;
  log?(event: string, fields: Record<string, unknown>): void;
}

export const newUuid = (): string => randomUUID();
