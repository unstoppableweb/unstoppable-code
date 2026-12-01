import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';
import { serverOnlyVariation } from './server';

function organizationContext(organizationExternalId: string) {
  return { kind: 'organization', key: organizationExternalId } as const;
}

const ORGANIZATION_TRANSCRIPT_BROWSER_FLAG =
  SERVER_ONLY_FEATURE_FLAGS.organizationTranscriptBrowserEnabled;

/** Release and kill switch for the organization transcript browser. */
export async function isOrganizationTranscriptBrowserEnabled(
  organizationExternalId: string,
): Promise<boolean> {
  return serverOnlyVariation(
    ORGANIZATION_TRANSCRIPT_BROWSER_FLAG.key,
    organizationContext(organizationExternalId),
  );
}
