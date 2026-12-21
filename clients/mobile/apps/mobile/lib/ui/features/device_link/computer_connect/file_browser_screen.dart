import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/app-bar/canopy_app_bar.dart';
import 'package:mobile/core/design-system/app-bar/canopy_scaffold.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/spinner/comet_spinner.dart';
import 'package:mobile/device_link/worktree_ref.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/file_viewer/file_viewer_source.dart';
import '../chats_view_model.dart';
import 'file_browser_model.dart';
import 'file_screen.dart';

/// Browses a chat's worktree on the computer one folder at a time, like
/// the web's file explorer, and opens files in the viewer. Read-only.
class DeviceFileBrowserScreen extends StatefulWidget {
  /// The worktree's roots, or the only root's top folder.
  DeviceFileBrowserScreen.worktree({
    super.key,
    required this.model,
    required DeviceWorktreeRef ref,
  }) : title = 'Files',
       read = readWorktreeTop(model.files, ref);

  const DeviceFileBrowserScreen._folder({
    required this.model,
    required this.title,
    required this.read,
  });

  final DeviceChatsViewModel model;
  final String title;
  final FileBrowserRead read;

  @override
  State<DeviceFileBrowserScreen> createState() =>
      _DeviceFileBrowserScreenState();
}

class _DeviceFileBrowserScreenState extends State<DeviceFileBrowserScreen> {
  late final FileBrowserListing _listing = FileBrowserListing(
    read: widget.read,
    online: widget.model.online,
  );

  @override
  void initState() {
    super.initState();
    widget.model.addListener(_onModelChanged);
    unawaited(_listing.load());
  }

  @override
  void dispose() {
    widget.model.removeListener(_onModelChanged);
    _listing.dispose();
    super.dispose();
  }

  void _onModelChanged() => _listing.setOnline(widget.model.online);

  void _open(FileBrowserRow row) {
    final model = widget.model;
    final Widget screen = switch (row) {
      FileBrowserRootRow(:final root) => DeviceFileBrowserScreen._folder(
        model: model,
        title: root.name,
        read: readFolder(model.files, root, ''),
      ),
      FileBrowserEntryRow(:final root, :final entry) when entry.isDirectory =>
        DeviceFileBrowserScreen._folder(
          model: model,
          title: entry.name,
          read: readFolder(model.files, root, entry.path),
        ),
      FileBrowserEntryRow(:final root, :final entry) => DeviceFileScreen(
        model: model,
        location: model.files.openUnder(root, entry.path),
      ),
    };
    unawaited(
      Navigator.of(
        context,
      ).push(MaterialPageRoute<void>(builder: (_) => screen)),
    );
  }

  @override
  Widget build(BuildContext context) => CanopyScaffold(
    appBar: CanopyAppBar(
      automaticallyImplyLeading: true,
      content: Text(
        widget.title,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: Theme.of(context).textTheme.titleMedium,
      ),
    ),
    body: Builder(
      builder: (context) => FileBrowserBody(
        padding: CanopyScaffold.contentPaddingOf(context),
        listing: _listing,
        onOpen: _open,
      ),
    ),
  );
}

/// A browser screen's rows, failure, or loading spinner.
class FileBrowserBody extends StatelessWidget {
  const FileBrowserBody({
    super.key,
    required this.padding,
    required this.listing,
    required this.onOpen,
  });

  final EdgeInsets padding;
  final FileBrowserListing listing;
  final ValueChanged<FileBrowserRow> onOpen;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: listing,
    builder: (context, _) {
      final rows = listing.rows;
      if (rows != null) {
        return _FolderRows(padding: padding, rows: rows, onOpen: onOpen);
      }
      final problem = listing.problem;
      if (problem != null) {
        return _FolderProblem(
          padding: padding,
          problem: problem,
          retrying: listing.loading,
          onRetry: () => unawaited(listing.load()),
        );
      }
      return const Center(
        child: CometSpinner(semanticsLabel: 'Loading files', size: 20),
      );
    },
  );
}

class _FolderRows extends StatelessWidget {
  const _FolderRows({
    required this.padding,
    required this.rows,
    required this.onOpen,
  });

  final EdgeInsets padding;
  final List<FileBrowserRow> rows;
  final ValueChanged<FileBrowserRow> onOpen;

  @override
  Widget build(BuildContext context) {
    if (rows.isEmpty) {
      return Padding(
        padding: padding,
        child: Center(
          child: Text(
            'This folder is empty.',
            style: Theme.of(context).textTheme.bodyMedium?.copyWith(
              color: AppColors.of(context).foregroundSecondary,
            ),
          ),
        ),
      );
    }
    return ListView.builder(
      padding: padding.add(const EdgeInsets.symmetric(vertical: 4)),
      itemCount: rows.length,
      itemBuilder: (context, index) {
        final row = rows[index];
        return _FolderRow(row: row, onTap: () => onOpen(row));
      },
    );
  }
}

/// A root, folder or file: its glyph and name, dimmed when Git ignores
/// it, with a chevron on anything that opens a folder.
class _FolderRow extends StatelessWidget {
  const _FolderRow({required this.row, required this.onTap});

  final FileBrowserRow row;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final (name, key, folder, ignored) = switch (row) {
      FileBrowserRootRow(:final root) => (
        root.name,
        'file-browser-root:${root.root.id}',
        true,
        false,
      ),
      FileBrowserEntryRow(:final root, :final entry) => (
        entry.name,
        'file-browser-entry:${root.root.id}:${entry.path}',
        entry.isDirectory,
        entry.isIgnored,
      ),
    };
    final tint = ignored ? colors.foregroundMuted : colors.foreground;
    return Semantics(
      button: true,
      excludeSemantics: true,
      label: folder ? '$name, folder' : name,
      onTap: onTap,
      child: InkWell(
        key: ValueKey(key),
        onTap: onTap,
        // DESIGN.md: touch targets at least 44 x 44.
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 44),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
            child: Row(
              children: [
                CanopyIcon(
                  glyph: folder ? CanopyGlyph.folder1 : CanopyGlyph.fileText,
                  size: 16,
                  tint: ignored
                      ? colors.foregroundMuted
                      : colors.foregroundSecondary,
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Text(
                    name,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: Theme.of(
                      context,
                    ).textTheme.bodyMedium?.copyWith(color: tint),
                  ),
                ),
                if (folder) ...[
                  const SizedBox(width: 8),
                  CanopyIcon(
                    glyph: CanopyGlyph.chevronRightSmall,
                    size: 16,
                    tint: colors.foregroundMuted,
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}

String _folderProblemMessage(FileViewerProblem problem) => switch (problem) {
  FileViewerProblem.notFound =>
    "Couldn't find this folder. It may have been moved or deleted.",
  FileViewerProblem.offline =>
    'Your computer is offline. Files show when it reconnects.',
  FileViewerProblem.outdatedHost =>
    'Update the app on your computer to browse its files.',
  FileViewerProblem.permissionDenied =>
    "You don't have permission to open this folder.",
  FileViewerProblem.sessionEnded =>
    'The connection to your computer ended. Go back and reconnect.',
  _ => "Couldn't load this folder. Try again.",
};

class _FolderProblem extends StatelessWidget {
  const _FolderProblem({
    required this.padding,
    required this.problem,
    required this.retrying,
    required this.onRetry,
  });

  final EdgeInsets padding;
  final FileViewerProblem problem;
  final bool retrying;
  final VoidCallback onRetry;

  bool get _canRetry =>
      problem == FileViewerProblem.timedOut ||
      problem == FileViewerProblem.unavailable ||
      problem == FileViewerProblem.unsupported ||
      problem == FileViewerProblem.invalidPath;

  @override
  Widget build(BuildContext context) => Padding(
    padding: padding.add(const EdgeInsets.symmetric(horizontal: 24)),
    child: Center(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(
            _folderProblemMessage(problem),
            key: const ValueKey('file-browser-problem'),
            textAlign: TextAlign.center,
            style: Theme.of(context).textTheme.bodyMedium?.copyWith(
              color: AppColors.of(context).foregroundSecondary,
            ),
          ),
          if (_canRetry) ...[
            const SizedBox(height: 16),
            CanopyButton(
              key: const ValueKey('file-browser-retry'),
              label: retrying ? 'Trying again…' : 'Try again',
              loading: retrying,
              variant: CanopyButtonVariant.inline,
              onPressed: retrying ? null : onRetry,
            ),
          ],
        ],
      ),
    ),
  );
}
