import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/shimmer/shimmer_text.dart';
import 'package:mobile/core/design-system/spinner/canopy_working_dots.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

/// The agent's live status line in a transcript: the shared
/// [CanopyWorkingDots] in the accent, as Home's working rows draw them, beside
/// shimmering words ("Thinking"). It keeps one fixed height whatever it says,
/// so the transcript above it never jumps as the status comes and goes.
/// Under Reduce Motion the dots hold still and the words read plainly.
class WorkingIndicator extends StatelessWidget {
  const WorkingIndicator({super.key, this.label = 'Thinking'});

  final String label;

  /// One line of `bodySmall` with room for the dots.
  static const double height = 24;

  @override
  Widget build(BuildContext context) => SizedBox(
    height: height,
    child: Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        // The words say what the dots show; screen readers hear them once.
        ExcludeSemantics(
          child: CanopyWorkingDots(color: AppColors.of(context).accent),
        ),
        const SizedBox(width: 8),
        Flexible(child: ShimmerText(label, style: AppTypography.bodySmall)),
      ],
    ),
  );
}
