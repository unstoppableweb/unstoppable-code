import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/format.dart';
import 'package:mobile/ui/core/navigation/home_recent_chats.dart';
import 'package:mobile/ui/core/typography.dart';

/// A recent chat waiting on the person (a question to answer or a tool call
/// to approve), lifted above Recent on a card with the warning edge. The
/// card and its Answer button both open the chat.
class HomeNeedsYouCard extends StatelessWidget {
  const HomeNeedsYouCard({super.key, required this.chat, required this.onOpen});

  final HomeRecentChat chat;
  final VoidCallback onOpen;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final warning = colors['fg-attention'];
    final secondary = AppTypography.bodySmall.copyWith(
      color: colors.foregroundSecondary,
    );
    final subtitle = chat.subtitle;
    final activityAt = chat.activityAt;
    return CanopyCard(
      key: ValueKey('home-needs-you-${chat.key}'),
      edge: colors['line-attention'],
      onTap: onOpen,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 14, 12, 12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              spacing: 6,
              children: [
                ExcludeSemantics(
                  child: CanopyIcon(
                    glyph: CanopyGlyph.circleQuestionmark,
                    size: 16,
                    tint: warning,
                  ),
                ),
                Expanded(
                  child: Text(
                    'NEEDS YOU',
                    semanticsLabel: 'Needs you',
                    style: AppTypography.overline.copyWith(color: warning),
                  ),
                ),
                if (activityAt != null)
                  Text(
                    formatRelativeDate(activityAt),
                    style: secondary.copyWith(
                      fontSize: 12,
                      fontFeatures: [
                        ...AppTypography.features,
                        const FontFeature.tabularFigures(),
                      ],
                    ),
                  ),
              ],
            ),
            const SizedBox(height: 8),
            Text(
              chat.title,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: AppTypography.strongTitle.copyWith(
                fontSize: 16,
                height: 22 / 16,
                color: colors.foreground,
              ),
            ),
            Row(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                Expanded(
                  child: subtitle == null
                      ? const SizedBox.shrink()
                      : Text(
                          subtitle,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: secondary,
                        ),
                ),
                const SizedBox(width: 12),
                // The whole card is the screen reader's one button; Answer
                // is its visible target, with the card's haptic.
                ExcludeSemantics(
                  child: TextButton(
                    key: ValueKey('home-needs-you-answer-${chat.key}'),
                    onPressed: () {
                      unawaited(AppHaptic.selection.play());
                      onOpen();
                    },
                    style: TextButton.styleFrom(
                      backgroundColor: colors['bg-attention-muted'],
                      foregroundColor: warning,
                      shape: const StadiumBorder(),
                      minimumSize: const Size(72, 36),
                      padding: const EdgeInsets.symmetric(horizontal: 16),
                      tapTargetSize: MaterialTapTargetSize.padded,
                      textStyle: AppTypography.strong.copyWith(
                        fontSize: 14,
                        height: 20 / 14,
                      ),
                    ),
                    child: const Text('Answer'),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}
