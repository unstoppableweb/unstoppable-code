import type { ToolDefinition } from '../types';
import { digestsGet, digestsList } from './digests/reads';
import { digestsRequest } from './digests/request';
import { digestsSettingsGet, digestsSettingsUpdate } from './digests/settings';
import { digestsSharingSet } from './digests/sharing';

// Digest tools for listing, viewing, and managing digests.
export const DIGEST_TOOLS: readonly ToolDefinition[] = [
  digestsList,
  digestsGet,
  digestsSettingsGet,
  digestsSettingsUpdate,
  digestsRequest,
  digestsSharingSet,
];
