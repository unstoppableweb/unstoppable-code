import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/ui/core/dimens.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/workspaces/project_tint.dart';

/// One project on Home: its header, and while open its worktree and chat
/// rows in the same card along a thin rail in the project's color.
class HomeProjectCard extends StatelessWidget {
  const HomeProjectCard({
    super.key,
    required this.header,
    required this.accent,
    this.rows,
  });

  final Widget header;

  /// The project's color; null draws the rail in the secondary ink.
  final Color? accent;

  /// Null while the project is closed.
  final List<Widget>? rows;

  /// Where the rail runs: under the center of the header's 36px tile.
  static const double _railLeft = 12 + 18 - 1;

  /// Where the rows start, right of the rail: their 16px inset puts their
  /// titles in the project name's column (12 + 36 + 12).
  static const double _rowsLeft = 12 + 36 + 12 - AppDimens.navRowLeadingInset;

  @override
  Widget build(BuildContext context) {
    final rows = this.rows;
    final tint = ProjectTint.of(context, accent);
    final body = rows == null || rows.isEmpty
        ? const SizedBox(width: double.infinity)
        : Stack(
            children: [
              Positioned(
                left: _railLeft,
                top: 0,
                bottom: 12,
                width: 2,
                child: DecoratedBox(
                  decoration: BoxDecoration(
                    color: tint.ink.withValues(alpha: 0.45),
                    borderRadius: BorderRadius.circular(1),
                  ),
                ),
              ),
              Padding(
                padding: const EdgeInsets.only(left: _rowsLeft, bottom: 8),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: rows,
                ),
              ),
            ],
          );
    return CanopyCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          header,
          // Reduce Motion opens and closes in place.
          if (AppMotion.reduced(context))
            body
          else
            AnimatedSize(
              duration: AppMotion.standard,
              curve: AppMotion.ease,
              alignment: Alignment.topCenter,
              child: body,
            ),
        ],
      ),
    );
  }
}
