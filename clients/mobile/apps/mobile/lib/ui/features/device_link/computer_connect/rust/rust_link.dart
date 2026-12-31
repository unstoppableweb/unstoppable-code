import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/foundation.dart';

import '../../computer_link_model.dart';

final class RustComputerLink extends ChangeNotifier
    implements ComputerLinkModel {
  RustComputerLink({required this.service, required this.apply});

  final ConnectionService service;

  final void Function(AccountView view) apply;
  ConnectionView? _view;
  bool _disposed = false;

  bool _replaced = false;

  void update(ConnectionView? view) {
    if (_disposed || view == _view) return;
    final previous = _view;
    _view = view;
    if (previous?.phase == LinkPhase.connected &&
        view?.phase == LinkPhase.connected &&
        previous?.session != view?.session) {
      _replaced = true;
      notifyListeners();
      _replaced = false;
      if (_disposed) return;
    }
    notifyListeners();
  }

  Future<void> _intent(
    Future<AccountView> Function(ConnectionService service) intent,
  ) async {
    if (_disposed) return;
    try {
      apply(await intent(service));
    } on CoreFailure catch (error) {
      debugPrint('Computer connection intent failed: ${error.code}');
    }
  }

  @override
  DesktopLinkPhase get phase => _replaced
      ? LinkPhase.reconnecting
      : _view?.phase ?? LinkPhase.disconnected;
  @override
  int? get connectedSession =>
      phase == LinkPhase.connected ? _view?.session : null;
  @override
  String? get hostName => _view?.hostName;
  @override
  String? get orchestratorName => _view?.orchestratorName;
  @override
  BotGlyphView? get orchestratorGlyph => _view?.orchestratorGlyph;
  @override
  List<CustomBotView> get customBots => _view?.customBots ?? const [];
  @override
  DecisionsSupport get decisions =>
      _view?.decisions ?? DecisionsSupport.unknown;
  @override
  int get botsChanges => _view?.botsChanges ?? 0;
  @override
  bool get voiceCall =>
      phase == LinkPhase.connected && _view?.voiceCall == true;
  @override
  bool get reconnecting => phase == DesktopLinkPhase.reconnecting;
  bool get reconnectNoticeVisible => _view?.reconnectNoticeVisible == true;

  @override
  Future<void> reconnect() => _intent((service) => service.reconnect());

  @override
  ReconnectNotice reconnectNotice({required bool foreground}) =>
      RustReconnectNotice(this);

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}

final class RustReconnectNotice extends ChangeNotifier
    implements ReconnectNotice {
  RustReconnectNotice(this.link) {
    link.addListener(notifyListeners);
  }
  final RustComputerLink link;
  @override
  bool get visible => link.reconnectNoticeVisible;
  @override
  void setForeground(bool value) {}
  @override
  void dispose() {
    link.removeListener(notifyListeners);
    super.dispose();
  }
}
