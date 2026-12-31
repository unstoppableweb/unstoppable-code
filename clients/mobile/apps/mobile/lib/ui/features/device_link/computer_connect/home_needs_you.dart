import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/format.dart';
import 'package:mobile/ui/core/navigation/home_decisions_destination.dart';
import 'package:mobile/ui/core/navigation/home_recent_chats.dart';
import 'package:mobile/ui/core/typography.dart';

class HomeNeedsYouCard extends StatelessWidget {
  HomeNeedsYouCard.chat({
    super.key,
    required HomeRecentChat chat,
    required this.onOpen,
  }) : id = chat.key,
       label = 'Needs you',
       glyph = CanopyGlyph.circleQuestionmark,
       title = chat.title,
       subtitle = chat.subtitle,
       at = chat.activityAt;

  HomeNeedsYouCard.decision({
    super.key,
    required HomeDecision decision,
    required this.onOpen,
  }) : id = decision.id,
       label = 'Decision',
       glyph = CanopyGlyph.squareChecklist,
       title = decision.title,
       subtitle = decision.botName,
       at = decision.openedAt;

  final String id;
  final String label;
  final CanopyGlyph glyph;
  final String title;
  final String? subtitle;
  final DateTime? at;
  final VoidCallback onOpen;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final warning = colors['fg-attention'];
    final secondary = AppTypography.bodySmall.copyWith(
      color: colors.foregroundSecondary,
    );
    final subtitle = this.subtitle;
    final at = this.at;
    return CanopyCard(
      key: ValueKey('home-needs-you-$id'),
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
                  child: CanopyIcon(glyph: glyph, size: 16, tint: warning),
                ),
                Expanded(
                  child: Text(
                    label.toUpperCase(),
                    semanticsLabel: label,
                    style: AppTypography.overline.copyWith(color: warning),
                  ),
                ),
                if (at != null)
                  Text(
                    formatRelativeDate(at),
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
              title,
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
                ExcludeSemantics(
                  child: TextButton(
                    key: ValueKey('home-needs-you-answer-$id'),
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
