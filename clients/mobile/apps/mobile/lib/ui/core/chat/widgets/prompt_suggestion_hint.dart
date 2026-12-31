import 'package:flutter/material.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

class PromptSuggestionHint extends StatelessWidget {
  const PromptSuggestionHint({super.key, required this.suggestion});

  final String suggestion;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Semantics(
      key: const ValueKey('composer-prompt-suggestion'),
      label: '$suggestion. Type a space to use this suggestion.',
      child: ExcludeSemantics(
        child: Wrap(
          spacing: 8,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            Text(
              suggestion,
              maxLines: 3,
              overflow: TextOverflow.ellipsis,
              style: AppTypography.bodyLarge.copyWith(
                color: colors.foregroundMuted,
              ),
            ),
            Text(
              'Space to use',
              style: AppTypography.body.copyWith(color: colors.foregroundMuted),
            ),
          ],
        ),
      ),
    );
  }
}
