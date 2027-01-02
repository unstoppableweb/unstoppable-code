import { BRAND } from '@canopy/brand/current';
import type { SharedSkillDetail } from '@canopy/desktop-shared/types/skills';
import type { SharedPluginDetail } from '@canopy/protocol/plugins';
import {
  PIPELINE_PACKAGE_CLIENT_VERSION,
  PIPELINE_PACKAGE_VERSION_HEADER,
} from '@canopy/protocol/pipelines';
import { requestCanopyCloudJson } from '../canopy-cloud/client';

const API_PREFIX = `/api/v1/${BRAND.web.apiNamespace}`;

export function readOrganizationSkill(id: string): Promise<SharedSkillDetail> {
  return requestCanopyCloudJson<SharedSkillDetail>(
    `${API_PREFIX}/skills/${encodeURIComponent(id)}`,
    {
      headers: {
        [PIPELINE_PACKAGE_VERSION_HEADER]: String(
          PIPELINE_PACKAGE_CLIENT_VERSION,
        ),
      },
    },
  );
}

export function readOrganizationPlugin(
  id: string,
): Promise<SharedPluginDetail> {
  return requestCanopyCloudJson<SharedPluginDetail>(
    `${API_PREFIX}/plugins/${encodeURIComponent(id)}`,
  );
}
