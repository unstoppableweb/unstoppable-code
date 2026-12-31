import 'dart:math' as math;
import 'dart:typed_data';

enum VoiceCue { ended, thinking }

const thinkingPulseDelay = Duration(milliseconds: 700);

const thinkingPulsePeriod = Duration(milliseconds: 1500);

typedef _Note = ({
  double from,
  double to,
  double at,
  double length,
  double attack,
  double level,
});

const _d4 = 293.66;
const _d5 = 587.33;
const _a5 = 880.0;
const _peakGain = 0.14;
const _attack = 0.012;
const _overtoneGain = 0.18;
const _sampleRate = 24000;

const Map<VoiceCue, List<_Note>> _notes = {
  VoiceCue.ended: [
    (from: _a5, to: _a5, at: 0, length: 0.16, attack: _attack, level: 1),
    (
      from: _d5,
      to: _d5 * 0.97,
      at: 0.08,
      length: 0.32,
      attack: _attack,
      level: 1,
    ),
  ],
  VoiceCue.thinking: [
    (from: _d4, to: _d4, at: 0, length: 0.8, attack: 0.22, level: 0.45),
  ],
};

Uint8List voiceCueWav(VoiceCue cue) {
  final notes = _notes[cue]!;
  final seconds = notes.map((n) => n.at + n.length).reduce(math.max) + 0.02;
  final count = (seconds * _sampleRate).ceil();
  final mix = Float64List(count);
  for (final note in notes) {
    final begin = (note.at * _sampleRate).round();
    final length = (note.length * _sampleRate).round();
    final attack = math.max(1, (note.attack * _sampleRate).round());
    final peak = _peakGain * note.level;
    final decay = math.log(0.0001 / peak) / math.max(1, length - attack);
    var phase = 0.0;
    for (var i = 0; i < length && begin + i < count; i++) {
      final t = i / length;
      final frequency = note.from * math.pow(note.to / note.from, t);
      phase += 2 * math.pi * frequency / _sampleRate;
      final envelope = i < attack
          ? peak * i / attack
          : peak * math.exp(decay * (i - attack));
      mix[begin + i] +=
          envelope * (math.sin(phase) + _overtoneGain * math.sin(2 * phase));
    }
  }
  return _wav(mix);
}

Uint8List voiceRingbackWav() {
  const tone = 2.0;
  const fade = 0.03;
  const level = 0.07;
  final count = (ringbackCycle.inMilliseconds * _sampleRate) ~/ 1000;
  final toneSamples = (tone * _sampleRate).round();
  final fadeSamples = (fade * _sampleRate).round();
  final mix = Float64List(count);
  for (var i = 0; i < toneSamples; i++) {
    final t = i / _sampleRate;
    final edge = math.min(i, toneSamples - 1 - i);
    final envelope = edge < fadeSamples ? edge / fadeSamples : 1.0;
    mix[i] =
        level *
        envelope *
        (math.sin(2 * math.pi * 440 * t) + math.sin(2 * math.pi * 480 * t));
  }
  return _wav(mix);
}

const ringbackCycle = Duration(seconds: 6);

Uint8List _wav(Float64List mix) {
  final count = mix.length;
  final bytes = ByteData(44 + count * 2);
  void ascii(int at, String text) {
    for (var i = 0; i < text.length; i++) {
      bytes.setUint8(at + i, text.codeUnitAt(i));
    }
  }

  ascii(0, 'RIFF');
  bytes.setUint32(4, 36 + count * 2, Endian.little);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  bytes
    ..setUint32(16, 16, Endian.little)
    ..setUint16(20, 1, Endian.little)
    ..setUint16(22, 1, Endian.little)
    ..setUint32(24, _sampleRate, Endian.little)
    ..setUint32(28, _sampleRate * 2, Endian.little)
    ..setUint16(32, 2, Endian.little)
    ..setUint16(34, 16, Endian.little);
  ascii(36, 'data');
  bytes.setUint32(40, count * 2, Endian.little);
  for (var i = 0; i < count; i++) {
    final sample = (mix[i].clamp(-1.0, 1.0) * 32767).round();
    bytes.setInt16(44 + i * 2, sample, Endian.little);
  }
  return bytes.buffer.asUint8List();
}
