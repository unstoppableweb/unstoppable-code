import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';

/// Three dots that rise and brighten in turn while an agent works, the
/// list rows' quieter cousin of [CometSpinner]. Under Reduce Motion the dots
/// hold still at a middle step, so the row still says it is working.
class CanopyWorkingDots extends StatefulWidget {
  const CanopyWorkingDots({
    super.key,
    this.semanticsLabel = 'Working',
    this.color,
    this.dotSize = 4,
  });

  final String semanticsLabel;

  /// Defaults to the primary foreground, the ink activity uses.
  final Color? color;
  final double dotSize;

  @override
  State<CanopyWorkingDots> createState() => _CanopyWorkingDotsState();
}

class _CanopyWorkingDotsState extends State<CanopyWorkingDots>
    with SingleTickerProviderStateMixin {
  /// Under Reduce Motion: three even dots, an ellipsis that holds still.
  bool _still = false;
  late final AnimationController _controller = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 1200),
  );

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _still = AppMotion.reduced(context);
    if (_still) {
      _controller.stop();
    } else if (!_controller.isAnimating) {
      _controller.repeat();
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final ink = widget.color ?? AppColors.of(context).foreground;
    final size = widget.dotSize;
    return Semantics(
      label: widget.semanticsLabel,
      child: SizedBox(
        width: size * 5,
        height: size * 3,
        child: AnimatedBuilder(
          animation: _controller,
          builder: (context, _) => Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              for (var dot = 0; dot < 3; dot++)
                _dot(ink, size, (_controller.value - dot * 0.18) % 1),
            ],
          ),
        ),
      ),
    );
  }

  /// One dot at [phase] of its cycle: up and solid at the crest, down and
  /// faint for the rest.
  Widget _dot(Color ink, double size, double phase) {
    final crest = _still
        ? 0.5
        : phase < 0.5
        ? math.sin(phase * 2 * math.pi)
        : 0.0;
    return Transform.translate(
      offset: Offset(0, _still ? 0 : -crest * size * 0.5),
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: ink.withValues(alpha: 0.35 + 0.65 * crest),
          shape: BoxShape.circle,
        ),
        child: SizedBox.square(dimension: size),
      ),
    );
  }
}
