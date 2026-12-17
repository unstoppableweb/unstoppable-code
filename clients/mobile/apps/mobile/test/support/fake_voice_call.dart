import 'dart:async';

import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/foundation.dart';
import 'package:mobile/services/voice_call_platform.dart';
import 'package:mobile/services/voice_peer.dart';
import 'package:mobile/ui/features/device_link/computer_connect/voice_call/voice_greetings.dart';
import 'package:mobile/ui/features/device_link/computer_connect/voice_call/voice_mode_controller.dart';

/// A computer's voice service that records what the phone asks of it and
/// lets a test hold its replies and push its events.
final class FakeVoiceService implements VoiceService {
  FakeVoiceService({this.answerOnReady = true});
  bool answerOnReady;
  final log = <String>[];
  final events_ = StreamController<VoiceEventView>.broadcast();
  Completer<VoiceStartView>? startGate;
  Completer<VoiceCapabilitiesView>? capsGate;
  String? greetingSent;
  bool refuseBegin = false;

  @override
  Future<VoiceCapabilitiesView> capabilities() async {
    log.add('capabilities');
    final caps = VoiceCapabilitiesView(
      available: true,
      modelOnComputer: true,
      iceServers: const [],
      relayOnly: false,
      answerOnReady: answerOnReady,
    );
    final gate = capsGate;
    if (gate != null) return gate.future;
    return caps;
  }

  @override
  Future<VoiceStartView> start({
    required String callId,
    required String offerSdp,
    required VoiceChatTarget target,
    String? greeting,
  }) async {
    log.add('start');
    greetingSent = greeting;
    final gate = startGate;
    if (gate != null) return gate.future;
    return const VoiceStartView(answerSdp: 'v=0', expiresAt: 0);
  }

  @override
  Future<void> control({
    required String callId,
    required VoiceControl control,
  }) async {
    log.add('control:${control.name}');
    if (control == VoiceControl.begin && refuseBegin) {
      throw const CoreFailure(
        kind: FailureKind.refused,
        code: 'voice_call_not_found',
      );
    }
  }

  @override
  Future<void> hangup({required String callId}) async => log.add('hangup');

  @override
  Future<void> addIce({
    required String callId,
    required List<IceCandidateView> candidates,
  }) async {}

  @override
  Stream<VoiceEventView> events() => events_.stream;

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

/// A peer that records the microphone and closing in its platform's log.
final class FakeVoicePeer implements VoicePeer {
  FakeVoicePeer(this.log);
  final List<String> log;
  @override
  Future<String> offer({
    required List<IceServerView> iceServers,
    required bool relayOnly,
  }) async => 'v=0 offer';
  @override
  Future<void> accept(String answerSdp) async {}
  @override
  Future<void> addRemoteCandidates(List<IceCandidateView> candidates) async {}
  @override
  Stream<IceCandidateView> get localCandidates => const Stream.empty();
  @override
  Stream<String> get connectionStates => const Stream.empty();
  @override
  void setMicrophoneEnabled(bool enabled) => log.add('mic:$enabled');
  @override
  Future<void> useDefaultRoute() async {}
  @override
  Future<List<VoiceAudioRoute>> audioRoutes() async => const [];
  @override
  Future<void> selectAudioRoute(String id) async {}
  @override
  Stream<void> get audioRoutesChanged => const Stream.empty();
  @override
  Future<VoiceLevels> readLevels() async => (input: 0.0, output: 0.0);
  @override
  Future<void> releaseRoute() async {}
  @override
  Future<void> close() async => log.add('peer-close');
}

/// A platform that records holds, cues and the ringback.
final class FakeVoiceCallPlatform implements VoiceCallPlatform {
  final log = <String>[];
  @override
  VoicePeer createPeer() => FakeVoicePeer(log);
  @override
  ValueListenable<bool> get callActive => ValueNotifier(false);
  @override
  Future<void> begin({
    required Object owner,
    required String title,
    required String text,
  }) async => log.add('begin:$text');
  @override
  Future<void> end({required Object owner}) async => log.add('end');
  @override
  Future<void> update({
    required Object owner,
    required String stateLabel,
    required bool muted,
    required int? startedAtMs,
  }) async => log.add('update:$stateLabel');
  @override
  Future<void> keepScreenOn(bool on) async {}
  @override
  Stream<Object> get hangUpRequests => const Stream.empty();
  @override
  Stream<VoiceMuteRequest> get muteRequests => const Stream.empty();
  @override
  Stream<Object> get showRequests => const Stream.empty();
  @override
  Future<void> playCue(Uint8List wav) async => log.add('cue');
  @override
  Future<void> startRingback({
    required Object owner,
    required Uint8List wav,
  }) async => log.add('ring');
  @override
  Future<void> stopRingback({required Object owner}) async =>
      log.add('ring-stop');
}

/// Timers that fire only when [advance] passes them.
final class FakeTimers {
  final pending = <({Duration at, void Function() cb, _FakeTimer t})>[];
  Duration now = Duration.zero;
  Timer make(Duration d, void Function() cb) {
    final t = _FakeTimer();
    pending.add((at: now + d, cb: cb, t: t));
    return t;
  }

  void advance(Duration d) {
    now += d;
    for (final p in List.of(pending)) {
      if (p.at <= now && p.t.isActive) {
        p.t.cancel();
        p.cb();
      }
    }
  }
}

final class _FakeTimer implements Timer {
  bool _active = true;
  @override
  void cancel() => _active = false;
  @override
  bool get isActive => _active;
  @override
  int get tick => 0;
}

const _target = VoiceChatTarget(projectId: 'p', worktreeId: 'w', chatId: 'c');

/// A voice mode controller on fakes, with its fakes.
typedef VoiceCallHarness = ({
  VoiceModeController c,
  FakeVoiceService s,
  FakeVoiceCallPlatform p,
  FakeTimers t,
});

/// A voice mode controller for the chat `p/w/c` on fakes, at 09:00 local
/// time, whose account's first name is Aaron.
VoiceCallHarness voiceCallHarness({
  bool answerOnReady = true,
  int Function()? now,
}) {
  final s = FakeVoiceService(answerOnReady: answerOnReady);
  final p = FakeVoiceCallPlatform();
  final t = FakeTimers();
  var id = 0;
  final c = VoiceModeController(
    service: s,
    platform: p,
    target: _target,
    computerName: 'Mac',
    newId: () => 'call-${++id}-0123456789abcdef',
    cueSound: (_) => Uint8List(0),
    ringbackSound: () => Uint8List(0),
    now: now ?? () => DateTime(2026, 12, 16, 9).millisecondsSinceEpoch,
    timer: t.make,
    connectedHaptic: () async {},
    greetings: VoiceGreetingMemory(firstName: () => 'Aaron'),
  );
  return (c: c, s: s, p: p, t: t);
}

/// Lets the fakes' futures and events run.
Future<void> settleVoice() => Future<void>.delayed(Duration.zero);
