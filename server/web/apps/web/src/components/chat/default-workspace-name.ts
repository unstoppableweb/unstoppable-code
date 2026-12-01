/**
 * Name given to the workspace provisioned in the background for a user who has
 * none. Also the claim key the create collapses retries onto upstream, so it
 * must stay stable.
 *
 * Its own leaf module because three surfaces need the same literal and none of
 * them may import the others: `chat-page` (which runs the auto-provision),
 * `use-guest-composer-handoff` (which starts the provision on the first
 * keystroke), and the New Task waiting branch (which renders the signed-in
 * pill for a workspace that does not exist yet). A guest never sees it: their
 * destination pill reads `Chats` (CAN-2989).
 */
export { CLOUD_FIRST_WORKSPACE_NAME as DEFAULT_WORKSPACE_NAME } from '@canopy/protocol/ui-labels';
