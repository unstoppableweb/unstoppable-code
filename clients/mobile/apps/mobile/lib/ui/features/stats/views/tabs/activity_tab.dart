import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/data/protocol/generated/usage.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/format.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/features/stats/stats_aggregation.dart';
import 'package:mobile/ui/features/stats/views/widgets/stats_section.dart';

/// Agent turns by event type, largest first: each type's total, a bar split
/// by status in the operational colors, and each status's count and share.
class ActivityTab extends StatelessWidget {
  const ActivityTab({super.key, required this.usage});

  final TeamUsageResponse usage;

  @override
  Widget build(BuildContext context) {
    final groups = groupEventTypeActivity(usage.eventTypeStatusCounts);
    if (groups.isEmpty) {
      return const StatsEmptyCard(
        glyph: CanopyGlyph.electrocardiogram,
        message: 'No agent activity for this range.',
      );
    }
    final total = groups.fold<double>(0, (sum, group) => sum + group.total);
    return StatsSectionBody(
      children: [
        Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          spacing: 12,
          children: [
            StatsHeading(
              'Turns by event type',
              trailing: '${formatCount(total)} turns',
            ),
            for (final group in groups) _ActivityCard(group: group),
          ],
        ),
      ],
    );
  }
}

class _ActivityCard extends StatelessWidget {
  const _ActivityCard({required this.group});

  final EventTypeActivity group;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return CanopyCard(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.baseline,
              textBaseline: TextBaseline.alphabetic,
              children: [
                Expanded(
                  child: Text(
                    eventTypeLabel(group.eventType),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: AppTypography.strongTitle.copyWith(
                      color: colors.foreground,
                    ),
                  ),
                ),
                Text(
                  formatCount(group.total),
                  style: AppTypography.heavy.copyWith(
                    fontSize: 17,
                    color: colors.foreground,
                    fontFeatures: statsFigures,
                  ),
                ),
              ],
            ),
            const SizedBox(height: 12),
            ExcludeSemantics(child: _StatusBar(group: group)),
            const SizedBox(height: 12),
            for (final row in group.statuses)
              _StatusLine(row: row, total: group.total),
          ],
        ),
      ),
    );
  }
}

/// The group's turns as one rounded bar, a segment per status.
class _StatusBar extends StatelessWidget {
  const _StatusBar({required this.group});

  final EventTypeActivity group;

  @override
  Widget build(BuildContext context) => ClipRRect(
    borderRadius: BorderRadius.circular(AppRadii.full),
    child: SizedBox(
      height: 10,
      child: Row(
        spacing: 2,
        children: [
          for (final row in group.statuses)
            if (row.count > 0)
              Expanded(
                flex: (row.count * 1000 / group.total).round().clamp(1, 1000),
                child: ColoredBox(
                  color: statusToneInk(context, turnStatusTone(row.status)),
                ),
              ),
        ],
      ),
    ),
  );
}

class _StatusLine extends StatelessWidget {
  const _StatusLine({required this.row, required this.total});

  final TelemetryEventStatusCount row;
  final double total;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final style = AppTypography.bodySmall.copyWith(
      color: colors.foregroundSecondary,
      fontFeatures: statsFigures,
    );
    return MergeSemantics(
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 3),
        child: Row(
          children: [
            DecoratedBox(
              decoration: ShapeDecoration(
                color: statusToneInk(context, turnStatusTone(row.status)),
                shape: const CircleBorder(),
              ),
              child: const SizedBox.square(dimension: 8),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: Text(
                turnStatusLabel(row.status),
                style: style.copyWith(color: colors.foreground),
              ),
            ),
            Text(formatCount(row.count), style: style),
            SizedBox(
              width: 48,
              child: Text(
                formatPercent(row.count, total),
                textAlign: TextAlign.right,
                style: style.copyWith(color: colors.foregroundMuted),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
