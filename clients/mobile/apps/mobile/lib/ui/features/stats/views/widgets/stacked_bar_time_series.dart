import 'package:fl_chart/fl_chart.dart';
import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/data/protocol/generated/usage.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/format.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/features/stats/stats_aggregation.dart';
import 'package:mobile/ui/features/stats/views/widgets/stats_palette.dart';
import 'package:mobile/ui/features/stats/views/widgets/stats_section.dart';

/// A card holding a stacked bar chart over time buckets, one segment per
/// series key, with the range's total above it and a legend below. The
/// series should already be folded to a bounded key count (see
/// [foldTopKeys]). Pressing a bar shows that bucket's total.
class StackedBarTimeSeries extends StatelessWidget {
  const StackedBarTimeSeries({
    super.key,
    required this.series,
    required this.granularity,
    required this.totalLabel,
    this.valueFormatter = formatCompact,
    this.axisFormatter = formatCompact,
    this.footnote,
  });

  final PivotedSeries series;
  final TelemetryTimeGranularity granularity;

  /// What the total counts, such as `tokens`, read after the total.
  final String totalLabel;
  final String Function(num) valueFormatter;

  /// The shorter form the axis labels use.
  final String Function(num) axisFormatter;

  /// A quiet note under the chart, such as how a value is measured.
  final String? footnote;

  static const double _chartHeight = 188;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final totals = seriesBucketTotals(series);
    final total = totals.fold<double>(0, (sum, value) => sum + value);
    final empty = series.buckets.isEmpty || series.keys.isEmpty || total <= 0;
    final footnote = this.footnote;
    return CanopyCard(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 16, 16, 16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text.rich(
              TextSpan(
                children: [
                  TextSpan(
                    text: valueFormatter(total),
                    style: AppTypography.heavy.copyWith(
                      fontSize: 24,
                      height: 30 / 24,
                      letterSpacing: -0.4,
                      color: colors.foreground,
                      fontFeatures: statsFigures,
                    ),
                  ),
                  TextSpan(
                    text: '  $totalLabel',
                    style: AppTypography.bodySmall.copyWith(
                      color: colors.foregroundSecondary,
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(height: 16),
            SizedBox(
              height: _chartHeight,
              child: empty
                  ? Center(
                      child: Text(
                        'No data for this range',
                        style: AppTypography.body.copyWith(
                          color: colors.foregroundSecondary,
                        ),
                      ),
                    )
                  // The bars read through the tooltip by touch; a screen
                  // reader hears the peak instead.
                  : Semantics(
                      label: _peakSummary(totals),
                      child: ExcludeSemantics(
                        // Thin the x-axis labels to what fits the width so
                        // date ticks never overlap on wide ranges.
                        child: LayoutBuilder(
                          builder: (context, constraints) => _chart(
                            context,
                            totals,
                            constraints.maxWidth,
                            axisLabelStride(
                              series.buckets.length,
                              constraints.maxWidth,
                              granularity,
                            ),
                          ),
                        ),
                      ),
                    ),
            ),
            if (!empty) ...[
              const SizedBox(height: 14),
              _Legend(keys: series.keys),
            ],
            if (footnote != null) ...[
              const SizedBox(height: 12),
              Text(
                footnote,
                style: AppTypography.bodySmall.copyWith(
                  fontSize: 12,
                  height: 16 / 12,
                  color: colors.foregroundMuted,
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }

  /// `Peak 1.2M tokens on Jun 28`: the busiest bucket, for screen readers.
  String _peakSummary(List<double> totals) {
    var peak = 0;
    for (var i = 1; i < totals.length; i++) {
      if (totals[i] > totals[peak]) peak = i;
    }
    return 'Peak ${valueFormatter(totals[peak])} $totalLabel on '
        '${formatBucketTick(series.buckets[peak], granularity)}';
  }

  Widget _chart(
    BuildContext context,
    List<double> totals,
    double width,
    int labelStride,
  ) {
    final colors = AppColors.of(context);
    final brightness = Theme.of(context).brightness;
    final maxTotal = totals.fold<double>(0, (max, v) => v > max ? v : max);
    final step = niceAxisStep(maxTotal);
    final safeMax = maxTotal <= 0 ? 1.0 : (maxTotal / step).ceil() * step;
    // Bars fill about 60% of their slot, between a hairline and a thumb.
    final slot = width / series.buckets.length;
    final barWidth = (slot * 0.6).clamp(3.0, 22.0);
    final axisStyle = AppTypography.bodySmall.copyWith(
      fontSize: 11,
      height: 14 / 11,
      color: colors.foregroundMuted,
      fontFeatures: statsFigures,
    );
    return BarChart(
      BarChartData(
        alignment: BarChartAlignment.spaceAround,
        maxY: safeMax,
        minY: 0,
        gridData: FlGridData(
          show: true,
          drawVerticalLine: false,
          horizontalInterval: step,
          getDrawingHorizontalLine: (_) => FlLine(
            color: colors.border.withValues(alpha: 0.6),
            strokeWidth: 1,
            dashArray: const [3, 4],
          ),
        ),
        borderData: FlBorderData(
          show: true,
          border: Border(bottom: BorderSide(color: colors.border)),
        ),
        barTouchData: BarTouchData(
          enabled: true,
          touchTooltipData: BarTouchTooltipData(
            fitInsideHorizontally: true,
            fitInsideVertically: true,
            tooltipRoundedRadius: AppRadii.md,
            tooltipPadding: const EdgeInsets.symmetric(
              horizontal: 10,
              vertical: 6,
            ),
            getTooltipColor: (_) => colors['bg-inverse'],
            getTooltipItem: (group, _, _, _) => BarTooltipItem(
              valueFormatter(totals[group.x]),
              AppTypography.strong.copyWith(
                fontSize: 13,
                color: colors.background,
                fontFeatures: statsFigures,
              ),
              children: [
                TextSpan(
                  text:
                      '\n${formatBucketTick(series.buckets[group.x], granularity)}',
                  style: AppTypography.regular.copyWith(
                    fontSize: 11,
                    color: colors.background.withValues(alpha: 0.75),
                  ),
                ),
              ],
            ),
          ),
        ),
        titlesData: FlTitlesData(
          leftTitles: const AxisTitles(
            sideTitles: SideTitles(showTitles: false),
          ),
          rightTitles: AxisTitles(
            sideTitles: SideTitles(
              showTitles: true,
              reservedSize: 44,
              interval: step,
              getTitlesWidget: (value, meta) {
                if (value <= 0) return const SizedBox.shrink();
                return Padding(
                  padding: const EdgeInsets.only(left: 6),
                  child: Text(
                    axisFormatter(value),
                    maxLines: 1,
                    softWrap: false,
                    style: axisStyle,
                  ),
                );
              },
            ),
          ),
          topTitles: const AxisTitles(
            sideTitles: SideTitles(showTitles: false),
          ),
          bottomTitles: AxisTitles(
            sideTitles: SideTitles(
              showTitles: true,
              reservedSize: 24,
              interval: 1,
              getTitlesWidget: (value, meta) {
                final index = value.toInt();
                if (index < 0 || index >= series.buckets.length) {
                  return const SizedBox.shrink();
                }
                // Only every `labelStride`-th tick; skipped ticks draw
                // nothing so the rest stay readable and aligned.
                if (index % labelStride != 0) {
                  return const SizedBox.shrink();
                }
                return Padding(
                  padding: const EdgeInsets.only(top: 6),
                  child: Text(
                    formatBucketTick(series.buckets[index], granularity),
                    style: axisStyle,
                  ),
                );
              },
            ),
          ),
        ),
        barGroups: [
          for (var i = 0; i < series.buckets.length; i++)
            _stackGroup(i, series.buckets[i], brightness, barWidth),
        ],
      ),
    );
  }

  BarChartGroupData _stackGroup(
    int x,
    String bucket,
    Brightness brightness,
    double barWidth,
  ) {
    final byKey = series.valuesByBucket[bucket] ?? const {};
    final stackItems = <BarChartRodStackItem>[];
    var from = 0.0;
    for (var k = 0; k < series.keys.length; k++) {
      final value = byKey[series.keys[k]] ?? 0;
      if (value <= 0) continue;
      final to = from + value;
      stackItems.add(
        BarChartRodStackItem(from, to, statsSeriesColor(k, brightness)),
      );
      from = to;
    }
    return BarChartGroupData(
      x: x,
      barRods: [
        BarChartRodData(
          toY: from,
          width: barWidth,
          rodStackItems: stackItems,
          borderRadius: BorderRadius.vertical(
            top: Radius.circular(barWidth / 3),
          ),
        ),
      ],
    );
  }
}

class _Legend extends StatelessWidget {
  const _Legend({required this.keys});

  final List<String> keys;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final brightness = Theme.of(context).brightness;
    return Wrap(
      spacing: 14,
      runSpacing: 8,
      children: [
        for (var i = 0; i < keys.length; i++)
          Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              DecoratedBox(
                decoration: BoxDecoration(
                  color: statsSeriesColor(i, brightness),
                  borderRadius: BorderRadius.circular(3),
                ),
                child: const SizedBox.square(dimension: 10),
              ),
              const SizedBox(width: 6),
              Text(
                keys[i],
                style: AppTypography.bodySmall.copyWith(
                  fontSize: 12,
                  height: 16 / 12,
                  color: colors.foregroundSecondary,
                ),
              ),
            ],
          ),
      ],
    );
  }
}

/// Minimum horizontal space one x-axis tick label needs, by granularity. Hour
/// ticks ("Jun 30, 3 PM") are much wider than day/week ticks ("Jun 30").
double _minTickLabelWidth(TelemetryTimeGranularity granularity) =>
    granularity == TelemetryTimeGranularity.hour ? 88.0 : 52.0;

/// How many buckets to skip between rendered x-axis labels so short date ticks
/// never overlap: fit as many evenly-spaced labels as [availableWidth] allows
/// (each needing [_minTickLabelWidth] for the [granularity]), returning 1 (show
/// every bucket) when they all fit and never less than 1.
@visibleForTesting
int axisLabelStride(
  int bucketCount,
  double availableWidth,
  TelemetryTimeGranularity granularity,
) {
  if (bucketCount <= 1) return 1;
  // Without a finite, positive width we can't tell how many labels fit, so fall
  // back to a single label (stride == bucketCount) rather than an overlapping
  // smear — or a non-finite floor()/toInt() crash on infinite/NaN widths.
  if (!availableWidth.isFinite || availableWidth <= 0) return bucketCount;
  final maxLabels = (availableWidth / _minTickLabelWidth(granularity)).floor();
  if (maxLabels >= bucketCount) return 1;
  if (maxLabels <= 1) return bucketCount;
  return (bucketCount / maxLabels).ceil();
}
