import 'dart:async';

import 'package:flutter/foundation.dart';

import 'voice_peer.dart';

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

  int _generation = 0;

  double _input = 0;
  double _output = 0;

  double get inputLevel => _input;

  double get outputLevel => _output;

  bool get running => _timer != null;

  void start() {
    if (_timer != null) return;
    final generation = ++_generation;
    _timer = _periodic(interval, (_) => _tick(generation));
  }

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
