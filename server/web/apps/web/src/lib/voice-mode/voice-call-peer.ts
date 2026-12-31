import type {
  VoiceIceCandidate,
  VoiceIceServer,
} from '@canopy/protocol/remote-control';

export interface VoiceCallPeer {
  offer(input: {
    readonly iceServers: readonly VoiceIceServer[];
    readonly relayOnly: boolean;
  }): Promise<string>;
  accept(answerSdp: string): Promise<void>;
  addRemoteCandidates(candidates: readonly VoiceIceCandidate[]): Promise<void>;
  setMicrophoneEnabled(enabled: boolean): void;
  level(): number;
  outputLevel(): number;
  close(): void;
}

export interface VoiceCallPeerEvents {
  onLocalCandidate(candidate: VoiceIceCandidate): void;
  onConnectionState(state: RTCPeerConnectionState): void;
}

export class VoiceMicrophoneUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super('The microphone did not open.', options);
    this.name = 'VoiceMicrophoneUnavailableError';
  }
}
