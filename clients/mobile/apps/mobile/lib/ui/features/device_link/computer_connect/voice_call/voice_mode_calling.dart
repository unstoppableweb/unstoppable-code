import 'package:flutter/material.dart';
import 'package:flutter/scheduler.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

import 'voice_cues.dart';
import 'voice_mode_state.dart';
import 'voice_mode_turn_line.dart';

class VoiceCallingHalo extends StatefulWidget {
  const VoiceCallingHalo({
    super.key,
    required this.diameter,
    required this.halo,
    required this.box,
    required this.color,
    required this.ringingSince,
  });

  final double diameter;

  final double halo;

  final double box;
  final Color color;

  final int? ringingSince;

  @override
  State<VoiceCallingHalo> createState() => _VoiceCallingHaloState();
}

class _VoiceCallingHaloState extends State<VoiceCallingHalo>
    with SingleTickerProviderStateMixin {
  late final Ticker _ticker = createTicker(_tick);
  final _cycle = ValueNotifier<double>(0);
  bool _animationsOff = false;

  int _offset = 0;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _animationsOff = MediaQuery.disableAnimationsOf(context);
    _sync();
  }

  @override
  void didUpdateWidget(VoiceCallingHalo old) {
    super.didUpdateWidget(old);
    if (old.ringingSince != widget.ringingSince) _sync();
  }

  void _sync() {
    final since = widget.ringingSince;
    final moving = since != null && !_animationsOff;
    if (moving) {
      _offset = DateTime.now().millisecondsSinceEpoch - since;
      if (_ticker.isActive) _ticker.stop();
      _ticker.start();
    } else {
      if (_ticker.isActive) _ticker.stop();
      _cycle.value = 0;
    }
  }

  void _tick(Duration elapsed) {
    final period = ringbackCycle.inMilliseconds;
    _cycle.value = (_offset + elapsed.inMilliseconds) % period / period;
  }

  @override
  void dispose() {
    _ticker.dispose();
    _cycle.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => RepaintBoundary(
    child: ValueListenableBuilder<double>(
      valueListenable: _cycle,
      builder: (context, cycle, _) => CustomPaint(
        key: const ValueKey('voice-mode-calling-halo'),
        size: Size.square(widget.box),
        painter: _CallingHalo(
          diameter: widget.diameter,
          halo: widget.halo,
          spread: (widget.box / widget.diameter - widget.halo).clamp(0, 0.5),
          color: widget.color,
          cycle: widget.ringingSince == null || _animationsOff ? null : cycle,
        ),
      ),
    ),
  );
}

class _CallingHalo extends CustomPainter {
  const _CallingHalo({
    required this.diameter,
    required this.halo,
    required this.spread,
    required this.color,
    required this.cycle,
  });

  final double diameter;
  final double halo;
  final double spread;
  final Color color;
  final double? cycle;

  static const _tone = 2 / 6;

  static const _ripple = 1.5 / 6;
  static const _second = 0.7 / 6;

  @override
  void paint(Canvas canvas, Size size) {
    final center = size.center(Offset.zero);
    final half = diameter / 2;
    final ring = half * halo;
    final cycle = this.cycle;
    final swell = cycle != null && cycle < _tone
        ? Curves.easeInOut.transform(1 - (cycle / _tone - 0.5).abs() * 2)
        : 0.0;
    final glow = half * (1.5 + 0.15 * swell);
    canvas.drawCircle(
      center,
      glow,
      Paint()
        ..shader = RadialGradient(
          colors: [
            color.withValues(alpha: 0.2 + 0.12 * swell),
            color.withValues(alpha: 0),
          ],
          stops: const [0.45, 1],
        ).createShader(Rect.fromCircle(center: center, radius: glow)),
    );
    canvas.drawCircle(
      center,
      ring,
      Paint()
        ..color = color.withValues(alpha: 0.55)
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.5,
    );
    if (cycle == null) return;
    for (final start in const [0.0, _second]) {
      final age = (cycle - start) / _ripple;
      if (age < 0 || age >= 1) continue;
      final eased = Curves.easeOut.transform(age);
      canvas.drawCircle(
        center,
        ring + half * spread * eased,
        Paint()
          ..color = color.withValues(alpha: 0.5 * (1 - age))
          ..style = PaintingStyle.stroke
          ..strokeWidth = 1.5,
      );
    }
  }

  @override
  bool shouldRepaint(_CallingHalo old) =>
      old.diameter != diameter ||
      old.halo != halo ||
      old.spread != spread ||
      old.color != color ||
      old.cycle != cycle;
}

class VoiceCallingTitle extends StatelessWidget {
  const VoiceCallingTitle({
    super.key,
    required this.state,
    required this.agentName,
  });

  final VoiceModeState state;
  final String agentName;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 12),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        spacing: 6,
        children: [
          Text(
            agentName,
            key: const ValueKey('voice-mode-calling-name'),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            textAlign: TextAlign.center,
            style: AppTypography.captionDisplay.copyWith(
              color: colors.foreground,
            ),
          ),
          Semantics(
            liveRegion: true,
            child: Text(
              voiceModeTurnLine(state),
              key: const ValueKey('voice-mode-calling-status'),
              textAlign: TextAlign.center,
              style: AppTypography.bodyLarge.copyWith(
                color: colors.foregroundSecondary,
                fontFeatures: const [FontFeature.tabularFigures()],
              ),
            ),
          ),
        ],
      ),
    );
  }
}
