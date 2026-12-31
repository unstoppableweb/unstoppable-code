import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/pressable/canopy_pressable.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/typography.dart';

class CanopySegmentedControl<T> extends StatelessWidget {
  const CanopySegmentedControl({
    super.key,
    required this.label,
    required this.options,
    required this.selected,
    required this.labelOf,
    required this.onChanged,
    this.spokenLabelOf,
  });

  final String label;
  final List<T> options;
  final T selected;
  final String Function(T) labelOf;
  final String Function(T)? spokenLabelOf;
  final ValueChanged<T> onChanged;

  static const double _minHeight = 40;
  static const double _inset = 3;

  static double heightOf(BuildContext context) =>
      math.max(_minHeight, MediaQuery.textScalerOf(context).scale(20) + 20);

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final index = options.indexOf(selected);
    final duration = AppMotion.reduced(context)
        ? Duration.zero
        : AppMotion.standard;
    return Semantics(
      label: label,
      container: true,
      child: DecoratedBox(
        decoration: ShapeDecoration(
          color: colors['bg-muted'],
          shape: const StadiumBorder(),
        ),
        child: SizedBox(
          height: heightOf(context),
          child: Padding(
            padding: const EdgeInsets.all(_inset),
            child: LayoutBuilder(
              builder: (context, constraints) {
                final width = constraints.maxWidth / options.length;
                return Stack(
                  children: [
                    AnimatedPositionedDirectional(
                      duration: duration,
                      curve: AppMotion.ease,
                      start: width * index,
                      top: 0,
                      bottom: 0,
                      width: width,
                      child: DecoratedBox(
                        decoration: ShapeDecoration(
                          color: colors.surfaceRaised,
                          shape: const StadiumBorder(),
                          shadows: CanopyCard.shadow(context),
                        ),
                      ),
                    ),
                    Row(
                      children: [
                        for (final option in options)
                          Expanded(
                            child: _Segment(
                              label: labelOf(option),
                              spokenLabel: spokenLabelOf?.call(option),
                              selected: option == selected,
                              onTap: () => onChanged(option),
                            ),
                          ),
                      ],
                    ),
                  ],
                );
              },
            ),
          ),
        ),
      ),
    );
  }
}

class _Segment extends StatelessWidget {
  const _Segment({
    required this.label,
    required this.spokenLabel,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final String? spokenLabel;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Semantics(
      selected: selected,
      button: true,
      label: spokenLabel ?? label,
      excludeSemantics: true,
      onTap: selected ? null : onTap,
      child: CanopyPressable(
        onTap: selected ? () {} : onTap,
        haptic: selected ? AppHaptic.none : AppHaptic.selection,
        borderRadius: BorderRadius.circular(AppRadii.full),
        child: Center(
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 8),
            child: FittedBox(
              fit: BoxFit.scaleDown,
              child: Text(
                label,
                maxLines: 1,
                style: AppTypography.strong.copyWith(
                  fontSize: 14,
                  height: 20 / 14,
                  color: selected
                      ? colors.foreground
                      : colors.foregroundSecondary,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
