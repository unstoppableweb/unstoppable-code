final class WorkspaceContext {
  const WorkspaceContext.personal() : organizationId = null;

  const WorkspaceContext.organization(String this.organizationId);

  final String? organizationId;

  bool get isPersonal => organizationId == null;

  @override
  bool operator ==(Object other) =>
      other is WorkspaceContext && other.organizationId == organizationId;

  @override
  int get hashCode => organizationId.hashCode;

  @override
  String toString() => isPersonal
      ? 'WorkspaceContext.personal()'
      : 'WorkspaceContext.organization($organizationId)';
}

enum WorkspaceContextSelection { saved, unsaved, refused, superseded }
