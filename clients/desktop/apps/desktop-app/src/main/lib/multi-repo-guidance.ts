import { BRAND } from '@canopy/brand/current';
import type { MultiRepoGuidanceHeadings } from '@canopy/core-runtime/node/workspace/instruction-files';

export const MULTI_REPO_GUIDANCE_HEADING = `## ${BRAND.displayName} Multi-Repo Project Guidance`;

export const LEGACY_MULTI_REPO_GUIDANCE_HEADING = `## ${BRAND.displayName} Multi-Repo Workspace Guidance`;

export const MULTI_REPO_GUIDANCE_HEADINGS: MultiRepoGuidanceHeadings = {
  current: MULTI_REPO_GUIDANCE_HEADING,
  legacy: LEGACY_MULTI_REPO_GUIDANCE_HEADING,
};
