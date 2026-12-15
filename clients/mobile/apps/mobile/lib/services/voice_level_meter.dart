import 'dart:async';

import 'package:flutter/foundation.dart';

import 'voice_peer.dart';

/// Polls a call's audio levels about every [interval] while [running], so
/// the voice view can follow who is talking. A reading still in flight skips
/// the next tick rather than stacking another; a reading that fails, or one
/// that settles after [stop], is dropped and the levels rest at 0.
final class VoiceLevelMeter {
  VoiceLevelMeter({
    required this._read,
    this.interval = const Duration(milliseconds: 100),
    this._periodic = Timer.periodic,
  });

  final Future<VoiceLevels> Function() _read;
  final Duration interval;
  final Timer Function(Duration, void Function(Timer)) _periodic;

  Timer? _timer;
  bool _reading = false;

  /// Each start gets a new generation; a reading from an earlier one is
  /// dropped.
  int _generation = 0;

  double _input = 0;
  double _output = 0;

  /// The person's microphone, from 0 to 1.
  double get inputLevel => _input;

  /// The computer's voice, from 0 to 1.
  double get outputLevel => _output;

  bool get running => _timer != null;

  void start() {
    if (_timer != null) return;
    final generation = ++_generation;
    _timer = _periodic(interval, (_) => _tick(generation));
  }

  /// Stops polling and rests both levels at 0.
  void stop() {
    _timer?.cancel();
    _timer = null;
    _generation++;
    _reading = false;
    _input = 0;
    _output = 0;
  }

  Future<void> _tick(int generation) async {
    if (_reading) return;
    _reading = true;
    try {
      final levels = await _read();
      if (generation != _generation) return;
      _input = levels.input;
      _output = levels.output;
    } on Object catch (error) {
      if (generation == _generation) {
        _input = 0;
        _output = 0;
      }
      debugPrint('Voice mode levels were not read: ${error.runtimeType}');
    } finally {
      if (generation == _generation) _reading = false;
    }
  }
}
