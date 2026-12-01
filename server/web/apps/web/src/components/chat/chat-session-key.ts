/**
 * Storage key the Chat shell uses for target selection and pending-create
 * recovery (`remote-control-selection-persistence`, `portal:pending-create:*`).
 *
 * Deliberately a constant rather than the remote-control session id: the tab
 * outlives any one pairing and also hosts cloud workspaces, so a re-pair must
 * not orphan the user's selection. Anything that deep-links INTO `/chat` (the
 * shared app sidebar) has to write under the same key.
 */
export const CHAT_SHELL_SESSION_ID = 'chat';
