import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { LedgerQueryErrorSchema } from './operations';
import {
  LedgerEntrySchema,
  LedgerLeftOpenReasonSchema,
  LedgerUuidSchema,
} from './schemas';

/*
 * E2E builds only (CAN-9905 LG-3b2, Rulings 16:18 Q6 and 17:31 OQ4): the
 * Ledger panel specs hand open work back through the store's session-end
 * path. Its own module: core-daemon admits and serves it only behind
 * `__CANOPY_E2E__`, so a production daemon neither installs nor bundles it.
 */
export const LEDGER_E2E_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.ledger.e2e.handBack': defineCanopyInstruction({
      plane: 'core',
      domain: 'ledger',
      version: 1,
      placement: 'core-only',
      error: LedgerQueryErrorSchema,
      requiredGrants: ['core.ledger.host'],
      idempotency: 'keyed',
      params: z.strictObject({
        ledgerId: LedgerUuidSchema,
        entryId: LedgerUuidSchema,
        recipientOriginKey: z.string().min(1).max(256),
        reason: LedgerLeftOpenReasonSchema,
        _meta: CanopyRequestMetadataSchema.required({ idempotencyKey: true }),
      }),
      result: z.strictObject({ entry: LedgerEntrySchema }),
    }),
  });
