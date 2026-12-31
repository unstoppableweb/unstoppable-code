import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:mobile/data/models/live_share.dart';

typedef LiveShareDirectory = Future<List<SharedLiveShare>> Function();

abstract interface class LiveShareViewHandle {
  Stream<LiveShareViewState> states();
  void follow();
  void show(String tabId);
  LiveShareProxyView proxy();
  Future<LiveShareFileView> readPage(String tabId);
  void close();
}

typedef LiveShareOpener =
    Future<LiveShareViewHandle> Function(String grantId, String hostDeviceId);
