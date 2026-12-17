import 'package:computer_connect_core/computer_connect_core.dart'
    show BotGlyphView;
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/app-bar/canopy_app_bar.dart';
import 'package:mobile/core/design-system/app-bar/canopy_scaffold.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/entrance/canopy_entrance.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/search-field/canopy_search_field.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/navigation/home_recent_chat_row.dart';
import 'package:mobile/ui/core/navigation/home_recent_chats.dart';
import 'package:mobile/ui/core/orchestrator_glyph.dart';
import 'package:mobile/ui/core/widgets/chat_list_notice.dart';

class ChatSearchItem {
  const ChatSearchItem({
    required this.id,
    required this.title,
    required this.subtitle,
    required this.kind,
    required this.onOpen,
    this.avatar,
    this.terms = const [],
  });
  final String id, title, subtitle;
  final RecentChatKind kind;

  /// An Orchestrator chat's picked avatar, drawn in place of its kind's
  /// icon (CAN-10020).
  final BotGlyphView? avatar;
  final VoidCallback onOpen;

  /// Other text the search matches besides the title and subtitle, such as
  /// the worktree's branch.
  final List<String> terms;

  bool matches(String query) =>
      query.isEmpty ||
      [title, subtitle, ...terms].any((t) => t.toLowerCase().contains(query));
}

/// The shared Computer connect chat list: every chat in [items] order, and
/// a search across titles, projects and branches.
class ChatSearchView extends StatefulWidget {
  const ChatSearchView({
    super.key,
    required this.items,
    required this.contextLabel,
    this.loading = false,
    this.error,
    this.onRetry,
    this.autofocus = true,
  });
  final List<ChatSearchItem> items;
  final String contextLabel;
  final bool loading;
  final String? error;
  final VoidCallback? onRetry;

  /// Opens the keyboard on the search field.
  final bool autofocus;
  @override
  State<ChatSearchView> createState() => _ChatSearchViewState();
}

class _ChatSearchViewState extends State<ChatSearchView> {
  final _query = TextEditingController();

  /// Rows lift in only while the list first appears; rows built later, as
  /// the person scrolls or searches, draw in place.
  bool _entering = true;
  Timer? _entranceEnd;

  @override
  void initState() {
    super.initState();
    _entranceEnd = Timer(
      AppMotion.emphasized + AppMotion.stagger * 8,
      () => _entering = false,
    );
  }

  @override
  void dispose() {
    _entranceEnd?.cancel();
    _query.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final query = _query.text.trim().toLowerCase();
    final results = widget.items.where((row) => row.matches(query)).toList();
    final notice = widget.error != null
        ? ChatListNotice(message: widget.error!, onRetry: widget.onRetry)
        : widget.loading
        ? const ChatListNotice(message: 'Loading chats from your desktop…')
        : null;
    return CanopyScaffold(
      appBar: CanopyAppBar(
        automaticallyImplyLeading: true,
        content: CanopySearchField(
          key: const ValueKey('chat-search-field'),
          controller: _query,
          autofocus: widget.autofocus,
          hintText: 'Search chats',
          onChanged: (_) => setState(() {}),
        ),
      ),
      body: Builder(
        builder: (context) {
          final insets = CanopyScaffold.contentPaddingOf(context);
          final Widget body;
          if (results.isEmpty && (widget.error != null || widget.loading)) {
            body = const SizedBox.shrink();
          } else if (results.isEmpty) {
            body = _EmptyResults(
              padding: insets + const EdgeInsets.all(24),
              message: query.isEmpty
                  ? 'No chats in ${widget.contextLabel}.'
                  : 'No chats match your search in ${widget.contextLabel}.',
            );
          } else {
            body = ListView.builder(
              padding:
                  insets.copyWith(top: notice == null ? insets.top : 0) +
                  const EdgeInsets.fromLTRB(16, 8, 16, 16),
              itemCount: results.length,
              itemBuilder: (context, index) {
                final result = results[index];
                final row = Padding(
                  padding: const EdgeInsets.only(bottom: 8),
                  child: _ChatSearchResultRow(
                    key: ValueKey('chat-search-result-${result.id}'),
                    result: result,
                  ),
                );
                return _entering
                    ? CanopyEntrance(index: index, child: row)
                    : row;
              },
            );
          }
          return Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (notice != null)
                Padding(
                  padding: EdgeInsets.only(top: insets.top),
                  child: notice,
                ),
              Expanded(child: body),
            ],
          );
        },
      ),
    );
  }
}

/// One chat as a raised card: its kind's glyph on a neutral tile, then its
/// title over its project or agent.
class _ChatSearchResultRow extends StatelessWidget {
  const _ChatSearchResultRow({super.key, required this.result});

  final ChatSearchItem result;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return CanopyCard(
      radius: AppRadii.xl,
      onTap: result.onOpen,
      child: ConstrainedBox(
        constraints: const BoxConstraints(minHeight: 64),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
          child: Row(
            children: [
              if (result.kind == RecentChatKind.orchestrator ||
                  result.avatar != null)
                OrchestratorAvatar(avatar: result.avatar, size: 36)
              else
                DecoratedBox(
                  decoration: BoxDecoration(
                    color: colors['bg-muted'],
                    borderRadius: BorderRadius.circular(AppRadii.md + 2),
                  ),
                  child: SizedBox.square(
                    dimension: 36,
                    child: Center(child: RecentChatIcon(kind: result.kind)),
                  ),
                ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      result.title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: AppTypography.title.copyWith(
                        color: colors.foreground,
                      ),
                    ),
                    if (result.subtitle.isNotEmpty)
                      Text(
                        result.subtitle,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: AppTypography.bodySmall.copyWith(
                          color: colors.foregroundSecondary,
                        ),
                      ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Nothing to list: a quiet magnifier over the reason.
class _EmptyResults extends StatelessWidget {
  const _EmptyResults({required this.padding, required this.message});

  final EdgeInsets padding;
  final String message;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Center(
      child: SingleChildScrollView(
        padding: padding,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            DecoratedBox(
              decoration: BoxDecoration(
                color: colors['bg-muted'],
                shape: BoxShape.circle,
              ),
              child: SizedBox.square(
                dimension: 56,
                child: Center(
                  child: CanopyIcon(
                    glyph: CanopyGlyph.magnifyingGlass,
                    size: 24,
                    tint: colors.foregroundSecondary,
                  ),
                ),
              ),
            ),
            const SizedBox(height: 16),
            Text(
              message,
              textAlign: TextAlign.center,
              style: AppTypography.bodyLarge.copyWith(
                color: colors.foregroundSecondary,
              ),
            ),
          ],
        ),
      ),
    );
  }
}
