library;

export '../changed_file.dart';
import '../changed_file.dart';
import 'package:mobile/data/models/computer_activity/background_process.dart';
import 'package:mobile/data/models/computer_activity/watcher.dart';
import 'package:mobile/data/models/computer_activity/pipeline_dispatch.dart';
import 'package:mobile/data/models/computer_activity/pipeline_run.dart';

class RemoteActivityRun {
  const RemoteActivityRun({required this.name, required this.status});

  final String name;
  final String status;
}

class RemoteScriptDescriptor {
  const RemoteScriptDescriptor({
    required this.scriptKey,
    required this.scriptName,
    required this.name,
    this.target,
  });

  factory RemoteScriptDescriptor.fromJson(Map<String, dynamic> row) {
    final scriptKey =
        _stringOrNull(row['scriptKey']) ??
        _stringOrNull(row['scriptId']) ??
        _string(row['localId']);
    final scriptName =
        _stringOrNull(row['scriptName']) ?? _nameFromKey(scriptKey);
    return RemoteScriptDescriptor(
      scriptKey: scriptKey,
      scriptName: scriptName,
      name: _string(row['name'], fallback: scriptName),
      target: _stringOrNull(row['target']),
    );
  }

  final String scriptKey;
  final String scriptName;
  final String name;

  final String? target;

  static String _nameFromKey(String scriptKey) {
    final last = scriptKey.split(':').last;
    return last.isEmpty ? scriptKey : last;
  }

  int? get lifecycleRank {
    final rank = const ['setup', 'launch', 'teardown'].indexOf(scriptName);
    if (rank < 0) return null;
    final lifecycleIdentity = switch (target) {
      'workspace-root' =>
        scriptKey == 'workspace-$scriptName' ||
            scriptKey == 'workspace-root:$scriptName',
      'workspace-repo' => false,
      _ => scriptKey == 'project:$scriptName',
    };
    return lifecycleIdentity ? rank : null;
  }
}

class RemoteScriptRun {
  const RemoteScriptRun({
    required this.script,
    required this.status,
    this.startedAt,
  });

  factory RemoteScriptRun.fromJson(Map<String, dynamic> row) => RemoteScriptRun(
    script: RemoteScriptDescriptor.fromJson(row),
    status: _string(row['status']),
    startedAt: _stringOrNull(row['startedAt']),
  );

  final RemoteScriptDescriptor script;
  final String status;
  final String? startedAt;

  bool get isActive =>
      status == 'running' || status == 'queued' || status == 'pending';
}

List<RemoteActivityRun> scriptActivityRows(
  List<RemoteScriptDescriptor> descriptors,
  List<RemoteScriptRun> runs,
) {
  final latest = <String, RemoteScriptRun>{};
  for (final run in runs) {
    final existing = latest[run.script.scriptKey];
    final order = existing == null
        ? 1
        : (run.startedAt ?? '').compareTo(existing.startedAt ?? '');
    if (order > 0 || (order == 0 && run.isActive && !existing!.isActive)) {
      latest[run.script.scriptKey] = run;
    }
  }
  final descriptorKeys = {for (final script in descriptors) script.scriptKey};
  final entries = [
    for (final script in descriptors)
      (script, latest[script.scriptKey]?.status ?? ''),
    for (final run in latest.values)
      if (!descriptorKeys.contains(run.script.scriptKey))
        (run.script, run.status),
  ];
  final indexed = entries.indexed.toList()
    ..sort((left, right) {
      final leftRank = left.$2.$1.lifecycleRank;
      final rightRank = right.$2.$1.lifecycleRank;
      if (leftRank != rightRank) {
        if (leftRank == null) return 1;
        if (rightRank == null) return -1;
        return leftRank - rightRank;
      }
      return left.$1 - right.$1;
    });
  return [
    for (final (_, (script, status)) in indexed)
      RemoteActivityRun(name: script.name, status: status),
  ];
}

class RemoteWorktreeSummary {
  const RemoteWorktreeSummary({
    required this.title,
    required this.description,
    this.generatedAt,
    this.generating = false,
  });

  final String title;
  final String description;
  final String? generatedAt;
  final bool generating;
}

class RemoteActivityPlan {
  const RemoteActivityPlan({required this.title, required this.status});

  final String title;
  final String status;
}

class RemoteTodoItem {
  const RemoteTodoItem({
    required this.id,
    required this.content,
    required this.status,
  });

  final String id;
  final String content;

  final String status;
}

class RemoteChatTodoList {
  const RemoteChatTodoList({required this.chatId, this.items = const []});

  final String chatId;
  final List<RemoteTodoItem> items;
}

class RemoteHookDescriptor {
  const RemoteHookDescriptor({
    required this.name,
    required this.hookKey,
    this.triggerName = '',
    this.paused = false,
    this.runDisabled = false,
    this.runDisabledReason,
  });

  factory RemoteHookDescriptor.fromJson(Map<String, dynamic> row) =>
      RemoteHookDescriptor(
        name: _string(row['name'], fallback: _string(row['hookKey'])),
        hookKey: _string(row['hookKey']),
        triggerName: _string(row['triggerName']),
        paused: row['paused'] == true,
        runDisabled: row['runDisabled'] == true,
        runDisabledReason: _stringOrNull(row['runDisabledReason']),
      );
  final String name;
  final String hookKey;
  final String triggerName;

  final bool paused;

  final bool runDisabled;
  final String? runDisabledReason;
}

class RemoteWorktreeActivity {
  const RemoteWorktreeActivity({
    this.summary,
    this.plans = const [],
    this.todoLists = const [],
    this.scriptDescriptors = const [],
    this.scriptRuns = const [],
    this.pipelineRuns = const [],
    this.hookDescriptors = const [],
    this.hookRuns = const [],
    this.changedFiles = const [],
    this.pipelines = const [],
    this.backgroundProcesses = const [],
    this.watchers = const [],
  });

  final RemoteWorktreeSummary? summary;
  final List<RemoteActivityPlan> plans;

  final List<RemoteChatTodoList> todoLists;

  final List<RemoteScriptDescriptor> scriptDescriptors;
  final List<RemoteScriptRun> scriptRuns;
  final List<RemotePipelineRun> pipelineRuns;

  final List<RemoteHookDescriptor> hookDescriptors;
  final List<RemoteActivityRun> hookRuns;

  final List<RemoteChangedFile> changedFiles;

  final List<RemotePipelineDescriptor> pipelines;

  final List<RemoteBackgroundProcess> backgroundProcesses;

  final List<RemoteWatcher> watchers;

  RemoteWorktreeActivity withTodoLists(List<RemoteChatTodoList> lists) =>
      copyWith(todoLists: lists);
  RemoteWorktreeActivity copyWith({
    List<RemoteChatTodoList>? todoLists,
    List<RemoteHookDescriptor>? hookDescriptors,
  }) => RemoteWorktreeActivity(
    summary: summary,
    plans: plans,
    todoLists: todoLists ?? this.todoLists,
    scriptDescriptors: scriptDescriptors,
    scriptRuns: scriptRuns,
    pipelineRuns: pipelineRuns,
    hookDescriptors: hookDescriptors ?? this.hookDescriptors,
    hookRuns: hookRuns,
    changedFiles: changedFiles,
    pipelines: pipelines,
    backgroundProcesses: backgroundProcesses,
    watchers: watchers,
  );

  List<RemoteBackgroundProcess> backgroundProcessesForChat({
    required String workspaceLocalId,
    required String chatId,
  }) => [
    for (final process in backgroundProcesses)
      if (process.chatId == chatId &&
          process.workspaceLocalId == workspaceLocalId)
        process,
  ];

  List<RemotePipelineDescriptor> get dispatchablePipelines => [
    for (final pipeline in pipelines)
      if (pipeline.isDispatchable) pipeline,
  ];

  List<RemoteActivityRun> get scriptRows =>
      scriptActivityRows(scriptDescriptors, scriptRuns);

  bool get hasAnyActivity =>
      summary != null ||
      plans.isNotEmpty ||
      todoLists.isNotEmpty ||
      scriptDescriptors.isNotEmpty ||
      scriptRuns.isNotEmpty ||
      pipelineRuns.isNotEmpty ||
      hookDescriptors.isNotEmpty ||
      hookRuns.isNotEmpty ||
      changedFiles.isNotEmpty;
}

String? _stringOrNull(Object? value) => value is String ? value : null;

String _string(Object? value, {String fallback = ''}) =>
    value is String ? value : fallback;
