import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/pressable/canopy_pressable.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

class DecisionSection extends StatelessWidget {
  const DecisionSection({super.key, required this.title, required this.child});

  final String title;
  final Widget child;

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    spacing: 8,
    children: [
      Semantics(
        header: true,
        child: Text(
          title,
          style: AppTypography.sectionHeading.copyWith(
            color: AppColors.of(context).foreground,
          ),
        ),
      ),
      child,
    ],
  );
}

class DecisionLinkRow extends StatelessWidget {
  const DecisionLinkRow({
    super.key,
    required this.glyph,
    required this.label,
    this.detail,
    required this.external,
    required this.onTap,
  });

  final CanopyGlyph glyph;
  final String label;
  final String? detail;
  final bool external;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final detail = this.detail;
    return CanopyPressable(
      onTap: onTap,
      pressedScale: 0.99,
      child: ConstrainedBox(
        constraints: const BoxConstraints(minHeight: 52),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
          child: Row(
            spacing: 12,
            children: [
              ExcludeSemantics(
                child: CanopyIcon(
                  glyph: glyph,
                  size: 20,
                  tint: colors.foregroundSecondary,
                ),
              ),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      label,
                      style: AppTypography.title.copyWith(
                        fontSize: 15,
                        height: 20 / 15,
                        color: colors.foreground,
                      ),
                    ),
                    if (detail != null)
                      Text(
                        detail,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: AppTypography.bodySmall.copyWith(
                          color: colors.foregroundSecondary,
                        ),
                      ),
                  ],
                ),
              ),
              ExcludeSemantics(
                child: CanopyIcon(
                  glyph: external
                      ? CanopyGlyph.arrowUpRight
                      : CanopyGlyph.chevronRightMedium,
                  size: 16,
                  tint: colors.foregroundMuted,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
