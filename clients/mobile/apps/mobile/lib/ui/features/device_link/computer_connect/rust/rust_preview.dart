import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:mobile/ui/core/proxied_page/proxied_page_storage.dart';

import '../preview/preview_ports.dart';

final class RustComputerPreview implements ComputerPreview {
  RustComputerPreview(this._create, this.pages);

  final PreviewService Function() _create;
  late final PreviewService _service = _create();
  @override
  final ProxiedPageStorage pages;

  @override
  Future<PreviewHandle> open() async {
    final service = _service;
    return _RustPreviewHandle(await service.open());
  }

  @override
  Future<List<PreviewScriptView>> servers(
    String projectId,
    String worktreeId,
  ) async {
    final service = _service;
    return service.servers(projectId: projectId, worktreeId: worktreeId);
  }
}

final class _RustPreviewHandle implements PreviewHandle {
  _RustPreviewHandle(this._viewer);

  final PreviewViewer _viewer;

  @override
  PreviewStatus status() => _viewer.status();
  @override
  Future<void> ended() => _viewer.ended();
  @override
  LiveShareProxyView? proxy() => _viewer.proxy();
  @override
  void close() => _viewer.close();
}
