import 'package:flutter/material.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

/// The empty draft's placeholder while it offers a next prompt suggestion:
/// the suggestion, then how to use it. Phones have no Tab key, so the hint
/// names the space that fills it in rather than the desktop's Tab cap.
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
        // A short suggestion keeps the instruction on its line; a long one
        // is cut at three lines and the instruction follows, always shown.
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
