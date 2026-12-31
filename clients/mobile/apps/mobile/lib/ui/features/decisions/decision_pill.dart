import 'package:flutter/material.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

enum DecisionPillTone { attention, neutral, accent, positive }

class DecisionPill extends StatelessWidget {
  const DecisionPill({super.key, required this.label, required this.tone});

  final String label;
  final DecisionPillTone tone;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final (fill, ink) = switch (tone) {
      DecisionPillTone.attention => (
        colors['bg-attention-muted'],
        colors['fg-attention'],
      ),
      DecisionPillTone.neutral => (
        colors['bg-muted'],
        colors.foregroundSecondary,
      ),
      DecisionPillTone.accent => (
        colors['bg-accent-muted'],
        colors['fg-accent'],
      ),
      DecisionPillTone.positive => (
        colors['bg-positive-muted'],
        colors['fg-positive'],
      ),
    };
    return DecoratedBox(
      decoration: ShapeDecoration(color: fill, shape: const StadiumBorder()),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 3),
        child: Text(
          label,
          style: AppTypography.strong.copyWith(
            fontSize: 12,
            height: 18 / 12,
            color: ink,
            fontFeatures: [
              ...AppTypography.features,
              const FontFeature.tabularFigures(),
            ],
          ),
        ),
      ),
    );
  }
}
