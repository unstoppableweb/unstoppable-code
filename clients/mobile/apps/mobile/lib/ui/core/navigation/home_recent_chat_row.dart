import 'package:computer_connect_core/computer_connect_core.dart'
    show BotGlyphView;
import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/skeleton/canopy_skeleton.dart';
import 'package:mobile/ui/core/orchestrator_glyph.dart';
import 'package:mobile/ui/core/status_colors.dart';
import 'home_recent_chats.dart';

/// The icon for a chat of [kind].
CanopyGlyph recentChatGlyph(RecentChatKind? kind) => switch (kind) {
  RecentChatKind.worktree => CanopyGlyph.branch,
  RecentChatKind.cowork => CanopyGlyph.folder1,
  RecentChatKind.orchestrator => CanopyGlyph.orbit,
  null => CanopyGlyph.macbook,
};

/// A chat's leading icon: its [avatar] when it has one, else its [kind]'s.
class RecentChatIcon extends StatelessWidget {
  const RecentChatIcon({required this.kind, this.avatar, super.key});

  final RecentChatKind? kind;
  final BotGlyphView? avatar;

  @override
  Widget build(BuildContext context) => switch (avatar) {
    final avatar? => OrchestratorAvatar(avatar: avatar, size: 20),
    null => CanopyIcon(
      glyph: recentChatGlyph(kind),
      size: 20,
      tint: Theme.of(context).colorScheme.onSurfaceVariant,
    ),
  };
}

/// One recent chat: an icon for its kind, its title and an attention dot,
/// then its project or agent on a second line when the entry names one.
class HomeRecentChatRow extends StatelessWidget {
  const HomeRecentChatRow({
    required this.entry,
    this.onTap,
    this.selected = false,
    this.maxLines = 1,
    super.key,
  });

  final HomeRecentChat entry;
  final VoidCallback? onTap;
  final bool selected;
  final int maxLines;

  /// A row with its second line; Home reserves this much for each row so
  /// rows arriving never move what follows.
  static const double height = 56;

  static String _kindLabel(RecentChatKind? kind) => switch (kind) {
    RecentChatKind.worktree => 'Worktree chat',
    RecentChatKind.cowork => 'Cowork chat',
    RecentChatKind.orchestrator => 'Orchestrator chat',
    null => 'Chat',
  };

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colorScheme = theme.colorScheme;
    final status = StatusColors.of(context);
    final (dotColor, dotLabel) = switch (entry.attention) {
      RecentChatAttention.none => (null, null),
      RecentChatAttention.unread => (status.unread, 'Unread'),
      RecentChatAttention.awaitingAnswer => (status.warning, 'Needs you'),
    };
    final subtitle = entry.subtitle;
    return ListTile(
      selected: selected,
      selectedTileColor: colorScheme.surfaceContainerHighest,
      dense: true,
      visualDensity: VisualDensity.compact,
      minTileHeight: subtitle == null ? 44 : height,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
      leading: Semantics(
        label: '${_kindLabel(entry.kind)} on ${entry.computerName}',
        child: CanopySkeletonBlock(
          child: RecentChatIcon(kind: entry.kind, avatar: entry.avatar),
        ),
      ),
      title: Text(
        entry.title,
        maxLines: maxLines,
        overflow: TextOverflow.ellipsis,
        style: theme.textTheme.bodyMedium,
      ),
      subtitle: subtitle == null
          ? null
          : Text(
              subtitle,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: theme.textTheme.bodySmall?.copyWith(
                color: colorScheme.onSurfaceVariant,
              ),
            ),
      trailing: dotColor == null
          ? null
          : Tooltip(
              message: dotLabel,
              child: Semantics(
                label: dotLabel,
                child: Container(
                  width: 8,
                  height: 8,
                  decoration: BoxDecoration(
                    color: dotColor,
                    shape: BoxShape.circle,
                  ),
                ),
              ),
            ),
      onTap: onTap,
    );
  }
}
