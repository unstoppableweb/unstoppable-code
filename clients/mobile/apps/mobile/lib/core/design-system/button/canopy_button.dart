import 'package:flutter/material.dart';
import 'package:mobile/ui/core/design_tokens.dart';

import '../icon/canopy_glyph.dart';
import '../icon/canopy_icon.dart';

enum CanopyButtonVariant { primary, inline }

class CanopyButton extends StatelessWidget {
  const CanopyButton({
    super.key,
    required this.label,
    required this.onPressed,
    this.glyph,
    this.expand = false,
    this.variant = CanopyButtonVariant.primary,
    this.foregroundColor,
    this.loading = false,
    this.semanticsLabel,
  });

  static const double height = 48;

  static const double _glyphSize = 20;

  final String label;

  final VoidCallback? onPressed;

  final CanopyGlyph? glyph;

  final bool expand;

  final CanopyButtonVariant variant;

  final Color? foregroundColor;

  final bool loading;

  final String? semanticsLabel;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final enabled = onPressed != null && !loading;
    final isInline = variant == CanopyButtonVariant.inline;
    final foreground = isInline
        ? (foregroundColor ?? colors.accent)
        : colors.onAccent;
    final minimumSize = Size(expand ? double.infinity : 64, height);
    final ButtonStyle style = isInline
        ? TextButton.styleFrom(
            textStyle: Theme.of(context).textTheme.titleMedium,
            foregroundColor: foreground,
            disabledForegroundColor: loading ? foreground : colors.disabledTint,
            minimumSize: minimumSize,
          )
        : FilledButton.styleFrom(
            textStyle: Theme.of(context).textTheme.titleMedium,
            backgroundColor: colors.accent,
            foregroundColor: foreground,
            disabledBackgroundColor: loading
                ? colors.accent
                : colors.accent.withValues(alpha: 0.4),
            disabledForegroundColor: loading
                ? foreground
                : foreground.withValues(alpha: 0.7),
            minimumSize: minimumSize,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(AppRadii.defaultRadius),
            ),
          );
    final disabledForeground = isInline
        ? colors.disabledTint
        : foreground.withValues(alpha: 0.7);
    final content = Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        if (glyph case final glyph?) ...[
          ExcludeSemantics(
            child: CanopyIcon(
              glyph: glyph,
              size: _glyphSize,
              tint: enabled || loading ? foreground : disabledForeground,
            ),
          ),
          const SizedBox(width: 8),
        ],
        Flexible(
          child: Text(
            label,
            maxLines: expand ? 2 : 1,
            textAlign: TextAlign.center,
            overflow: TextOverflow.ellipsis,
            semanticsLabel: semanticsLabel,
          ),
        ),
        if (loading) ...[
          const SizedBox(width: 8),
          SizedBox.square(
            dimension: 16,
            child: ExcludeSemantics(
              child: CircularProgressIndicator(
                strokeWidth: 2,
                color: foreground,
              ),
            ),
          ),
        ],
      ],
    );
    return isInline
        ? TextButton(
            onPressed: enabled ? onPressed : null,
            style: style,
            child: content,
          )
        : FilledButton(
            onPressed: enabled ? onPressed : null,
            style: style,
            child: content,
          );
  }
}
