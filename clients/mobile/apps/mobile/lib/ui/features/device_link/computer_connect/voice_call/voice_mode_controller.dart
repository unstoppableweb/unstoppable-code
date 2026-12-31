import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:mobile/services/voice_call_platform.dart';
import 'package:mobile/services/voice_level_meter.dart';
import 'package:mobile/services/voice_peer.dart';

import 'voice_cues.dart';
import 'voice_greetings.dart';
import 'voice_mode_state.dart';
import 'voice_mode_thinking.dart';
import 'voice_mode_turn_line.dart';

String newVoiceCallId([Random? random]) {
  final source = random ?? Random.secure();
  final bytes = List<int>.generate(16, (_) => source.nextInt(256));
  return base64Url.encode(bytes).replaceAll('=', '');
}

final class VoiceModeController extends ChangeNotifier {
  VoiceModeController({
    required this._service,
    required this._platform,
    required this._target,
    required this.computerName,
    String Function()? newId,
    Uint8List Function(VoiceCue)? cueSound,
    int Function()? now,
    Timer Function(Duration, void Function())? timer,
    Future<void> Function()? connectedHaptic,
    Uint8List Function()? ringbackSound,
    VoiceGreetingMemory? greetings,
  }) : _newId = newId ?? newVoiceCallId,
       _cueSound = cueSound ?? voiceCueWav,
       _ringbackSound = ringbackSound ?? voiceRingbackWav,
       _now = now ?? _epochMs,
       _timer = timer ?? Timer.new,
       _greetings = greetings ?? VoiceGreetingMemory(),
       _connectedHaptic = connectedHaptic ?? HapticFeedback.lightImpact {
    _thinkingPolicy = VoiceModeThinking(
      thinking: _followThinking,
      timer: _timer,
    );
    _platformRequests
      ..add(
        _platform.hangUpRequests.listen((owner) {
          if (identical(owner, _hold)) unawaited(end());
        }),
      )
      ..add(
        _platform.muteRequests.listen((request) {
          if (identical(request.owner, _hold)) {
            unawaited(setMuted(request.muted));
          }
        }),
      )
      ..add(
        _platform.showRequests.listen((owner) {
          if (identical(owner, _hold) && !_shows.isClosed) _shows.add(null);
        }),
      );
  }

  static int _epochMs() => DateTime.now().millisecondsSinceEpoch;

  final VoiceService _service;
  final VoiceCallPlatform _platform;
  final VoiceChatTarget _target;
  final String Function() _newId;
  final Uint8List Function(VoiceCue) _cueSound;
  final Uint8List Function() _ringbackSound;
  final int Function() _now;
  final Timer Function(Duration, void Function()) _timer;
  final VoiceGreetingMemory _greetings;
  final Future<void> Function() _connectedHaptic;
  late final VoiceModeThinking _thinkingPolicy;

  final String? computerName;

  static const answerTimeout = Duration(seconds: 45);

  final _platformRequests = <StreamSubscription<Object?>>[];
  final _shows = StreamController<void>.broadcast();

  Stream<void> get showRequests => _shows.stream;

  VoiceModeState _state = const VoiceModeState();
  VoiceModeState get state => _state;

  int _session = 0;
  String? _callId;
  VoicePeer? _peer;

  Object? _hold;

  ({String label, bool muted, int? startedAt})? _shownOnPlatform;
  bool _screenKeptOn = false;

  VoiceLevelMeter? _meter;
  bool _foreground = true;

  String? _answering;
  StreamSubscription<VoiceEventView>? _events;
  final _subscriptions = <StreamSubscription<Object?>>[];
  final _pendingCandidates = <IceCandidateView>[];

  final _pendingRemoteCandidates = <IceCandidateView>[];
  bool _started = false;
  bool _cuePlayed = false;
  bool _disposed = false;

  late final Uint8List _ringback = _ringbackSound();

  String? _greeting;

  bool _mediaReady = false;

  bool _greetingReady = false;

  bool _answered = false;

  Timer? _answerDeadline;

  int? _tappedAt;
  int? _ringingAt;

  Timer? _thinkingPulse;

  late final Uint8List _thinkingSound = _cueSound(VoiceCue.thinking);

  Completer<SpeechModelsView>? _download;

  SpeechModelsView? _settledModels;

  static const _downloadRecheck = Duration(seconds: 30);

  void _set(VoiceModeState next) {
    _state = next;
    if (!_disposed) notifyListeners();
  }

  void dismissIssue() {
    if (_state.active || _state.issue == null) return;
    _set(_state.copyWith(issue: () => null));
  }

  int? get ringingSince => _ringOwner == null ? null : _ringingAt;

  double get inputLevel => _meter?.inputLevel ?? 0;

  double get outputLevel => _meter?.outputLevel ?? 0;

  bool get answeringProposal =>
      _answering != null && _answering == _state.proposal?.id;

  void setForeground(bool foreground) {
    if (_foreground == foreground) return;
    _foreground = foreground;
    _syncMeter();
  }

  void _syncMeter() {
    final meter = _meter;
    if (meter == null) return;
    if (_state.live && _foreground) {
      meter.start();
    } else {
      meter.stop();
    }
  }

  void _syncPlatform() {
    final hold = _hold;
    if (hold == null) return;
    final shown = (
      label: voiceModeStateLabel(_state),
      muted: _state.phase == VoiceModePhase.muted,
      startedAt: _state.startedAt,
    );
    if (shown != _shownOnPlatform) {
      _shownOnPlatform = shown;
      unawaited(
        _platform.update(
          owner: hold,
          stateLabel: shown.label,
          muted: shown.muted,
          startedAtMs: shown.startedAt,
        ),
      );
    }
    if (_state.live && !_screenKeptOn) {
      _screenKeptOn = true;
      unawaited(_platform.keepScreenOn(true));
    }
  }

  Future<void> start() async {
    if (_state.active || _disposed) return;
    final session = ++_session;
    _tappedAt = _now();
    _settledModels = null;
    _set(const VoiceModeState(phase: VoiceModePhase.preparing));
    _events = _service.events().listen(_onEvent);
    final VoiceCapabilitiesView capabilities;
    try {
      capabilities = await _ready(session);
    } on _Unavailable catch (unavailable) {
      if (session == _session) await _stop(unavailable.issue);
      return;
    } on CoreFailure catch (failure) {
      if (session == _session) await _stop(_refusal(failure));
      return;
    } on Object catch (error) {
      debugPrint('Voice mode could not check: ${error.runtimeType}');
      if (session == _session) await _stop(const VoiceModeIssue('unknown'));
      return;
    }
    if (session != _session) return;
    await _connect(session, capabilities);
  }

  Future<VoiceCapabilitiesView> _ready(int session) async {
    while (true) {
      final capabilities = await _service.capabilities();
      if (session != _session) throw const _Unavailable(null);
      if (capabilities.available) return capabilities;
      final reason = capabilities.reason ?? 'disabled';
      final models = capabilities.speechModels;
      if (reason != 'speech_models_downloading') {
        throw _Unavailable(VoiceModeIssue(reason, detail: models?.failure));
      }
      _set(_state.copyWith(speechModels: models));
      final settled = _settledModels ?? await _awaitDownload();
      _settledModels = null;
      if (session != _session) throw const _Unavailable(null);
      if (settled?.state == 'failed') {
        throw _Unavailable(
          VoiceModeIssue('speech_models_unavailable', detail: settled?.failure),
        );
      }
    }
  }

  Future<SpeechModelsView?> _awaitDownload() {
    final download = _download = Completer();
    return download.future
        .then<SpeechModelsView?>((models) => models)
        .timeout(
          _downloadRecheck,
          onTimeout: () {
            if (identical(_download, download)) _download = null;
            return null;
          },
        );
  }

  String get _chatKey =>
      '${_target.projectId}/${_target.worktreeId}/${_target.chatId}';

  Future<void> _connect(int session, VoiceCapabilitiesView capabilities) async {
    final callId = _newId();
    _callId = callId;
    _greeting = capabilities.answerOnReady
        ? _greetings.choose(chatKey: _chatKey, nowMs: _now())
        : null;
    _set(const VoiceModeState(phase: VoiceModePhase.calling));
    final peer = _platform.createPeer();
    _peer = peer;
    _meter = VoiceLevelMeter(read: peer.readLevels);
    _subscriptions
      ..add(peer.localCandidates.listen(_onLocalCandidate))
      ..add(
        peer.connectionStates.listen((state) {
          if (state == 'failed') {
            unawaited(_teardown(const VoiceModeIssue('media_failed'), true));
          }
        }),
      )
      ..add(
        peer.audioRoutesChanged.listen(
          (_) => unawaited(_followRoutes(session, peer)),
        ),
      );
    try {
      final offer = await peer.offer(
        iceServers: capabilities.iceServers,
        relayOnly: capabilities.relayOnly,
      );
      if (session != _session) return;
      if (_state.outgoing) peer.setMicrophoneEnabled(false);
      final hold = _hold = Object();
      final label = voiceModeStateLabel(_state);
      _shownOnPlatform = (
        label: label,
        muted: false,
        startedAt: _state.startedAt,
      );
      unawaited(_platform.begin(owner: hold, title: 'Voice mode', text: label));
      _syncPlatform();
      await peer.useDefaultRoute().catchError((Object _) {});
      if (session != _session) return;
      _startRinging(hold);
      _answerDeadline = _timer(answerTimeout, () {
        if (session == _session && _state.outgoing) {
          unawaited(_teardown(const VoiceModeIssue('connect_timeout'), true));
        }
      });
      final started = await _service.start(
        callId: callId,
        offerSdp: offer,
        target: _target,
        greeting: _greeting,
      );
      if (session != _session) return;
      await peer.accept(started.answerSdp);
      _started = true;
      await _addRemoteCandidates(List.of(_pendingRemoteCandidates));
      _pendingRemoteCandidates.clear();
      await _flushCandidates();
      await peer.useDefaultRoute().catchError((Object _) {});
      _routeIds = await _routeIdsOf(peer);
      if (session != _session) return;
      _mediaReady = true;
      _answerIfReady();
    } on CoreFailure catch (failure) {
      if (session == _session) await _teardown(_refusal(failure), false);
    } on VoiceMicrophoneUnavailable {
      if (session == _session) {
        await _teardown(const VoiceModeIssue('microphone_denied'), false);
      }
    } on Object catch (error) {
      debugPrint('Voice mode did not start: ${error.runtimeType}');
      if (session == _session) {
        await _teardown(const VoiceModeIssue('media_failed'), true);
      }
    }
  }

  Set<String>? _routeIds;

  Future<Set<String>> _routeIdsOf(VoicePeer peer) async {
    try {
      return {for (final route in await peer.audioRoutes()) route.id};
    } on Object catch (error) {
      debugPrint('Voice mode routes were not read: ${error.runtimeType}');
      return const {};
    }
  }

  Future<void> _followRoutes(int session, VoicePeer peer) async {
    final ids = await _routeIdsOf(peer);
    if (session != _session) return;
    final previous = _routeIds;
    _routeIds = ids;
    if (previous == null || ids.difference(previous).isEmpty) return;
    await peer.useDefaultRoute().catchError((Object _) {});
    if (!_disposed) notifyListeners();
  }

  void _onEvent(VoiceEventView event) {
    if (event case VoiceEventView_SpeechModels(field0: final models)) {
      if (_state.phase != VoiceModePhase.preparing) return;
      _set(_state.copyWith(speechModels: models));
      if (models.state == 'installed' || models.state == 'failed') {
        final download = _download;
        _download = null;
        if (download != null && !download.isCompleted) {
          download.complete(models);
        } else {
          _settledModels = models;
        }
      }
      return;
    }
    final callId = _callId;
    if (callId == null) return;
    if (event case VoiceEventView_GreetingReady(
      callId: final id,
    ) when id == callId) {
      _greetingReady = true;
      _answerIfReady();
      return;
    }
    if (event case VoiceEventView_Ice(
      callId: final id,
      :final candidates,
    ) when id == callId) {
      if (_started) {
        unawaited(_addRemoteCandidates(candidates));
      } else {
        _pendingRemoteCandidates.addAll(candidates);
      }
      return;
    }
    _followEvent(event, callId);
    switch (reduceVoiceEvent(_state, event, callId, nowMs: _now())) {
      case VoiceModeShow(:final state):
        if (_state.outgoing && state.live) {
          if (_greeting != null) break;
          _answer(callId, begin: false);
        }
        _set(state);
        _syncMeter();
        _syncPlatform();
      case final VoiceModeEnded ended:
        unawaited(_teardown(ended.issue, false));
      case VoiceModeUnchanged():
        break;
    }
  }

  void _followEvent(VoiceEventView event, String callId) {
    switch (event) {
      case VoiceEventView_State(callId: final id, :final state)
          when id == callId && state != 'ended':
        _thinkingPolicy.state(state);
      case VoiceEventView_Caption(
            callId: final id,
            :final assistant,
            :final isFinal,
          )
          when id == callId:
        _thinkingPolicy.caption(assistant: assistant, isFinal: isFinal);
      case VoiceEventView_Handoff(
            callId: final id,
            :final handoffId,
            :final status,
          )
          when id == callId:
        _thinkingPolicy.handoff(handoffId, status);
      default:
        break;
    }
  }

  void _cue(VoiceCue cue) {
    _cuePlayed = true;
    unawaited(_platform.playCue(_cueSound(cue)));
  }

  Object? _ringOwner;

  void _startRinging(Object hold) {
    if (_ringOwner != null || !_state.outgoing) return;
    _ringOwner = hold;
    _cuePlayed = true;
    _ringingAt = _now();
    unawaited(_platform.startRingback(owner: hold, wav: _ringback));
    if (!_disposed) notifyListeners();
  }

  void _stopRinging() {
    final owner = _ringOwner;
    if (owner == null) return;
    _ringOwner = null;
    unawaited(_platform.stopRingback(owner: owner));
  }

  void _answerIfReady() {
    final callId = _callId;
    if (callId == null ||
        _state.phase != VoiceModePhase.calling ||
        !_mediaReady ||
        !_greetingReady ||
        _greeting == null) {
      return;
    }
    _answer(callId, begin: true);
    _set(_state.copyWith(phase: VoiceModePhase.speaking, startedAt: _now()));
    _syncMeter();
    _syncPlatform();
  }

  void _answer(String callId, {required bool begin}) {
    _stopRinging();
    _answerDeadline?.cancel();
    _answerDeadline = null;
    _peer?.setMicrophoneEnabled(true);
    unawaited(_connectedHaptic().catchError((Object _) {}));
    final now = _now();
    debugPrint(
      'Voice call answered: tap ${now - (_tappedAt ?? now)} ms, '
      'ringing ${now - (_ringingAt ?? now)} ms',
    );
    if (!begin) {
      _answeredOnce();
      return;
    }
    final session = _session;
    unawaited(
      _control(callId, VoiceControl.begin).then((applied) {
        if (session != _session) return;
        if (applied) {
          _answeredOnce();
        } else {
          unawaited(_teardown(const VoiceModeIssue('media_failed'), true));
        }
      }),
    );
  }

  void _answeredOnce() {
    _answered = true;
    _greetings.answered();
  }

  void _followThinking(bool thinking) {
    if (!thinking) {
      _thinkingPulse?.cancel();
      _thinkingPulse = null;
      return;
    }
    if (_thinkingPulse != null) return;
    void pulse() {
      unawaited(_platform.playCue(_thinkingSound));
      _thinkingPulse = Timer(thinkingPulsePeriod, pulse);
    }

    _thinkingPulse = Timer(thinkingPulseDelay, pulse);
  }

  Future<void> _addRemoteCandidates(List<IceCandidateView> candidates) async {
    if (candidates.isEmpty) return;
    try {
      await _peer?.addRemoteCandidates(candidates);
    } on Object catch (error) {
      debugPrint('Voice mode candidates were not added: ${error.runtimeType}');
    }
  }

  void _onLocalCandidate(IceCandidateView candidate) {
    _pendingCandidates.add(candidate);
    if (_started) unawaited(_flushCandidates());
  }

  Future<void> _flushCandidates() async {
    final callId = _callId;
    if (callId == null || _pendingCandidates.isEmpty) return;
    final batch = List.of(_pendingCandidates.take(32));
    _pendingCandidates.removeRange(0, batch.length);
    try {
      await _service.addIce(callId: callId, candidates: batch);
    } on CoreFailure catch (failure) {
      debugPrint('Voice mode candidates were not sent: ${failure.code}');
    }
    if (_pendingCandidates.isNotEmpty) await _flushCandidates();
  }

  Future<void> setMuted(bool muted) async {
    final callId = _callId;
    if (callId == null || !_state.live) return;
    if (muted == (_state.phase == VoiceModePhase.muted)) return;
    final peer = _peer;
    peer?.setMicrophoneEnabled(!muted);
    final applied = await _control(
      callId,
      muted ? VoiceControl.mute : VoiceControl.unmute,
    );
    if (!applied && identical(peer, _peer)) peer?.setMicrophoneEnabled(muted);
  }

  Future<void> stopSpeaking() async {
    final callId = _callId;
    if (callId == null || _state.phase != VoiceModePhase.speaking) return;
    await _control(callId, VoiceControl.stopSpeaking);
  }

  Future<bool> _control(String callId, VoiceControl control) async {
    try {
      await _service.control(callId: callId, control: control);
      return true;
    } on CoreFailure catch (failure) {
      debugPrint('Voice mode control failed: ${failure.code}');
      return false;
    }
  }

  Future<void> answerProposal({required bool send}) async {
    final callId = _callId;
    final proposal = _state.proposal;
    if (callId == null || proposal == null || !_state.live) return;
    if (_answering == proposal.id) return;
    _answering = proposal.id;
    if (!_disposed) notifyListeners();
    try {
      await _service.answerHandoff(
        callId: callId,
        handoffId: proposal.id,
        answer: send ? VoiceHandoffAnswer.confirm : VoiceHandoffAnswer.decline,
      );
    } on CoreFailure catch (failure) {
      debugPrint('Voice handoff answer failed: ${failure.code}');
      if (_answering == proposal.id) {
        _answering = null;
        if (!_disposed) notifyListeners();
      }
    }
  }

  Future<List<VoiceAudioRoute>> audioRoutes() async {
    final peer = _peer;
    if (peer == null) return const [];
    try {
      return await peer.audioRoutes();
    } on Object catch (error) {
      debugPrint('Voice mode routes were not read: ${error.runtimeType}');
      return const [];
    }
  }

  Future<void> selectAudioRoute(String id) async {
    try {
      await _peer?.selectAudioRoute(id);
    } on Object catch (error) {
      debugPrint('Voice mode route was not changed: ${error.runtimeType}');
    }
  }

  Future<void> end() => _teardown(null, true);

  Future<void> _stop(VoiceModeIssue? issue) => _teardown(issue, false);

  Future<void> _teardown(VoiceModeIssue? issue, bool notifyComputer) async {
    if (!_state.active) return;
    _session++;
    final callId = _callId;
    final peer = _peer;
    final hold = _hold;
    _hold = null;
    final events = _events;
    final subscriptions = List.of(_subscriptions);
    final cue = _cuePlayed;
    _callId = null;
    _peer = null;
    _events = null;
    _subscriptions.clear();
    _pendingCandidates.clear();
    _pendingRemoteCandidates.clear();
    _started = false;
    _cuePlayed = false;
    _answering = null;
    _stopRinging();
    _answerDeadline?.cancel();
    _answerDeadline = null;
    _greeting = null;
    _mediaReady = false;
    _greetingReady = false;
    if (_answered) _greetings.ended(chatKey: _chatKey, nowMs: _now());
    _answered = false;
    _thinkingPolicy.reset();
    _followThinking(false);
    _meter?.stop();
    _meter = null;
    _shownOnPlatform = null;
    final screenKeptOn = _screenKeptOn;
    _screenKeptOn = false;
    if (screenKeptOn) unawaited(_platform.keepScreenOn(false));
    _routeIds = null;
    final download = _download;
    _download = null;
    if (download != null && !download.isCompleted) {
      download.complete(
        const SpeechModelsView(
          state: 'failed',
          receivedBytes: 0,
          totalBytes: 0,
        ),
      );
    }
    _state = VoiceModeState(issue: issue);
    if (!_disposed) notifyListeners();
    if (cue) _cue(VoiceCue.ended);
    _cuePlayed = false;
    final hangup = notifyComputer && callId != null
        ? _service
              .hangup(callId: callId)
              .then<void>(
                (_) {},
                onError: (Object error) => debugPrint(
                  'Voice mode end was not delivered: ${error.runtimeType}',
                ),
              )
        : Future<void>.value();
    try {
      if (peer != null) {
        await peer.releaseRoute().catchError((Object _) {});
        await peer.close();
      }
    } on Object catch (error) {
      debugPrint('Voice mode media did not close: ${error.runtimeType}');
    } finally {
      if (hold != null) await _platform.end(owner: hold);
      for (final subscription in subscriptions) {
        unawaited(subscription.cancel());
      }
      unawaited(events?.cancel());
      await hangup;
    }
  }

  @override
  void dispose() {
    _disposed = true;
    unawaited(end());
    for (final subscription in _platformRequests) {
      unawaited(subscription.cancel());
    }
    unawaited(_shows.close());
    super.dispose();
  }
}

VoiceModeIssue _refusal(CoreFailure failure) {
  final message = failure.message?.trim() ?? '';
  return VoiceModeIssue(
    message.startsWith('voice_call_') ? message : failure.code,
  );
}

final class _Unavailable implements Exception {
  const _Unavailable(this.issue);
  final VoiceModeIssue? issue;
}
