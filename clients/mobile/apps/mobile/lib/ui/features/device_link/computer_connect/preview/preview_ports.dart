import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:mobile/ui/core/proxied_page/proxied_page_storage.dart';

abstract interface class ComputerPreview {
  ProxiedPageStorage get pages;

  Future<PreviewHandle> open();

  Future<List<PreviewScriptView>> servers(String projectId, String worktreeId);
}

abstract interface class PreviewHandle {
  PreviewStatus status();

  Future<void> ended();
  LiveShareProxyView? proxy();
  void close();
}
