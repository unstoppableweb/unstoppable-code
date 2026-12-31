import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/spinner/comet_spinner.dart';
import 'package:mobile/device_link/chats/models.dart';
import 'package:mobile/device_link/protocol.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/status_colors.dart';
import 'package:mobile/ui/core/typography.dart';

import '../chats_view_model.dart';
import 'overview_model.dart';

final class BotConversations {
  BotConversations({required this.overview, required this.primary});

  final ComputerOverviewModel overview;

  final DeviceChatRef primary;

  int _opens = 0;

  Future<List<DeviceCoworkEntry>> read() =>
      overview.botEntries(primary.projectId);

  Future<String?> open(
    DeviceChatsViewModel model,
    DeviceCoworkEntry entry, {
    required bool Function() active,
  }) async {
    final request = ++_opens;
    final selection = model.chats.selectionGeneration;
    final shown = model.state?.ref.key;
    bool superseded() =>
        !active() ||
        request != _opens ||
        model.chats.selectionGeneration != selection ||
        model.state?.ref.key != shown;
    try {
      final ref = await overview.workEntryChat(entry);
      if (superseded()) return null;
      if (ref == null) return 'This chat is no longer open on your computer.';
      await model.open(ref);
      return null;
    } on DeviceLinkException catch (error) {
      return superseded() ? null : error.message;
    }
  }
}

class BotConversationsSection extends StatefulWidget {
  const BotConversationsSection({
    super.key,
    required this.conversations,
    required this.shownScopeId,
    required this.onOpenPrimary,
    required this.onOpen,
  });

  final BotConversations conversations;

  final String? shownScopeId;
  final VoidCallback onOpenPrimary;
  final ValueChanged<DeviceCoworkEntry> onOpen;

  static const int recentLimit = 50;

  @override
  State<BotConversationsSection> createState() =>
      _BotConversationsSectionState();
}

class _BotConversationsSectionState extends State<BotConversationsSection> {
  List<DeviceCoworkEntry>? _entries;
  bool _failed = false, _retrying = false, _showAll = false;

  @override
  void initState() {
    super.initState();
    unawaited(_read());
  }

  Future<void> _read() async {
    try {
      final entries = await widget.conversations.read();
      if (!mounted) return;
      setState(() {
        _entries = entries;
        _failed = _retrying = false;
      });
    } on DeviceLinkException {
      if (!mounted) return;
      setState(() {
        _failed = true;
        _retrying = false;
      });
    }
  }

  void _retry() {
    setState(() => _retrying = true);
    unawaited(_read());
  }

  void _select(VoidCallback open) {
    unawaited(AppHaptic.selection.play());
    Navigator.of(context).pop();
    open();
  }

  @override
  Widget build(BuildContext context) {
    final entries = _entries
        ?.where((entry) => entry.id != widget.shownScopeId)
        .toList();
    final showsPrimary =
        widget.shownScopeId != widget.conversations.primary.worktreeId;
    if (entries != null && entries.isEmpty && !showsPrimary) {
      return const SizedBox.shrink();
    }
    final capped =
        !_showAll &&
        entries != null &&
        entries.length > BotConversationsSection.recentLimit;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 16, 16, 4),
          child: Semantics(
            header: true,
            child: Text(
              'Other chats',
              style: AppTypography.sectionHeading.copyWith(
                color: AppColors.of(context).foreground,
              ),
            ),
          ),
        ),
        if (showsPrimary)
          _BotConversationRow(
            key: const ValueKey('bot-conversation-primary'),
            title: 'Primary chat',
            onTap: () => _select(widget.onOpenPrimary),
          ),
        if (_failed)
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              spacing: 8,
              children: [
                Text(
                  "Couldn't load this Bot's other chats.",
                  style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                    color: AppColors.of(context).foregroundSecondary,
                  ),
                ),
                CanopyButton(
                  label: _retrying ? 'Trying again…' : 'Try again',
                  loading: _retrying,
                  variant: CanopyButtonVariant.inline,
                  onPressed: _retrying ? null : _retry,
                ),
              ],
            ),
          )
        else if (entries == null)
          const Padding(
            padding: EdgeInsets.all(16),
            child: Center(child: LoadingSpinner(size: 20)),
          )
        else
          for (final entry
              in capped
                  ? entries.take(BotConversationsSection.recentLimit)
                  : entries)
            _BotConversationRow(
              key: ValueKey('bot-conversation-${entry.id}'),
              title: entry.title,
              unread: entry.unread,
              working: entry.working,
              onTap: () => _select(() => widget.onOpen(entry)),
            ),
        if (capped)
          Align(
            alignment: Alignment.centerLeft,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 8),
              child: CanopyButton(
                label: 'Show all chats',
                variant: CanopyButtonVariant.inline,
                onPressed: () => setState(() => _showAll = true),
              ),
            ),
          ),
      ],
    );
  }
}

class _BotConversationRow extends StatelessWidget {
  const _BotConversationRow({
    super.key,
    required this.title,
    required this.onTap,
    this.unread = false,
    this.working = false,
  });

  final String title;
  final VoidCallback onTap;
  final bool unread, working;

  @override
  Widget build(BuildContext context) => ListTile(
    titleTextStyle: Theme.of(context).textTheme.bodyMedium,
    contentPadding: const EdgeInsets.fromLTRB(16, 8, 8, 8),
    minVerticalPadding: 8,
    title: Row(
      children: [
        Flexible(
          child: Text(title, maxLines: 2, overflow: TextOverflow.ellipsis),
        ),
        if (unread && !working) ...[
          const SizedBox(width: 8),
          Semantics(
            label: 'Unread',
            child: Container(
              width: 8,
              height: 8,
              decoration: BoxDecoration(
                color: StatusColors.of(context).unread,
                shape: BoxShape.circle,
              ),
            ),
          ),
        ],
      ],
    ),
    trailing: SizedBox(
      width: 48,
      child: working ? const Center(child: ThinkingSpinner(size: 20)) : null,
    ),
    onTap: onTap,
  );
}
