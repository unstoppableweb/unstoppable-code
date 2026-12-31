import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/design_tokens.dart';

@immutable
class CanopyOverlayActionBadge {
  const CanopyOverlayActionBadge({
    required this.color,
    required this.label,
    this.dotKey,
  });

  final Color color;

  final String label;

  final Key? dotKey;
}

class CanopyOverlayAction extends StatelessWidget {
  const CanopyOverlayAction({
    super.key,
    required this.glyph,
    required this.label,
    required this.onPressed,
    this.badge,
  });

  static const double diameter = 40;

  static const double tapTargetSize = 44;

  static const double gutter = 8;

  static const double stackOffset = tapTargetSize + gutter;

  final CanopyGlyph glyph;

  final String label;
  final VoidCallback onPressed;

  final CanopyOverlayActionBadge? badge;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Stack(
      clipBehavior: Clip.none,
      children: [
        Tooltip(
          message: label,
          excludeFromSemantics: true,
          child: Semantics(
            button: true,
            label: label,
            child: GestureDetector(
              behavior: HitTestBehavior.opaque,
              onTap: onPressed,
              child: SizedBox.square(
                dimension: tapTargetSize,
                child: Center(
                  child: Material(
                    color: colors.surfaceRaised,
                    shape: CircleBorder(side: BorderSide(color: colors.border)),
                    elevation: 2,
                    shadowColor: Theme.of(context).shadowColor,
                    child: InkWell(
                      customBorder: const CircleBorder(),
                      excludeFromSemantics: true,
                      onTap: onPressed,
                      child: SizedBox.square(
                        dimension: diameter,
                        child: Center(
                          child: CanopyIcon(
                            glyph: glyph,
                            size: 20,
                            tint: colors.foreground,
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
        if (badge case final CanopyOverlayActionBadge badge)
          Positioned(
            top: (tapTargetSize - diameter) / 2 - 1,
            right: (tapTargetSize - diameter) / 2 - 1,
            child: IgnorePointer(
              child: Semantics(
                label: badge.label,
                child: Container(
                  key: badge.dotKey,
                  width: 12,
                  height: 12,
                  decoration: BoxDecoration(
                    color: badge.color,
                    shape: BoxShape.circle,
                    border: Border.all(color: colors.background, width: 2),
                  ),
                ),
              ),
            ),
          ),
      ],
    );
  }
}
