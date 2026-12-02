import 'package:computer_connect_core/computer_connect_core.dart'
    show IceCandidateView, IceServerView;

/// The phone's side of a call's media: its microphone and speaker on one
/// peer connection with the computer. Tests substitute a fake.
abstract interface class VoicePeer {
  /// Opens the microphone and returns the offer to send to the computer.
  Future<String> offer({
    required List<IceServerView> iceServers,
    required bool relayOnly,
  });

  Future<void> accept(String answerSdp);

  Future<void> addRemoteCandidates(List<IceCandidateView> candidates);

  /// This side's ICE candidates, as they are found.
  Stream<IceCandidateView> get localCandidates;

  /// `connecting`, `connected`, `disconnected`, `failed` or `closed`.
  Stream<String> get connectionStates;

  /// Stops or resumes sending the microphone.
  void setMicrophoneEnabled(bool enabled);

  /// Plays the computer through the loudspeaker (hands-free) or earpiece.
  Future<void> setSpeakerphone(bool on);

  /// Closes the connection and releases the microphone.
  Future<void> close();
}
