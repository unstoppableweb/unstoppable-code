import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/pressable/canopy_pressable.dart';
import 'package:mobile/data/protocol/generated/usage.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/format.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/features/stats/stats_aggregation.dart';
import 'package:mobile/ui/features/stats/views/widgets/stacked_bar_time_series.dart';
import 'package:mobile/ui/features/stats/views/widgets/stats_palette.dart';
import 'package:mobile/ui/features/stats/views/widgets/stats_section.dart';

/// Team impact over time, stacked per person, then the leaderboard: one row
/// per person by impact, in their chart color, opening to their details.
class TeamImpactTab extends StatelessWidget {
  const TeamImpactTab({super.key, required this.usage});

  final TeamUsageResponse usage;

  @override
  Widget build(BuildContext context) {
    if (usage.byUser.isEmpty) {
      return const StatsEmptyCard(
        glyph: CanopyGlyph.userGroup,
        message: 'No attributed usage for this range.',
      );
    }
    final series = foldTopKeys(
      pivotBuckets<TelemetryImpactBucket>(
        usage.impactByUser,
        (b) => b.bucketStartIso,
        (b) => b.key,
        (b) => b.impactScore.toDouble(),
        usage.range,
      ),
    );
    final rows = [...usage.byUser]
      ..sort((a, b) => b.impactScore.compareTo(a.impactScore));
    final brightness = Theme.of(context).brightness;
    final fallback = AppColors.of(context).foregroundSecondary;
    return StatsSectionBody(
      children: [
        Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            const StatsHeading('Impact over time'),
            StackedBarTimeSeries(
              series: series,
              granularity: usage.range.granularity,
              totalLabel: 'impact',
            ),
          ],
        ),
        Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            StatsHeading(
              'Leaderboard',
              trailing:
                  '${rows.length} ${rows.length == 1 ? 'person' : 'people'}',
            ),
            CanopyCard(
              child: Padding(
                padding: const EdgeInsets.symmetric(vertical: 4),
                child: Column(
                  children: [
                    for (final (index, row) in rows.indexed)
                      _LeaderboardRow(
                        key: ValueKey(
                          'stats-leader-${row.userId ?? row.userName ?? index}',
                        ),
                        rank: index + 1,
                        row: row,
                        // Impact buckets are keyed by display name (see
                        // TelemetryImpactBucket.key), so a person matches
                        // their chart segment by name. Someone the chart
                        // doesn't name takes the Others or fallback color.
                        color: statsKeyColor(
                          series,
                          row.userName ?? 'Unknown',
                          brightness,
                          fallback: fallback,
                        ),
                      ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ],
    );
  }
}

class _LeaderboardRow extends StatefulWidget {
  const _LeaderboardRow({
    super.key,
    required this.rank,
    required this.row,
    required this.color,
  });

  final int rank;
  final TelemetryUserLeaderboardRow row;
  final Color color;

  @override
  State<_LeaderboardRow> createState() => _LeaderboardRowState();
}

class _LeaderboardRowState extends State<_LeaderboardRow> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final row = widget.row;
    final name = row.userName ?? 'Unknown';
    final meta = [
      '${formatCount(row.prsMerged)} merged',
      '${formatCount(row.turnCount)} turns',
      formatCurrency(row.totalCostUsd),
    ].join(' · ');
    final reduced = AppMotion.reduced(context);
    final details = _open
        ? Padding(
            padding: const EdgeInsets.fromLTRB(12, 0, 12, 12),
            child: _Details(row: row),
          )
        : const SizedBox(width: double.infinity);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Semantics(
          expanded: _open,
          child: CanopyPressable(
            pressedScale: 0.99,
            onTap: () => setState(() => _open = !_open),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
              child: Row(
                children: [
                  SizedBox(
                    width: 22,
                    child: Text(
                      '${widget.rank}',
                      style: AppTypography.heavy.copyWith(
                        fontSize: 13,
                        color: widget.rank <= 3
                            ? colors.foreground
                            : colors.foregroundMuted,
                        fontFeatures: statsFigures,
                      ),
                    ),
                  ),
                  _Avatar(name: name, color: widget.color),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          name,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: AppTypography.strongTitle.copyWith(
                            fontSize: 14,
                            color: colors.foreground,
                          ),
                        ),
                        Text(
                          meta,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: AppTypography.bodySmall.copyWith(
                            fontSize: 12,
                            height: 16 / 12,
                            color: colors.foregroundSecondary,
                            fontFeatures: statsFigures,
                          ),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(width: 8),
                  Column(
                    crossAxisAlignment: CrossAxisAlignment.end,
                    children: [
                      Text(
                        formatCompact(row.impactScore),
                        style: AppTypography.heavy.copyWith(
                          fontSize: 17,
                          height: 20 / 17,
                          color: colors.foreground,
                          fontFeatures: statsFigures,
                        ),
                      ),
                      Text(
                        'impact',
                        style: AppTypography.bodySmall.copyWith(
                          fontSize: 12,
                          height: 16 / 12,
                          color: colors.foregroundSecondary,
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(width: 4),
                  ExcludeSemantics(
                    child: AnimatedRotation(
                      turns: _open ? 0.5 : 0,
                      duration: reduced ? Duration.zero : AppMotion.standard,
                      curve: AppMotion.ease,
                      child: CanopyIcon(
                        glyph: CanopyGlyph.chevronDownSmall,
                        size: 18,
                        tint: colors.foregroundMuted,
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
        if (reduced)
          details
        else
          AnimatedSize(
            duration: AppMotion.standard,
            curve: AppMotion.ease,
            alignment: Alignment.topCenter,
            child: details,
          ),
      ],
    );
  }
}

/// A person's initials on a wash of their chart color.
class _Avatar extends StatelessWidget {
  const _Avatar({required this.name, required this.color});

  final String name;
  final Color color;

  @override
  Widget build(BuildContext context) => ExcludeSemantics(
    child: DecoratedBox(
      decoration: ShapeDecoration(
        color: statsWash(context, color),
        shape: const CircleBorder(),
      ),
      child: SizedBox.square(
        dimension: 36,
        child: Center(
          child: Text(
            initialsOf(name),
            style: AppTypography.heavy.copyWith(
              fontSize: 13,
              height: 16 / 13,
              color: color,
            ),
          ),
        ),
      ),
    ),
  );
}

/// Up to two initials from [name]'s words.
String initialsOf(String name) {
  final words = name.trim().split(RegExp(r'\s+')).where((w) => w.isNotEmpty);
  return words.take(2).map((w) => w.characters.first.toUpperCase()).join();
}

class _Details extends StatelessWidget {
  const _Details({required this.row});

  final TelemetryUserLeaderboardRow row;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final facts = [
      ('PRs opened', formatCount(row.prsCreated)),
      ('PRs merged', formatCount(row.prsMerged)),
      ('Merge rate', formatPercent(row.prsMerged, row.prsCreated)),
      ('Worktrees', formatCount(row.worktreesCreated)),
      ('Plans implemented', formatCount(row.plansImplemented)),
      ('Lines changed', formatCompact(row.linesChanged)),
      (
        'Avg cycle time',
        row.avgCycleTimeMs > 0 ? formatDuration(row.avgCycleTimeMs) : '—',
      ),
      ('Check pass rate', formatPercent(row.checksPassing, row.checksDecided)),
      ('Avg PR size', row.avgPrSize > 0 ? formatCount(row.avgPrSize) : '—'),
      ('Tokens', formatCompact(row.inputTokens + row.outputTokens)),
      ('Ticket-linked', formatPercent(row.prsWithTicket, row.prsCreated)),
      (
        'Cost per PR',
        row.prsMerged > 0
            ? formatCurrency(row.totalCostUsd / row.prsMerged)
            : '—',
      ),
    ];
    return DecoratedBox(
      decoration: BoxDecoration(
        color: colors['bg-muted'],
        borderRadius: BorderRadius.circular(AppRadii.lg),
      ),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
        child: LayoutBuilder(
          builder: (context, constraints) {
            final width = (constraints.maxWidth - 16) / 2;
            return Wrap(
              spacing: 16,
              runSpacing: 12,
              children: [
                for (final (label, value) in facts)
                  SizedBox(
                    width: width,
                    child: MergeSemantics(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            label,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: AppTypography.bodySmall.copyWith(
                              fontSize: 12,
                              height: 16 / 12,
                              color: colors.foregroundSecondary,
                            ),
                          ),
                          Text(
                            value,
                            style: AppTypography.strong.copyWith(
                              fontSize: 15,
                              height: 20 / 15,
                              color: colors.foreground,
                              fontFeatures: statsFigures,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
              ],
            );
          },
        ),
      ),
    );
  }
}
