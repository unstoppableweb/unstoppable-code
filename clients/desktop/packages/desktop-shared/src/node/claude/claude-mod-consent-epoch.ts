let claudeModConsentEpoch = 0;

export function currentClaudeModConsentEpoch(): number {
  return claudeModConsentEpoch;
}

export function bumpClaudeModConsentEpoch(): void {
  claudeModConsentEpoch += 1;
}
