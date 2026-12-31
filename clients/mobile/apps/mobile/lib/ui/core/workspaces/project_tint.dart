import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/design_tokens.dart';

@immutable
class ProjectTint {
  const ProjectTint({required this.ink, required this.fill});

  factory ProjectTint.of(BuildContext context, Color? accent) {
    final colors = AppColors.of(context);
    final ink = accent ?? colors.foregroundSecondary;
    final dark = Theme.of(context).brightness == Brightness.dark;
    return ProjectTint(
      ink: ink,
      fill: ink.withValues(alpha: dark ? 0.18 : 0.14),
    );
  }

  final Color ink;
  final Color fill;
}

class ProjectGlyphTile extends StatelessWidget {
  const ProjectGlyphTile({
    super.key,
    required this.glyph,
    required this.tint,
    this.size = 32,
  });

  final CanopyGlyph glyph;
  final ProjectTint tint;
  final double size;

  @override
  Widget build(BuildContext context) => DecoratedBox(
    decoration: BoxDecoration(
      color: tint.fill,
      borderRadius: BorderRadius.circular(size * 0.31),
    ),
    child: SizedBox.square(
      dimension: size,
      child: Center(
        child: CanopyIcon(
          glyph: glyph,
          size: size >= 36 ? 20 : 16,
          tint: tint.ink,
        ),
      ),
    ),
  );
}
