import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/composer/canopy_composer_action.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';

/// The composer's `+` control: a circle the size of Send with the muted fill,
/// so it reads as secondary to the solid Send action. Like
/// [CanopyComposerAction], it takes a 48px touch target.
class CanopyComposerActionsButton extends StatelessWidget {
  const CanopyComposerActionsButton({
    super.key,
    required this.tooltip,
    required this.onPressed,
  });

  final String tooltip;
  final VoidCallback? onPressed;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final tint = onPressed != null
        ? colors.foregroundSecondary
        : colors.disabledTint;
    return Material(
      type: MaterialType.transparency,
      child: IconButton(
        tooltip: tooltip,
        onPressed: switch (onPressed) {
          final onPressed? => () {
            unawaited(AppHaptic.selection.play());
            onPressed();
          },
          null => null,
        },
        style: IconButton.styleFrom(
          fixedSize: const Size.square(CanopyComposerAction.diameter),
          minimumSize: const Size.square(CanopyComposerAction.diameter),
          padding: EdgeInsets.zero,
          tapTargetSize: MaterialTapTargetSize.padded,
          visualDensity: VisualDensity.standard,
          backgroundColor: colors['bg-muted'],
          disabledBackgroundColor: colors['bg-muted'],
          foregroundColor: tint,
          disabledForegroundColor: tint,
          highlightColor: colors.foreground.withValues(alpha: 0.12),
          shape: const CircleBorder(),
        ),
        icon: CanopyIcon(
          glyph: CanopyGlyph.plusSmall,
          size: CanopyComposerAction.iconSize,
          tint: tint,
        ),
      ),
    );
  }
}
