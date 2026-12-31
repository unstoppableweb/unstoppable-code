library;

enum RemotePipelineOrigin { bundled, user, project, shared, curated }

class RemotePipelineDescriptor {
  const RemotePipelineDescriptor({
    required this.pipelineId,
    required this.name,
    this.description,
    this.origin = RemotePipelineOrigin.project,
    this.triggerTypes = const [],
    this.scopes = const ['directory'],
  });

  final String pipelineId;
  final String name;
  final String? description;
  final RemotePipelineOrigin origin;
  final List<String> triggerTypes;

  final List<String> scopes;

  bool get isDispatchable =>
      triggerTypes.contains('dispatch') &&
      (scopes.contains('directory') || scopes.contains('worktree')) &&
      origin != RemotePipelineOrigin.shared &&
      !pipelineId.startsWith('shared:');
}

enum RemotePipelineInputType { string, boolean, number, choice }

class RemotePipelineInputDefinition {
  const RemotePipelineInputDefinition({
    required this.name,
    this.description,
    this.required = false,
    this.defaultValue,
    this.type = RemotePipelineInputType.string,
    this.options = const [],
    this.min,
    this.max,
    this.hideInUi = false,
  });

  final String name;
  final String? description;
  final bool required;
  final String? defaultValue;
  final RemotePipelineInputType type;
  final List<String> options;
  final num? min;
  final num? max;

  final bool hideInUi;
}

class RemotePipelineDispatchForm {
  const RemotePipelineDispatchForm({
    required this.inputs,
    this.inputsOmitted = false,
    this.unsupportedReason,
  });

  final List<RemotePipelineInputDefinition> inputs;

  final bool inputsOmitted;

  final String? unsupportedReason;

  bool get canDispatch => !inputsOmitted && unsupportedReason == null;
}
