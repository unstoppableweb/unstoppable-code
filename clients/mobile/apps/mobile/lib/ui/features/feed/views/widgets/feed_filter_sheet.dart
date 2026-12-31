import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/search-field/canopy_search_field.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/data/protocol/generated/feed.dart';
import 'package:mobile/data/protocol/generated/organization.dart';
import 'package:mobile/ui/features/feed/view_models/feed_view_model.dart';
import 'package:mobile/ui/features/members/view_models/members_view_model.dart';

String feedItemTypeLabel(FeedItemType type) => switch (type) {
  FeedItemType.agentSession => 'Agent sessions',
  FeedItemType.prMerged => 'PRs merged',
  FeedItemType.prOpened => 'PRs opened',
  FeedItemType.pipelineRun => 'Pipeline runs',
  FeedItemType.planApproved => 'Plans approved',
  FeedItemType.planShared => 'Plans shared',
  FeedItemType.planUpdated => 'Plans updated',
  FeedItemType.worktreeStarted => 'Worktrees started',
  FeedItemType.worktreeUpdated => 'Worktrees updated',
  FeedItemType.runFailed => 'Failed runs',
  FeedItemType.runShared => 'Shared runs',
};

void showFeedFilterSheet(
  BuildContext context,
  FeedViewModel viewModel,
  MembersViewModel? membersViewModel,
) {
  unawaited(
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (_) => _FeedFilterSheet(
        viewModel: viewModel,
        membersViewModel: membersViewModel,
      ),
    ),
  );
}

String memberActorLabel(OrganizationMember member) {
  final name = member.name.trim();
  return name.isEmpty ? member.email : name;
}

class _FeedFilterSheet extends StatefulWidget {
  const _FeedFilterSheet({
    required this.viewModel,
    required this.membersViewModel,
  });

  final FeedViewModel viewModel;
  final MembersViewModel? membersViewModel;

  @override
  State<_FeedFilterSheet> createState() => _FeedFilterSheetState();
}

class _FeedFilterSheetState extends State<_FeedFilterSheet> {
  late final Set<FeedItemType> _types = {...widget.viewModel.activeTypes};
  late final TextEditingController _search = TextEditingController(
    text: widget.viewModel.query,
  );
  late String? _actorId = widget.viewModel.actorId;

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  List<OrganizationMember> get _members =>
      widget.membersViewModel?.organization?.members ?? const [];

  String? get _selectedActorLabel {
    final id = _actorId;
    if (id == null) return null;
    for (final member in _members) {
      if (member.id == id) return memberActorLabel(member);
    }
    return widget.viewModel.actorLabel;
  }

  void _apply() {
    unawaited(
      widget.viewModel.setFilters(
        types: _types,
        query: _search.text,
        actorId: _actorId,
        actorLabel: _selectedActorLabel,
      ),
    );
    Navigator.of(context).pop();
  }

  void _clear() {
    unawaited(widget.viewModel.clearFilters());
    Navigator.of(context).pop();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return SafeArea(
      child: Padding(
        padding: EdgeInsets.only(
          bottom: MediaQuery.of(context).viewInsets.bottom,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Flexible(
              child: ListenableBuilder(
                listenable: Listenable.merge([?widget.membersViewModel]),
                builder: (context, _) {
                  final members = _members;
                  return ListView(
                    shrinkWrap: true,
                    padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
                    children: [
                      Text(
                        'Filter activity',
                        style: theme.textTheme.titleSmall?.copyWith(
                          fontWeight: AppTypography.emphasisWeight,
                          fontVariations: AppTypography.emphasisVariations,
                        ),
                      ),
                      const SizedBox(height: 12),
                      CanopySearchField(
                        controller: _search,
                        hintText: 'Search',
                        onSubmitted: (_) => _apply(),
                      ),
                      const SizedBox(height: 16),
                      if (members.isNotEmpty) ...[
                        Text('Member', style: theme.textTheme.labelLarge),
                        const SizedBox(height: 4),
                        RadioGroup<String?>(
                          groupValue: _actorId,
                          onChanged: (value) =>
                              setState(() => _actorId = value),
                          child: Column(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              const RadioListTile<String?>(
                                dense: true,
                                contentPadding: EdgeInsets.zero,
                                title: Text('All members'),
                                value: null,
                              ),
                              for (final member in members)
                                RadioListTile<String?>(
                                  dense: true,
                                  contentPadding: EdgeInsets.zero,
                                  title: Text(memberActorLabel(member)),
                                  subtitle:
                                      member.name.trim().isEmpty ||
                                          member.name.trim() == member.email
                                      ? null
                                      : Text(member.email),
                                  value: member.id,
                                ),
                            ],
                          ),
                        ),
                        const SizedBox(height: 16),
                      ],
                      Text('Types', style: theme.textTheme.labelLarge),
                      const SizedBox(height: 4),
                      for (final type in FeedItemType.values)
                        CheckboxListTile(
                          dense: true,
                          contentPadding: EdgeInsets.zero,
                          title: Text(feedItemTypeLabel(type)),
                          value: _types.contains(type),
                          onChanged: (checked) => setState(() {
                            if (checked ?? false) {
                              _types.add(type);
                            } else {
                              _types.remove(type);
                            }
                          }),
                        ),
                    ],
                  );
                },
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 16),
              child: Row(
                children: [
                  Expanded(
                    child: TextButton(
                      onPressed: _clear,
                      child: const Text('Clear'),
                    ),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: FilledButton(
                      onPressed: _apply,
                      child: const Text('Apply'),
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}
