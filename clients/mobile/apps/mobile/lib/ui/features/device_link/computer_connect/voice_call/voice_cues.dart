import 'dart:math' as math;
import 'dart:typed_data';

/// The short sounds voice mode plays, the same tones as desktop voice mode
/// (`voice-mode-cues.ts`).
enum VoiceCue {
  /// One low, soft note that swells and fades.
  connecting,

  /// A soft rising pair of notes: voice mode is listening.
  connected,

  /// The same pair, falling: voice mode ended.
  ended,

  /// One slow, quiet low swell, repeated while the voice agent works on a
  /// reply ([thinkingPulseDelay], then every [thinkingPulsePeriod]).
  thinking,
}

/// How long a reply may take before the first thinking pulse: most quick
/// replies play none. As `THINKING_PULSE_DELAY_MS` in `voice-mode-cues.ts`.
const thinkingPulseDelay = Duration(milliseconds: 700);

/// From one thinking pulse's start to the next.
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
const _a4 = 440.0;
const _d5 = 587.33;
const _a5 = 880.0;
const _peakGain = 0.14;
const _attack = 0.012;
const _overtoneGain = 0.18;
const _sampleRate = 24000;

const Map<VoiceCue, List<_Note>> _notes = {
  VoiceCue.connecting: [
    (from: _a4, to: _a4, at: 0, length: 0.42, attack: 0.09, level: 0.6),
  ],
  VoiceCue.connected: [
    (from: _d5, to: _d5, at: 0, length: 0.18, attack: _attack, level: 1),
    (
      from: _a5,
      to: _a5 * 1.01,
      at: 0.085,
      length: 0.34,
      attack: _attack,
      level: 1,
    ),
  ],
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

/// [cue] as a 16-bit mono PCM WAV file: each note a sine with a quiet octave
/// above it, a linear attack and an exponential fade, gliding exponentially
/// from its start pitch to its end pitch, as desktop's Web Audio graph does.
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
    // Exponential decay from the peak to 0.0001 between the attack's end
    // and the note's end.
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
