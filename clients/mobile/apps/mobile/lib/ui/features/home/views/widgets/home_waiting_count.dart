import 'package:flutter/material.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

class HomeWaitingCount extends StatelessWidget {
  const HomeWaitingCount({super.key, required this.count});

  final int count;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return DecoratedBox(
      decoration: ShapeDecoration(
        color: colors['bg-attention-muted'],
        shape: const StadiumBorder(),
      ),
      child: ConstrainedBox(
        constraints: const BoxConstraints(minWidth: 24),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
          child: Text(
            '$count',
            semanticsLabel: '$count waiting',
            textAlign: TextAlign.center,
            style: AppTypography.strong.copyWith(
              fontSize: 12,
              height: 18 / 12,
              color: colors['fg-attention'],
              fontFeatures: [
                ...AppTypography.features,
                const FontFeature.tabularFigures(),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
