import 'package:computer_connect_core/computer_connect_core.dart'
    show IceCandidateView, IceServerView;

/// An audio output the call can play through: the earpiece, the
/// loudspeaker, a wired headset or a Bluetooth device.
typedef VoiceAudioRoute = ({String id, String label});

/// The audio levels of a call, each from 0 (silent) to 1: the person's
/// microphone ([input]) and the computer's voice ([output]).
typedef VoiceLevels = ({double input, double output});

/// The microphone didn't open: access is off for the app, or another app
/// holds it.
final class VoiceMicrophoneUnavailable implements Exception {
  const VoiceMicrophoneUnavailable();
}

/// The phone's side of a call's media: its microphone and speaker on one
/// peer connection with the computer. Tests substitute a fake.
abstract interface class VoicePeer {
  /// Opens the microphone and returns the offer to send to the computer.
  /// Throws [VoiceMicrophoneUnavailable] when the microphone doesn't open.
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

  /// Plays the computer through a connected headset or Bluetooth device,
  /// or else the loudspeaker (hands-free).
  Future<void> useDefaultRoute();

  /// The outputs the call can switch to now.
  Future<List<VoiceAudioRoute>> audioRoutes();

  Future<void> selectAudioRoute(String id);

  /// Fires when a headset or Bluetooth device connects or disconnects.
  Stream<void> get audioRoutesChanged;

  /// One reading of the call's audio levels. A level the platform doesn't
  /// report reads 0.
  Future<VoiceLevels> readLevels();

  /// Returns playback to the earpiece default once the call is over.
  Future<void> releaseRoute();

  /// Closes the connection and releases the microphone.
  Future<void> close();
}
