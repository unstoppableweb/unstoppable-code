import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon-button/canopy_icon_button.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/pressable/canopy_pressable.dart';
import 'package:mobile/core/design-system/skeleton/canopy_skeleton.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/workspaces/project_tint.dart';

/// A project's header, the top of its card in mobile computer navigation:
/// its glyph on its color, its name over what it holds, a new chat button
/// and a chevron that turns as it opens. A tap opens or closes it in place.
class WorkspaceSectionHeader extends StatelessWidget {
  const WorkspaceSectionHeader({
    super.key,
    required this.id,
    required this.name,
    required this.itemLabel,
    required this.icon,
    required this.accent,
    required this.collapsed,
    required this.onToggle,
    this.onCreateTask,
    this.createTaskEnabled = true,
  });
  final String id, name, itemLabel;
  final CanopyGlyph icon;

  /// The project's color; null draws it in the secondary ink, as temporary
  /// projects are.
  final Color? accent;
  final bool collapsed, createTaskEnabled;
  final VoidCallback onToggle;
  final VoidCallback? onCreateTask;

  /// The glyph tile's size; a card's rail runs under its center.
  static const double tileSize = 36;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Semantics(
      expanded: !collapsed,
      child: CanopyPressable(
        onTap: onToggle,
        pressedScale: 0.99,
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 60),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(12, 10, 4, 10),
            child: Row(
              children: [
                CanopySkeletonBlock(
                  radius: tileSize * 0.31,
                  child: ProjectGlyphTile(
                    glyph: icon,
                    tint: ProjectTint.of(context, accent),
                    size: tileSize,
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: AppTypography.strongTitle.copyWith(
                          color: colors.foreground,
                        ),
                      ),
                      Text(
                        itemLabel,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: AppTypography.bodySmall.copyWith(
                          color: colors.foregroundSecondary,
                        ),
                      ),
                    ],
                  ),
                ),
                if (onCreateTask case final createTask?)
                  CanopyIconButton(
                    key: ValueKey('create-task-$id'),
                    glyph: CanopyGlyph.plusMedium,
                    tooltip: 'New task in $name',
                    size: CanopyIconButtonSize.small,
                    tint: colors.foregroundSecondary,
                    onPressed: createTaskEnabled ? createTask : null,
                  ),
                SizedBox(
                  width: 36,
                  child: AnimatedRotation(
                    turns: collapsed ? 0 : 0.25,
                    duration: AppMotion.reduced(context)
                        ? Duration.zero
                        : AppMotion.standard,
                    curve: AppMotion.ease,
                    child: CanopyIcon(
                      glyph: CanopyGlyph.chevronRightMedium,
                      size: 20,
                      tint: colors.foregroundSecondary,
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

Color? workspaceColor(String? hex) {
  if (hex == null) return null;
  var value = hex.replaceFirst('#', '').trim();
  // Expand 3-digit shorthand (`abc` -> `aabbcc`) before adding the alpha byte.
  if (value.length == 3) {
    value = value.split('').map((c) => '$c$c').join();
  }
  if (value.length == 6) value = 'ff$value';
  if (value.length != 8) return null;
  final parsed = int.tryParse(value, radix: 16);
  return parsed == null ? null : Color(parsed);
}

CanopyGlyph workspaceTypeGlyph(String? type) => switch (type) {
  'single-repo' => CanopyGlyph.codeMedium,
  'multi-repo' => CanopyGlyph.folders,
  'cowork' => CanopyGlyph.folder1,
  _ => CanopyGlyph.circleQuestionmark,
};
