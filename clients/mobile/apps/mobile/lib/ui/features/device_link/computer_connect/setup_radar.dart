import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/workspaces/project_tint.dart';

/// A computer tile with rings that ping outward while setup searches. The
/// rings stand still when [active] is false or under Reduce Motion.
class SetupRadar extends StatefulWidget {
  const SetupRadar({super.key, required this.active});
  final bool active;

  static const double size = 232;
  static const Duration period = Duration(milliseconds: 2400);

  @override
  State<SetupRadar> createState() => _SetupRadarState();
}

class _SetupRadarState extends State<SetupRadar>
    with SingleTickerProviderStateMixin {
  late final AnimationController _ping = AnimationController(
    vsync: this,
    duration: SetupRadar.period,
  );

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _sync();
  }

  @override
  void didUpdateWidget(SetupRadar oldWidget) {
    super.didUpdateWidget(oldWidget);
    _sync();
  }

  void _sync() {
    final animate = widget.active && !AppMotion.reduced(context);
    if (animate && !_ping.isAnimating) {
      _ping.repeat();
    } else if (!animate && _ping.isAnimating) {
      _ping.stop();
    }
  }

  @override
  void dispose() {
    _ping.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final ring = colors.accent;
    final animating = _ping.isAnimating;
    return ExcludeSemantics(
      child: SizedBox.square(
        dimension: SetupRadar.size,
        child: AnimatedBuilder(
          animation: _ping,
          builder: (context, child) => CustomPaint(
            painter: _RingsPainter(
              color: ring,
              track: colors.border,
              // Three rings a third of a period apart; still rings sit at
              // fixed radii so the tile still reads as searching.
              phases: animating
                  ? [for (var i = 0; i < 3; i++) (_ping.value + i / 3) % 1]
                  : const [0.45, 0.7, 0.95],
              moving: animating,
            ),
            child: child,
          ),
          child: Center(
            child: ProjectGlyphTile(
              glyph: CanopyGlyph.macbook,
              tint: ProjectTint.of(context, colors.accent),
              size: 72,
            ),
          ),
        ),
      ),
    );
  }
}

class _RingsPainter extends CustomPainter {
  _RingsPainter({
    required this.color,
    required this.track,
    required this.phases,
    required this.moving,
  });

  final Color color;
  final Color track;
  final List<double> phases;
  final bool moving;

  @override
  void paint(Canvas canvas, Size size) {
    final center = size.center(Offset.zero);
    final inner = 36.0;
    final outer = size.shortestSide / 2;
    for (final phase in phases) {
      final radius = inner + (outer - inner) * Curves.easeOut.transform(phase);
      final paint = Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.5
        ..color = moving ? color.withValues(alpha: 0.55 * (1 - phase)) : track;
      canvas.drawCircle(center, radius, paint);
    }
  }

  @override
  bool shouldRepaint(_RingsPainter old) =>
      old.color != color ||
      old.track != track ||
      old.moving != moving ||
      old.phases.join() != phases.join();
}
