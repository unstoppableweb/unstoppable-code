String? cloudRunPushUrl(Map<String, String> data, String appOrigin) {
  if (data['type'] != 'cloud_run') return null;
  final url = Uri.tryParse(data['url'] ?? '');
  final app = Uri.tryParse(appOrigin);
  if (url == null || app == null) return null;
  bool web(Uri uri) =>
      (uri.scheme == 'https' || uri.scheme == 'http') && uri.host.isNotEmpty;
  if (!web(url) || !web(app) || url.origin != app.origin) return null;
  return url.toString();
}

final _relayDeviceId = RegExp(r'^[A-Za-z0-9_-]{22}$');

({String computerId, String clientChatId})? computerChatPushTarget(
  Map<String, String> data,
) {
  final computerId = data['computerId'];
  final clientChatId = data['clientChatId'];
  if (computerId == null || !_relayDeviceId.hasMatch(computerId)) return null;
  if (clientChatId == null || clientChatId.isEmpty) return null;
  return (computerId: computerId, clientChatId: clientChatId);
}

final _decisionId = RegExp(
  r'^bot_decision_[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$',
);

({String computerId, String decisionId})? botDecisionPushTarget(
  Map<String, String> data,
) {
  if (data['type'] != 'bot_decision') return null;
  final computerId = data['computerId'];
  final decisionId = data['decisionId'];
  if (computerId == null || !_relayDeviceId.hasMatch(computerId)) return null;
  if (decisionId == null || !_decisionId.hasMatch(decisionId)) return null;
  return (computerId: computerId, decisionId: decisionId);
}
