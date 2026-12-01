-- CAN-2564: App Advisor chats over the Canopy Portal persist with their own
-- scope so worktree/standalone queries never see them and vice versa.
ALTER TYPE "PortalChatScope" ADD VALUE 'APP_ADVISOR';
