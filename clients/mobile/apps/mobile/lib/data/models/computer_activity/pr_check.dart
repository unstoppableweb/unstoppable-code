class RemotePrCheck {
  const RemotePrCheck({
    required this.name,
    this.status,
    this.executionState,
    this.detailsUri,
  });

  final String name;

  final String? status;

  final String? executionState;

  final Uri? detailsUri;

  static List<RemotePrCheck> listFromJson(Object? json) {
    if (json is! List) return const [];
    return [for (final entry in json) ?_fromJson(entry)];
  }

  static RemotePrCheck? _fromJson(Object? json) {
    if (json is! Map) return null;
    final name = json['name'];
    if (name is! String || name.isEmpty) return null;
    final status = json['status'];
    final executionState = json['executionState'];
    return RemotePrCheck(
      name: name,
      status: status is String ? status : null,
      executionState: executionState is String ? executionState : null,
      detailsUri: _webUri(json['detailsUrl']),
    );
  }

  static Uri? _webUri(Object? value) {
    if (value is! String) return null;
    final uri = Uri.tryParse(value.trim());
    if (uri == null || uri.host.isEmpty) return null;
    return uri.scheme == 'https' || uri.scheme == 'http' ? uri : null;
  }
}
