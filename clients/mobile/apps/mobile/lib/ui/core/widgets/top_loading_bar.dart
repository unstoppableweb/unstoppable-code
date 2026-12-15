import 'package:flutter/material.dart';
import 'package:mobile/ui/core/status_colors.dart';

/// A thin progress bar over the top edge of [child] while [loading]. It takes
/// no space, so the content never moves when loading starts or stops.
class TopLoadingBar extends StatelessWidget {
  const TopLoadingBar({super.key, required this.loading, required this.child});

  final bool loading;
  final Widget child;

  static const double height = 2;

  @override
  Widget build(BuildContext context) => Stack(
    children: [
      Positioned.fill(child: child),
      if (loading)
        Positioned(
          top: 0,
          left: 0,
          right: 0,
          child: LinearProgressIndicator(
            key: const ValueKey('top-loading-bar'),
            minHeight: height,
            color: StatusColors.of(context).accent,
            backgroundColor: Colors.transparent,
            semanticsLabel: 'Loading',
          ),
        ),
    ],
  );
}
