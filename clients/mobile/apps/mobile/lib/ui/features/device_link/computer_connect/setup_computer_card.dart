import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/spinner/comet_spinner.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/status_colors.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/workspaces/project_tint.dart';
import 'account_model.dart';

/// One computer in setup's list: its name, the core's status label beside a
/// status dot, and what a tap does. A computer that can connect shows a
/// Connect pill; an unreachable one stays listed, dimmed and unfilled, so
/// the person can tell it was found but can't be reached.
class SetupComputerCard extends StatelessWidget {
  const SetupComputerCard({
    super.key,
    required this.row,
    required this.onTap,
    required this.onCancel,
    this.menu,
  });

  final SetupRow row;

  /// Connects; null while the account is busy.
  final VoidCallback? onTap;
  final VoidCallback onCancel;

  /// A saved computer's options.
  final Widget? menu;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final status = StatusColors.of(context);
    final tone = switch (row.tone) {
      StatusTone.success => status.success,
      StatusTone.active => status.active,
      StatusTone.warning => status.warning,
      StatusTone.neutral => status.neutral,
    };
    final unreachable = row.tone == StatusTone.neutral;
    final connectable =
        !row.busy &&
        (row.tone == StatusTone.active || row.tone == StatusTone.warning);

    final content = Padding(
      padding: const EdgeInsetsDirectional.fromSTEB(14, 12, 8, 12),
      child: Row(
        children: [
          ProjectGlyphTile(
            glyph: CanopyGlyph.macbook,
            tint: ProjectTint.of(context, unreachable ? null : colors.accent),
            size: 40,
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  row.name,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: AppTypography.strongTitle.copyWith(
                    color: colors.foreground,
                  ),
                ),
                const SizedBox(height: 2),
                Semantics(
                  liveRegion: true,
                  child: Row(
                    children: [
                      if (row.busy)
                        const LoadingSpinner(size: 12)
                      else
                        DecoratedBox(
                          decoration: BoxDecoration(
                            color: tone,
                            shape: BoxShape.circle,
                          ),
                          child: const SizedBox.square(dimension: 8),
                        ),
                      const SizedBox(width: 6),
                      Flexible(
                        child: Text(
                          row.label,
                          style: AppTypography.bodySmall.copyWith(
                            color: colors.foregroundSecondary,
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(width: 8),
          if (row.busy)
            CanopyButton(
              label: 'Cancel',
              semanticsLabel: 'Cancel connection to ${row.name}',
              variant: CanopyButtonVariant.inline,
              onPressed: onCancel,
            )
          else if (connectable)
            const _ConnectPill(),
          ?menu,
          if (menu == null && !row.busy) const SizedBox(width: 8),
        ],
      ),
    );

    if (unreachable) {
      // Unfilled and dimmed: found, but not reachable right now.
      return Opacity(
        opacity: 0.6,
        child: Material(
          type: MaterialType.transparency,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(AppRadii.xxl),
            side: BorderSide(color: colors.border),
          ),
          clipBehavior: Clip.antiAlias,
          child: Semantics(
            button: !row.busy && onTap != null,
            child: InkWell(onTap: row.busy ? null : onTap, child: content),
          ),
        ),
      );
    }
    return CanopyCard(
      onTap: row.busy ? null : onTap,
      haptic: AppHaptic.light,
      child: content,
    );
  }
}

/// The filled action on a computer that can connect. The whole card is the
/// button; the pill only shows what a tap does.
class _ConnectPill extends StatelessWidget {
  const _ConnectPill();

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return ExcludeSemantics(
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: colors.accent,
          borderRadius: BorderRadius.circular(AppRadii.full),
        ),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 7),
          child: Text(
            'Connect',
            style: AppTypography.compactLabel.copyWith(
              color: colors.onAccent,
              fontWeight: AppTypography.strong.fontWeight,
              fontVariations: AppTypography.strongVariations,
            ),
          ),
        ),
      ),
    );
  }
}
