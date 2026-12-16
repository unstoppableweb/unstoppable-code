import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/design_tokens.dart';

/// A project's color as a tinted tile: the project's own color for the glyph
/// on a wash of it. Recent rows, project cards and their worktree rails all
/// draw a project the same way so a person can scan by project.
@immutable
class ProjectTint {
  const ProjectTint({required this.ink, required this.fill});

  /// [accent] is the project's color (see `workspaceColor`); null falls back
  /// to the secondary foreground, as temporary projects do.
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

/// A [size] square in a project's tint with [glyph] centered.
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
