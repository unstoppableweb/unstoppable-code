import { CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED as daemonCloudAccount } from '@canopy/core-runtime/node/cloud-account/activation';
import { capturedCredential } from '../automations/curated-automation-catalog';
import { sharedAutomationDaemon } from '../automations/daemon-shared-route';
import {
  requestCanopyCloudJson,
  resolveCanopyCloudCredentialContext,
} from '../canopy-cloud/client';
import { assertCurrentCuratedCatalogCredentials } from '../canopy-cloud/curated-catalog-cache';
import { getCuratedBotTemplatesCatalogFilePath } from '../lib/paths';
import { createCuratedBotTemplateResolver } from './curated-bot-template-catalog';

/**
 * CAN-10571: New Bot's template resolver. With the daemon's cloud account
 * selected (every production build) core-daemon reads the catalog page, as
 * it reads the curated workflow catalog; unselected E2E builds keep the
 * hosted client.
 */
export const resolveCuratedBotTemplate = createCuratedBotTemplateResolver({
  context: () =>
    resolveCanopyCloudCredentialContext({ preserveAccountReadErrors: true }),
  fetchPage: (context) =>
    daemonCloudAccount
      ? sharedAutomationDaemon.curatedBotTemplateList(
          capturedCredential(context),
        )
      : requestCanopyCloudJson('/api/v1/curated-bot-templates?limit=100', {
          credentialContext: context,
        }),
  assertCurrent: assertCurrentCuratedCatalogCredentials,
  filePath: getCuratedBotTemplatesCatalogFilePath,
});
