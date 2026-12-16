import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/data/protocol/generated/usage.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/format.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/features/stats/views/widgets/stats_palette.dart';
import 'package:mobile/ui/features/stats/views/widgets/stats_section.dart';

/// The glyph for a server headline card, by its stable key.
CanopyGlyph headlineGlyph(String key) => switch (key) {
  'totalCostUsd' => CanopyGlyph.dollar,
  'totalTokens' => CanopyGlyph.chipSimple,
  'turns' => CanopyGlyph.bubbles,
  'worktrees' => CanopyGlyph.branch,
  'plans' => CanopyGlyph.planning,
  'pullRequests' => CanopyGlyph.pullRequest,
  _ => CanopyGlyph.chart4,
};

/// The leading headline card, full width: its value large, its change from
/// the previous range, and a sparkline of the range when one backs it.
class StatsHeroMetric extends StatelessWidget {
  const StatsHeroMetric({super.key, required this.card, this.series});

  final TelemetryHeadlineCard card;
  final List<double>? series;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final series = this.series;
    return CanopyCard(
      child: MergeSemantics(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(18, 16, 18, 18),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  _MetricGlyph(glyph: headlineGlyph(card.key)),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      card.label.toUpperCase(),
                      semanticsLabel: card.label,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: AppTypography.overline.copyWith(
                        color: colors.foregroundSecondary,
                      ),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 14),
              FittedBox(
                fit: BoxFit.scaleDown,
                alignment: AlignmentDirectional.centerStart,
                child: Text(
                  formatHeadlineValue(card.value, card.unit),
                  style: AppTypography.heavy.copyWith(
                    fontSize: 40,
                    height: 44 / 40,
                    letterSpacing: -1.2,
                    color: colors.foreground,
                    fontFeatures: statsFigures,
                  ),
                ),
              ),
              const SizedBox(height: 8),
              _TrendLine(card: card, long: true),
              if (series != null) ...[
                const SizedBox(height: 18),
                SizedBox(
                  height: 56,
                  child: StatsSparkline(
                    values: series,
                    color: statsSeriesColor(0, Theme.of(context).brightness),
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

/// A headline card in the Overview grid: glyph, value, label and change.
class StatsMetricTile extends StatelessWidget {
  const StatsMetricTile({super.key, required this.card});

  final TelemetryHeadlineCard card;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return CanopyCard(
      child: MergeSemantics(
        child: Padding(
          padding: const EdgeInsets.all(14),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              _MetricGlyph(glyph: headlineGlyph(card.key)),
              const SizedBox(height: 14),
              FittedBox(
                fit: BoxFit.scaleDown,
                alignment: AlignmentDirectional.centerStart,
                child: Text(
                  formatHeadlineValue(card.value, card.unit),
                  style: AppTypography.heavy.copyWith(
                    fontSize: 26,
                    height: 32 / 26,
                    letterSpacing: -0.6,
                    color: colors.foreground,
                    fontFeatures: statsFigures,
                  ),
                ),
              ),
              Text(
                card.label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: AppTypography.bodySmall.copyWith(
                  color: colors.foregroundSecondary,
                ),
              ),
              const Spacer(),
              const SizedBox(height: 10),
              _TrendLine(card: card, long: false),
            ],
          ),
        ),
      ),
    );
  }
}

/// A headline's 32px glyph tile, a neutral wash like settings rows: the
/// metrics are not categories, so they take no color of their own.
class _MetricGlyph extends StatelessWidget {
  const _MetricGlyph({required this.glyph});

  final CanopyGlyph glyph;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final dark = Theme.of(context).brightness == Brightness.dark;
    return ExcludeSemantics(
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: colors.foreground.withValues(alpha: dark ? 0.12 : 0.07),
          borderRadius: BorderRadius.circular(AppRadii.md + 1),
        ),
        child: SizedBox.square(
          dimension: 32,
          child: Center(
            child: CanopyIcon(glyph: glyph, size: 18, tint: colors.foreground),
          ),
        ),
      ),
    );
  }
}

/// A headline's change from the previous range as a neutral pill: whether
/// up is good depends on the metric, so the direction carries no color.
class _TrendLine extends StatelessWidget {
  const _TrendLine({required this.card, required this.long});

  final TelemetryHeadlineCard card;

  /// Adds "vs previous period" after the pill.
  final bool long;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final trend = formatTrend(card.value, card.previousValue);
    final previous = card.previousValue;
    if (trend == null || previous == null) {
      return Text(
        'No earlier data',
        style: AppTypography.bodySmall.copyWith(
          fontSize: 12,
          height: 20 / 12,
          color: colors.foregroundMuted,
        ),
      );
    }
    final glyph = card.value > previous
        ? CanopyGlyph.arrowUpRight
        : card.value < previous
        ? CanopyGlyph.arrowDownRight
        : null;
    return Wrap(
      spacing: 8,
      runSpacing: 4,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        StatsPill(
          label: trend,
          glyph: glyph,
          fill: colors['bg-muted'],
          ink: colors.foreground,
        ),
        if (long)
          Text(
            'vs previous period',
            style: AppTypography.bodySmall.copyWith(
              fontSize: 12,
              color: colors.foregroundSecondary,
            ),
          ),
      ],
    );
  }
}

/// A bar per value, scaled to the largest, the latest in full [color] and
/// the rest a step back so the shape reads before the detail.
class StatsSparkline extends StatelessWidget {
  const StatsSparkline({super.key, required this.values, required this.color});

  final List<double> values;
  final Color color;

  @override
  Widget build(BuildContext context) => ExcludeSemantics(
    child: CustomPaint(
      size: Size.infinite,
      painter: _SparklinePainter(
        values: values,
        color: color,
        track: AppColors.of(context)['bg-muted'],
      ),
    ),
  );
}

class _SparklinePainter extends CustomPainter {
  _SparklinePainter({
    required this.values,
    required this.color,
    required this.track,
  });

  final List<double> values;
  final Color color, track;

  @override
  void paint(Canvas canvas, Size size) {
    if (values.isEmpty) return;
    final max = values.fold<double>(0, (max, v) => v > max ? v : max);
    final slot = size.width / values.length;
    final gap = (slot * 0.28).clamp(1.5, 6.0);
    final width = slot - gap;
    final radius = Radius.circular((width / 2).clamp(1.0, 4.0));
    for (var i = 0; i < values.length; i++) {
      final share = max <= 0 ? 0.0 : values[i] / max;
      // Empty buckets keep a stub on the track so the range stays legible.
      final height = (size.height * share).clamp(3.0, size.height);
      final left = i * slot + gap / 2;
      final rect = RRect.fromRectAndCorners(
        Rect.fromLTWH(left, size.height - height, width, height),
        topLeft: radius,
        topRight: radius,
        bottomLeft: radius,
        bottomRight: radius,
      );
      final last = i == values.length - 1;
      canvas.drawRRect(
        rect,
        Paint()
          ..color = share <= 0
              ? track
              : last
              ? color
              : color.withValues(alpha: 0.45),
      );
    }
  }

  @override
  bool shouldRepaint(_SparklinePainter old) =>
      old.values != values || old.color != color || old.track != track;
}
