import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import 'voice_peer.dart';
import 'webrtc_voice_peer.dart';

/// What the operating system provides a voice mode call: the microphone and
/// speaker peer, keeping the call alive in the background and on the lock
/// screen, ending it from there, and playing voice mode's cues. Tests
/// substitute a fake.
abstract interface class VoiceCallPlatform {
  /// A new peer connection for one call's audio.
  VoicePeer createPeer();

  /// Whether a call holds the app between [begin] and [end]. While it does,
  /// the computer's session stays open in the background like a phone call.
  ValueListenable<bool> get callActive;

  /// Keeps [owner]'s call running in the background with an ongoing
  /// notification (Android) or lock-screen controls (iOS) showing [title]
  /// and [text]. A later call's [begin] takes the hold over.
  Future<void> begin({
    required Object owner,
    required String title,
    required String text,
  });

  /// Releases the hold if [owner] still has it; a call that another call
  /// replaced leaves the newer one's hold alone.
  Future<void> end({required Object owner});

  /// The holder, when the person ended its call from the notification, the
  /// lock screen or by removing the app.
  Stream<Object> get hangUpRequests;

  /// Plays a short WAV cue over the call's audio route.
  Future<void> playCue(Uint8List wav);
}

/// [VoiceCallPlatform] over `com.unstoppabledomains.canopy/voice_call`
/// (`VoiceCallService.kt`, `VoiceCallSession.swift`).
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
        // Android couldn't promote the service after all: the call goes on,
        // but nothing holds the app in the background.
        case 'holdLost':
          _active.value = false;
      }
    });
  }

  /// The instance whose handler the channel calls. A scope rebuilt under a
  /// new key registers its instance before the old one is disposed.
  static MethodChannelVoiceCallPlatform? _registered;

  final MethodChannel _channel;
  final _hangUps = StreamController<Object>.broadcast();
  final _active = ValueNotifier(false);
  Object? _owner;

  @override
  ValueListenable<bool> get callActive => _active;

  @override
  Stream<Object> get hangUpRequests => _hangUps.stream;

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
    // Android answers false when it can't hold the app in the background
    // (no microphone permission, or no longer in the foreground). Without
    // that, holding the computer's session open would keep nothing alive.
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
  Future<void> playCue(Uint8List wav) async {
    await _invoke('playCue', {'wav': wav});
  }

  /// Stops answering the host and releases the stream and notifier.
  void dispose() {
    if (identical(_registered, this)) {
      _channel.setMethodCallHandler(null);
      _registered = null;
    }
    unawaited(_hangUps.close());
    _active.dispose();
  }

  /// The call itself never depends on these: a host without them (a test,
  /// or a platform that refuses) leaves the call as it is.
  Future<Object?> _invoke(String method, [Object? arguments]) async {
    try {
      return await _channel.invokeMethod<Object?>(method, arguments);
    } on MissingPluginException {
      // No host side, such as in widget tests.
    } on PlatformException catch (error) {
      debugPrint('Voice call $method failed: ${error.code}');
    }
    return null;
  }
}
