import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

final class CanopyComposerSheetAction {
  const CanopyComposerSheetAction({
    required this.id,
    required this.glyph,
    required this.label,
    required this.onSelected,
    this.detail,
    this.count,
    this.toggled,
    this.enabled = true,
  });

  final String id;
  final CanopyGlyph glyph;
  final String label;

  final VoidCallback onSelected;

  final String? detail;

  final int? count;

  final bool? toggled;
  final bool enabled;
}

Future<void> showCanopyComposerActionSheet(
  BuildContext context, {
  required List<CanopyComposerSheetAction> actions,
}) async {
  final chosen = await showModalBottomSheet<CanopyComposerSheetAction>(
    context: context,
    showDragHandle: true,
    isScrollControlled: true,
    useSafeArea: true,
    builder: (context) => SafeArea(
      child: CanopyComposerActionSheet(
        actions: actions,
        onSelected: (action) => Navigator.of(context).pop(action),
      ),
    ),
  );
  chosen?.onSelected();
}

class CanopyComposerActionSheet extends StatelessWidget {
  const CanopyComposerActionSheet({
    super.key,
    required this.actions,
    required this.onSelected,
  });

  final List<CanopyComposerSheetAction> actions;
  final ValueChanged<CanopyComposerSheetAction> onSelected;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return SingleChildScrollView(
      child: Padding(
        padding: const EdgeInsets.only(bottom: 8),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            for (final action in actions)
              _ActionRow(
                action: action,
                colors: colors,
                onTap: action.enabled ? () => onSelected(action) : null,
              ),
          ],
        ),
      ),
    );
  }
}

class _ActionRow extends StatelessWidget {
  const _ActionRow({
    required this.action,
    required this.colors,
    required this.onTap,
  });

  final CanopyComposerSheetAction action;
  final AppColors colors;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final enabled = onTap != null;
    final count = action.count;
    final toggled = action.toggled;
    final detail = action.detail;
    return MergeSemantics(
      child: ListTile(
        key: ValueKey('composer-action-${action.id}'),
        enabled: enabled,
        minTileHeight: 48,
        leading: CanopyIcon(
          glyph: action.glyph,
          size: 24,
          tint: enabled ? colors.foregroundSecondary : colors.disabledTint,
        ),
        title: Text(
          action.label,
          style: AppTypography.body.copyWith(
            color: enabled ? colors.foreground : colors.disabledTint,
          ),
        ),
        subtitle: detail == null
            ? null
            : Text(
                detail,
                style: AppTypography.bodySmall.copyWith(
                  color: colors.foregroundSecondary,
                ),
              ),
        trailing: toggled != null
            ? Switch(
                value: toggled,
                onChanged: enabled ? (_) => onTap!() : null,
              )
            : count != null && count > 0
            ? Text(
                '$count',
                style: AppTypography.bodySmall.copyWith(
                  color: colors.foregroundSecondary,
                ),
              )
            : null,
        onTap: onTap,
      ),
    );
  }
}
