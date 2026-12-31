import 'dart:ui' show PlatformDispatcher;
import 'package:icu_kit/icu_kit.dart';
import 'package:mobile/data/models/remote_session.dart';

class AttentionEntry {
  const AttentionEntry({required this.worktree, required this.workspaceName});

  final RemoteWorktree worktree;
  final String workspaceName;
}

class AttentionSectionsData {
  const AttentionSectionsData({
    required this.awaitingApproval,
    required this.unreadChats,
    required this.inProgress,
    required this.pipelinesRunning,
    required this.pipelinesFinished,
  });

  final List<AttentionEntry> awaitingApproval;
  final List<AttentionEntry> unreadChats;
  final List<AttentionEntry> inProgress;
  final List<AttentionEntry> pipelinesRunning;
  final List<AttentionEntry> pipelinesFinished;

  bool get isEmpty =>
      awaitingApproval.isEmpty &&
      unreadChats.isEmpty &&
      inProgress.isEmpty &&
      pipelinesRunning.isEmpty &&
      pipelinesFinished.isEmpty;

  List<AttentionEntry> get attentionEntries {
    final seen = <String>{};
    return List.unmodifiable([
      for (final entry in [
        ...awaitingApproval,
        ...unreadChats,
        ...pipelinesFinished,
      ])
        if (seen.add(_entryKey(entry))) entry,
    ]);
  }

  static String _entryKey(AttentionEntry entry) =>
      '${entry.worktree.workspaceLocalId}:${entry.worktree.localId}';
}

const Set<RemoteWorktreePipelineStatus> _finishedPipelineStatuses = {
  RemoteWorktreePipelineStatus.unseen,
  RemoteWorktreePipelineStatus.unseenFailure,
  RemoteWorktreePipelineStatus.paused,
};

List<RemoteWorkspace> visibleRemoteWorkspaces({
  required List<RemoteWorkspace> workspaces,
  required List<RemoteWorktree> Function(String workspaceLocalId) worktreesFor,
}) => List.unmodifiable([
  for (final workspace in workspaces)
    if (!workspace.hidden &&
        (workspace.alwaysShow ||
            worktreesFor(
              workspace.localId,
            ).any((worktree) => worktree.hidden != true)))
      workspace,
]);

List<RemoteWorktree> visibleRemoteWorktrees(List<RemoteWorktree> worktrees) =>
    List.unmodifiable([
      for (final worktree in worktrees)
        if (worktree.hidden != true) worktree,
    ]);

String? _worktreeCollationLocale;
IcuCollator? _worktreeCollator;

int compareRemoteWorkspaces(RemoteWorkspace left, RemoteWorkspace right) {
  final byOrder = (left.order ?? double.infinity).compareTo(
    right.order ?? double.infinity,
  );
  return byOrder != 0 ? byOrder : left.localId.compareTo(right.localId);
}

int _compareWorktreeText(String left, String right, String locale) {
  if (_worktreeCollationLocale != locale || _worktreeCollator == null) {
    _worktreeCollator = IcuCollator(
      locale: locale,
      strength: IcuCollatorStrength.tertiary,
      alternateHandling: IcuCollatorAlternateHandling.nonIgnorable,
      caseLevel: IcuCollatorCaseLevel.off,
    );
    _worktreeCollationLocale = locale;
  }
  return _worktreeCollator!.compare(left, right);
}

int compareRemoteWorktrees(
  RemoteWorktree left,
  RemoteWorktree right, {
  String? locale,
}) {
  final byOrder = (left.order ?? 0).compareTo(right.order ?? 0);
  if (byOrder != 0) return byOrder;
  String title(RemoteWorktree worktree) {
    final label = worktree.label?.trim();
    return label != null && label.isNotEmpty ? label : worktree.branch;
  }

  final collationLocale =
      locale ?? PlatformDispatcher.instance.locale.toLanguageTag();
  final byTitle = _compareWorktreeText(
    title(left),
    title(right),
    collationLocale,
  );
  return byTitle != 0
      ? byTitle
      : _compareWorktreeText(left.localId, right.localId, collationLocale);
}

List<RemoteWorktree> orderedRemoteWorktrees(
  Iterable<RemoteWorktree> worktrees,
) => List.unmodifiable(worktrees.toList()..sort(compareRemoteWorktrees));

Map<String, List<RemoteWorktree>> indexWorktreesByWorkspace({
  required List<RemoteWorkspace> workspaces,
  required List<RemoteWorktree> worktrees,
}) {
  final indexed = <String, List<RemoteWorktree>>{
    for (final workspace in workspaces) workspace.localId: [],
  };
  for (final worktree in worktrees) {
    indexed[worktree.workspaceLocalId]?.add(worktree);
  }
  return {
    for (final entry in indexed.entries)
      entry.key: orderedRemoteWorktrees(entry.value),
  };
}

AttentionSectionsData computeAttentionSections({
  required List<RemoteWorkspace> workspaces,
  required List<RemoteWorktree> Function(String workspaceLocalId) worktreesFor,
}) {
  final entries = <AttentionEntry>[
    for (final workspace in workspaces)
      for (final worktree in worktreesFor(workspace.localId))
        AttentionEntry(worktree: worktree, workspaceName: workspace.name),
  ];

  List<AttentionEntry> filterEntries(bool Function(RemoteWorktree) test) => [
    for (final entry in entries)
      if (test(entry.worktree)) entry,
  ];

  return AttentionSectionsData(
    awaitingApproval: filterEntries((w) => w.awaitingApproval == true),
    unreadChats: filterEntries((w) => w.hasUnread == true && w.hidden != true),
    inProgress: filterEntries((w) => w.isStreaming == true),
    pipelinesRunning: filterEntries(
      (w) => w.pipelineStatus == RemoteWorktreePipelineStatus.running,
    ),
    pipelinesFinished: filterEntries(
      (w) => _finishedPipelineStatuses.contains(w.pipelineStatus),
    ),
  );
}
