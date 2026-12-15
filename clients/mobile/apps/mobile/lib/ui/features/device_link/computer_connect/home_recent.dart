import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/skeleton/canopy_skeleton.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/navigation/home_recent_chat_row.dart';
import 'package:mobile/ui/core/navigation/home_recent_chats.dart';
import 'package:mobile/ui/core/typography.dart';

/// Home's Recent: the selected computer's latest chats of every kind, those
/// that need the person first, with See all for the rest. The rows' space is
/// held from the first frame, whether they are loading or fewer than
/// [homeRecentChatsShown], so nothing below moves when they arrive.
class HomeRecentSection extends StatelessWidget {
  const HomeRecentSection({
    super.key,
    required this.recents,
    required this.contextLabel,
    required this.onOpen,
    required this.onSeeAll,
  });

  final HomeRecentChatsSnapshot recents;

  /// The selected context's name, for the empty state.
  final String contextLabel;
  final ValueChanged<HomeRecentChat> onOpen;

  /// Null while See all has nothing to list.
  final VoidCallback? onSeeAll;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = AppColors.of(context);
    final chats = recents.chats.take(homeRecentChatsShown).toList();
    return Column(
      key: const ValueKey('home-recent'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        SizedBox(
          height: 32,
          child: Row(
            children: [
              Text(
                'Recent',
                style: theme.textTheme.labelSmall?.copyWith(
                  color: colors.foregroundSecondary,
                  fontWeight: AppTypography.emphasisWeight,
                  fontVariations: AppTypography.emphasisVariations,
                ),
              ),
              const Spacer(),
              TextButton(
                key: const ValueKey('home-recent-see-all'),
                onPressed: onSeeAll,
                style: TextButton.styleFrom(
                  visualDensity: VisualDensity.compact,
                  textStyle: theme.textTheme.labelMedium,
                ),
                child: const Text('See all'),
              ),
            ],
          ),
        ),
        SizedBox(
          key: const ValueKey('home-recent-rows'),
          height: homeRecentChatsShown * HomeRecentChatRow.height,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              for (final chat in chats)
                SizedBox(
                  height: HomeRecentChatRow.height,
                  child: HomeRecentChatRow(
                    key: ValueKey('home-recent-${chat.key}'),
                    entry: chat,
                    onTap: () => onOpen(chat),
                  ),
                ),
              if (chats.isEmpty && recents.loading)
                for (var slot = 0; slot < homeRecentChatsShown; slot++)
                  _RecentRowSkeleton(slot)
              else if (chats.isEmpty && recents.connected)
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 12, 16, 0),
                  child: Text(
                    'No recent chats in $contextLabel.',
                    style: theme.textTheme.bodySmall?.copyWith(
                      color: colors.foregroundSecondary,
                    ),
                  ),
                ),
            ],
          ),
        ),
        const SizedBox(height: 12),
      ],
    );
  }
}

/// Sample rows for the loading state, of the lengths real ones have.
const _sampleRows = [
  ('Investigate the mobile connection drops', 'canopy · relay-reconnect'),
  ('Draft release notes', 'Orchestrator'),
  ('Fix the flaky sidebar test', 'canopy · sidebar-flake'),
  ('Plan the Q1 roadmap', 'Planning'),
  ('Review the pricing page copy', 'web · pricing-copy'),
];

/// A loading row: a real row with sample data, measured into a skeleton.
class _RecentRowSkeleton extends StatelessWidget {
  const _RecentRowSkeleton(this.slot);

  final int slot;

  @override
  Widget build(BuildContext context) {
    final (title, subtitle) = _sampleRows[slot % _sampleRows.length];
    return SizedBox(
      height: HomeRecentChatRow.height,
      child: CanopySkeleton(
        child: HomeRecentChatRow(
          entry: HomeRecentChat(
            key: 'sample-$slot',
            title: title,
            subtitle: subtitle,
            kind: RecentChatKind.worktree,
            computerName: '',
            attention: RecentChatAttention.none,
            activityAt: null,
            isCurrent: () => false,
            open: (_, _) async {},
          ),
        ),
      ),
    );
  }
}
