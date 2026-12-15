import 'package:flutter/material.dart';
import 'package:mobile/ui/core/design_tokens.dart';

/// A measured loading bar for one line of text: [sample] is laid out in
/// [style] but never painted, and the bar fills the box it measures, so the
/// bar is as wide and tall as that text would be.
class CanopyTextSkeleton extends StatelessWidget {
  const CanopyTextSkeleton({super.key, required this.sample, this.style});

  final String sample;
  final TextStyle? style;

  @override
  Widget build(BuildContext context) => DecoratedBox(
    decoration: BoxDecoration(
      color: AppColors.of(context)['bg-muted'],
      borderRadius: BorderRadius.circular(AppRadii.sm),
    ),
    child: ExcludeSemantics(
      child: Opacity(
        opacity: 0,
        child: Text(sample, style: style, maxLines: 1),
      ),
    ),
  );
}
