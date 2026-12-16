import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/data/protocol/generated/usage.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/format.dart';
import 'package:mobile/ui/features/stats/stats_aggregation.dart';
import 'package:mobile/ui/features/stats/views/widgets/stacked_bar_time_series.dart';
import 'package:mobile/ui/features/stats/views/widgets/stats_header.dart';
import 'package:mobile/ui/features/stats/views/widgets/stats_palette.dart';
import 'package:mobile/ui/features/stats/views/widgets/stats_section.dart';
import 'package:mobile/ui/features/stats/views/widgets/stats_share_list.dart';

const String _costDisclaimer =
    "Standard list price for these AI interactions. What you're actually "
    'billed may differ on subscription plans.';

/// Observed cost over time by provider or model: a stacked chart of
/// `totalCostUsd` per bucket with the list-price note, then each key's share.
class CostTab extends StatefulWidget {
  const CostTab({super.key, required this.usage});

  final TeamUsageResponse usage;

  @override
  State<CostTab> createState() => _CostTabState();
}

class _CostTabState extends State<CostTab> {
  StatsDimension _dimension = StatsDimension.provider;

  @override
  Widget build(BuildContext context) {
    final usage = widget.usage;
    final buckets = _dimension == StatsDimension.provider
        ? usage.costByProvider
        : usage.costByModel;
    final series = foldTopKeys(
      pivotBuckets<TelemetryCostBucket>(
        buckets,
        (b) => b.bucketStartIso,
        (b) => b.key,
        (b) => b.totalCostUsd.toDouble(),
        usage.range,
      ),
    );
    final breakdown = aggregateCostBreakdown(buckets);
    final total = breakdown.fold<double>(0, (sum, row) => sum + row.total);
    final brightness = Theme.of(context).brightness;
    final fallback = AppColors.of(context).foregroundMuted;
    return StatsSectionBody(
      children: [
        Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            const StatsHeading('Observed cost over time'),
            StatsDimensionControl(
              selected: _dimension,
              onChanged: (next) => setState(() => _dimension = next),
            ),
            const SizedBox(height: 12),
            StackedBarTimeSeries(
              series: series,
              granularity: usage.range.granularity,
              totalLabel: 'observed',
              valueFormatter: formatCurrency,
              axisFormatter: (value) => '\$${formatCompact(value)}',
              footnote: _costDisclaimer,
            ),
          ],
        ),
        Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            StatsHeading('By ${_dimension.label.toLowerCase()}'),
            if (breakdown.isEmpty)
              const StatsEmptyCard(
                glyph: CanopyGlyph.dollar,
                message: 'No observed cost recorded for this range.',
              )
            else
              StatsShareList(
                rows: [
                  for (final row in breakdown)
                    (
                      label: row.key,
                      value: row.total,
                      valueLabel: formatCurrency(row.total),
                      detail: total <= 0
                          ? null
                          : '${formatPercent(row.total, total)} of observed cost',
                      color: statsKeyColor(
                        series,
                        row.key,
                        brightness,
                        fallback: fallback,
                      ),
                    ),
                ],
              ),
          ],
        ),
      ],
    );
  }
}
