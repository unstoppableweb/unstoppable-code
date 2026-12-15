import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/app-bar/canopy_app_bar.dart';
import 'package:mobile/core/design-system/app-bar/canopy_scaffold.dart';
import 'package:mobile/core/design-system/icon-button/canopy_icon_button.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/navigation/home_recent_chat_row.dart';
import 'package:mobile/ui/core/navigation/home_recent_chats.dart';
import 'package:mobile/ui/core/widgets/chat_list_notice.dart';

class ChatSearchItem {
  const ChatSearchItem({
    required this.id,
    required this.title,
    required this.subtitle,
    required this.kind,
    required this.onOpen,
    this.terms = const [],
  });
  final String id, title, subtitle;
  final RecentChatKind kind;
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
  @override
  void dispose() {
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
        content: TextField(
          key: const ValueKey('chat-search-field'),
          controller: _query,
          autofocus: widget.autofocus,
          textInputAction: TextInputAction.search,
          decoration: const InputDecoration(
            hintText: 'Search chats',
            border: InputBorder.none,
          ),
          onChanged: (_) => setState(() {}),
        ),
        trailing: Row(
          mainAxisAlignment: MainAxisAlignment.end,
          children: [
            if (query.isNotEmpty)
              CanopyIconButton(
                glyph: CanopyGlyph.crossMedium,
                tooltip: 'Clear',
                onPressed: () => setState(_query.clear),
              ),
          ],
        ),
      ),
      body: Builder(
        builder: (context) {
          final insets = CanopyScaffold.contentPaddingOf(context);
          final Widget body;
          if (results.isEmpty && (widget.error != null || widget.loading)) {
            body = const SizedBox.shrink();
          } else if (results.isEmpty) {
            body = Center(
              child: Padding(
                padding: insets + const EdgeInsets.all(24),
                child: Text(
                  query.isEmpty
                      ? 'No chats in ${widget.contextLabel}.'
                      : 'No chats match your search in ${widget.contextLabel}.',
                  textAlign: TextAlign.center,
                  style: Theme.of(context).textTheme.bodyMedium,
                ),
              ),
            );
          } else {
            body = ListView.builder(
              padding: insets.copyWith(top: notice == null ? insets.top : 0),
              itemCount: results.length,
              itemBuilder: (context, index) {
                final result = results[index];
                return ListTile(
                  key: ValueKey('chat-search-result-${result.id}'),
                  leading: CanopyIcon(
                    glyph: recentChatGlyph(result.kind),
                    size: 20,
                    tint: Theme.of(context).colorScheme.onSurfaceVariant,
                  ),
                  title: Text(
                    result.title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  subtitle: Text(
                    result.subtitle,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  onTap: result.onOpen,
                );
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
