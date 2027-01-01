import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/pressable/canopy_pressable.dart';
import 'package:mobile/core/design-system/skeleton/canopy_skeleton.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/format.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/workspaces/project_tint.dart';
import 'package:mobile/ui/core/orchestrator_glyph.dart';
import 'package:mobile/ui/core/orchestrator_name.dart';
import 'home_recent_chat_row.dart';
import 'home_recent_chats.dart';

class HomeRecentCardRow extends StatelessWidget {
  const HomeRecentCardRow({required this.entry, this.onTap, super.key});

  final HomeRecentChat entry;
  final VoidCallback? onTap;

  static const double _verticalPadding = 12;
  static const double tileSize = 36;
  static const double horizontalPadding = 12;

  static const double textInset = horizontalPadding + tileSize + 12;

  static double heightOf(BuildContext context) {
    final scaler = MediaQuery.textScalerOf(context);
    double line(TextStyle style) =>
        scaler.scale(style.fontSize!) * style.height!;
    return math.max(
          tileSize,
          line(titleStyle) + 2 + line(AppTypography.bodySmall),
        ) +
        2 * _verticalPadding;
  }

  static final titleStyle = AppTypography.emphasis.copyWith(
    fontSize: 15,
    height: 20 / 15,
  );

  static String _kindLabel(HomeRecentChat entry) => switch (entry.kind) {
    RecentChatKind.worktree => 'Worktree chat',
    RecentChatKind.cowork => 'Cowork chat',
    RecentChatKind.orchestrator =>
      '${orchestratorDisplayName(entry.locationLabel)} chat',
    null => 'Chat',
  };

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final unread = entry.attention == RecentChatAttention.unread;
    final subtitle = entry.subtitle;
    final activityAt = entry.activityAt;
    final secondary = AppTypography.bodySmall.copyWith(
      color: colors.foregroundSecondary,
    );
    return CanopyPressable(
      onTap: onTap,
      pressedScale: 0.99,
      child: SizedBox(
        height: heightOf(context),
        child: Padding(
          padding: const EdgeInsets.symmetric(
            horizontal: horizontalPadding,
            vertical: _verticalPadding,
          ),
          child: Row(
            spacing: 12,
            children: [
              Semantics(
                label: '${_kindLabel(entry)} on ${entry.computerName}',
                child: CanopySkeletonBlock(
                  radius: tileSize * 0.31,
                  child: _KindTile(entry: entry),
                ),
              ),
              Expanded(
                child: Column(
                  mainAxisAlignment: MainAxisAlignment.center,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  spacing: 2,
                  children: [
                    Text(
                      entry.title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: (unread ? AppTypography.strongTitle : titleStyle)
                          .copyWith(color: colors.foreground),
                    ),
                    if (subtitle != null)
                      Text(
                        subtitle,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: secondary,
                      ),
                  ],
                ),
              ),
              Column(
                mainAxisAlignment: MainAxisAlignment.center,
                crossAxisAlignment: CrossAxisAlignment.end,
                spacing: 6,
                children: [
                  if (activityAt != null)
                    Text(
                      formatRelativeDate(activityAt),
                      maxLines: 1,
                      style: secondary.copyWith(
                        fontSize: 12,
                        fontFeatures: [
                          ...AppTypography.features,
                          const FontFeature.tabularFigures(),
                        ],
                      ),
                    ),
                  _AttentionMark(attention: entry.attention),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _KindTile extends StatelessWidget {
  const _KindTile({required this.entry});
  final HomeRecentChat entry;

  @override
  Widget build(BuildContext context) {
    if (entry.kind == RecentChatKind.orchestrator || entry.avatar != null) {
      return OrchestratorAvatar(
        avatar: entry.avatar,
        size: HomeRecentCardRow.tileSize,
      );
    }
    return ProjectGlyphTile(
      glyph: recentChatGlyph(entry.kind),
      tint: ProjectTint.of(context, entry.projectColor),
      size: HomeRecentCardRow.tileSize,
    );
  }
}

class _AttentionMark extends StatelessWidget {
  const _AttentionMark({required this.attention});
  final RecentChatAttention attention;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final (color, label) = switch (attention) {
      RecentChatAttention.none => (null, null),
      RecentChatAttention.unread => (colors['fg-accent'], 'Unread'),
      RecentChatAttention.awaitingAnswer => (
        colors['fg-attention'],
        'Needs you',
      ),
    };
    const dot = SizedBox.square(dimension: 8);
    if (color == null) return dot;
    return Tooltip(
      message: label,
      child: Semantics(
        label: label,
        child: DecoratedBox(
          decoration: BoxDecoration(color: color, shape: BoxShape.circle),
          child: dot,
        ),
      ),
    );
  }
}
