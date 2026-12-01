import type { ToolDefinition } from '../types';
import {
  accountNotificationSettingsGet,
  accountNotificationSettingsUpdate,
  accountProfileUpdate,
} from './account/basic-account';
import {
  accountPublicProfileGet,
  accountPublicProfileUpdate,
  publicProfileGet,
} from './account/public-profiles';
import {
  accountPublicArtifactsList,
  accountPublicArtifactSet,
} from './account/artifacts';

// Account tools for profile and settings operations.
export const ACCOUNT_TOOLS: readonly ToolDefinition[] = [
  accountProfileUpdate,
  accountNotificationSettingsGet,
  accountNotificationSettingsUpdate,
  accountPublicProfileGet,
  accountPublicProfileUpdate,
  accountPublicArtifactsList,
  accountPublicArtifactSet,
  publicProfileGet,
];
