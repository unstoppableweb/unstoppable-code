import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/data/protocol/generated/usage.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/format.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/features/stats/stats_aggregation.dart';
import 'package:mobile/ui/features/stats/views/widgets/stats_metric_tile.dart';
import 'package:mobile/ui/features/stats/views/widgets/stats_section.dart';

/// The Overview: the leading headline as a hero with its sparkline, the
/// other headlines two to a row, then the most expensive runs.
class OverviewTab extends StatelessWidget {
  const OverviewTab({super.key, required this.usage});

  final TeamUsageResponse usage;

  @override
  Widget build(BuildContext context) {
    final headline = usage.headline;
    final runs = usage.mostExpensiveRuns.take(10).toList();
    if (headline.isEmpty && runs.isEmpty) {
      return const StatsEmptyCard(
        glyph: CanopyGlyph.chart4,
        message: 'No activity for this range.',
      );
    }
    final rest = headline.skip(1).toList();
    return StatsSectionBody(
      children: [
        if (headline.isNotEmpty)
          Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            spacing: 12,
            children: [
              StatsHeroMetric(
                card: headline.first,
                series: headlineSeries(usage, headline.first),
              ),
              for (var i = 0; i < rest.length; i += 2)
                IntrinsicHeight(
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    spacing: 12,
                    children: [
                      Expanded(child: StatsMetricTile(card: rest[i])),
                      if (i + 1 < rest.length)
                        Expanded(child: StatsMetricTile(card: rest[i + 1]))
                      else
                        const Spacer(),
                    ],
                  ),
                ),
            ],
          ),
        if (runs.isNotEmpty)
          Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              const StatsHeading('Most expensive runs'),
              CanopyCard(
                child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: 6),
                  child: Column(
                    children: [for (final run in runs) _RunRow(run: run)],
                  ),
                ),
              ),
            ],
          ),
      ],
    );
  }
}

class _RunRow extends StatelessWidget {
  const _RunRow({required this.run});

  final TelemetryExpensiveRun run;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final tone = turnStatusTone(run.status);
    final ink = statusToneInk(context, tone);
    final secondary = AppTypography.bodySmall.copyWith(
      fontSize: 12,
      height: 16 / 12,
      color: colors.foregroundSecondary,
      fontFeatures: statsFigures,
    );
    final meta = [
      run.authorName ?? 'Unknown',
      eventTypeLabel(run.eventType),
      run.branchName,
    ].join(' · ');
    final detail = [
      if (run.model case final model?) model else run.provider,
      '${formatCompact(run.inputTokens + run.outputTokens)} tokens',
      if (run.durationMs case final duration?) formatDuration(duration),
      formatRelativeTime(run.startedAtIso),
    ].join(' · ');
    return MergeSemantics(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(12, 10, 16, 10),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Semantics(
              label: turnStatusLabel(run.status),
              child: DecoratedBox(
                decoration: BoxDecoration(
                  color: statsWash(context, ink),
                  borderRadius: BorderRadius.circular(AppRadii.md + 1),
                ),
                child: SizedBox.square(
                  dimension: 32,
                  child: Center(
                    child: CanopyIcon(
                      glyph: switch (tone) {
                        StatusTone.positive => CanopyGlyph.circleCheck,
                        StatusTone.negative => CanopyGlyph.circleX,
                        StatusTone.active => CanopyGlyph.loader,
                        StatusTone.neutral => CanopyGlyph.circleDashed,
                      },
                      size: 18,
                      tint: ink,
                    ),
                  ),
                ),
              ),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                spacing: 2,
                children: [
                  Text(
                    run.label,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: AppTypography.strong.copyWith(
                      fontSize: 14,
                      height: 20 / 14,
                      color: colors.foreground,
                    ),
                  ),
                  Text(
                    meta,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: secondary,
                  ),
                  Text(
                    detail,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: secondary.copyWith(color: colors.foregroundMuted),
                  ),
                ],
              ),
            ),
            const SizedBox(width: 12),
            Text(
              formatCurrency(run.totalCostUsd),
              style: AppTypography.heavy.copyWith(
                fontSize: 15,
                height: 20 / 15,
                color: colors.foreground,
                fontFeatures: statsFigures,
              ),
            ),
          ],
        ),
      ),
    );
  }
}
