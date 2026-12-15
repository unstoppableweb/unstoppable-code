import type {
  VoiceIceCandidate,
  VoiceIceServer,
} from '@canopy/protocol/remote-control';

/**
 * The browser's side of a voice call's media (CAN-8620), as the phone's
 * `VoicePeer` is its side: the microphone and speaker on one WebRTC peer
 * connection with the computer. Tests substitute a fake.
 */
export interface VoiceCallPeer {
  /**
   * Opens the microphone and returns the offer to send to the computer.
   * Rejects with {@link VoiceMicrophoneUnavailableError} when the microphone
   * doesn't open.
   */
  offer(input: {
    readonly iceServers: readonly VoiceIceServer[];
    readonly relayOnly: boolean;
  }): Promise<string>;
  /** Applies the computer's answer; its audio then plays. */
  accept(answerSdp: string): Promise<void>;
  addRemoteCandidates(candidates: readonly VoiceIceCandidate[]): Promise<void>;
  /** Stops or resumes sending the microphone. */
  setMicrophoneEnabled(enabled: boolean): void;
  /** The microphone's level now, from 0 to 1. */
  level(): number;
  /** The computer's voice playing now, from 0 to 1; 0 before it plays. */
  outputLevel(): number;
  /** Closes the connection, stops playback and releases the microphone. */
  close(): void;
}

export interface VoiceCallPeerEvents {
  /** One of this side's ICE candidates, as it is found. */
  onLocalCandidate(candidate: VoiceIceCandidate): void;
  onConnectionState(state: RTCPeerConnectionState): void;
}

/** The microphone didn't open: access is off for the site, or none exists. */
export class VoiceMicrophoneUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super('The microphone did not open.', options);
    this.name = 'VoiceMicrophoneUnavailableError';
  }
}
