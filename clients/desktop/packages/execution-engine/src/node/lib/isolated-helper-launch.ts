import type { ClaudeModAdmissionLaunch } from '../plugins/claude-mod-admission';

/*
 * The launch posture of an isolated structured helper: a report-only run
 * whose prompt may carry text from outside, such as a Slack post. It loads
 * no user, project or local Claude settings, no plugin and no MCP server
 * beyond the (empty) set passed. The daemon helper runner always launches
 * this way, and Electron main does for a portable helper request it runs on
 * an account proxy, model gateway or AI Credits route (CAN-9909 QR-4).
 */

/**
 * Whether an isolated helper's Claude CLI never receives a variable,
 * wherever it comes from (the host's env or the route's override).
 * CLAUDE_CODE_PLUGIN_DIRS would load plugin hooks, which could read the
 * routed credential, into a report-only run; a Mod admission envelope (under
 * any brand's prefix) would let a child repository's helper load user
 * settings. The launch also pins plugin dirs empty at the flag tier and
 * passes its own (empty) admission, so neither is read. Names compare
 * case-insensitively, as Windows env does.
 */
export function isIsolatedHelperOmittedEnv(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    upper === 'CLAUDE_CODE_PLUGIN_DIRS' ||
    upper === 'CLAUDE_MOD_ADMISSION' ||
    upper.endsWith('_CLAUDE_MOD_ADMISSION')
  );
}

/** The empty Mod admission an isolated helper launches under. */
export function isolatedHelperClaudeModAdmission(
  cwd: string,
): ClaudeModAdmissionLaunch {
  return {
    version: 1,
    cwd,
    settingSources: [],
    settings: { env: { CLAUDE_CODE_PLUGIN_DIRS: '' } },
    plugins: [],
    skippedMods: [],
  };
}
