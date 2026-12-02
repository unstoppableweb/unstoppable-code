import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/foundation.dart';

import 'voice_call_state.dart';
import 'voice_peer.dart';

/// A random call or handoff ID: 16 bytes, URL-safe base64.
String newVoiceCallId([Random? random]) {
  final source = random ?? Random.secure();
  final bytes = List<int>.generate(16, (_) => source.nextInt(256));
  return base64Url.encode(bytes).replaceAll('=', '');
}

/// One voice call with a computer: the computer's [VoiceService] for
/// signaling and events, and a [VoicePeer] for the audio. The phone is the
/// microphone and speaker; the computer runs the conversation.
///
/// Hanging up, muting or stopping speech never cancels work the call handed
/// to the Orchestrator.
final class VoiceCallController extends ChangeNotifier {
  VoiceCallController({
    required this._service,
    required this._createPeer,
    String Function()? newId,
  }) : _newId = newId ?? newVoiceCallId;

  final VoiceService _service;
  final VoicePeer Function() _createPeer;
  final String Function() _newId;

  VoiceCallState _state = const VoiceCallState();
  VoiceCallState get state => _state;

  VoiceCapabilitiesView? _capabilities;

  /// The text model replies come from, once known.
  String? get modelLabel => _capabilities?.modelLabel;
  bool get modelOnComputer => _capabilities?.modelOnComputer == true;

  String? _callId;
  VoicePeer? _peer;
  StreamSubscription<VoiceEventView>? _events;
  final _subscriptions = <StreamSubscription<Object?>>[];
  final _pendingCandidates = <IceCandidateView>[];

  /// The computer's candidates that arrive before its answer is applied;
  /// a peer refuses candidates until it has the remote description.
  final _pendingRemoteCandidates = <IceCandidateView>[];
  final _sentHandoffs = <String>{};
  bool _started = false;
  bool _closed = false;
  bool _disposed = false;
  bool _muted = false;
  bool get muted => _muted;

  void _set(VoiceCallState next) {
    if (_closed && next.phase != VoiceCallPhase.ended) return;
    _state = next;
    if (!_disposed) notifyListeners();
  }

  /// Checks the computer can take a call, then places it.
  Future<void> start() async {
    if (_callId != null || _closed) return;
    final VoiceCapabilitiesView capabilities;
    try {
      capabilities = await _service.capabilities();
    } on CoreFailure catch (failure) {
      // A computer that predates calls refuses the channel: no call there.
      _set(
        _state.copyWith(
          phase: VoiceCallPhase.unavailable,
          reason: failure.code,
        ),
      );
      return;
    }
    _capabilities = capabilities;
    if (!capabilities.available) {
      _set(
        _state.copyWith(
          phase: VoiceCallPhase.unavailable,
          reason: capabilities.reason,
        ),
      );
      return;
    }
    final callId = _newId();
    _callId = callId;
    _set(_state.copyWith(phase: VoiceCallPhase.connecting));
    _events = _service.events().listen(_onEvent);
    final peer = _createPeer();
    _peer = peer;
    _subscriptions
      ..add(peer.localCandidates.listen(_onLocalCandidate))
      ..add(
        peer.connectionStates.listen((state) {
          if (state == 'failed') unawaited(hangUp());
        }),
      );
    try {
      final offer = await peer.offer(
        iceServers: capabilities.iceServers,
        relayOnly: capabilities.relayOnly,
      );
      final started = await _service.start(callId: callId, offerSdp: offer);
      await peer.accept(started.answerSdp);
      _started = true;
      await _addRemoteCandidates(List.of(_pendingRemoteCandidates));
      _pendingRemoteCandidates.clear();
      await _flushCandidates();
      await peer.setSpeakerphone(true);
    } on Object catch (error) {
      debugPrint('Voice call did not start: ${error.runtimeType}');
      await _teardown(reason: 'media_failed', notifyComputer: true);
    }
  }

  void _onEvent(VoiceEventView event) {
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
    if (event case VoiceEventView_Handoff(
      callId: final id,
      :final handoffId,
      status: 'confirmed',
      :final title,
      :final request,
    ) when id == callId && request != null) {
      unawaited(_sendHandoff(callId, handoffId, title, request));
    }
    final next = reduceVoiceEvent(_state, event, callId);
    if (identical(next, _state)) return;
    _set(next);
    if (next.phase == VoiceCallPhase.ended) {
      unawaited(_teardown(reason: next.reason, notifyComputer: false));
    }
  }

  /// Sends a confirmed handoff once, as this phone's Orchestrator message.
  Future<void> _sendHandoff(
    String callId,
    String handoffId,
    String title,
    String request,
  ) async {
    if (!_sentHandoffs.add(handoffId)) return;
    try {
      await _service.sendHandoff(
        callId: callId,
        handoffId: handoffId,
        title: title,
        request: request,
      );
    } on CoreFailure catch (failure) {
      debugPrint('Voice handoff was not sent: ${failure.code}');
    }
  }

  Future<void> _addRemoteCandidates(List<IceCandidateView> candidates) async {
    if (candidates.isEmpty) return;
    try {
      await _peer?.addRemoteCandidates(candidates);
    } on Object catch (error) {
      // One bad candidate leaves the others; the call fails on its own if
      // no path works.
      debugPrint('Voice call candidates were not added: ${error.runtimeType}');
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
      debugPrint('Voice call candidates were not sent: ${failure.code}');
    }
    if (_pendingCandidates.isNotEmpty) await _flushCandidates();
  }

  Future<void> setMuted(bool muted) async {
    final callId = _callId;
    if (callId == null || !_state.live || muted == _muted) return;
    _muted = muted;
    _peer?.setMicrophoneEnabled(!muted);
    if (!_disposed) notifyListeners();
    await _control(callId, muted ? VoiceControl.mute : VoiceControl.unmute);
  }

  /// Stops the reply being spoken. Handed-off work keeps running.
  Future<void> stopSpeaking() async {
    final callId = _callId;
    if (callId == null || !_state.live) return;
    await _control(callId, VoiceControl.stopSpeaking);
  }

  Future<void> _control(String callId, VoiceControl control) async {
    try {
      await _service.control(callId: callId, control: control);
    } on CoreFailure catch (failure) {
      debugPrint('Voice call control failed: ${failure.code}');
    }
  }

  /// Answers a proposed handoff with a tap.
  Future<void> answerHandoff(String handoffId, {required bool send}) async {
    final callId = _callId;
    if (callId == null || !_state.live) return;
    try {
      await _service.answerHandoff(
        callId: callId,
        handoffId: handoffId,
        answer: send ? VoiceHandoffAnswer.confirm : VoiceHandoffAnswer.decline,
      );
    } on CoreFailure catch (failure) {
      debugPrint('Voice handoff answer failed: ${failure.code}');
    }
  }

  /// Ends the call on both sides.
  Future<void> hangUp() => _teardown(reason: 'hangup', notifyComputer: true);

  Future<void> _teardown({
    required String? reason,
    required bool notifyComputer,
  }) async {
    if (_closed) return;
    _closed = true;
    final callId = _callId;
    _set(_state.copyWith(phase: VoiceCallPhase.ended, reason: reason));
    if (notifyComputer && callId != null) {
      try {
        await _service.hangup(callId: callId);
      } on CoreFailure catch (failure) {
        debugPrint('Voice call hang up was not delivered: ${failure.code}');
      }
    }
    for (final subscription in _subscriptions) {
      await subscription.cancel();
    }
    _subscriptions.clear();
    await _events?.cancel();
    _events = null;
    final peer = _peer;
    _peer = null;
    await peer?.setSpeakerphone(false).catchError((Object _) {});
    await peer?.close();
  }

  @override
  void dispose() {
    _disposed = true;
    unawaited(hangUp());
    super.dispose();
  }
}
