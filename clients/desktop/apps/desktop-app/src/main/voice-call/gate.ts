/**
 * Whether this computer serves voice calls to phones now, which the Remote
 * Control host announces as `features.voiceCall` to mobile sessions. Off
 * until the voice call handlers register.
 */
let served: () => boolean = () => false;

export function setVoiceCallServed(check: () => boolean): void {
  served = check;
}

export function voiceCallServed(): boolean {
  return served();
}
