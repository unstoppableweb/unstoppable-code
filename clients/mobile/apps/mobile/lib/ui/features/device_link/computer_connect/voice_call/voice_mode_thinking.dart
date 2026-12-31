import 'dart:async';

const voiceWorkPulseMax = Duration(seconds: 90);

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

  void state(String next) {
    _state = next;
    if (next != 'listening') _talking = false;
    _update();
  }

  void caption({required bool assistant, required bool isFinal}) {
    if (assistant) return;
    _talking = !isFinal;
    _update();
  }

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
