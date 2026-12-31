import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:mobile/ui/core/design_tokens.dart';

class CometSpinner extends StatefulWidget {
  const CometSpinner({
    super.key,
    required this.semanticsLabel,
    this.size = 12,
    this.color,
  });

  final String semanticsLabel;

  final double size;

  final Color? color;

  @override
  State<CometSpinner> createState() => _CometSpinnerState();
}

class ThinkingSpinner extends StatelessWidget {
  const ThinkingSpinner({super.key, this.size = 12, this.color});

  final double size;
  final Color? color;

  @override
  Widget build(BuildContext context) =>
      CometSpinner(semanticsLabel: 'Thinking', size: size, color: color);
}

class LoadingSpinner extends StatelessWidget {
  const LoadingSpinner({super.key, this.size = 12, this.color});

  final double size;
  final Color? color;

  @override
  Widget build(BuildContext context) =>
      CometSpinner(semanticsLabel: 'Loading', size: size, color: color);
}

class RunSpinner extends StatelessWidget {
  const RunSpinner({super.key, this.size = 12, this.color});

  final double size;
  final Color? color;

  @override
  Widget build(BuildContext context) =>
      CometSpinner(semanticsLabel: 'Running', size: size, color: color);
}

class _CometSpinnerState extends State<CometSpinner>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 1200),
  );

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final reduceMotion = MediaQuery.maybeDisableAnimationsOf(context) ?? false;
    if (reduceMotion) {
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
    final color = widget.color ?? AppColors.of(context).foreground;
    return Semantics(
      label: widget.semanticsLabel,
      child: SizedBox(
        width: widget.size,
        height: widget.size,
        child: RepaintBoundary(
          child: CustomPaint(
            painter: _CometPainter(turn: _controller, color: color),
          ),
        ),
      ),
    );
  }
}

class _CometPainter extends CustomPainter {
  _CometPainter({required this.turn, required this.color})
    : super(repaint: turn);

  final Animation<double> turn;
  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final side = size.shortestSide;
    final stroke = math.max(1.5, side * 0.12);
    final center = Offset(side / 2, side / 2);
    final radius = (side - stroke) / 2;

    canvas
      ..translate(center.dx, center.dy)
      ..rotate(turn.value * 2 * math.pi);

    final ring = Rect.fromCircle(center: Offset.zero, radius: radius);
    final tail = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = stroke
      ..shader = SweepGradient(
        colors: [color.withValues(alpha: 0), color],
        transform: const GradientRotation(-math.pi / 2),
      ).createShader(ring);
    canvas.drawCircle(Offset.zero, radius, tail);

    canvas.drawCircle(Offset(0, -radius), stroke / 2, Paint()..color = color);
  }

  @override
  bool shouldRepaint(_CometPainter oldDelegate) =>
      oldDelegate.turn != turn || oldDelegate.color != color;
}
