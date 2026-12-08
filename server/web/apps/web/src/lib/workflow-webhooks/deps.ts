// ---------------------------------------------------------------------------
// What the workflow webhook's services run over, injected so the golden can
// drive them with an in-memory store, a fake computer and a controllable
// clock. `defaultWorkflowWebhookDeps` builds the production set.
// ---------------------------------------------------------------------------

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
  /** Whether a computer is online now, by its relay device. Never rejects. */
  isOnline(userId: number, relayDeviceId: string): Promise<boolean>;
  /** Signals a worker to look at a binding's queue now. Never rejects. */
  wake(bindingExternalId: string): Promise<void>;
  now(): Date;
  newId(): string;
  /** Metadata-only operational logging: ids, states, codes, ages. */
  log?(event: string, fields: Record<string, unknown>): void;
}

export const newUuid = (): string => randomUUID();
