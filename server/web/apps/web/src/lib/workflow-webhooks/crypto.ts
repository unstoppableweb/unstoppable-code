// ---------------------------------------------------------------------------
// Workflow webhook envelopes. Every secret-bearing value is sealed with the
// web's envelope encryption and associated data naming its purpose and the
// row it belongs to, so an envelope copied to another row or field fails to
// open: a request's inputs, callback URL and results (bound to the run ID),
// an event's body (bound to the event ID) and a pending publication's full
// configuration, fixed input values included (bound to the binding ID).
// ---------------------------------------------------------------------------

import 'server-only';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';
import { z } from 'zod';
import {
  workflowWebhookInputValueSchema,
  type WorkflowWebhookInputValue,
} from '@canopy/protocol/workflow-webhooks';
import type { Envelope } from './store';

const namedValuesSchema = z.record(z.string(), workflowWebhookInputValueSchema);

export type EnvelopePurpose =
  | 'inputs'
  | 'callback-url'
  | 'outputs'
  | 'event-body'
  | 'pending-config';

function aad(purpose: EnvelopePurpose, ownerExternalId: string): string {
  return ['workflow-webhook', purpose, ownerExternalId].join(
    AAD_FIELD_SEPARATOR,
  );
}

export interface EnvelopeCodec {
  seal(purpose: EnvelopePurpose, owner: string, plaintext: string): Envelope;
  open(purpose: EnvelopePurpose, owner: string, envelope: Envelope): string;
}

/** The production codec over the web's envelope encryption. */
export const ENVELOPE_CODEC: EnvelopeCodec = {
  seal(purpose, owner, plaintext) {
    const sealed = encryptSecret(plaintext, aad(purpose, owner));
    return { enc: sealed.envelope, keyVersion: sealed.keyVersion };
  },
  open(purpose, owner, envelope) {
    return decryptSecret(
      envelope.enc,
      envelope.keyVersion,
      aad(purpose, owner),
    );
  },
};

/** Seals a JSON value. */
export function sealJson(
  codec: EnvelopeCodec,
  purpose: EnvelopePurpose,
  owner: string,
  value: unknown,
): Envelope {
  return codec.seal(purpose, owner, JSON.stringify(value));
}

/** Opens a JSON envelope; throws when it won't open or parse. */
export function openJson(
  codec: EnvelopeCodec,
  purpose: EnvelopePurpose,
  owner: string,
  envelope: Envelope,
): unknown {
  return JSON.parse(codec.open(purpose, owner, envelope));
}

/** Opens an envelope of named JSON values (inputs or results). */
export function openNamedValues(
  codec: EnvelopeCodec,
  purpose: 'inputs' | 'outputs',
  owner: string,
  envelope: Envelope,
): Record<string, WorkflowWebhookInputValue> {
  return namedValuesSchema.parse(openJson(codec, purpose, owner, envelope));
}
