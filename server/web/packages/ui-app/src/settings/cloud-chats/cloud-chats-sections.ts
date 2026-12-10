import type { CloudChatsSection } from '@canopy/protocol/settings';

/**
 * The test id each Cloud chats section answers to, so a host can open the
 * page scrolled to it (desktop's `scrollTo`); the web reaches the same
 * section by its anchor id, the section's own name.
 */
export const CLOUD_CHATS_SECTION_TEST_IDS: Readonly<
  Record<CloudChatsSection, string>
> = {
  'api-keys': 'cloud-chats-api-keys',
  delegation: 'cloud-chats-delegation',
};
