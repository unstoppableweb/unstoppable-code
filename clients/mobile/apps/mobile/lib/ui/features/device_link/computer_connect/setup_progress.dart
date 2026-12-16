import 'package:flutter/material.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/typography.dart';
import 'setup_policy.dart';

/// First setup's three steps as one segmented bar: done steps in the
/// foreground, the current one in the accent, the rest as a track.
class SetupProgress extends StatelessWidget {
  const SetupProgress({super.key, required this.step});
  final SetupStep step;

  static String _label(SetupStep step) => switch (step) {
    SetupStep.signIn => 'Sign in',
    SetupStep.connect => 'Connect',
    SetupStep.approve => 'Approve',
  };

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final duration = AppMotion.reduced(context)
        ? Duration.zero
        : AppMotion.standard;
    return Semantics(
      label:
          'Step ${step.index + 1} of ${SetupStep.values.length}: '
          '${_label(step)}',
      child: ExcludeSemantics(
        child: Row(
          spacing: 6,
          children: [
            for (final entry in SetupStep.values)
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  spacing: 6,
                  children: [
                    AnimatedContainer(
                      duration: duration,
                      curve: AppMotion.ease,
                      height: 4,
                      decoration: BoxDecoration(
                        color: entry.index < step.index
                            ? colors.foreground
                            : entry == step
                            ? colors.accent
                            : colors.border,
                        borderRadius: BorderRadius.circular(AppRadii.full),
                      ),
                    ),
                    Text(
                      _label(entry),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: AppTypography.bodySmall.copyWith(
                        color: entry == step
                            ? colors.foreground
                            : colors.foregroundSecondary,
                        fontWeight: entry == step
                            ? AppTypography.strong.fontWeight
                            : null,
                        fontVariations: entry == step
                            ? AppTypography.strongVariations
                            : null,
                      ),
                    ),
                  ],
                ),
              ),
          ],
        ),
      ),
    );
  }
}
