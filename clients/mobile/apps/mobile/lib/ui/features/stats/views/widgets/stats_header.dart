import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/pressable/canopy_pressable.dart';
import 'package:mobile/core/design-system/segmented-control/canopy_segmented_control.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/features/stats/view_models/stats_view_model.dart';

class StatsHeader extends StatelessWidget {
  const StatsHeader({
    super.key,
    required this.subtitle,
    required this.range,
    required this.onRange,
    this.scope,
  });

  final String? subtitle;
  final StatsRange range;
  final ValueChanged<StatsRange> onRange;

  final Widget? scope;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final subtitle = this.subtitle;
    final scope = this.scope;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Semantics(
          header: true,
          child: Text(
            'Statistics',
            style: AppTypography.largeTitle.copyWith(color: colors.foreground),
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
        const SizedBox(height: 18),
        Row(
          children: [
            Expanded(
              child: CanopySegmentedControl(
                label: 'Time range',
                options: StatsRange.values,
                selected: range,
                labelOf: (range) => range.label,
                spokenLabelOf: (range) => range.spokenLabel,
                onChanged: onRange,
              ),
            ),
            if (scope != null) ...[const SizedBox(width: 8), scope],
          ],
        ),
      ],
    );
  }
}

enum StatsDimension {
  provider('Provider'),
  model('Model');

  const StatsDimension(this.label);

  final String label;
}

class StatsDimensionControl extends StatelessWidget {
  const StatsDimensionControl({
    super.key,
    required this.selected,
    required this.onChanged,
  });

  final StatsDimension selected;
  final ValueChanged<StatsDimension> onChanged;

  @override
  Widget build(BuildContext context) => CanopySegmentedControl(
    label: 'Group by',
    options: StatsDimension.values,
    selected: selected,
    labelOf: (dimension) => dimension.label,
    onChanged: onChanged,
  );
}

class StatsScopePill extends StatelessWidget {
  const StatsScopePill({
    super.key,
    required this.selected,
    required this.options,
    required this.onChanged,
  });

  final StatsScope selected;
  final List<StatsScope> options;
  final ValueChanged<StatsScope> onChanged;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final label = selected.teamName ?? 'Organization';
    return Semantics(
      button: true,
      label: 'Scope: $label',
      excludeSemantics: true,
      child: Builder(
        builder: (context) => CanopyPressable(
          borderRadius: BorderRadius.circular(AppRadii.full),
          onTap: () => unawaited(_open(context)),
          child: DecoratedBox(
            decoration: ShapeDecoration(
              color: colors['bg-muted'],
              shape: const StadiumBorder(),
            ),
            child: SizedBox(
              height: CanopySegmentedControl.heightOf(context),
              child: Padding(
                padding: const EdgeInsets.fromLTRB(12, 0, 8, 0),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    CanopyIcon(
                      glyph: CanopyGlyph.userGroup,
                      size: 16,
                      tint: colors.foreground,
                    ),
                    const SizedBox(width: 6),
                    ConstrainedBox(
                      constraints: const BoxConstraints(maxWidth: 104),
                      child: Text(
                        label,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: AppTypography.strong.copyWith(
                          fontSize: 14,
                          height: 20 / 14,
                          color: colors.foreground,
                        ),
                      ),
                    ),
                    CanopyIcon(
                      glyph: CanopyGlyph.chevronDownSmall,
                      size: 16,
                      tint: colors.foregroundSecondary,
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  Future<void> _open(BuildContext context) async {
    final colors = AppColors.of(context);
    final box = context.findRenderObject()! as RenderBox;
    final overlay =
        Navigator.of(context).overlay!.context.findRenderObject()! as RenderBox;
    final rect = RelativeRect.fromRect(
      Rect.fromPoints(
        box.localToGlobal(Offset(0, box.size.height + 4), ancestor: overlay),
        box.localToGlobal(box.size.bottomRight(Offset.zero), ancestor: overlay),
      ),
      Offset.zero & overlay.size,
    );
    final next = await showMenu<StatsScope>(
      context: context,
      position: rect,
      color: colors.surfaceRaised,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(AppRadii.lg),
      ),
      items: [
        for (final option in options)
          PopupMenuItem(
            value: option,
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    option.teamName ?? 'Organization',
                    style: AppTypography.body.copyWith(
                      color: colors.foreground,
                    ),
                  ),
                ),
                if (option == selected)
                  CanopyIcon(
                    glyph: CanopyGlyph.checkmark1,
                    size: 16,
                    tint: colors.foreground,
                  ),
              ],
            ),
          ),
      ],
    );
    if (next != null && next != selected) onChanged(next);
  }
}

class StatsSectionPicker extends StatelessWidget {
  const StatsSectionPicker({
    super.key,
    required this.labels,
    required this.selected,
    required this.onSelected,
    required this.padding,
  });

  final List<String> labels;
  final int selected;
  final ValueChanged<int> onSelected;

  final EdgeInsets padding;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final duration = AppMotion.reduced(context)
        ? Duration.zero
        : AppMotion.quick;
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      padding: padding,
      child: Row(
        spacing: 8,
        children: [
          for (final (index, label) in labels.indexed)
            Semantics(
              key: ValueKey('stats-section-$index'),
              selected: index == selected,
              button: true,
              child: Builder(
                builder: (context) => CanopyPressable(
                  borderRadius: BorderRadius.circular(AppRadii.full),
                  haptic: index == selected
                      ? AppHaptic.none
                      : AppHaptic.selection,
                  onTap: () {
                    onSelected(index);
                    unawaited(
                      Scrollable.of(context).position.ensureVisible(
                        context.findRenderObject()!,
                        alignment: 0.5,
                        duration: duration == Duration.zero
                            ? Duration.zero
                            : AppMotion.standard,
                        curve: AppMotion.ease,
                      ),
                    );
                  },
                  child: AnimatedContainer(
                    duration: duration,
                    height: 36,
                    padding: const EdgeInsets.symmetric(horizontal: 14),
                    alignment: Alignment.center,
                    decoration: ShapeDecoration(
                      color: index == selected
                          ? colors.foreground
                          : colors['bg-muted'],
                      shape: const StadiumBorder(),
                    ),
                    child: Text(
                      label,
                      style: AppTypography.strong.copyWith(
                        fontSize: 14,
                        height: 20 / 14,
                        color: index == selected
                            ? colors.background
                            : colors.foregroundSecondary,
                      ),
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}
