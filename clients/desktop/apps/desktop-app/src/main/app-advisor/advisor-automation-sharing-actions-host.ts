import type { AdvisorAutomationSharingHost } from './advisor-automation-sharing-actions';
import {
  memberOrganizationIds,
  selectedOrganizationId,
} from './advisor-sharing-actions-host';
import { mainPipelineReadPort } from './pipeline-read-port';
import { loadCanopyCloudAccount } from '../lib/canopy-cloud-account-store';

export function mainAdvisorAutomationSharingHost(): AdvisorAutomationSharingHost {
  return {
    selectedOrganizationId,
    memberOrganizationIds,
    list: async () =>
      (await import('../ipc/automations')).listAutomationsForCaller(),
    getShared: async (automationId) =>
      (await import('../ipc/automations')).getSharedAutomationForCaller(
        automationId,
      ),
    listShared: async (request) =>
      (await import('../ipc/automations')).listSharedAutomationsForCaller(
        request,
      ),
    createShared: async (request) =>
      (await import('../ipc/automations')).createSharedAutomationForCaller(
        request,
      ),
    updateShared: async (request) =>
      (await import('../ipc/automations')).updateSharedAutomationForCaller(
        request,
      ),
    deleteShared: async (request) =>
      (await import('../ipc/automations')).deleteSharedAutomationForCaller(
        request,
      ),
    accountCapabilities: async () =>
      (await loadCanopyCloudAccount())?.capabilities ?? [],
    pipelines: mainPipelineReadPort,
    sharesChatAsWorkflow: () => true,
  };
}
