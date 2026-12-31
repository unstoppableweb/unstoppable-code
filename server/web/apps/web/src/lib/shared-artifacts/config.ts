import { readBooleanSetting } from '@/lib/config/env';

export function isSharedArtifactPublicationDisabled(): boolean {
  return readBooleanSetting('CANOPY_SHARED_ARTIFACT_PUBLICATION_DISABLED');
}

export function isSharedArtifactPublicLinksDisabled(): boolean {
  return readBooleanSetting('CANOPY_SHARED_ARTIFACT_PUBLIC_LINKS_DISABLED');
}
