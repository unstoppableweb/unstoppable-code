import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/foundation.dart';
import 'package:mobile/services/voice_call_platform.dart';
import 'package:mobile/services/voice_peer.dart';

import 'voice_cues.dart';
import 'voice_mode_state.dart';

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
/// The computer's [VoiceService] carries signaling and events; a
/// [VoicePeer] from [VoiceCallPlatform] carries the audio, and the platform
/// keeps the call alive in the background and plays the cues. Ending voice mode, muting or
/// stopping a reply never cancels work the voice agent handed off.
final class VoiceModeController extends ChangeNotifier {
  VoiceModeController({
    required this._service,
    required this._platform,
    required this._target,
    required this.computerName,
    String Function()? newId,
    Uint8List Function(VoiceCue)? cueSound,
  }) : _newId = newId ?? newVoiceCallId,
       _cueSound = cueSound ?? voiceCueWav {
    // Only the call that holds the platform ends from the notification or
    // lock screen; another chat's idle controller ignores it.
    _hangUps = _platform.hangUpRequests.listen((owner) {
      if (identical(owner, _hold)) unawaited(end());
    });
  }

  final VoiceService _service;
  final VoiceCallPlatform _platform;
  final VoiceChatTarget _target;
  final String Function() _newId;
  final Uint8List Function(VoiceCue) _cueSound;

  /// The computer's name, for the ongoing notification.
  final String computerName;

  late final StreamSubscription<Object> _hangUps;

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
  StreamSubscription<VoiceEventView>? _events;
  final _subscriptions = <StreamSubscription<Object?>>[];
  final _pendingCandidates = <IceCandidateView>[];

  /// The computer's candidates that arrive before its answer is applied;
  /// a peer refuses candidates until it has the remote description.
  final _pendingRemoteCandidates = <IceCandidateView>[];
  bool _started = false;
  bool _cuePlayed = false;
  bool _connectedCue = false;
  bool _disposed = false;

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

  /// The issue voice mode last stopped for, once; null after.
  VoiceModeIssue? takeIssue() {
    final issue = _state.issue;
    if (issue == null) return null;
    _state = VoiceModeState(
      phase: _state.phase,
      liveText: _state.liveText,
      speechModels: _state.speechModels,
      proposal: _state.proposal,
    );
    return issue;
  }

  /// Starts voice mode: checks the computer can take it, waits while it
  /// downloads its speech models, then connects.
  Future<void> start() async {
    if (_state.active || _disposed) return;
    final session = ++_session;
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

  Future<void> _connect(int session, VoiceCapabilitiesView capabilities) async {
    final callId = _newId();
    _callId = callId;
    _set(_state.copyWith(phase: VoiceModePhase.connecting));
    _cue(VoiceCue.connecting);
    final peer = _platform.createPeer();
    _peer = peer;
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
      // Only once the microphone is open: Android refuses a microphone
      // foreground service before the permission is granted.
      final hold = _hold = Object();
      unawaited(
        _platform.begin(
          owner: hold,
          title: 'Voice mode',
          text: 'On $computerName',
        ),
      );
      final started = await _service.start(
        callId: callId,
        offerSdp: offer,
        target: _target,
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
    switch (reduceVoiceEvent(_state, event, callId)) {
      case VoiceModeShow(:final state):
        _set(state);
        if (state.live && !_connectedCue) {
          _connectedCue = true;
          _cue(VoiceCue.connected);
        }
      case final VoiceModeEnded ended:
        unawaited(_teardown(ended.issue, false));
      case VoiceModeUnchanged():
        break;
    }
  }

  void _cue(VoiceCue cue) {
    _cuePlayed = true;
    unawaited(_platform.playCue(_cueSound(cue)));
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
  Future<void> answerProposal({required bool send}) async {
    final callId = _callId;
    final proposal = _state.proposal;
    if (callId == null || proposal == null || !_state.live) return;
    try {
      await _service.answerHandoff(
        callId: callId,
        handoffId: proposal.id,
        answer: send ? VoiceHandoffAnswer.confirm : VoiceHandoffAnswer.decline,
      );
    } on CoreFailure catch (failure) {
      debugPrint('Voice handoff answer failed: ${failure.code}');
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
    _connectedCue = false;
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
    unawaited(_hangUps.cancel());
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
