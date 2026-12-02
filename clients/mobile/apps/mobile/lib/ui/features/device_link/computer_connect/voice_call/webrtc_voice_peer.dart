import 'dart:async';

import 'package:computer_connect_core/computer_connect_core.dart'
    show IceCandidateView, IceServerView;
import 'package:flutter_webrtc/flutter_webrtc.dart';

import 'voice_peer.dart';

/// [VoicePeer] over flutter_webrtc: Opus over DTLS-SRTP, with the
/// platform's echo cancellation, noise suppression and gain control on the
/// microphone so the computer's voice from the loudspeaker is not heard back
/// as the person speaking.
final class WebRtcVoicePeer implements VoicePeer {
  RTCPeerConnection? _connection;
  MediaStream? _microphone;
  final _candidates = StreamController<IceCandidateView>.broadcast();
  final _states = StreamController<String>.broadcast();

  @override
  Stream<IceCandidateView> get localCandidates => _candidates.stream;

  @override
  Stream<String> get connectionStates => _states.stream;

  @override
  Future<String> offer({
    required List<IceServerView> iceServers,
    required bool relayOnly,
  }) async {
    final microphone = await navigator.mediaDevices.getUserMedia({
      'audio': {
        'echoCancellation': true,
        'noiseSuppression': true,
        'autoGainControl': true,
      },
      'video': false,
    });
    _microphone = microphone;
    final connection = await createPeerConnection({
      'iceServers': [
        for (final server in iceServers)
          {
            'urls': server.urls,
            if (server.username != null) 'username': server.username,
            if (server.credential != null) 'credential': server.credential,
          },
      ],
      'iceTransportPolicy': relayOnly ? 'relay' : 'all',
      'bundlePolicy': 'max-bundle',
      'rtcpMuxPolicy': 'require',
      'sdpSemantics': 'unified-plan',
    });
    _connection = connection;
    connection.onIceCandidate = (candidate) {
      final text = candidate.candidate;
      if (text == null || text.isEmpty || _candidates.isClosed) return;
      _candidates.add(
        IceCandidateView(
          candidate: text,
          sdpMid: candidate.sdpMid,
          sdpMLineIndex: candidate.sdpMLineIndex,
        ),
      );
    };
    connection.onConnectionState = (state) {
      if (_states.isClosed) return;
      _states.add(switch (state) {
        RTCPeerConnectionState.RTCPeerConnectionStateConnected => 'connected',
        RTCPeerConnectionState.RTCPeerConnectionStateDisconnected =>
          'disconnected',
        RTCPeerConnectionState.RTCPeerConnectionStateFailed => 'failed',
        RTCPeerConnectionState.RTCPeerConnectionStateClosed => 'closed',
        _ => 'connecting',
      });
    };
    for (final track in microphone.getAudioTracks()) {
      await connection.addTrack(track, microphone);
    }
    final offer = await connection.createOffer({
      'offerToReceiveAudio': true,
      'offerToReceiveVideo': false,
    });
    await connection.setLocalDescription(offer);
    return offer.sdp ?? '';
  }

  @override
  Future<void> accept(String answerSdp) async {
    await _connection?.setRemoteDescription(
      RTCSessionDescription(answerSdp, 'answer'),
    );
  }

  @override
  Future<void> addRemoteCandidates(List<IceCandidateView> candidates) async {
    final connection = _connection;
    if (connection == null) return;
    for (final candidate in candidates) {
      await connection.addCandidate(
        RTCIceCandidate(
          candidate.candidate,
          candidate.sdpMid,
          candidate.sdpMLineIndex,
        ),
      );
    }
  }

  @override
  void setMicrophoneEnabled(bool enabled) {
    for (final track in _microphone?.getAudioTracks() ?? <MediaStreamTrack>[]) {
      track.enabled = enabled;
    }
  }

  @override
  Future<void> setSpeakerphone(bool on) => Helper.setSpeakerphoneOn(on);

  @override
  Future<void> close() async {
    final connection = _connection;
    final microphone = _microphone;
    _connection = null;
    _microphone = null;
    for (final track in microphone?.getTracks() ?? <MediaStreamTrack>[]) {
      await track.stop();
    }
    await microphone?.dispose();
    await connection?.close();
    await _candidates.close();
    await _states.close();
  }
}
