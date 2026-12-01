// ---------------------------------------------------------------------------
// Server-only options for a cloud worktree create made on someone's behalf,
// such as a hosted MCP `task_create`. They never come from a request body:
// the HTTP route passes none, and a caller builds them from its own trusted
// context.
// ---------------------------------------------------------------------------

/** The connection a server-side create acts for. */
export interface CloudWorktreeFirstMessageOrigin {
  readonly kind: 'external_agent';
  readonly connectionExternalId: string;
  readonly userId: number;
  readonly clientName: string;
  readonly clientVerified: boolean;
  readonly requestId: string;
}

/** Server-only options for `createCloudWorktree`. */
export interface CloudWorktreeServerCreateOptions {
  /** Refuse before any paid effect unless the first chat can be Conversation V2. */
  readonly requireConversationV2: true;
  /** Post the first message as this external agent, recording provenance first. */
  readonly firstMessageOrigin?: CloudWorktreeFirstMessageOrigin;
  /** For a pull request checkout: refuse when the root branch head moved. */
  readonly expectedRootHeadSha?: string;
}
