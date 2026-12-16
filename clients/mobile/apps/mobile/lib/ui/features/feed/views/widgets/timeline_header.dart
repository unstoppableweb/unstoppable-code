import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/button/canopy_mini_button.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/pressable/canopy_pressable.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/features/feed/view_models/feed_view_model.dart';
import 'package:mobile/ui/features/feed/views/widgets/feed_filter_sheet.dart';

/// The Timeline's large title over whose work it shows, then the active
/// filters as pills that reopen the filter sheet, with Clear.
class TimelineHeader extends StatelessWidget {
  const TimelineHeader({
    super.key,
    required this.viewModel,
    required this.subtitle,
    required this.onEditFilters,
  });

  final FeedViewModel viewModel;

  /// Whose work this is: the team's name; null shows none.
  final String? subtitle;
  final VoidCallback onEditFilters;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final subtitle = this.subtitle;
    final filters = [
      for (final type in viewModel.activeTypes) feedItemTypeLabel(type),
      if (viewModel.actorId != null) viewModel.actorLabel ?? 'One member',
      if (viewModel.query.isNotEmpty) '“${viewModel.query}”',
    ];
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Semantics(
            header: true,
            child: Text(
              'Timeline',
              style: AppTypography.largeTitle.copyWith(
                color: colors.foreground,
              ),
            ),
          ),
          if (subtitle != null)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text(
                subtitle,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: AppTypography.bodyLarge.copyWith(
                  color: colors.foregroundSecondary,
                ),
              ),
            ),
          if (filters.isNotEmpty)
            Padding(
              key: const ValueKey('timeline-active-filters'),
              padding: const EdgeInsets.only(top: 14),
              child: Wrap(
                spacing: 8,
                runSpacing: 8,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  for (final filter in filters)
                    _FilterPill(label: filter, onTap: onEditFilters),
                  CanopyMiniButton(
                    key: const ValueKey('timeline-clear-filters'),
                    label: 'Clear',
                    semanticsLabel: 'Clear filters',
                    onPressed: viewModel.clearFilters,
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}

class _FilterPill extends StatelessWidget {
  const _FilterPill({required this.label, required this.onTap});

  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final ink = colors['fg-accent'];
    return Semantics(
      button: true,
      label: 'Filter: $label',
      excludeSemantics: true,
      child: CanopyPressable(
        borderRadius: BorderRadius.circular(AppRadii.full),
        onTap: onTap,
        child: DecoratedBox(
          decoration: ShapeDecoration(
            color: colors['bg-accent-muted'],
            shape: const StadiumBorder(),
          ),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(8, 6, 12, 6),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              spacing: 4,
              children: [
                CanopyIcon(glyph: CanopyGlyph.filter1, size: 14, tint: ink),
                ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 200),
                  child: Text(
                    label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: AppTypography.strong.copyWith(
                      fontSize: 13,
                      height: 18 / 13,
                      color: ink,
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
