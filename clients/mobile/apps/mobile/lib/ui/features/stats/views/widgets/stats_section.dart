import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/entrance/canopy_entrance.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/data/protocol/generated/usage.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/status_colors.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/features/stats/stats_aggregation.dart';

/// Tabular figures, so numbers in a column line up and don't jitter.
const statsFigures = [...AppTypography.features, FontFeature.tabularFigures()];

/// A section heading inside a Statistics section, with an optional quiet
/// summary at its end, such as a total.
class StatsHeading extends StatelessWidget {
  const StatsHeading(this.title, {super.key, this.trailing});

  final String title;
  final String? trailing;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final trailing = this.trailing;
    return Padding(
      padding: const EdgeInsets.fromLTRB(4, 0, 4, 10),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.baseline,
        textBaseline: TextBaseline.alphabetic,
        children: [
          Expanded(
            child: Semantics(
              header: true,
              child: Text(
                title,
                style: AppTypography.sectionHeading.copyWith(
                  color: colors.foreground,
                ),
              ),
            ),
          ),
          if (trailing != null)
            Text(
              trailing,
              style: AppTypography.bodySmall.copyWith(
                color: colors.foregroundSecondary,
                fontFeatures: statsFigures,
              ),
            ),
        ],
      ),
    );
  }
}

/// A Statistics section's content: its blocks stacked with the page's
/// rhythm, each entering once in turn when the section first appears.
class StatsSectionBody extends StatelessWidget {
  const StatsSectionBody({super.key, required this.children});

  final List<Widget> children;

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      for (final (index, child) in children.indexed)
        Padding(
          padding: EdgeInsets.only(top: index == 0 ? 0 : 28),
          child: CanopyEntrance(index: index, child: child),
        ),
    ],
  );
}

/// A small pill: a count, a status or a trend.
class StatsPill extends StatelessWidget {
  const StatsPill({
    super.key,
    required this.label,
    required this.fill,
    required this.ink,
    this.glyph,
  });

  final String label;
  final Color fill, ink;
  final CanopyGlyph? glyph;

  @override
  Widget build(BuildContext context) {
    final glyph = this.glyph;
    return DecoratedBox(
      decoration: ShapeDecoration(color: fill, shape: const StadiumBorder()),
      child: Padding(
        padding: EdgeInsets.fromLTRB(glyph == null ? 9 : 6, 3, 9, 3),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          spacing: 3,
          children: [
            if (glyph != null)
              ExcludeSemantics(
                child: CanopyIcon(glyph: glyph, size: 14, tint: ink),
              ),
            Text(
              label,
              style: AppTypography.strong.copyWith(
                fontSize: 12,
                height: 16 / 12,
                color: ink,
                fontFeatures: statsFigures,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// A section with nothing to show for the range: a quiet card that says so.
class StatsEmptyCard extends StatelessWidget {
  const StatsEmptyCard({super.key, required this.glyph, required this.message});

  final CanopyGlyph glyph;
  final String message;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return CanopyCard(
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 36),
        child: Column(
          spacing: 12,
          children: [
            ExcludeSemantics(
              child: CanopyIcon(
                glyph: glyph,
                size: 28,
                tint: colors.foregroundMuted,
              ),
            ),
            Text(
              message,
              textAlign: TextAlign.center,
              style: AppTypography.body.copyWith(
                color: colors.foregroundSecondary,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// `Last 7 days` / `Today` label for a usage [range].
String rangeLabel(TeamUsageResponseRange range) {
  final start = DateTime.tryParse(range.startIso);
  final end = DateTime.tryParse(range.endIso);
  if (start == null || end == null) return '';
  final days = end.difference(start).inDays;
  return days > 0 ? 'Last $days days' : 'Last 24 hours';
}

/// The solid ink for a status [tone], from the operational vocabulary.
Color statusToneInk(BuildContext context, StatusTone tone) {
  final status = StatusColors.of(context);
  return switch (tone) {
    StatusTone.positive => status.success,
    StatusTone.negative => status.failed,
    StatusTone.active => status.active,
    StatusTone.neutral => status.neutral,
  };
}

/// A wash of [ink] behind a glyph or label in that ink.
Color statsWash(BuildContext context, Color ink) => ink.withValues(
  alpha: Theme.of(context).brightness == Brightness.dark ? 0.18 : 0.12,
);
