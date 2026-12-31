import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:mobile/ui/features/live_share/live_share_ports.dart';

final class RustLiveShareViewHandle implements LiveShareViewHandle {
  RustLiveShareViewHandle(this._viewer);

  final LiveShareViewer _viewer;

  @override
  Stream<LiveShareViewState> states() => _viewer.states();
  @override
  void follow() => _viewer.follow();
  @override
  void show(String tabId) => _viewer.show_(tabId: tabId);
  @override
  LiveShareProxyView proxy() => _viewer.proxy();
  @override
  Future<LiveShareFileView> readPage(String tabId) =>
      _viewer.readPage(tabId: tabId);
  @override
  void close() => _viewer.close();
}
