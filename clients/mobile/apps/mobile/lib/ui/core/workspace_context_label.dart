import 'package:mobile/data/models/workspace_context.dart';

final class WorkspaceContextLabel {
  const WorkspaceContextLabel(this.value);

  final String value;

  static String fallback(WorkspaceContext? context) => context == null
      ? 'your current context'
      : context.isPersonal
      ? 'Personal'
      : 'this organization';
}
