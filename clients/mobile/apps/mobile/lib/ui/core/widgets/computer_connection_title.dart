import 'package:flutter/material.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

class ComputerConnectionTitle extends StatelessWidget {
  const ComputerConnectionTitle({
    super.key,
    required this.title,
    required this.label,
    this.statusColor,
    this.titleKey,
    this.labelKey,
    this.titleLeading,
    this.titleTrailing,
  });
  final String title, label;
  final Color? statusColor;

  final Widget? titleLeading;

  final Widget? titleTrailing;
  final Key? titleKey, labelKey;
  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = AppColors.of(context);
    return MediaQuery.withClampedTextScaling(
      maxScaleFactor: 1.34,
      child: DecoratedBox(
        decoration: ShapeDecoration(
          color: colors.surfaceRaised,
          shape: StadiumBorder(side: BorderSide(color: colors.border)),
        ),
        child: Padding(
          padding: const EdgeInsetsDirectional.fromSTEB(10, 6, 8, 6),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              ?titleLeading,
              Flexible(
                flex: 3,
                child: Text(
                  title,
                  key: titleKey,
                  style: AppTypography.strongTitle.copyWith(
                    color: colors.foreground,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              if (label.isNotEmpty)
                Flexible(
                  flex: 2,
                  child: Text(
                    ' · $label',
                    key: labelKey,
                    semanticsLabel: label,
                    style: theme.textTheme.labelSmall?.copyWith(
                      color: statusColor ?? colors.foregroundSecondary,
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
              ?titleTrailing,
            ],
          ),
        ),
      ),
    );
  }
}
