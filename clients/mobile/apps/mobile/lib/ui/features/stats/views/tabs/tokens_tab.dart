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

/// Tokens over time by provider or model: a stacked chart of total tokens
/// per bucket, then each key's share with its input and output.
class TokensTab extends StatefulWidget {
  const TokensTab({super.key, required this.usage});

  final TeamUsageResponse usage;

  @override
  State<TokensTab> createState() => _TokensTabState();
}

class _TokensTabState extends State<TokensTab> {
  StatsDimension _dimension = StatsDimension.provider;

  @override
  Widget build(BuildContext context) {
    final usage = widget.usage;
    final buckets = _dimension == StatsDimension.provider
        ? usage.tokensByProvider
        : usage.tokensByModel;
    final series = foldTopKeys(
      pivotBuckets<TelemetryTokenBucket>(
        buckets,
        (b) => b.bucketStartIso,
        (b) => b.key,
        tokenBucketTotal,
        usage.range,
      ),
    );
    final breakdown = aggregateTokenBreakdown(buckets);
    final brightness = Theme.of(context).brightness;
    final fallback = AppColors.of(context).foregroundMuted;
    return StatsSectionBody(
      children: [
        Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            const StatsHeading('Tokens over time'),
            StatsDimensionControl(
              selected: _dimension,
              onChanged: (next) => setState(() => _dimension = next),
            ),
            const SizedBox(height: 12),
            StackedBarTimeSeries(
              series: series,
              granularity: usage.range.granularity,
              totalLabel: 'tokens',
            ),
          ],
        ),
        Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            StatsHeading(
              'By ${_dimension.label.toLowerCase()}',
              trailing: breakdown.isEmpty
                  ? null
                  : '${breakdown.length} ${_dimension.label.toLowerCase()}'
                        '${breakdown.length == 1 ? '' : 's'}',
            ),
            if (breakdown.isEmpty)
              const StatsEmptyCard(
                glyph: CanopyGlyph.chipSimple,
                message: 'No token usage for this range.',
              )
            else
              StatsShareList(
                rows: [
                  for (final row in breakdown)
                    (
                      label: row.key,
                      value: row.total,
                      valueLabel: formatCompact(row.total),
                      detail:
                          '${formatCompact(row.inputTokens)} in · '
                          '${formatCompact(row.outputTokens)} out',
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
