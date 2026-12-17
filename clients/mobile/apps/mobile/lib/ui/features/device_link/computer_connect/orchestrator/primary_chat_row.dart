import 'package:computer_connect_core/computer_connect_core.dart'
    show BotGlyphView;
import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/chat/widgets/pending_question_indicator.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/orchestrator_glyph.dart';
import 'package:mobile/ui/core/typography.dart';

/// The Orchestrator's Primary chat, pinned above its Tasks: the one chat
/// Home's composer always sends to, as on the desktop's Orchestrator page.
class OrchestratorPrimaryChatRow extends StatelessWidget {
  const OrchestratorPrimaryChatRow({
    super.key,
    required this.name,
    required this.waitingOnYou,
    required this.onTap,
    this.avatar,
  });

  /// The Orchestrator's name on this computer.
  final String name;

  /// The avatar picked for it on this computer (CAN-10020), drawn in place
  /// of its mark; null for the mark.
  final BotGlyphView? avatar;

  /// The chat has a question waiting for an answer.
  final bool waitingOnYou;

  /// Null while the chat can't open.
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final accent = theme.colorScheme.primary;
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 4),
      child: Material(
        color: theme.colorScheme.surfaceContainerLow,
        borderRadius: BorderRadius.circular(12),
        child: InkWell(
          key: const ValueKey('app-advisor-primary-chat'),
          onTap: onTap,
          borderRadius: BorderRadius.circular(12),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(10, 10, 8, 10),
            child: Row(
              spacing: 10,
              children: [
                // Round like the avatar it stands in for, so a picture
                // loading or failing keeps the same silhouette.
                OrchestratorGlyph(
                  avatar: avatar,
                  size: 36,
                  fallback: Container(
                    width: 36,
                    height: 36,
                    decoration: BoxDecoration(
                      color: accent.withValues(alpha: 0.18),
                      shape: BoxShape.circle,
                    ),
                    child: Center(
                      child: CanopyIcon(
                        glyph: CanopyGlyph.orbit,
                        size: 20,
                        tint: accent,
                      ),
                    ),
                  ),
                ),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: theme.textTheme.titleSmall?.copyWith(
                          fontWeight: AppTypography.emphasisWeight,
                          fontVariations: AppTypography.emphasisVariations,
                        ),
                      ),
                      Text(
                        'Primary chat',
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: theme.colorScheme.onSurfaceVariant,
                        ),
                      ),
                    ],
                  ),
                ),
                if (waitingOnYou) const PendingQuestionIndicator(size: 16),
                CanopyIcon(
                  glyph: CanopyGlyph.chevronRightMedium,
                  size: 20,
                  tint: theme.colorScheme.onSurfaceVariant,
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// The label over the Orchestrator's Tasks when its Primary chat is pinned
/// above them.
class OrchestratorTasksLabel extends StatelessWidget {
  const OrchestratorTasksLabel({super.key});

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.fromLTRB(16, 16, 16, 4),
    child: Text(
      'Tasks',
      style: Theme.of(context).textTheme.labelMedium?.copyWith(
        color: AppColors.of(context).foregroundSecondary,
        fontWeight: AppTypography.emphasisWeight,
        fontVariations: AppTypography.emphasisVariations,
      ),
    ),
  );
}
