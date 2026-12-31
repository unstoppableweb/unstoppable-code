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
