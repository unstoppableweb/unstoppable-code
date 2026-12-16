import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/data/protocol/generated/usage.dart';
import 'package:mobile/ui/core/format.dart';
import 'package:mobile/ui/features/stats/stats_aggregation.dart';
import 'package:mobile/ui/features/stats/views/widgets/stats_palette.dart';
import 'package:mobile/ui/features/stats/views/widgets/stats_section.dart';
import 'package:mobile/ui/features/stats/views/widgets/stats_share_list.dart';

/// Tool calls by category, largest first, each with its share of the calls.
class ToolsTab extends StatelessWidget {
  const ToolsTab({super.key, required this.usage});

  final TeamUsageResponse usage;

  @override
  Widget build(BuildContext context) {
    final sorted = [...usage.toolCategoryTotals]
      ..sort((a, b) => b.total.compareTo(a.total));
    if (sorted.isEmpty) {
      return const StatsEmptyCard(
        glyph: CanopyGlyph.hammer2,
        message: 'No tool usage for this range.',
      );
    }
    final total = sorted.fold<num>(0, (sum, row) => sum + row.total);
    final brightness = Theme.of(context).brightness;
    return StatsSectionBody(
      children: [
        Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            StatsHeading(
              'Tool calls by category',
              trailing: '${formatCount(total)} calls',
            ),
            StatsShareList(
              rows: [
                for (final (index, row) in sorted.indexed)
                  (
                    label: toolCategoryLabel(row.toolCategory),
                    value: row.total.toDouble(),
                    valueLabel: formatCount(row.total),
                    detail: '${formatPercent(row.total, total)} of calls',
                    color: statsSeriesColor(index, brightness),
                  ),
              ],
            ),
          ],
        ),
      ],
    );
  }
}
