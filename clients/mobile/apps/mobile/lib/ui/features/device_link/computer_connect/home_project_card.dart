import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/ui/core/dimens.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/workspaces/project_tint.dart';

class HomeProjectCard extends StatelessWidget {
  const HomeProjectCard({
    super.key,
    required this.header,
    required this.accent,
    this.rows,
  });

  final Widget header;

  final Color? accent;

  final List<Widget>? rows;

  static const double _railLeft = 12 + 18 - 1;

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
