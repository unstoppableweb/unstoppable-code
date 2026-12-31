library;

import 'computer_activity/pr_status.dart';
export 'computer_activity/pr_status.dart';
import 'package:mobile/data/models/remote_chat.dart';
import 'package:mobile/data/models/remote_pr_merge_queue.dart';
import 'package:mobile/data/models/remote_provider_usage.dart';
import 'package:mobile/data/models/workspace_context.dart';

enum RemoteWorkspaceType {
  singleRepo('single-repo'),
  multiRepo('multi-repo'),
  cowork('cowork');

  const RemoteWorkspaceType(this.wire);

  final String wire;

  static RemoteWorkspaceType? fromWire(String? wire) {
    if (wire == null) return null;
    for (final value in values) {
      if (value.wire == wire) return value;
    }
    return null;
  }
}

enum RemoteWorktreePipelineStatus {
  running('running'),
  unseen('unseen'),
  unseenFailure('unseen-failure'),
  paused('paused');

  const RemoteWorktreePipelineStatus(this.wire);

  final String wire;

  static RemoteWorktreePipelineStatus? fromWire(String? wire) {
    if (wire == null) return null;
    for (final value in values) {
      if (value.wire == wire) return value;
    }
    return null;
  }
}

enum RemoteWorktreeSetupPhase {
  idle('idle'),
  gitPending('git-pending'),
  runningSetup('running-setup'),
  runningTeardown('running-teardown');

  const RemoteWorktreeSetupPhase(this.wire);

  final String wire;

  static RemoteWorktreeSetupPhase? fromWire(String? wire) {
    if (wire == null) return null;
    for (final value in values) {
      if (value.wire == wire) return value;
    }
    return null;
  }
}

class RemoteRepo {
  const RemoteRepo({
    required this.id,
    required this.name,
    required this.repoPath,
  });

  final String id;
  final String name;
  final String repoPath;

  factory RemoteRepo.fromJson(Map<String, dynamic> json) => RemoteRepo(
    id: _stringValue(json['id']),
    name: _stringValue(json['name'], fallback: 'Repository'),
    repoPath: _stringValue(json['repoPath']),
  );
}

enum RemoteWorkspaceLayout {
  tree('tree'),
  flat('flat');

  const RemoteWorkspaceLayout(this.wire);

  final String wire;

  static RemoteWorkspaceLayout? fromWire(String? wire) {
    if (wire == null) return null;
    for (final value in values) {
      if (value.wire == wire) return value;
    }
    return null;
  }
}

class RemoteWorkspace {
  const RemoteWorkspace({
    required this.localId,
    required this.name,
    required this.type,
    this.layout,
    this.rootPath,
    this.color,
    this.repos,
    this.temporary = false,
    this.hidden = false,
    this.alwaysShow = true,
    this.order,
    this.ownerContext = const WorkspaceContext.personal(),
    this.placeholder = false,
  });

  final WorkspaceContext? ownerContext;

  final bool placeholder;

  final num? order;

  final bool temporary;

  final bool hidden;

  final bool alwaysShow;

  final String localId;
  final String name;

  final String? rootPath;
  final RemoteWorkspaceType? type;

  final RemoteWorkspaceLayout? layout;

  RemoteWorkspaceLayout get resolvedLayout =>
      layout ??
      (type == RemoteWorkspaceType.cowork
          ? RemoteWorkspaceLayout.flat
          : RemoteWorkspaceLayout.tree);

  final String? color;

  final List<RemoteRepo>? repos;

  factory RemoteWorkspace.fromJson(Map<String, dynamic> json) {
    final rawRepos = json['repos'];
    return RemoteWorkspace(
      localId: _stringValue(json['localId']),
      name: _stringValue(json['name'], fallback: 'Untitled project'),
      order: json['order'] is num && (json['order'] as num).isFinite
          ? json['order'] as num
          : null,
      type: RemoteWorkspaceType.fromWire(_stringOrNull(json['type'])),
      layout: RemoteWorkspaceLayout.fromWire(_stringOrNull(json['layout'])),
      rootPath: _stringOrNull(json['rootPath']),
      color: _stringOrNull(json['color']),
      repos: rawRepos is List
          ? rawRepos
                .whereType<Map<String, dynamic>>()
                .map(RemoteRepo.fromJson)
                .toList(growable: false)
          : null,
      temporary: _boolOrNull(json['temporary']) ?? false,
      hidden: _boolOrNull(json['hidden']) ?? false,
      alwaysShow: _boolOrNull(json['alwaysShow']) ?? true,
      ownerContext: _ownerContext(json['owner']),
      placeholder: json['placeholder'] != null,
    );
  }
}

WorkspaceContext? _ownerContext(Object? owner) {
  if (owner == null) return const WorkspaceContext.personal();
  if (owner is! Map<String, dynamic>) return null;
  final organizationId = _nonEmptyStringOrNull(owner['organizationId']);
  return switch (owner['type']) {
    'personal' => const WorkspaceContext.personal(),
    'organization' || 'cloud-organization' when organizationId != null =>
      WorkspaceContext.organization(organizationId),
    _ => null,
  };
}

class RemoteWorktreeCreateResult {
  const RemoteWorktreeCreateResult({
    required this.commandId,
    this.worktreeLocalId,
  });

  final String commandId;

  final String? worktreeLocalId;

  bool get isPending => worktreeLocalId == null;
}

enum RemotePrObservationSource { host, actionRead }

class RemoteWorktree {
  const RemoteWorktree({
    required this.localId,
    required this.workspaceLocalId,
    required this.branch,
    this.label,
    this.order,
    this.status,
    this.busy,
    this.isStreaming,
    this.backgroundTasks,
    this.hasUnread,
    this.hidden,
    this.awaitingApproval,
    this.pipelineStatus,
    this.scriptStatus,
    this.hookStatus,
    this.terminalStatus,
    this.setupPhase,
    this.lastActivityAt,
    this.createdAt,
    this.insertions,
    this.deletions,
    this.prStatuses = const [],
    this.prObservationSource = RemotePrObservationSource.host,
    List<RemoteWorktreePr>? hostPrStatuses,
    this.mergingPr = false,
    this.mergePrPhase,
    this.notificationSpaceId,
  }) : hostPrStatuses = hostPrStatuses ?? prStatuses;

  final String localId;
  final String workspaceLocalId;
  final String branch;

  final String? notificationSpaceId;

  final num? order;

  final String? createdAt;

  final String? label;
  final String? status;

  final bool? busy;

  final bool? isStreaming;

  bool get isWorking => busy == true || isStreaming == true;

  final int? backgroundTasks;

  final bool? hasUnread;

  final bool? hidden;

  final bool? awaitingApproval;
  final RemoteWorktreePipelineStatus? pipelineStatus;

  final String? scriptStatus;

  final String? hookStatus;

  final String? terminalStatus;

  final RemoteWorktreeSetupPhase? setupPhase;

  final String? lastActivityAt;

  final int? insertions;
  final int? deletions;

  final List<RemoteWorktreePr> prStatuses;

  final RemotePrObservationSource prObservationSource;

  final List<RemoteWorktreePr> hostPrStatuses;

  final bool mergingPr;
  final String? mergePrPhase;

  String? get mergeProgressLabel => !mergingPr
      ? null
      : switch (mergePrPhase) {
          'queued' => 'Merge queued',
          'checking_mergeability' => 'Checking mergeability',
          'waiting_mergeability' => 'Waiting for GitHub',
          'refreshing_pr_status' => 'Refreshing PR status',
          _ => 'Merging pull request',
        };

  RemoteWorktree withUnread(bool unread) => withChatActivity(hasUnread: unread);

  RemoteWorktree withChatActivity({bool? isStreaming, bool? hasUnread}) =>
      _copyWith(isStreaming: isStreaming, hasUnread: hasUnread);

  RemoteWorktree withPrStatuses(
    List<RemoteWorktreePr> statuses, {
    RemotePrObservationSource source = RemotePrObservationSource.host,
  }) => _copyWith(prStatuses: statuses, prObservationSource: source);

  RemoteWorktree inheritPrChecks(RemoteWorktree? previous) {
    if (previous == null) return this;
    final inherited = [
      for (final pr in prStatuses)
        pr.inheritChecks(
          previous.prStatuses
                  .where((old) => old.url != null && old.url == pr.url)
                  .firstOrNull ??
              pr,
        ),
    ];
    return withPrStatuses(
      sameRemotePrStatuses(inherited, previous.prStatuses)
          ? previous.prStatuses
          : inherited,
      source: prObservationSource,
    );
  }

  RemoteWorktree inheritRuntimePr(RemoteWorktree? previous) {
    if (previous != null &&
        previous.prObservationSource == RemotePrObservationSource.actionRead &&
        hostPrStatuses.isEmpty &&
        previous.hostPrStatuses.isEmpty &&
        prStatuses.isEmpty) {
      return withPrStatuses(
        previous.prStatuses,
        source: previous.prObservationSource,
      );
    }
    return inheritPrChecks(previous);
  }

  RemoteWorktree withoutPrObservation() => withPrStatuses(hostPrStatuses);

  RemoteWorktree _copyWith({
    bool? isStreaming,
    bool? hasUnread,
    List<RemoteWorktreePr>? prStatuses,
    RemotePrObservationSource? prObservationSource,
  }) => RemoteWorktree(
    localId: localId,
    workspaceLocalId: workspaceLocalId,
    branch: branch,
    label: label,
    order: order,
    status: status,
    busy: busy,
    isStreaming: isStreaming ?? this.isStreaming,
    backgroundTasks: backgroundTasks,
    hasUnread: hasUnread ?? this.hasUnread,
    hidden: hidden,
    awaitingApproval: awaitingApproval,
    pipelineStatus: pipelineStatus,
    scriptStatus: scriptStatus,
    hookStatus: hookStatus,
    terminalStatus: terminalStatus,
    setupPhase: setupPhase,
    lastActivityAt: lastActivityAt,
    createdAt: createdAt,
    insertions: insertions,
    deletions: deletions,
    prStatuses: prStatuses ?? this.prStatuses,
    prObservationSource: prObservationSource ?? this.prObservationSource,
    hostPrStatuses: hostPrStatuses,
    mergingPr: mergingPr,
    mergePrPhase: mergePrPhase,
    notificationSpaceId: notificationSpaceId,
  );

  factory RemoteWorktree.fromJson(Map<String, dynamic> json) {
    final rawDiff = json['diffStats'];
    final diff = rawDiff is Map<String, dynamic> ? rawDiff : null;
    final insertions = diff?['insertions'];
    final deletions = diff?['deletions'];
    return RemoteWorktree(
      localId: _stringValue(json['localId']),
      workspaceLocalId: _stringValue(json['workspaceLocalId']),
      branch: _stringValue(json['branch'], fallback: 'Detached worktree'),
      label: _stringOrNull(json['label']),
      order: json['order'] is num && (json['order'] as num).isFinite
          ? json['order'] as num
          : null,
      status: _stringOrNull(json['status']),
      busy: _boolOrNull(json['busy']),
      isStreaming: _boolOrNull(json['isStreaming']),
      backgroundTasks: json['backgroundTasks'] is num
          ? (json['backgroundTasks'] as num).toInt()
          : null,
      hasUnread: _boolOrNull(json['hasUnread']),
      hidden: _boolOrNull(json['hidden']),
      awaitingApproval: _boolOrNull(json['awaitingApproval']),
      pipelineStatus: RemoteWorktreePipelineStatus.fromWire(
        _stringOrNull(json['pipelineStatus']),
      ),
      scriptStatus: _stringOrNull(json['scriptStatus']),
      hookStatus: _stringOrNull(json['hookStatus']),
      terminalStatus: _stringOrNull(json['terminalStatus']),
      setupPhase: RemoteWorktreeSetupPhase.fromWire(
        _stringOrNull(json['setupPhase']),
      ),
      lastActivityAt: _stringOrNull(json['lastActivityAt']),
      createdAt: _stringOrNull(json['createdAt']),
      insertions: insertions is num ? insertions.toInt() : null,
      deletions: deletions is num ? deletions.toInt() : null,
      prStatuses: _parsePrStatuses(json['lastKnownPrStatus']),
      mergingPr: _boolOrNull(json['mergingPr']) ?? false,
      mergePrPhase: _stringOrNull(json['mergePrPhase']),
      notificationSpaceId: _nonEmptyStringOrNull(json['notificationSpaceId']),
    );
  }

  static List<RemoteWorktreePr> _parsePrStatuses(Object? rawPr) {
    if (rawPr is! Map<String, dynamic>) return const [];
    final repos = rawPr['repos'];
    if (repos is! List) return const [];
    final statuses = <RemoteWorktreePr>[];
    for (final repo in repos.whereType<Map<String, dynamic>>()) {
      final status = repo['status'];
      if (status is! Map<String, dynamic>) continue;
      final state = _stringOrNull(status['state']);
      if (state == null || state.isEmpty) continue;
      final prNumber = status['prNumber'];
      final commentCount = status['commentCount'];
      final unresolvedThreads = status['unresolvedReviewThreadCount'];
      final review = _stringOrNull(status['reviewStatus']);
      statuses.add(
        RemoteWorktreePr(
          repoId: _stringOrNull(repo['repoId']),
          prNumber: prNumber is num ? prNumber.toInt() : null,
          state: state,
          url: _stringOrNull(status['prUrl']),
          title: _stringOrNull(status['title']),
          baseRefName: _stringOrNull(status['baseRefName']),
          checkStatus: _stringOrNull(status['checkStatus']),
          reviewStatus: switch (review) {
            'none' => null,
            'changes_requested' => 'changes-requested',
            _ => review,
          },
          hasConflicts: _boolOrNull(status['hasConflicts']),
          mergeReady: _boolOrNull(status['mergeReady']),
          commentCount: commentCount is num ? commentCount.toInt() : null,
          unresolvedReviewThreadCount: unresolvedThreads is num
              ? unresolvedThreads.toInt()
              : null,
          mergeQueue: RemotePrMergeQueue.tryParse(status['mergeQueue']),
        ),
      );
    }
    return statuses;
  }
}

class RemoteStandaloneChat {
  const RemoteStandaloneChat({
    required this.localId,
    required this.projectLocalId,
    required this.title,
    this.description,
    this.workEntryId,
    this.workEntryTitle,
    this.workEntryNotificationSpaceId,
    this.modelLabel,
    this.lastMessageAt,
    this.providerType,
    this.executionHarness,
    this.modelHarnessLocked,
    this.archived,
    this.hasActiveChat,
    this.hasUnread,
    this.model,
    this.providerAvailability,
    this.availableModels = const [],
    this.modelCatalogProjected = false,
    this.pluginSelectionsDetail,
  });

  final String localId;

  final String projectLocalId;
  final String title;
  final String? description;
  final String? workEntryId;
  final String? workEntryTitle;

  final String? workEntryNotificationSpaceId;

  String get displayTitle {
    for (final value in [workEntryTitle, description, title]) {
      if (value != null && value.trim().isNotEmpty) return value.trim();
    }
    return 'Untitled chat';
  }

  RemoteStandaloneChat withEntryActivity({
    required bool active,
    required bool unread,
  }) => RemoteStandaloneChat(
    localId: localId,
    projectLocalId: projectLocalId,
    title: title,
    description: description,
    workEntryId: workEntryId,
    workEntryTitle: workEntryTitle,
    workEntryNotificationSpaceId: workEntryNotificationSpaceId,
    modelLabel: modelLabel,
    lastMessageAt: lastMessageAt,
    providerType: providerType,
    executionHarness: executionHarness,
    modelHarnessLocked: modelHarnessLocked,
    archived: archived,
    hasActiveChat: active,
    hasUnread: unread,
    model: model,
    providerAvailability: providerAvailability,
    availableModels: availableModels,
    modelCatalogProjected: modelCatalogProjected,
    pluginSelectionsDetail: pluginSelectionsDetail,
  );
  final String? modelLabel;

  final String? lastMessageAt;

  final String? providerType;
  final String? executionHarness;
  final bool? modelHarnessLocked;

  final bool? archived;

  final bool? hasActiveChat;

  final bool? hasUnread;

  final String? model;

  final ProviderAvailability? providerAvailability;

  final List<ModelOption> availableModels;

  final bool modelCatalogProjected;

  bool get hasProjectedModelCatalog =>
      modelCatalogProjected || availableModels.isNotEmpty;

  final Map<String, Object?>? pluginSelectionsDetail;

  factory RemoteStandaloneChat.fromJson(Map<String, dynamic> json) =>
      RemoteStandaloneChat(
        localId: _stringValue(json['localId']),
        projectLocalId: _stringValue(json['projectLocalId']),
        title: _stringValue(json['title'], fallback: 'Untitled chat'),
        description: _stringOrNull(json['description']),
        workEntryId: _stringOrNull(json['workEntryId']),
        workEntryTitle: _stringOrNull(json['workEntryTitle']),
        workEntryNotificationSpaceId: _nonEmptyStringOrNull(
          json['workEntryNotificationSpaceId'],
        ),
        modelLabel: _stringOrNull(json['modelLabel']),
        lastMessageAt: _stringOrNull(json['lastMessageAt']),
        providerType: _stringOrNull(json['providerType']),
        executionHarness: _stringOrNull(json['executionHarness']),
        modelHarnessLocked: _boolOrNull(json['modelHarnessLocked']),
        archived: _boolOrNull(json['archived']),
        hasActiveChat: _boolOrNull(json['hasActiveChat']),
        hasUnread: _boolOrNull(json['hasUnread']),
        model: _stringOrNull(json['model']),
        providerAvailability: ProviderAvailability.maybeFromJson(
          json['providerAvailability'],
        ),
        availableModels: ModelOption.listFromJson(json['availableModels']),
        modelCatalogProjected: json['availableModels'] is List,
        pluginSelectionsDetail: switch (json['pluginSelectionsDetail']) {
          final Map<String, dynamic> detail => Map.unmodifiable(detail),
          _ => null,
        },
      );
}

class RemoteSessionSnapshot {
  const RemoteSessionSnapshot({
    required this.workspaces,
    required this.worktrees,
    required this.standaloneChats,
    this.chatSummaries = const [],
    this.chatMessages = const [],
    this.refreshing = false,
    this.raw = const {},
    this.eventCursor,
    this.providerUsage,
  });

  final List<RemoteWorkspace> workspaces;
  final List<RemoteWorktree> worktrees;
  final List<RemoteStandaloneChat> standaloneChats;

  final int? eventCursor;

  final bool refreshing;

  final List<RemoteChatSummary> chatSummaries;

  final List<RemoteChatMessage> chatMessages;

  final Map<String, dynamic> raw;

  final RemoteProviderUsageUpdate? providerUsage;

  RemoteSessionSnapshot copyWith({
    List<RemoteWorkspace>? workspaces,
    List<RemoteWorktree>? worktrees,
    List<RemoteStandaloneChat>? standaloneChats,
    List<RemoteChatSummary>? chatSummaries,
    List<RemoteChatMessage>? chatMessages,
    bool? refreshing,
    Map<String, dynamic>? raw,
    int? eventCursor,
    RemoteProviderUsageUpdate? providerUsage,
  }) => RemoteSessionSnapshot(
    workspaces: workspaces ?? this.workspaces,
    worktrees: worktrees ?? this.worktrees,
    standaloneChats: standaloneChats ?? this.standaloneChats,
    chatSummaries: chatSummaries ?? this.chatSummaries,
    chatMessages: chatMessages ?? this.chatMessages,
    refreshing: refreshing ?? this.refreshing,
    raw: raw ?? this.raw,
    eventCursor: eventCursor ?? this.eventCursor,
    providerUsage: providerUsage ?? this.providerUsage,
  );

  factory RemoteSessionSnapshot.fromJson(Map<String, dynamic> json) {
    final workspaces = _jsonObjectRows(
      json['workspaces'],
    ).map(RemoteWorkspace.fromJson).toList(growable: false);
    final worktrees = _jsonObjectRows(
      json['worktrees'],
    ).map(RemoteWorktree.fromJson).toList(growable: false);
    final standaloneChats = _jsonObjectRows(
      json['standaloneChats'],
    ).map(RemoteStandaloneChat.fromJson).toList(growable: false);
    final chatSummaries = _jsonObjectRows(
      json['chatSummaries'],
    ).map(RemoteChatSummary.fromJson).toList(growable: false);
    final chatMessages = _jsonObjectRows(
      json['chatMessages'],
    ).map(RemoteChatMessage.fromViewJson).toList(growable: false);
    return RemoteSessionSnapshot(
      workspaces: workspaces,
      worktrees: worktrees,
      standaloneChats: standaloneChats,
      chatSummaries: chatSummaries,
      chatMessages: chatMessages,
      refreshing: _boolOrNull(json['refreshing']) ?? false,
      raw: json,
    );
  }
}

String? _stringOrNull(Object? value) => value is String ? value : null;

String? _nonEmptyStringOrNull(Object? value) =>
    value is String && value.isNotEmpty ? value : null;

String _stringValue(Object? value, {String fallback = ''}) =>
    _stringOrNull(value) ?? fallback;

bool? _boolOrNull(Object? value) => value is bool ? value : null;

Iterable<Map<String, dynamic>> _jsonObjectRows(Object? value) {
  if (value is! List) return const [];
  return value.whereType<Map<String, dynamic>>();
}
