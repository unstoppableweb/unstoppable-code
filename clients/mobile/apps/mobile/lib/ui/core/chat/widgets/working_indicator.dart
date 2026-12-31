import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/shimmer/shimmer_text.dart';
import 'package:mobile/core/design-system/spinner/canopy_working_dots.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

class WorkingIndicator extends StatelessWidget {
  const WorkingIndicator({super.key, this.label = 'Thinking'});

  final String label;

  static const double height = 24;

  @override
  Widget build(BuildContext context) => SizedBox(
    height: height,
    child: Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        ExcludeSemantics(
          child: CanopyWorkingDots(color: AppColors.of(context).accent),
        ),
        const SizedBox(width: 8),
        Flexible(child: ShimmerText(label, style: AppTypography.bodySmall)),
      ],
    ),
  );
}
