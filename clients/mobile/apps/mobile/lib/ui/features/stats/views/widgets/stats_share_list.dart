import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/features/stats/views/widgets/stats_section.dart';

/// One row of a [StatsShareList].
typedef StatsShare = ({
  String label,
  double value,
  String valueLabel,
  String? detail,
  Color color,
});

/// A ranked breakdown in a card: each row's name in its chart color, its
/// value, an optional detail line and a bar showing its share of the
/// largest row, so the ranking reads at a glance.
class StatsShareList extends StatelessWidget {
  const StatsShareList({super.key, required this.rows});

  /// Largest first.
  final List<StatsShare> rows;

  @override
  Widget build(BuildContext context) {
    final max = rows.fold<double>(
      0,
      (max, row) => row.value > max ? row.value : max,
    );
    return CanopyCard(
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 6),
        child: Column(
          children: [
            for (final row in rows)
              _ShareRow(row: row, share: max <= 0 ? 0 : row.value / max),
          ],
        ),
      ),
    );
  }
}

class _ShareRow extends StatelessWidget {
  const _ShareRow({required this.row, required this.share});

  final StatsShare row;
  final double share;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final detail = row.detail;
    return MergeSemantics(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 10, 16, 10),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                DecoratedBox(
                  decoration: BoxDecoration(
                    color: row.color,
                    borderRadius: BorderRadius.circular(3),
                  ),
                  child: const SizedBox.square(dimension: 10),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Text(
                    row.label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: AppTypography.strong.copyWith(
                      fontSize: 14,
                      height: 20 / 14,
                      color: colors.foreground,
                    ),
                  ),
                ),
                const SizedBox(width: 12),
                Text(
                  row.valueLabel,
                  style: AppTypography.strong.copyWith(
                    fontSize: 14,
                    height: 20 / 14,
                    color: colors.foreground,
                    fontFeatures: statsFigures,
                  ),
                ),
              ],
            ),
            if (detail != null)
              Padding(
                padding: const EdgeInsets.only(left: 20, top: 2),
                child: Text(
                  detail,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: AppTypography.bodySmall.copyWith(
                    fontSize: 12,
                    height: 16 / 12,
                    color: colors.foregroundSecondary,
                    fontFeatures: statsFigures,
                  ),
                ),
              ),
            Padding(
              padding: const EdgeInsets.only(left: 20, top: 8),
              child: StatsShareBar(share: share, color: row.color),
            ),
          ],
        ),
      ),
    );
  }
}

/// A rounded track with [share] of it filled in [color].
class StatsShareBar extends StatelessWidget {
  const StatsShareBar({
    super.key,
    required this.share,
    required this.color,
    this.height = 4,
  });

  final double share;
  final Color color;
  final double height;

  @override
  Widget build(BuildContext context) => ClipRRect(
    borderRadius: BorderRadius.circular(height / 2),
    child: SizedBox(
      height: height,
      child: Stack(
        fit: StackFit.expand,
        children: [
          ColoredBox(color: AppColors.of(context)['bg-muted']),
          FractionallySizedBox(
            alignment: AlignmentDirectional.centerStart,
            widthFactor: share.clamp(0.0, 1.0),
            child: DecoratedBox(
              decoration: BoxDecoration(
                color: color,
                borderRadius: BorderRadius.circular(height / 2),
              ),
            ),
          ),
        ],
      ),
    ),
  );
}
