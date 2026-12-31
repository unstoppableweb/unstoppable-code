import 'package:flutter/foundation.dart';
import 'package:mobile/data/models/workspace_context.dart';
import 'home_recent_chats.dart';

abstract interface class PushChatRouter {
  Future<HomeRecentChat?> resolve({
    required String computerId,
    required String clientChatId,
    required WorkspaceContext? workspaceContext,
  });
}

final class HomeChatOpenRequests extends ChangeNotifier {
  HomeRecentChat? _pending;
  int _navigation = 0;

  int get navigation => _navigation;

  void noteNavigation() => _navigation++;

  void request(HomeRecentChat chat, {int? since}) {
    if (since != null && since != _navigation) return;
    _pending = chat;
    notifyListeners();
  }

  HomeRecentChat? take() {
    final chat = _pending;
    _pending = null;
    return chat;
  }
}
