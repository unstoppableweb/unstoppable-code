import 'dart:async';

/// Handed-off work this long running stops the pulse: the call moved on. As
/// `WORK_PULSE_MAX_MS` in `voice-mode-cues.ts`.
const voiceWorkPulseMax = Duration(seconds: 90);

/// When the thinking pulse plays, from a voice call's events, as
/// `createVoiceModeThinking` decides it on desktop and web. It plays while
/// the voice agent works on a reply, and while work it handed to the chat's
/// agent runs and the call is quiet: not while the person talks, while the
/// call speaks or is muted, or for work waiting on the person. Each piece of
/// work pulses for [voiceWorkPulseMax] at most, so a long task doesn't pulse
/// for its whole run.
final class VoiceModeThinking {
  VoiceModeThinking({required this._thinking, this._timer = Timer.new});

  final void Function(bool active) _thinking;
  final Timer Function(Duration, void Function()) _timer;

  String? _state;
  bool _talking = false;
  final _work = <String, Timer>{};

  void _update() => _thinking(
    _state == 'thinking' ||
        (_state == 'listening' && !_talking && _work.isNotEmpty),
  );

  /// The call's state, as the computer names it.
  void state(String next) {
    _state = next;
    if (next != 'listening') _talking = false;
    _update();
  }

  /// A caption; the person's partial ones mean they are talking.
  void caption({required bool assistant, required bool isFinal}) {
    if (assistant) return;
    _talking = !isFinal;
    _update();
  }

  /// A handoff's progress.
  void handoff(String handoffId, String status) {
    if (status == 'sent' || status == 'working') {
      _work.putIfAbsent(
        handoffId,
        () => _timer(voiceWorkPulseMax, () {
          _work.remove(handoffId);
          _update();
        }),
      );
    } else {
      _work.remove(handoffId)?.cancel();
    }
    _update();
  }

  /// The call ended: forgets its work and stops the pulse.
  void reset() {
    for (final timer in _work.values) {
      timer.cancel();
    }
    _work.clear();
    _state = null;
    _talking = false;
    _update();
  }
}
