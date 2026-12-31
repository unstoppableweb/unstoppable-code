import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import 'voice_peer.dart';
import 'webrtc_voice_peer.dart';

typedef VoiceMuteRequest = ({Object owner, bool muted});

abstract interface class VoiceCallPlatform {
  VoicePeer createPeer();

  ValueListenable<bool> get callActive;

  Future<void> begin({
    required Object owner,
    required String title,
    required String text,
  });

  Future<void> end({required Object owner});

  Future<void> update({
    required Object owner,
    required String stateLabel,
    required bool muted,
    required int? startedAtMs,
  });

  Future<void> keepScreenOn(bool on);

  Stream<Object> get hangUpRequests;

  Stream<VoiceMuteRequest> get muteRequests;

  Stream<Object> get showRequests;

  Future<void> playCue(Uint8List wav);

  Future<void> startRingback({required Object owner, required Uint8List wav});

  Future<void> stopRingback({required Object owner});
}

final class MethodChannelVoiceCallPlatform implements VoiceCallPlatform {
  MethodChannelVoiceCallPlatform({MethodChannel? channel})
    : _channel =
          channel ??
          const MethodChannel('com.unstoppabledomains.canopy/voice_call') {
    _registered = this;
    _channel.setMethodCallHandler((call) async {
      final owner = _owner;
      if (owner == null) return;
      switch (call.method) {
        case 'hangUp':
          _hangUps.add(owner);
        case 'mute':
          if (call.arguments case {'muted': final bool muted}) {
            _mutes.add((owner: owner, muted: muted));
          }
        case 'show':
          _shows.add(owner);
        case 'holdLost':
          _active.value = false;
      }
    });
  }

  static MethodChannelVoiceCallPlatform? _registered;

  final MethodChannel _channel;
  final _hangUps = StreamController<Object>.broadcast();
  final _mutes = StreamController<VoiceMuteRequest>.broadcast();
  final _shows = StreamController<Object>.broadcast();
  final _active = ValueNotifier(false);
  Object? _owner;

  @override
  ValueListenable<bool> get callActive => _active;

  @override
  Stream<Object> get hangUpRequests => _hangUps.stream;

  @override
  Stream<VoiceMuteRequest> get muteRequests => _mutes.stream;

  @override
  Stream<Object> get showRequests => _shows.stream;

  @override
  VoicePeer createPeer() => WebRtcVoicePeer();

  @override
  Future<void> begin({
    required Object owner,
    required String title,
    required String text,
  }) async {
    _owner = owner;
    final held = await _invoke('begin', {'title': title, 'text': text});
    if (identical(_owner, owner)) _active.value = held != false;
  }

  @override
  Future<void> end({required Object owner}) async {
    if (!identical(_owner, owner)) return;
    _owner = null;
    _active.value = false;
    await _invoke('end');
  }

  @override
  Future<void> update({
    required Object owner,
    required String stateLabel,
    required bool muted,
    required int? startedAtMs,
  }) async {
    if (!identical(_owner, owner)) return;
    await _invoke('update', {
      'state': stateLabel,
      'muted': muted,
      'startedAtMs': startedAtMs,
    });
  }

  @override
  Future<void> keepScreenOn(bool on) async {
    await _invoke('keepScreenOn', {'on': on});
  }

  @override
  Future<void> playCue(Uint8List wav) async {
    await _invoke('playCue', {'wav': wav});
  }

  @override
  Future<void> startRingback({
    required Object owner,
    required Uint8List wav,
  }) async {
    if (!identical(_owner, owner)) return;
    await _invoke('startRingback', {'wav': wav});
  }

  @override
  Future<void> stopRingback({required Object owner}) async {
    if (!identical(_owner, owner)) return;
    await _invoke('stopRingback');
  }

  void dispose() {
    if (identical(_registered, this)) {
      _channel.setMethodCallHandler(null);
      _registered = null;
    }
    unawaited(_hangUps.close());
    unawaited(_mutes.close());
    unawaited(_shows.close());
    _active.dispose();
  }

  Future<Object?> _invoke(String method, [Object? arguments]) async {
    try {
      return await _channel.invokeMethod<Object?>(method, arguments);
    } on MissingPluginException {
      return null;
    } on PlatformException catch (error) {
      debugPrint('Voice call $method failed: ${error.code}');
    }
    return null;
  }
}
