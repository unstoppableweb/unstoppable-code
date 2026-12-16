import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/dimens.dart';
import 'package:mobile/ui/core/typography.dart';

/// A group of settings rows without dividers, with an optional section
/// heading above a raised [CanopyCard]. The card clips row ink to its
/// corners.
class CanopySettingsSection extends StatelessWidget {
  const CanopySettingsSection({
    super.key,
    required this.children,
    this.heading,
  });

  final String? heading;

  /// Usually [CanopySettingsRow]s.
  final List<Widget> children;

  /// The heading's inset from the card's leading edge.
  static const double headingInset = AppDimens.padding4;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final heading = this.heading;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (heading != null)
          Padding(
            padding: const EdgeInsets.only(
              left: headingInset,
              right: headingInset,
              bottom: AppDimens.padding8 + 2,
            ),
            child: Semantics(
              header: true,
              child: Text(
                heading,
                style: AppTypography.sectionHeading.copyWith(
                  color: colors.foreground,
                ),
              ),
            ),
          ),
        CanopyCard(
          // Rows paint their ink on this, inside the card's clip.
          child: Material(
            type: MaterialType.transparency,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: children,
            ),
          ),
        ),
      ],
    );
  }
}
