library;

class RemotePipelineRunProgress {
  const RemotePipelineRunProgress({
    required this.completedSteps,
    required this.totalSteps,
  });

  final int completedSteps;
  final int totalSteps;
}

class RemotePipelineRunStep {
  const RemotePipelineRunStep({
    required this.stepId,
    required this.name,
    required this.status,
    this.attempt,
    this.iteration,
    this.recovery,
    this.outputTail,
  });

  final String stepId;
  final String name;
  final String status;
  final int? attempt;
  final int? iteration;
  final int? recovery;

  final String? outputTail;

  RemotePipelineRunStep withOutputTail(String? tail) => RemotePipelineRunStep(
    stepId: stepId,
    name: name,
    status: status,
    attempt: attempt,
    iteration: iteration,
    recovery: recovery,
    outputTail: tail,
  );
}

class RemotePipelineRunVariant {
  const RemotePipelineRunVariant({
    required this.jobId,
    required this.name,
    required this.status,
    this.matrix = const {},
    this.steps = const [],
  });

  final String jobId;
  final String name;
  final String status;
  final Map<String, dynamic> matrix;
  final List<RemotePipelineRunStep> steps;
}

class RemotePipelineRunJob {
  const RemotePipelineRunJob({
    required this.jobId,
    required this.name,
    required this.status,
    this.needs,
    this.steps = const [],
    this.variants = const [],
    this.expansion,
    this.expansionError,
  });

  final String jobId;
  final String name;
  final String status;

  final List<String>? needs;
  final List<RemotePipelineRunStep> steps;
  final List<RemotePipelineRunVariant> variants;

  final String? expansion;
  final String? expansionError;
}

class RemotePipelineRunStatusReason {
  const RemotePipelineRunStatusReason({
    required this.id,
    required this.kind,
    required this.code,
    this.provider,
    this.resetsAt,
  });

  final String id;
  final String kind;
  final String code;
  final String? provider;
  final String? resetsAt;
}

class RemotePipelinePauseCheckpoint {
  const RemotePipelinePauseCheckpoint({
    required this.id,
    required this.kind,
    required this.jobId,
    required this.stepId,
    this.title,
    this.message,
    this.fieldLabels = const [],
  });

  final String id;
  final String kind;
  final String jobId;
  final String stepId;
  final String? title;
  final String? message;

  final List<String> fieldLabels;
}

class RemotePipelineRunChatTurn {
  const RemotePipelineRunChatTurn({
    required this.chatId,
    required this.userMessageId,
    required this.relation,
  });

  final String chatId;

  final String userMessageId;

  final String relation;

  @override
  bool operator ==(Object other) =>
      other is RemotePipelineRunChatTurn &&
      other.chatId == chatId &&
      other.userMessageId == userMessageId &&
      other.relation == relation;

  @override
  int get hashCode => Object.hash(chatId, userMessageId, relation);
}

class RemotePipelineRunChatFollowUp {
  const RemotePipelineRunChatFollowUp({
    required this.planAvailable,
    required this.reportAvailable,
  });

  final bool planAvailable;
  final bool reportAvailable;

  bool get hasOutput => planAvailable || reportAvailable;
}

Object? keepHeldPipelineRunChatTurns(Object? incoming, Object? held) {
  if (incoming is! List || held is! List) return incoming;
  final links = <Object, List<dynamic>>{
    for (final row in held)
      if (row case {'localId': final Object id, 'chatTurns': final List turns})
        id: turns,
  };
  bool keeps(Object? row) =>
      row is Map<String, dynamic> &&
      row['chatTurns'] is! List &&
      links.containsKey(row['localId']);
  if (!incoming.any(keeps)) return incoming;
  return [
    for (final row in incoming)
      if (row is Map<String, dynamic> && keeps(row))
        {...row, 'chatTurns': links[row['localId']]}
      else
        row,
  ];
}

enum RemotePipelineRunAction { cancel, resume, retry }

class RemotePipelineRun {
  const RemotePipelineRun({
    required this.localId,
    required this.pipelineName,
    required this.status,
    this.pipelineId,
    this.workspaceLocalId,
    this.worktreeLocalId,
    this.startedAt,
    this.finishedAt,
    this.parentExecutionId,
    this.triggerSource,
    this.hidden = false,
    this.truncated = false,
    this.outputTail,
    this.progress,
    this.statusReasons = const [],
    this.pendingPauses = const [],
    this.jobs,
    this.chatTurns,
    this.chatFollowUp,
  });

  final String localId;
  final String? pipelineId;
  final String pipelineName;
  final String? workspaceLocalId;
  final String? worktreeLocalId;

  final String status;
  final String? startedAt;
  final String? finishedAt;
  final String? parentExecutionId;

  final String? triggerSource;

  final bool hidden;

  final bool truncated;

  final String? outputTail;

  final RemotePipelineRunProgress? progress;
  final List<RemotePipelineRunStatusReason> statusReasons;
  final List<RemotePipelinePauseCheckpoint> pendingPauses;

  final List<RemotePipelineRunJob>? jobs;

  final List<RemotePipelineRunChatTurn>? chatTurns;

  final RemotePipelineRunChatFollowUp? chatFollowUp;

  bool get isRoot => parentExecutionId == null;

  bool get hasDetail => jobs != null;
}
