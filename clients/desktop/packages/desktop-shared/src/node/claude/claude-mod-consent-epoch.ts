// Bumped inside each write that takes consent from a session-written Mod (a
// Disallow of one, the kill switch turned on), so a "Turn them on" answered
// before it cannot write that consent back. It lives outside node/agent so
// Electron main's preference writers can bump it without loading an agent
// implementation; node/agent/claude-mod-hot-reload-question re-exports it, so
// every caller shares this one counter.
let claudeModConsentEpoch = 0;

/** Read when the person answers; consent recorded later must still match it. */
export function currentClaudeModConsentEpoch(): number {
  return claudeModConsentEpoch;
}

export function bumpClaudeModConsentEpoch(): void {
  claudeModConsentEpoch += 1;
}
