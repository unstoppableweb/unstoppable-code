import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/data/protocol/generated/usage.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/format.dart';
import 'package:mobile/ui/core/status_colors.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/features/stats/stats_aggregation.dart';
import 'package:mobile/ui/features/stats/views/widgets/stats_section.dart';
import 'package:mobile/ui/features/stats/views/widgets/stats_share_list.dart';

/// Pipelines by run count, largest first: each with its type, its runs as
/// a share of the busiest pipeline, and its agent time, cost and tokens.
class PipelinesTab extends StatelessWidget {
  const PipelinesTab({super.key, required this.usage});

  final TeamUsageResponse usage;

  @override
  Widget build(BuildContext context) {
    if (usage.pipelines.isEmpty) {
      return const StatsEmptyCard(
        glyph: CanopyGlyph.workflows,
        message: 'No pipeline runs for this range.',
      );
    }
    final sorted = [...usage.pipelines]
      ..sort((a, b) => b.runCount.compareTo(a.runCount));
    final runs = sorted.fold<num>(0, (sum, p) => sum + p.runCount);
    final busiest = sorted.first.runCount;
    return StatsSectionBody(
      children: [
        Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            StatsHeading('Pipelines', trailing: '${formatCount(runs)} runs'),
            CanopyCard(
              child: Padding(
                padding: const EdgeInsets.symmetric(vertical: 6),
                child: Column(
                  children: [
                    for (final pipeline in sorted)
                      _PipelineRow(
                        pipeline: pipeline,
                        share: busiest <= 0 ? 0 : pipeline.runCount / busiest,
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

class _PipelineRow extends StatelessWidget {
  const _PipelineRow({required this.pipeline, required this.share});

  final TelemetryPipelineUsage pipeline;
  final double share;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final (typeLabel, ink) = _typeOf(
      context,
      classifyPipelineType(pipeline.clientPipelineId),
    );
    final summary = [
      formatDuration(pipeline.agentTimeMs),
      formatCurrency(pipeline.totalCostUsd),
      '${formatCompact(pipeline.inputTokens + pipeline.outputTokens)} tokens',
    ].join(' · ');
    return MergeSemantics(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(12, 10, 16, 12),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            ExcludeSemantics(
              child: DecoratedBox(
                decoration: BoxDecoration(
                  color: statsWash(context, ink),
                  borderRadius: BorderRadius.circular(AppRadii.md + 1),
                ),
                child: SizedBox.square(
                  dimension: 32,
                  child: Center(
                    child: CanopyIcon(
                      glyph: CanopyGlyph.workflows,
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
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    children: [
                      Flexible(
                        child: Text(
                          pipeline.pipelineName ?? pipeline.clientPipelineId,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: AppTypography.strong.copyWith(
                            fontSize: 14,
                            height: 20 / 14,
                            color: colors.foreground,
                          ),
                        ),
                      ),
                      const SizedBox(width: 8),
                      StatsPill(
                        label: typeLabel,
                        fill: statsWash(context, ink),
                        ink: ink,
                      ),
                    ],
                  ),
                  const SizedBox(height: 2),
                  Text(
                    summary,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: AppTypography.bodySmall.copyWith(
                      fontSize: 12,
                      height: 16 / 12,
                      color: colors.foregroundSecondary,
                      fontFeatures: statsFigures,
                    ),
                  ),
                  const SizedBox(height: 8),
                  StatsShareBar(share: share, color: ink),
                ],
              ),
            ),
            const SizedBox(width: 12),
            Column(
              crossAxisAlignment: CrossAxisAlignment.end,
              children: [
                Text(
                  formatCount(pipeline.runCount),
                  style: AppTypography.heavy.copyWith(
                    fontSize: 17,
                    height: 20 / 17,
                    color: colors.foreground,
                    fontFeatures: statsFigures,
                  ),
                ),
                Text(
                  pipeline.runCount == 1 ? 'run' : 'runs',
                  style: AppTypography.bodySmall.copyWith(
                    fontSize: 12,
                    height: 16 / 12,
                    color: colors.foregroundSecondary,
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  /// A pipeline type's label and ink. Project takes the active role so it
  /// stays distinct from Private's neutral grey.
  static (String, Color) _typeOf(BuildContext context, PipelineUsageType type) {
    final status = StatusColors.of(context);
    return switch (type) {
      PipelineUsageType.bundled => ('Bundled', status.accent),
      PipelineUsageType.shared => ('Shared', status.special),
      PipelineUsageType.project => ('Project', status.active),
      PipelineUsageType.private => ('Private', status.neutral),
    };
  }
}
