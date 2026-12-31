import 'models.dart';
import 'state.dart';

abstract interface class DeviceChatReader {
  Stream<void> get updates;
  Stream<String> get successfulTurns;

  DeviceChatState? get state;
  bool get connected;
  bool get loading;
  bool get loadingOlder;

  bool get hydrating;

  bool get ready;

  int get selectionGeneration;

  String? get error;
  set error(String? value);

  Future<void> setConnected(bool value);
  Future<void> restoreConnection({required bool catalogLoaded});

  Future<bool> open(DeviceChatRef ref);

  Future<void> refresh();
  Future<void> loadOlder();
  Future<void> clearSelection({int? expectedGeneration});

  DeviceChatReadMarker get readReceipts;

  Future<void> closeTab(String id);
  Future<void> dispose();
}

abstract interface class DeviceChatReadMarker {
  void observe(DeviceChatState? state, {required bool enabled});
  void invalidate();
  void retry();
  void dispose();
}
