let served: () => boolean = () => false;

export function setVoiceCallServed(check: () => boolean): void {
  served = check;
}

export function voiceCallServed(): boolean {
  return served();
}
