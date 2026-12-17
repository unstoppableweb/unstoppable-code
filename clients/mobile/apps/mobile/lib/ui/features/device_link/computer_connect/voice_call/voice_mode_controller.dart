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

/// A random call ID: 16 bytes, URL-safe base64.
String newVoiceCallId([Random? random]) {
  final source = random ?? Random.secure();
  final bytes = List<int>.generate(16, (_) => source.nextInt(256));
  return base64Url.encode(bytes).replaceAll('=', '');
}

/// Voice mode in one chat on a computer: the phone is the microphone and
/// speaker, the computer's voice agent runs the conversation and saves its
/// turns in [target]'s chat, and hands work to that chat's agent itself.
///
/// A call is placed like a phone call: it rings (with a ringback) while the
/// computer connects media and makes the greeting's audio, and is answered
/// only once both the phone's media and the greeting are ready, when the
/// ring stops, the timer starts and the greeting plays. A computer that
/// predates that answers on its first live state instead.
///
/// The computer's [VoiceService] carries signaling and events; a
/// [VoicePeer] from [VoiceCallPlatform] carries the audio, and the platform
/// keeps the call alive in the background, shows it on the lock screen and
/// plays the cues. Ending voice mode, muting or stopping a reply never
/// cancels work the voice agent handed off.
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
    // Only the call that holds the platform answers the notification or
    // lock screen; another chat's idle controller ignores it, and so does
    // this one once its call ended.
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

  /// The computer's name, for the turn line while reconnecting; null when
  /// unknown. It never goes on the lock screen.
  final String? computerName;

  /// How long a call may ring before it gives up.
  static const answerTimeout = Duration(seconds: 45);

  final _platformRequests = <StreamSubscription<Object?>>[];
  final _shows = StreamController<void>.broadcast();

  /// The person opened the app from this call's notification.
  Stream<void> get showRequests => _shows.stream;

  VoiceModeState _state = const VoiceModeState();
  VoiceModeState get state => _state;

  /// Each start gets a new session; a late reply to an older one is
  /// dropped.
  int _session = 0;
  String? _callId;
  VoicePeer? _peer;

  /// This call's hold on [VoiceCallPlatform], fresh for each call, so an
  /// earlier call's late teardown never releases a newer call's hold.
  Object? _hold;

  /// The lock screen payload last sent for [_hold], so an unchanged one
  /// isn't sent again.
  ({String label, bool muted, int? startedAt})? _shownOnPlatform;
  bool _screenKeptOn = false;

  /// The call's audio levels, polled while it is live and the app is in the
  /// foreground.
  VoiceLevelMeter? _meter;
  bool _foreground = true;

  /// The proposal a tap answered, or is answering. Cleared when the computer
  /// refuses the answer, and when the call ends.
  String? _answering;
  StreamSubscription<VoiceEventView>? _events;
  final _subscriptions = <StreamSubscription<Object?>>[];
  final _pendingCandidates = <IceCandidateView>[];

  /// The computer's candidates that arrive before its answer is applied;
  /// a peer refuses candidates until it has the remote description.
  final _pendingRemoteCandidates = <IceCandidateView>[];
  bool _started = false;
  bool _cuePlayed = false;
  bool _disposed = false;

  /// The ringback's sound, rendered once.
  late final Uint8List _ringback = _ringbackSound();

  /// This attempt's greeting, chosen once before it rings; null for a
  /// computer that greets on its own.
  String? _greeting;

  /// The phone's half of the answer: its media is up and its route set.
  bool _mediaReady = false;

  /// The computer's half: it sent `greeting-ready` for this call.
  bool _greetingReady = false;

  /// The call was answered, so its end counts for the next greeting.
  bool _answered = false;

  /// Ends a call that rings for [answerTimeout].
  Timer? _answerDeadline;

  /// When this attempt was tapped and started ringing, for its timing.
  int? _tappedAt;
  int? _ringingAt;

  /// The next thinking pulse while the voice agent works on a reply.
  Timer? _thinkingPulse;

  /// The thinking pulse's sound, rendered once: it repeats every
  /// [thinkingPulsePeriod] for as long as a reply takes.
  late final Uint8List _thinkingSound = _cueSound(VoiceCue.thinking);

  /// Resolves the speech model wait once the download is `installed` or
  /// `failed`.
  Completer<SpeechModelsView>? _download;

  /// The download's last `installed` or `failed` event, which can arrive
  /// before [_ready] starts waiting for it.
  SpeechModelsView? _settledModels;

  /// How long the speech model wait goes without an event before it asks
  /// the computer again, in case an event was lost.
  static const _downloadRecheck = Duration(seconds: 30);

  void _set(VoiceModeState next) {
    _state = next;
    if (!_disposed) notifyListeners();
  }

  /// Clears why voice mode last stopped; nothing while a call runs.
  void dismissIssue() {
    if (_state.active || _state.issue == null) return;
    _set(_state.copyWith(issue: () => null));
  }

  /// When this call's ringback started (epoch milliseconds), while it
  /// rings; null otherwise.
  int? get ringingSince => _ringOwner == null ? null : _ringingAt;

  /// The microphone's level, from 0 to 1; 0 while not polled.
  double get inputLevel => _meter?.inputLevel ?? 0;

  /// The computer's voice level, from 0 to 1; 0 while not polled.
  double get outputLevel => _meter?.outputLevel ?? 0;

  /// A tap's answer to the current proposal is on its way.
  bool get answeringProposal =>
      _answering != null && _answering == _state.proposal?.id;

  /// Whether the app is in the foreground. Levels are only polled there.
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

  /// Shows the call's state on the lock screen when it changed, and keeps
  /// the screen on once it is live.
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

  /// Starts voice mode: checks the computer can take it, waits while it
  /// downloads its speech models, then connects.
  Future<void> start() async {
    if (_state.active || _disposed) return;
    final session = ++_session;
    _tappedAt = _now();
    _settledModels = null;
    _set(const VoiceModeState(phase: VoiceModePhase.preparing));
    // Listen first: download progress goes to the session that asked.
    _events = _service.events().listen(_onEvent);
    final VoiceCapabilitiesView capabilities;
    try {
      capabilities = await _ready(session);
    } on _Unavailable catch (unavailable) {
      if (session == _session) await _stop(unavailable.issue);
      return;
    } on CoreFailure catch (failure) {
      // A computer that predates calls refuses the channel.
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

  /// Capabilities once the computer can take the call, after any speech
  /// model download it runs for this phone.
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
      // Installed, or no word for a while: ask again.
    }
  }

  /// The download's settled event, or null once [_downloadRecheck] passes
  /// without one.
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
    // Chosen once for this attempt, before anything can answer it.
    _greeting = capabilities.answerOnReady
        ? _greetings.choose(chatKey: _chatKey, nowMs: _now())
        : null;
    // A fresh state: a finished download's progress goes with it.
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
      // Nothing the person says while it rings reaches the computer.
      if (_state.outgoing) peer.setMicrophoneEnabled(false);
      // Only once the microphone is open: Android refuses a microphone
      // foreground service before the permission is granted.
      final hold = _hold = Object();
      // Neither the chat nor the computer is named on the lock screen.
      final label = voiceModeStateLabel(_state);
      _shownOnPlatform = (
        label: label,
        muted: false,
        startedAt: _state.startedAt,
      );
      unawaited(_platform.begin(owner: hold, title: 'Voice mode', text: label));
      // Events can arrive before the hold: show where the call is now.
      _syncPlatform();
      // It rings once the microphone is open (after any permission prompt)
      // and the call's audio session and route are set, so the ring
      // neither plays under the prompt nor jumps routes.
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
      // A route the platform won't set leaves the call on its current one.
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

  /// The outputs last seen, so a route change the person made (which also
  /// fires a device change) isn't mistaken for a headset connecting.
  Set<String>? _routeIds;

  Future<Set<String>> _routeIdsOf(VoicePeer peer) async {
    try {
      return {for (final route in await peer.audioRoutes()) route.id};
    } on Object catch (error) {
      debugPrint('Voice mode routes were not read: ${error.runtimeType}');
      return const {};
    }
  }

  /// A headset or Bluetooth device that connects mid-call takes the audio,
  /// as a phone call does. Only a newly appearing output counts: choosing
  /// the loudspeaker can shrink the list (iOS lists the current route), and
  /// the platform already moves audio off a device that disconnects, so the
  /// person's own choice stays.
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
        // A computer that predates answering on ready answers with its
        // first live state, its greeting already on the way. A call that
        // sent a greeting answers only on greeting-ready: until then a live
        // state changes nothing.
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

  /// Feeds this call's events to the thinking pulse.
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

  /// The hold the ringback plays under, while it rings.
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

  /// Answers once the phone's media is up and the computer sent
  /// `greeting-ready` for this call, while it still rings.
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

  /// The answer boundary: the ring stops first, so it never sounds under the
  /// greeting; the microphone opens; and, with [begin], the computer is told
  /// to play the greeting it holds. A refused `begin` ends the call rather
  /// than leaving it silent.
  void _answer(String callId, {required bool begin}) {
    _stopRinging();
    _answerDeadline?.cancel();
    _answerDeadline = null;
    _peer?.setMicrophoneEnabled(true);
    unawaited(_connectedHaptic().catchError((Object _) {}));
    final now = _now();
    // Durations only: never the greeting or the person's name.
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

  /// The person heard this call: the next greeting moves on, and its end
  /// counts as a call to pick up.
  void _answeredOnce() {
    _answered = true;
    _greetings.answered();
  }

  /// A soft pulse repeats while [VoiceModeThinking] says the call is
  /// thinking, as on desktop and web: none for a quick reply, and one
  /// already sounding fades out on its own.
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
      // One bad candidate leaves the others; the call fails on its own if
      // no path works.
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
    // The view follows the computer's phase: one that didn't change keeps
    // the microphone as it was, so it never goes silent behind "Listening".
    if (!applied && identical(peer, _peer)) peer?.setMicrophoneEnabled(muted);
  }

  /// Stops the reply being spoken. Handed-off work keeps running.
  Future<void> stopSpeaking() async {
    final callId = _callId;
    if (callId == null || _state.phase != VoiceModePhase.speaking) return;
    await _control(callId, VoiceControl.stopSpeaking);
  }

  /// Whether the computer took [control].
  Future<bool> _control(String callId, VoiceControl control) async {
    try {
      await _service.control(callId: callId, control: control);
      return true;
    } on CoreFailure catch (failure) {
      debugPrint('Voice mode control failed: ${failure.code}');
      return false;
    }
  }

  /// Answers the proposed handoff with a tap instead of a spoken yes or no.
  /// The computer's voice agent sends it, or says it won't.
  /// A second tap, or a tap while the answer is on its way, does nothing;
  /// the card goes when the computer reports the handoff's next status.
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
      // Answered by voice already, or refused: the call goes on, and the
      // card can be answered again.
      debugPrint('Voice handoff answer failed: ${failure.code}');
      if (_answering == proposal.id) {
        _answering = null;
        if (!_disposed) notifyListeners();
      }
    }
  }

  /// The outputs the call can switch to now; empty when not connected.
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

  /// Ends voice mode on both sides.
  Future<void> end() => _teardown(null, true);

  /// Stops before a call started: nothing to tell the computer.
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
    // Every end releases the same things: the pulse and its work timers,
    // the level polling, the screen and the lock screen.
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
    // Tell the computer first, so it ends the call as a hang up rather than
    // lost media, without waiting on it to release the microphone.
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
      // Whatever closing the media did, the hold and the listeners go, so
      // nothing keeps the computer's session or the notification up.
      if (hold != null) await _platform.end(owner: hold);
      for (final subscription in subscriptions) {
        unawaited(subscription.cancel());
      }
      // A Rust event stream's cancel can settle late; nothing waits on it.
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

/// A desktop refusal's reason. The desktop sends its `voice_call_*` reason
/// as the message (development and internal builds) under a generic code.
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
