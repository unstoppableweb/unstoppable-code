import 'package:flutter/material.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

/// The connected computer as a chip in the top bar, with its status after
/// its name while there is one to show. Used by both mobile transports.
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

  /// Shown before the title, such as the switcher's status dot.
  final Widget? titleLeading;

  /// Shown after the title, such as the switcher's chevron.
  final Widget? titleTrailing;
  final Key? titleKey, labelKey;
  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = AppColors.of(context);
    // The bar's height is fixed, so clamp scaling the same way Material's own
    // AppBar does for toolbar text. The semantic styles continue to own their
    // line heights.
    return MediaQuery.withClampedTextScaling(
      maxScaleFactor: 1.34,
      // The computer as a compact chip: what the screen shows, and that a
      // tap switches it. A status (opening a chat, offline) follows the
      // name inside the chip, so the bar keeps one line at any text size.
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
