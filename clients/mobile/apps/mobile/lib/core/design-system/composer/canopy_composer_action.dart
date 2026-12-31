import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';

class CanopyComposerAction extends StatelessWidget {
  const CanopyComposerAction({
    super.key,
    required this.onPressed,
    this.stopping = false,
    this.busy = false,
  });

  static const double diameter = 40;

  static const double touchTarget = 48;

  static const double iconSize = 20;

  static const double stopIconSize = 14;

  final VoidCallback? onPressed;
  final bool stopping;
  final bool busy;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final error = Theme.of(context).colorScheme.error;
    final stopTint = error.withValues(alpha: 0.7);
    final onPressed = this.onPressed;
    final enabled = onPressed != null;
    final surfaceColor = stopping
        ? error.withValues(alpha: 0.1)
        : enabled
        ? colors.accent
        : colors['bg-muted'];
    final foregroundColor = stopping
        ? enabled
              ? stopTint
              : colors.disabledTint
        : enabled
        ? colors.onAccent
        : colors.disabledTint;
    final resting = !stopping && !enabled && !busy;
    return AnimatedScale(
      scale: resting && !AppMotion.reduced(context) ? 0.9 : 1,
      duration: AppMotion.standard,
      curve: AppMotion.spring,
      child: Material(
        type: MaterialType.transparency,
        child: IconButton(
          tooltip: stopping ? 'Stop' : 'Send',
          onPressed: onPressed == null
              ? null
              : () {
                  unawaited(
                    (stopping ? AppHaptic.medium : AppHaptic.light).play(),
                  );
                  onPressed();
                },
          style: IconButton.styleFrom(
            fixedSize: const Size.square(diameter),
            minimumSize: const Size.square(diameter),
            padding: EdgeInsets.zero,
            tapTargetSize: MaterialTapTargetSize.padded,
            visualDensity: VisualDensity.standard,
            backgroundColor: surfaceColor,
            disabledBackgroundColor: surfaceColor,
            foregroundColor: foregroundColor,
            disabledForegroundColor: foregroundColor,
            shape: const CircleBorder(),
          ),
          icon: busy
              ? const SizedBox.square(
                  dimension: iconSize,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              : stopping
              ? CanopyIcon(
                  glyph: CanopyGlyph.stopFilled,
                  size: stopIconSize,
                  tint: foregroundColor,
                )
              : CanopyIcon(
                  glyph: CanopyGlyph.arrowUp,
                  size: iconSize,
                  tint: foregroundColor,
                ),
        ),
      ),
    );
  }
}
