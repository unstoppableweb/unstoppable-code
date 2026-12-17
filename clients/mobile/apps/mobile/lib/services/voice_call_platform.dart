import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import 'voice_peer.dart';
import 'webrtc_voice_peer.dart';

/// A mute or unmute the person asked for from the notification.
typedef VoiceMuteRequest = ({Object owner, bool muted});

/// What the operating system provides a voice mode call: the microphone and
/// speaker peer, keeping the call alive in the background and on the lock
/// screen, showing its state and controlling it from there, keeping the
/// screen on, and playing voice mode's cues and ringback. Tests substitute
/// a fake.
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

  /// Shows where [owner]'s call stands on the notification (Android) or
  /// lock screen (iOS): [stateLabel], whether it is [muted], and a timer
  /// from [startedAtMs] (none while null). Ignored once [owner] lost the
  /// hold. Never pass the chat's title or the computer's name.
  Future<void> update({
    required Object owner,
    required String stateLabel,
    required bool muted,
    required int? startedAtMs,
  });

  /// Keeps the screen from sleeping while [on].
  Future<void> keepScreenOn(bool on);

  /// The holder, when the person ended its call from the notification, the
  /// lock screen or by removing the app.
  Stream<Object> get hangUpRequests;

  /// The holder and the mute state the person chose from the notification.
  /// iOS sends none.
  Stream<VoiceMuteRequest> get muteRequests;

  /// The holder, when the person opened the app from the call's
  /// notification and expects to see the call.
  Stream<Object> get showRequests;

  /// Plays a short WAV cue over the call's audio route.
  Future<void> playCue(Uint8List wav);

  /// Loops [wav] (a call's ringback) over the call's audio route until
  /// [stopRingback] or [end]. Ignored once [owner] lost the hold; one loop
  /// at a time.
  Future<void> startRingback({required Object owner, required Uint8List wav});

  /// Fades the ringback out and stops it, if [owner] still has the hold: a
  /// replaced call's late stop leaves the newer call ringing.
  Future<void> stopRingback({required Object owner});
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
        case 'mute':
          if (call.arguments case {'muted': final bool muted}) {
            _mutes.add((owner: owner, muted: muted));
          }
        case 'show':
          _shows.add(owner);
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

  /// Stops answering the host and releases the stream and notifier.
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
