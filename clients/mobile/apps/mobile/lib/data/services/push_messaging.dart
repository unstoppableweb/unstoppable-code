import 'dart:async';

enum PushPermissionStatus { granted, denied, notDetermined }

final class PushMessage {
  const PushMessage({this.title, this.body, this.data = const {}});

  final String? title;

  final String? body;

  final Map<String, String> data;
}

String? foldPushSubtitle(String? subtitle, String? body) {
  if (subtitle == null || subtitle.isEmpty) return body;
  if (body == null || body.isEmpty) return subtitle;
  return '$subtitle\n$body';
}

abstract interface class PushMessaging {
  Future<PushPermissionStatus> requestPermission();

  Future<String?> getToken();

  Stream<String> get onTokenRefresh;

  Future<void> deleteToken();

  Stream<PushMessage> get onForegroundMessage;

  Stream<PushMessage> get onNotificationOpened;

  Future<PushMessage?> getInitialMessage();
}

final class FakePushMessaging implements PushMessaging {
  FakePushMessaging({
    this.permissionResult = PushPermissionStatus.granted,
    this.token,
    this.getTokenError,
    this.getTokenFailuresRemaining = 0,
    this.deleteTokenError,
  });

  PushPermissionStatus permissionResult;

  String? token;

  Object? getTokenError;

  int getTokenFailuresRemaining;

  Object? deleteTokenError;

  int requestPermissionCallCount = 0;

  int getTokenCallCount = 0;

  int deleteTokenCallCount = 0;

  PushMessage? initialMessage;

  bool _initialMessageConsumed = false;

  final StreamController<String> _refreshController =
      StreamController<String>.broadcast();

  final StreamController<PushMessage> _foregroundController =
      StreamController<PushMessage>.broadcast();

  final StreamController<PushMessage> _openedController =
      StreamController<PushMessage>.broadcast();

  @override
  Future<PushPermissionStatus> requestPermission() async {
    requestPermissionCallCount++;
    return permissionResult;
  }

  @override
  Future<String?> getToken() async {
    getTokenCallCount++;
    if (getTokenError != null && getTokenFailuresRemaining > 0) {
      getTokenFailuresRemaining--;
      throw getTokenError!;
    }
    return token;
  }

  @override
  Stream<String> get onTokenRefresh => _refreshController.stream;

  @override
  Future<void> deleteToken() async {
    deleteTokenCallCount++;
    if (deleteTokenError != null) {
      throw deleteTokenError!;
    }
    token = null;
  }

  void emitTokenRefresh(String newToken) {
    token = newToken;
    _refreshController.add(newToken);
  }

  @override
  Stream<PushMessage> get onForegroundMessage => _foregroundController.stream;

  @override
  Stream<PushMessage> get onNotificationOpened => _openedController.stream;

  @override
  Future<PushMessage?> getInitialMessage() async {
    if (_initialMessageConsumed) {
      return null;
    }
    _initialMessageConsumed = true;
    return initialMessage;
  }

  void emitForegroundMessage(PushMessage message) {
    _foregroundController.add(message);
  }

  void emitNotificationOpened(PushMessage message) {
    _openedController.add(message);
  }
}
