import { SHARED_ARTIFACT_SITE_GUIDANCE } from '@canopy/protocol/shared-artifacts';

export const ARTIFACT_REPUBLISH_RUN_NOTE = `This turn runs a local schedule that keeps one shared artifact updated. To publish new content to it, dispatch the shared_artifact.republish action with a source: a visual you showed in this chat or a file in this workspace. The schedule already chose the artifact, so omit artifactId. If nothing changed, it publishes nothing. ${SHARED_ARTIFACT_SITE_GUIDANCE}`;
