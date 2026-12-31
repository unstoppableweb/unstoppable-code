import 'package:flutter/material.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/status_colors.dart';

class Shimmer extends StatefulWidget {
  const Shimmer({super.key, required this.child});

  final Widget child;

  static const Duration cycle = Duration(milliseconds: 2400);

  @override
  State<Shimmer> createState() => _ShimmerState();
}

class _ShimmerState extends State<Shimmer> with SingleTickerProviderStateMixin {
  late final AnimationController _controller = AnimationController(
    vsync: this,
    duration: Shimmer.cycle,
  );

  bool _still = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _still = MediaQuery.disableAnimationsOf(context);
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
    if (_still) return widget.child;
    final base = StatusColors.of(context).quaternary;
    final band = AppColors.of(context).foreground;
    final soft = Color.lerp(band, base, 0.75)!;
    final mid = Color.lerp(band, base, 0.3)!;
    final colors = [base, base, soft, mid, band, mid, soft, base, base];
    const stops = [0.0, 0.22, 0.32, 0.42, 0.5, 0.58, 0.68, 0.78, 1.0];
    return RepaintBoundary(
      child: AnimatedBuilder(
        animation: _controller,
        builder: (context, child) => ShaderMask(
          blendMode: BlendMode.srcIn,
          shaderCallback: (bounds) {
            final tile = bounds.width * 2;
            final left = -tile * (1 - _controller.value);
            return LinearGradient(
              colors: colors,
              stops: stops,
              tileMode: TileMode.repeated,
            ).createShader(Rect.fromLTWH(left, 0, tile, bounds.height));
          },
          child: child,
        ),
        child: widget.child,
      ),
    );
  }
}

class ShimmerText extends StatelessWidget {
  const ShimmerText(this.text, {super.key, this.style});

  final String text;
  final TextStyle? style;

  @override
  Widget build(BuildContext context) => Shimmer(
    child: Text(
      text,
      style: (style ?? const TextStyle()).copyWith(
        color: AppColors.of(context).foregroundSecondary,
      ),
    ),
  );
}
