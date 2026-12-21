import 'package:computer_connect_core/computer_connect_core.dart' as core;
import 'package:mobile/data/models/chat_tab_item.dart';
import 'package:mobile/device_link/chats/state.dart';
import 'package:mobile/device_link/protocol.dart';
import 'package:mobile/device_link/worktree_ref.dart';
import 'package:mobile/ui/core/file_viewer/file_viewer_source.dart';

/// No root of the file's worktree holds it, so it cannot open here.
final class ComputerFileOutsideWorktree extends DeviceLinkException {
  const ComputerFileOutsideWorktree()
    : super('The file is outside this worktree.');
}

/// A file tab in the shared chat-tabs sheet: the core's view of it.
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

/// An opened file tab: the viewer's path under its worktree root, the
/// source that reads it and the files it links to, and [close] for when
/// the viewer goes.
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

/// One of a worktree's roots to browse: a repository, its attachments or
/// the workspace folder.
final class ComputerFileRoot {
  const ComputerFileRoot(this.root);
  final core.FileRootView root;

  String get name => root.name;
}

/// One entry of a listed folder, in the computer's order.
final class ComputerFolderEntry {
  const ComputerFolderEntry({
    required this.name,
    required this.path,
    required this.isDirectory,
    required this.isIgnored,
  });
  final String name;

  /// `/`-separated, under the root; a file's viewer path.
  final String path;
  final bool isDirectory;

  /// Git ignores it; the browser dims it.
  final bool isIgnored;
}

/// Lists and opens the file tabs for the selected chat, and browses its
/// worktree's folders.
abstract interface class ComputerFiles {
  /// The selected chat's worktree file tabs, in tab order.
  List<ComputerFileTab> tabs(DeviceChatState? state);

  /// Finds [tab]'s worktree root. Throws [ComputerFileOutsideWorktree]
  /// when no root holds it and [DeviceLinkException] when the roots could
  /// not be read.
  Future<ComputerFileLocation> open(ComputerFileTab tab);

  /// [ref]'s worktree roots. Throws [FileViewerException] when they
  /// cannot be read.
  Future<List<ComputerFileRoot>> roots(DeviceWorktreeRef ref);

  /// The entries of [relativeDir] under [root], `''` for the root itself.
  /// Throws [FileViewerException] when the folder cannot be listed.
  Future<List<ComputerFolderEntry>> folder(
    ComputerFileRoot root,
    String relativeDir,
  );

  /// Finds the file [href], an agent's transcript link, names in [ref]'s
  /// worktree. Null when it names no file there; throws
  /// [FileViewerException] when it cannot be resolved.
  Future<ComputerFileLocation?> openLink(DeviceWorktreeRef ref, String href);

  /// Whether [href] names a file in [ref]'s worktree, without opening it.
  /// Throws [FileViewerException] when it cannot be resolved.
  Future<bool> hasLinkedFile(DeviceWorktreeRef ref, String href);

  /// Opens [path], a file listed under [root], for the viewer.
  ComputerFileLocation openUnder(ComputerFileRoot root, String path);

  /// Forgets cached roots, for example after a reconnect.
  void clear();
}
