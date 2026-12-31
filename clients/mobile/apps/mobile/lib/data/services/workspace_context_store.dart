import 'package:mobile/data/models/workspace_context.dart';
import 'package:shared_preferences/shared_preferences.dart';

abstract interface class WorkspaceContextStore {
  Future<WorkspaceContext?> read(String accountId);

  Future<void> write(String accountId, WorkspaceContext context);
}

const String _personal = 'personal';
const String _organizationPrefix = 'organization:';

String _encode(WorkspaceContext context) => switch (context.organizationId) {
  null => _personal,
  final organizationId => '$_organizationPrefix$organizationId',
};

WorkspaceContext? _decode(String? value) {
  if (value == _personal) return const WorkspaceContext.personal();
  if (value == null || !value.startsWith(_organizationPrefix)) return null;
  final organizationId = value.substring(_organizationPrefix.length);
  return organizationId.isEmpty
      ? null
      : WorkspaceContext.organization(organizationId);
}

final class SharedPrefsWorkspaceContextStore implements WorkspaceContextStore {
  const SharedPrefsWorkspaceContextStore({required this.namespace});

  final String namespace;

  String _key(String accountId) =>
      'canopy.workspace_context.$namespace.$accountId';

  @override
  Future<WorkspaceContext?> read(String accountId) async {
    final prefs = await SharedPreferences.getInstance();
    return _decode(prefs.getString(_key(accountId)));
  }

  @override
  Future<void> write(String accountId, WorkspaceContext context) async {
    final prefs = await SharedPreferences.getInstance();
    if (!await prefs.setString(_key(accountId), _encode(context))) {
      throw StateError('The workspace context was not saved.');
    }
  }
}

final class InMemoryWorkspaceContextStore implements WorkspaceContextStore {
  final Map<String, WorkspaceContext> _saved = {};

  @override
  Future<WorkspaceContext?> read(String accountId) async => _saved[accountId];

  @override
  Future<void> write(String accountId, WorkspaceContext context) async {
    _saved[accountId] = context;
  }
}
