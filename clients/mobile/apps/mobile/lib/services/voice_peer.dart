import 'package:computer_connect_core/computer_connect_core.dart'
    show IceCandidateView, IceServerView;

typedef VoiceAudioRoute = ({String id, String label});

typedef VoiceLevels = ({double input, double output});

final class VoiceMicrophoneUnavailable implements Exception {
  const VoiceMicrophoneUnavailable();
}

abstract interface class VoicePeer {
  Future<String> offer({
    required List<IceServerView> iceServers,
    required bool relayOnly,
  });

  Future<void> accept(String answerSdp);

  Future<void> addRemoteCandidates(List<IceCandidateView> candidates);

  Stream<IceCandidateView> get localCandidates;

  Stream<String> get connectionStates;

  void setMicrophoneEnabled(bool enabled);

  Future<void> useDefaultRoute();

  Future<List<VoiceAudioRoute>> audioRoutes();

  Future<void> selectAudioRoute(String id);

  Stream<void> get audioRoutesChanged;

  Future<VoiceLevels> readLevels();

  Future<void> releaseRoute();

  Future<void> close();
}
