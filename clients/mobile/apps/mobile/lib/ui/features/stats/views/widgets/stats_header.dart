import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/pressable/canopy_pressable.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/features/stats/view_models/stats_view_model.dart';

/// Statistics' large title over whose numbers they are, then the range and,
/// when the organization has teams, the scope.
class StatsHeader extends StatelessWidget {
  const StatsHeader({
    super.key,
    required this.subtitle,
    required this.range,
    required this.onRange,
    this.scope,
  });

  /// Whose statistics these are: the team or organization name.
  final String? subtitle;
  final StatsRange range;
  final ValueChanged<StatsRange> onRange;

  /// The scope picker, when there is more than one scope.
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
              child: StatsSegmentedControl(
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

/// A segmented control: a raised thumb slides under the selected option.
class StatsSegmentedControl<T> extends StatelessWidget {
  const StatsSegmentedControl({
    super.key,
    required this.label,
    required this.options,
    required this.selected,
    required this.labelOf,
    required this.onChanged,
    this.spokenLabelOf,
  });

  /// What the control picks, for screen readers.
  final String label;
  final List<T> options;
  final T selected;
  final String Function(T) labelOf;
  final String Function(T)? spokenLabelOf;
  final ValueChanged<T> onChanged;

  static const double height = 40;
  static const double _inset = 3;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final index = options.indexOf(selected);
    final duration = AppMotion.reduced(context)
        ? Duration.zero
        : AppMotion.standard;
    return Semantics(
      label: label,
      container: true,
      child: DecoratedBox(
        decoration: ShapeDecoration(
          color: colors['bg-muted'],
          shape: const StadiumBorder(),
        ),
        child: SizedBox(
          height: height,
          child: Padding(
            padding: const EdgeInsets.all(_inset),
            child: LayoutBuilder(
              builder: (context, constraints) {
                final width = constraints.maxWidth / options.length;
                return Stack(
                  children: [
                    AnimatedPositionedDirectional(
                      duration: duration,
                      curve: AppMotion.ease,
                      start: width * index,
                      top: 0,
                      bottom: 0,
                      width: width,
                      child: DecoratedBox(
                        decoration: ShapeDecoration(
                          color: colors.surfaceRaised,
                          shape: const StadiumBorder(),
                          shadows: CanopyCard.shadow(context),
                        ),
                      ),
                    ),
                    Row(
                      children: [
                        for (final option in options)
                          Expanded(
                            child: _Segment(
                              label: labelOf(option),
                              spokenLabel: spokenLabelOf?.call(option),
                              selected: option == selected,
                              onTap: () => onChanged(option),
                            ),
                          ),
                      ],
                    ),
                  ],
                );
              },
            ),
          ),
        ),
      ),
    );
  }
}

class _Segment extends StatelessWidget {
  const _Segment({
    required this.label,
    required this.spokenLabel,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final String? spokenLabel;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Semantics(
      selected: selected,
      button: true,
      label: spokenLabel ?? label,
      excludeSemantics: true,
      child: CanopyPressable(
        onTap: selected ? () {} : onTap,
        haptic: selected ? AppHaptic.none : AppHaptic.selection,
        borderRadius: BorderRadius.circular(AppRadii.full),
        child: Center(
          child: Text(
            label,
            maxLines: 1,
            style: AppTypography.strong.copyWith(
              fontSize: 14,
              height: 20 / 14,
              color: selected ? colors.foreground : colors.foregroundSecondary,
            ),
          ),
        ),
      ),
    );
  }
}

/// How a token or cost section splits its numbers.
enum StatsDimension {
  provider('Provider'),
  model('Model');

  const StatsDimension(this.label);

  final String label;
}

/// The Provider/Model switch the token and cost sections share.
class StatsDimensionControl extends StatelessWidget {
  const StatsDimensionControl({
    super.key,
    required this.selected,
    required this.onChanged,
  });

  final StatsDimension selected;
  final ValueChanged<StatsDimension> onChanged;

  @override
  Widget build(BuildContext context) => StatsSegmentedControl(
    label: 'Group by',
    options: StatsDimension.values,
    selected: selected,
    labelOf: (dimension) => dimension.label,
    onChanged: onChanged,
  );
}

/// The scope as a pill that opens a menu of the organization and its teams.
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
              height: StatsSegmentedControl.height,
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

/// The sections as a row of pills that scrolls sideways; the selected one
/// is filled with the foreground ink.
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

  /// Lines the first pill up with the page while letting the row scroll to
  /// the screen edges.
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
                    // Bring a pill cut off at either edge fully on screen.
                    // Only the pill row scrolls: Scrollable.ensureVisible would
                    // also move the page around it.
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
