import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import type { SharedAutomationDocument } from '@canopy/protocol/automations';
import { hashSharedAutomation } from './automation-parser';

export function buildAutomationRevisionCreateData(options: {
  automationId: number;
  savedByUser: CurrentCanopyApiUser;
  action: 'CREATE' | 'UPDATE';
  oldAutomation: SharedAutomationDocument | null;
  newAutomation: SharedAutomationDocument;
}) {
  return {
    automationId: options.automationId,
    savedByUserId: options.savedByUser.id,
    action: options.action,
    oldAutomationHash: options.oldAutomation
      ? hashSharedAutomation(options.oldAutomation)
      : null,
    newAutomationHash: hashSharedAutomation(options.newAutomation),
  };
}
