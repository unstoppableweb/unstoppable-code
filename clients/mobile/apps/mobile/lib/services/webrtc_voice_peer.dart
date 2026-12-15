import 'dart:async';

import 'package:computer_connect_core/computer_connect_core.dart'
    show IceCandidateView, IceServerView;
import 'package:flutter/foundation.dart';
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
  final _routes = StreamController<void>.broadcast();

  /// This peer's handler in flutter_webrtc's one global device-change slot,
  /// cleared on close only while it is still the one installed.
  void _deviceChanged(dynamic _) {
    if (!_routes.isClosed) _routes.add(null);
  }

  @override
  Stream<IceCandidateView> get localCandidates => _candidates.stream;

  @override
  Stream<String> get connectionStates => _states.stream;

  @override
  Future<String> offer({
    required List<IceServerView> iceServers,
    required bool relayOnly,
  }) async {
    final MediaStream microphone;
    try {
      microphone = await navigator.mediaDevices.getUserMedia({
        'audio': {
          'echoCancellation': true,
          'noiseSuppression': true,
          'autoGainControl': true,
        },
        'video': false,
      });
    } on Object catch (error) {
      debugPrint('Microphone did not open: ${error.runtimeType}');
      throw const VoiceMicrophoneUnavailable();
    }
    navigator.mediaDevices.ondevicechange = _deviceChanged;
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
  Future<void> useDefaultRoute() =>
      Helper.setSpeakerphoneOnButPreferBluetooth();

  @override
  Future<List<VoiceAudioRoute>> audioRoutes() async => [
    for (final device in await Helper.audiooutputs)
      if (device.deviceId.isNotEmpty)
        (
          id: device.deviceId,
          label: device.label.isEmpty ? device.deviceId : device.label,
        ),
  ];

  @override
  Future<void> selectAudioRoute(String id) => Helper.selectAudioOutput(id);

  @override
  Stream<void> get audioRoutesChanged => _routes.stream;

  @override
  Future<VoiceLevels> readLevels() async {
    final connection = _connection;
    if (connection == null) return (input: 0.0, output: 0.0);
    return voiceLevelsFromStats(await connection.getStats());
  }

  @override
  Future<void> releaseRoute() => Helper.setSpeakerphoneOn(false);

  @override
  Future<void> close() async {
    // A newer call's peer may own the slot by now.
    // Tear-offs of one instance's method compare equal.
    if (navigator.mediaDevices.ondevicechange == _deviceChanged) {
      navigator.mediaDevices.ondevicechange = null;
    }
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
    await _routes.close();
  }
}

/// Speech sits well below full scale; desktop and web use the same factor.
const _levelScale = 6;

/// The microphone's level from its `media-source` report and the computer's
/// from its `inbound-rtp` report, as WebRTC's statistics name them. Builds
/// that report levels only on the older `track` reports fall back to those.
/// iOS and Android don't report the same fields, so a level missing on one
/// reads 0. Levels are scaled the way desktop and web scale theirs, so speech
/// moves the ring the same amount on every platform.
@visibleForTesting
VoiceLevels voiceLevelsFromStats(List<StatsReport> reports) {
  double? input, output, trackInput, trackOutput;
  for (final report in reports) {
    final values = report.values;
    final level = values['audioLevel'];
    if (level is! num) continue;
    final audio = values['kind'] == 'audio' || values['mediaType'] == 'audio';
    switch (report.type) {
      case 'media-source' when audio:
        input ??= level.toDouble();
      case 'inbound-rtp' when audio:
        output ??= level.toDouble();
      case 'track':
        if (values['remoteSource'] == true) {
          trackOutput ??= level.toDouble();
        } else {
          trackInput ??= level.toDouble();
        }
    }
  }
  double clamp(double? value) => ((value ?? 0) * _levelScale).clamp(0.0, 1.0);
  return (
    input: clamp(input ?? trackInput),
    output: clamp(output ?? trackOutput),
  );
}
