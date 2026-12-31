// Space notification policy and served campaign config on core-daemon
// (CAN-9905); Electron main mirrors both read-only through
// `core.notification.*`.
export {
  EMPTY_SPACE_NOTIFICATION_POLICY_SNAPSHOT,
  SPACE_NOTIFICATION_POLICY_WRITER_MODULE,
  SPACE_NOTIFICATION_SYNC_INTERVAL_MS,
  SpaceNotificationCloudError,
  SpaceNotificationKeys,
  SpaceNotificationPolicyService,
  spaceNotificationRef,
  type SpaceNotificationPolicyServiceDeps,
  type SpaceNotificationSetResult,
  type SpaceNotificationSourceListing,
} from './space-policy';
export {
  CampaignConfigStore,
  SERVED_CAMPAIGN_CONFIG_FILE,
  SERVED_CAMPAIGN_CONFIG_WRITER_MODULE,
  type CampaignConfigSnapshot,
  type CampaignConfigStoreOptions,
} from './campaign-config';
