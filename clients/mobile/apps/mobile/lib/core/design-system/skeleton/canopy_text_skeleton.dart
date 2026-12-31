import 'package:flutter/material.dart';
import 'package:mobile/ui/core/design_tokens.dart';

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
