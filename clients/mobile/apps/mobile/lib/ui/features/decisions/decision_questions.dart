import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/pressable/canopy_pressable.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

import 'decision_pill.dart';

class DecisionQuestion extends StatelessWidget {
  const DecisionQuestion({
    super.key,
    required this.question,
    required this.picked,
    required this.onPick,
  });

  final DecisionQuestionView question;
  final String? picked;
  final ValueChanged<String>? onPick;

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    spacing: 8,
    children: [
      Text(
        question.prompt,
        style: AppTypography.strongTitle.copyWith(
          color: AppColors.of(context).foreground,
        ),
      ),
      for (final option in question.options)
        _Option(
          key: ValueKey(
            'decision-option-${question.questionId}-${option.optionId}',
          ),
          option: option,
          picked: option.optionId == picked,
          onTap: onPick == null ? null : () => onPick!(option.optionId),
        ),
    ],
  );
}

class _Option extends StatelessWidget {
  const _Option({
    super.key,
    required this.option,
    required this.picked,
    required this.onTap,
  });

  final DecisionOptionView option;
  final bool picked;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final detail = option.detail;
    final radius = BorderRadius.circular(AppRadii.xl);
    return Semantics(
      inMutuallyExclusiveGroup: true,
      checked: picked,
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: picked ? colors['bg-accent-muted'] : colors.surfaceRaised,
          borderRadius: radius,
          border: Border.all(
            color: picked ? colors['line-accent'] : colors.border,
          ),
        ),
        child: CanopyPressable(
          onTap: onTap,
          pressedScale: 0.99,
          borderRadius: radius,
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 56),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
              child: Row(
                spacing: 12,
                children: [
                  _RadioMark(picked: picked),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      spacing: 4,
                      children: [
                        Wrap(
                          spacing: 8,
                          runSpacing: 4,
                          crossAxisAlignment: WrapCrossAlignment.center,
                          children: [
                            Text(
                              option.label,
                              style: AppTypography.title.copyWith(
                                fontSize: 15,
                                height: 20 / 15,
                                color: colors.foreground,
                              ),
                            ),
                            if (option.recommended)
                              const DecisionPill(
                                label: 'Recommended',
                                tone: DecisionPillTone.accent,
                              ),
                          ],
                        ),
                        if (detail != null)
                          Text(
                            detail,
                            style: AppTypography.bodySmall.copyWith(
                              color: colors.foregroundSecondary,
                            ),
                          ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _RadioMark extends StatelessWidget {
  const _RadioMark({required this.picked});

  final bool picked;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return SizedBox.square(
      dimension: 20,
      child: DecoratedBox(
        decoration: BoxDecoration(
          shape: BoxShape.circle,
          border: Border.all(
            color: picked ? colors.accent : colors.foregroundMuted,
            width: picked ? 6 : 1.5,
          ),
        ),
      ),
    );
  }
}
