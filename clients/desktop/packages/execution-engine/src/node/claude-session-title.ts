/**
 * Stops the Claude CLI from asking a model to name an SDK session.
 *
 * Without it, every new session sends one extra model request, on the user's
 * own quota or AI Credits, for a title that Canopy never reads: it names
 * chats itself, and its transcript importer skips SDK sessions. SDK 0.3.354
 * also repeats the request after a turn whose first title was unusable.
 *
 * This is the CLI's own switch for the request. Its other effects are on an
 * interactive terminal's title and status, which an SDK session has none of,
 * so do not set it for an interactive Claude terminal. Launches that already
 * set `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` send no title request, but
 * that switch also turns off feature flags and update checks, so it is not a
 * substitute here.
 *
 * Spread it last into the env of every SDK query that sends a prompt.
 */
export const CLAUDE_SESSION_TITLE_OPT_OUT_ENV = Object.freeze({
  CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
});
