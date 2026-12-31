import 'package:computer_connect_core/computer_connect_core.dart' as core;
import 'package:mobile/data/models/chat_tab_item.dart';
import 'package:mobile/device_link/chats/state.dart';
import 'package:mobile/device_link/protocol.dart';
import 'package:mobile/device_link/worktree_ref.dart';
import 'package:mobile/ui/core/file_viewer/file_viewer_source.dart';

final class ComputerFileOutsideWorktree extends DeviceLinkException {
  const ComputerFileOutsideWorktree()
    : super('The file is outside this worktree.');
}

final class ComputerFileTab implements ChatFileTabItem {
  const ComputerFileTab(this.tab);
  final core.FileTabView tab;

  @override
  String get fileTabId => tab.id;
  @override
  String get displayTitle => tab.title;
  @override
  String? get displayFolder => tab.folder;
}

final class ComputerFileLocation {
  const ComputerFileLocation({
    required this.path,
    required this.source,
    required this.close,
  });
  final String path;
  final FileViewerSource source;
  final void Function() close;
}

final class ComputerFileRoot {
  const ComputerFileRoot(this.root);
  final core.FileRootView root;

  String get name => root.name;
}

final class ComputerFolderEntry {
  const ComputerFolderEntry({
    required this.name,
    required this.path,
    required this.isDirectory,
    required this.isIgnored,
  });
  final String name;

  final String path;
  final bool isDirectory;

  final bool isIgnored;
}

abstract interface class ComputerFiles {
  List<ComputerFileTab> tabs(DeviceChatState? state);

  Future<ComputerFileLocation> open(ComputerFileTab tab);

  Future<List<ComputerFileRoot>> roots(DeviceWorktreeRef ref);

  Future<List<ComputerFolderEntry>> folder(
    ComputerFileRoot root,
    String relativeDir,
  );

  Future<ComputerFileLocation?> openLink(DeviceWorktreeRef ref, String href);

  Future<bool> hasLinkedFile(DeviceWorktreeRef ref, String href);

  ComputerFileLocation openUnder(ComputerFileRoot root, String path);

  void clear();
}
