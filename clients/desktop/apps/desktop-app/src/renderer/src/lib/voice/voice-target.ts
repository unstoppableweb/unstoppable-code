export interface VoiceTarget {
  preview(text: string): void;
  commitFinal(text: string): void;
}
