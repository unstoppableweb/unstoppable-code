import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_svg/flutter_svg.dart';
import 'package:mobile/core/design-system/app-bar/canopy_app_bar.dart';
import 'package:mobile/core/design-system/app-bar/canopy_scaffold.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/icon-button/canopy_icon_button.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/spinner/comet_spinner.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/file_viewer/file_download_model.dart';
import 'package:mobile/ui/core/file_viewer/file_image_screen.dart';
import 'package:mobile/ui/core/file_viewer/file_viewer_page_view.dart';
import 'package:mobile/ui/core/file_viewer/file_viewer_source.dart';
import 'package:mobile/ui/core/file_viewer/file_viewer_view_model.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/widgets/message_markdown.dart';

/// Full-screen, read-only view of one file on a connected computer
/// (CAN-5130). Markdown opens formatted, with images read from the same
/// root; HTML opens rendered; an image file opens zoomable; other text opens
/// as source. A file it cannot preview (documents, video, binary files, an
/// image too large to preview) offers [download] instead, which saves it to
/// the phone and opens it in the phone's app for it; a spreadsheet's text
/// offers it beside the preview.
///
/// The caller owns [file] and its session: when the session ends it calls
/// [FileViewerViewModel.endSession], and the screen then closes an open
/// image. Closing the screen or ending the session also releases the decoded
/// images it shows from Flutter's image cache.
class FileViewerScreen extends StatefulWidget {
  const FileViewerScreen({
    super.key,
    required this.file,
    required this.download,
  });

  final FileViewerViewModel file;
  final FileDownloadModel download;

  @override
  State<FileViewerScreen> createState() => _FileViewerScreenState();
}

class _FileViewerScreenState extends State<FileViewerScreen> {
  Route<void>? _imageRoute;

  /// Every image buffer this screen showed. `Image.memory` caches each one
  /// globally under `MemoryImage(bytes)`, outside the view model's budget
  /// and even after the view model evicts it. Weak references find those
  /// entries without keeping the buffers alive.
  final _shownImages = <WeakReference<Uint8List>>[];

  FileViewerViewModel get _file => widget.file;
  FileDownloadModel get _download => widget.download;

  @override
  void initState() {
    super.initState();
    _file.addListener(_onFileChanged);
    _download.addListener(_onDownloadChanged);
  }

  @override
  void dispose() {
    _file.removeListener(_onFileChanged);
    _download.removeListener(_onDownloadChanged);
    _releaseImages();
    super.dispose();
  }

  void _onFileChanged() {
    if (!_file.ended) return;
    if (_imageRoute case final route? when route.isActive) {
      Navigator.of(context).removeRoute(route);
    }
    _imageRoute = null;
    _releaseImages();
  }

  FileDownloadPhase? _shownPhase;
  bool _shownNoApp = false;

  /// The header's Download has no panel to report in, so a spreadsheet's
  /// failed or unopenable download is told in a snackbar.
  void _onDownloadChanged() {
    final phase = _download.phase;
    final noApp = _download.noApp;
    final changed = phase != _shownPhase || noApp != _shownNoApp;
    _shownPhase = phase;
    _shownNoApp = noApp;
    if (!changed || _file.offersDownloadOnly) return;
    final message = switch (phase) {
      FileDownloadPhase.failed => _downloadProblemMessage(_download.problem),
      FileDownloadPhase.saved when noApp => _savedNoAppMessage(context),
      FileDownloadPhase.saved when _download.problem != null =>
        _savedOpenFailedMessage(context),
      _ => null,
    };
    if (message == null) return;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(message)));
  }

  Future<Uint8List> _readImage(String source) =>
      _file.readImage(source).then(_trackImage);

  Uint8List _trackImage(Uint8List bytes) {
    _shownImages.removeWhere((shown) => shown.target == null);
    if (!_shownImages.any((shown) => identical(shown.target, bytes))) {
      _shownImages.add(WeakReference(bytes));
    }
    return bytes;
  }

  /// Evicts only this screen's keys; other cached images stay.
  void _releaseImages() {
    for (final shown in _shownImages) {
      if (shown.target case final bytes?) {
        imageCache.evict(MemoryImage(bytes));
      }
    }
    _shownImages.clear();
  }

  void _openImage(String source, Uint8List bytes) {
    // One image at a time, so a session change can close every one.
    if (_file.ended || (_imageRoute?.isActive ?? false)) return;
    _trackImage(bytes);
    final name = source.split(RegExp('[?#]')).first.split('/').last;
    final route = MaterialPageRoute<void>(
      fullscreenDialog: true,
      builder: (_) =>
          FileImageScreen(bytes: bytes, label: name.isEmpty ? 'Image' : name),
    );
    _imageRoute = route;
    unawaited(Navigator.of(context).push(route));
  }

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return ListenableBuilder(
      listenable: Listenable.merge([_file, _download]),
      builder: (context, _) {
        final folders = _file.folders;
        final downloading = _download.phase == FileDownloadPhase.downloading;
        return CanopyScaffold(
          appBar: CanopyAppBar(
            automaticallyImplyLeading: true,
            content: Text(_file.fileName),
            trailing:
                _file.offersDownloadBesidePreview && _file.contents != null
                ? CanopyIconButton(
                    key: const ValueKey('file-viewer-header-download'),
                    glyph: CanopyGlyph.fileDown,
                    tooltip: downloading ? 'Downloading…' : 'Download',
                    onPressed: downloading
                        ? null
                        : () => unawaited(_download.start()),
                  )
                : null,
            subtitle: folders.isEmpty
                ? null
                : Text(
                    folders.join(' / '),
                    key: const ValueKey('file-viewer-breadcrumb'),
                    style: Theme.of(context).textTheme.bodySmall?.copyWith(
                      color: colors.foregroundSecondary,
                      fontFamily: AppTypography.monoFamily,
                    ),
                  ),
          ),
          body: Builder(
            builder: (context) {
              final padding = CanopyScaffold.contentPaddingOf(context);
              final contents = _file.contents;
              if (_file.offersDownloadOnly) {
                return _DownloadBody(padding: padding, download: _download);
              }
              if (_file.problem case final problem?) {
                return _ProblemBody(
                  padding: padding,
                  problem: problem,
                  retrying: _file.loading,
                  onRetry: () => unawaited(_file.load()),
                );
              }
              if (_file.image case final bytes?) {
                return _ImageBody(
                  padding: padding,
                  bytes: _trackImage(bytes),
                  label: _file.fileName,
                );
              }
              if (contents == null) return _LoadingBody(padding: padding);
              return _ContentBody(
                padding: padding,
                file: _file,
                contents: contents,
                imageResolver: _readImage,
                onImageTap: _openImage,
              );
            },
          ),
        );
      },
    );
  }
}

String _problemMessage(FileViewerProblem problem) => switch (problem) {
  FileViewerProblem.invalidPath =>
    "Couldn't open this file. Its path is outside this workspace.",
  FileViewerProblem.notFound =>
    "Couldn't find this file. It may have been moved or deleted.",
  FileViewerProblem.unsupported => "This file can't be shown as text.",
  FileViewerProblem.permissionDenied =>
    "You don't have permission to open this file.",
  FileViewerProblem.offline =>
    'Your computer is offline. This file opens when it reconnects.',
  FileViewerProblem.timedOut => 'Opening this file took too long. Try again.',
  FileViewerProblem.unavailable => "Couldn't open this file. Try again.",
  FileViewerProblem.sessionEnded =>
    'The connection to your computer ended. Go back and reconnect.',
  FileViewerProblem.outdatedHost =>
    'Update the app on your computer to open this file.',
  FileViewerProblem.tooLarge => _tooLargeMessage,
  FileViewerProblem.changed => _changedMessage,
  FileViewerProblem.hidden => _hiddenMessage,
  FileViewerProblem.notSaved => _notSavedMessage,
};

const _tooLargeMessage =
    "This file is over 100 MB, so it can't download to your phone.";
const _hiddenMessage =
    "This file holds secrets an agent was given, so it can't download to "
    'your phone.';
const _notSavedMessage =
    "Couldn't save this file to your phone. Check that it has free space, "
    'then try again.';
const _changedMessage =
    'This file changed on your computer while it downloaded. Try again.';

String _downloadProblemMessage(FileViewerProblem? problem) => switch (problem) {
  FileViewerProblem.tooLarge => _tooLargeMessage,
  FileViewerProblem.changed => _changedMessage,
  FileViewerProblem.hidden => _hiddenMessage,
  FileViewerProblem.notSaved => _notSavedMessage,
  FileViewerProblem.outdatedHost =>
    'Update the app on your computer to download this file.',
  FileViewerProblem.offline =>
    'Your computer is offline. Reconnect to download this file.',
  FileViewerProblem.notFound =>
    "Couldn't find this file. It may have been moved or deleted.",
  FileViewerProblem.permissionDenied =>
    "You don't have permission to download this file.",
  _ => "Couldn't download this file. Try again.",
};

bool _isIos(BuildContext context) =>
    Theme.of(context).platform == TargetPlatform.iOS;

/// Where the file went: Android's Downloads, or the app's folder in the
/// iOS Files app, which has no shared Downloads folder.
String _savedMessage(BuildContext context) =>
    _isIos(context) ? 'Saved in the Files app.' : 'Saved to Downloads.';

String _savedNoAppMessage(BuildContext context) =>
    '${_savedMessage(context)} No app on this phone opens this type of file.';

String _savedOpenFailedMessage(BuildContext context) =>
    "${_savedMessage(context)} Couldn't open it here.";

class _ProblemBody extends StatelessWidget {
  const _ProblemBody({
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
      problem == FileViewerProblem.unavailable;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Padding(
      padding: padding.add(const EdgeInsets.symmetric(horizontal: 24)),
      child: Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              _problemMessage(problem),
              key: const ValueKey('file-viewer-problem'),
              textAlign: TextAlign.center,
              style: theme.textTheme.bodyMedium?.copyWith(
                color: AppColors.of(context).foregroundSecondary,
              ),
            ),
            if (_canRetry) ...[
              const SizedBox(height: 16),
              CanopyButton(
                key: const ValueKey('file-viewer-retry'),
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
}

/// A file the viewer cannot preview: its size once known, and one button
/// that downloads it, shows progress, then opens it again.
class _DownloadBody extends StatelessWidget {
  const _DownloadBody({required this.padding, required this.download});

  final EdgeInsets padding;
  final FileDownloadModel download;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final secondary = theme.textTheme.bodyMedium?.copyWith(
      color: AppColors.of(context).foregroundSecondary,
    );
    final phase = download.phase;
    final percent = download.percent;
    final String message;
    final String label;
    switch (phase) {
      case FileDownloadPhase.idle:
        message =
            "This file can't be previewed here. Download it to open it in "
            'an app on your phone.';
        label = 'Download';
      case FileDownloadPhase.downloading:
        message = 'Downloading from your computer. Keep this screen open.';
        label = percent == null ? 'Downloading…' : 'Downloading… $percent%';
      case FileDownloadPhase.saved:
        message = download.noApp
            ? _savedNoAppMessage(context)
            : download.problem != null
            ? _savedOpenFailedMessage(context)
            : _savedMessage(context);
        label = 'Open';
      case FileDownloadPhase.failed:
        message = _downloadProblemMessage(download.problem);
        label = 'Try again';
    }
    final total = download.total;
    return Padding(
      padding: padding.add(const EdgeInsets.symmetric(horizontal: 24)),
      child: Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (total != null) ...[
              Text(
                formatFileDownloadSize(total),
                key: const ValueKey('file-viewer-download-size'),
                style: secondary,
              ),
              const SizedBox(height: 8),
            ],
            Text(
              message,
              key: const ValueKey('file-viewer-download-message'),
              textAlign: TextAlign.center,
              style: secondary,
            ),
            const SizedBox(height: 16),
            CanopyButton(
              key: const ValueKey('file-viewer-download'),
              label: label,
              glyph: phase == FileDownloadPhase.idle
                  ? CanopyGlyph.fileDown
                  : null,
              loading: phase == FileDownloadPhase.downloading,
              onPressed:
                  phase == FileDownloadPhase.downloading ||
                      (phase == FileDownloadPhase.saved && download.noApp)
                  ? null
                  : () => unawaited(download.start()),
            ),
          ],
        ),
      ),
    );
  }
}

/// A byte count as the phone's file apps show it, in decimal units.
String formatFileDownloadSize(int bytes) {
  if (bytes < 1000) return '$bytes bytes';
  const units = ['KB', 'MB', 'GB'];
  var value = bytes / 1000;
  var unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  final digits = value < 10 ? 1 : 0;
  return '${value.toStringAsFixed(digits)} ${units[unit]}';
}

class _ContentBody extends StatelessWidget {
  const _ContentBody({
    required this.padding,
    required this.file,
    required this.contents,
    required this.imageResolver,
    required this.onImageTap,
  });

  final EdgeInsets padding;
  final FileViewerViewModel file;
  final FileViewerText contents;
  final MessageImageResolver imageResolver;
  final MessageImageTap onImageTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = AppColors.of(context);
    final text = contents.contents;
    if (file.kind == FileViewerKind.html) {
      return Padding(
        padding: EdgeInsets.only(top: padding.top),
        child: Column(
          children: [
            _header(context),
            Expanded(child: FileViewerPageView(file: file)),
          ],
        ),
      );
    }
    if (file.hasFormattedView) {
      return _list(
        itemCount: text.isEmpty ? 0 : 1,
        itemBuilder: (_) => Padding(
          padding: const EdgeInsets.fromLTRB(16, 0, 16, 24),
          child: MessageMarkdown(
            key: const ValueKey('file-viewer-formatted'),
            text: text,
            selectable: true,
            style: theme.textTheme.bodyMedium?.copyWith(
              color: colors.foreground,
            ),
            // The computer cannot serve images: alt text only, no reads.
            imageResolver: file.imagesUnavailable ? null : imageResolver,
            onImageTap: onImageTap,
          ),
        ),
      );
    }
    final lines = text.isEmpty ? const <String>[] : text.split('\n');
    final lineStyle = AppTypography.code.copyWith(color: colors.foreground);
    // Source lines stay lazy so a large file does not lay out at once.
    return _list(
      itemCount: lines.length,
      itemBuilder: (index) => Padding(
        padding: const EdgeInsets.symmetric(horizontal: 16),
        child: Text(lines[index], style: lineStyle),
      ),
    );
  }

  Widget _list({
    required int itemCount,
    required Widget Function(int index) itemBuilder,
  }) => SelectionArea(
    child: ListView.builder(
      padding: padding,
      itemCount: 1 + itemCount,
      itemBuilder: (context, index) =>
          index == 0 ? _header(context) : itemBuilder(index - 1),
    ),
  );

  Widget _header(BuildContext context) {
    final noteStyle = Theme.of(context).textTheme.bodySmall?.copyWith(
      color: AppColors.of(context).foregroundSecondary,
    );
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (contents.truncated)
            _Note(
              key: const ValueKey('file-viewer-truncated'),
              text:
                  'Showing the beginning of this file. Open it on your '
                  'computer to see the rest.',
              style: noteStyle,
            ),
          if (file.hasFormattedView && file.imagesUnavailable)
            _Note(
              key: const ValueKey('file-viewer-images-unavailable'),
              text: 'Update the app on your computer to show images.',
              style: noteStyle,
            ),
          if (contents.contents.isEmpty)
            _Note(
              key: const ValueKey('file-viewer-empty'),
              text: 'This file is empty.',
              style: noteStyle,
            ),
        ],
      ),
    );
  }
}

/// An image file, zoomable in place. SVG draws as vectors.
class _ImageBody extends StatelessWidget {
  const _ImageBody({
    required this.padding,
    required this.bytes,
    required this.label,
  });

  final EdgeInsets padding;
  final Uint8List bytes;
  final String label;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    Widget failed(BuildContext context) => Text(
      "Couldn't show this image.",
      key: const ValueKey('file-viewer-image-failed'),
      style: Theme.of(
        context,
      ).textTheme.bodyMedium?.copyWith(color: colors.foregroundSecondary),
    );
    return Padding(
      padding: padding,
      child: InteractiveViewer(
        key: const ValueKey('file-viewer-image'),
        maxScale: FileImageScreen.maxScale,
        child: Center(
          child: label.toLowerCase().endsWith('.svg')
              ? SvgPicture.memory(
                  bytes,
                  semanticsLabel: label,
                  errorBuilder: (context, _, _) => failed(context),
                )
              : Image.memory(
                  bytes,
                  fit: BoxFit.contain,
                  semanticLabel: label,
                  errorBuilder: (context, _, _) => failed(context),
                ),
        ),
      ),
    );
  }
}

class _Note extends StatelessWidget {
  const _Note({super.key, required this.text, this.style});

  final String text;
  final TextStyle? style;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(top: 8),
    child: Text(text, style: style),
  );
}

/// Reserves the body, then shows a spinner after 200ms. A file's shape is
/// unknown until it arrives, so DESIGN.md's measured skeletons cannot apply
/// (see docs/design/feedback.md, loading skeletons).
class _LoadingBody extends StatefulWidget {
  const _LoadingBody({required this.padding});

  final EdgeInsets padding;

  @override
  State<_LoadingBody> createState() => _LoadingBodyState();
}

class _LoadingBodyState extends State<_LoadingBody>
    with SingleTickerProviderStateMixin {
  late final AnimationController _delay = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 200),
  )..forward();

  @override
  void dispose() {
    _delay.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AnimatedBuilder(
    animation: _delay,
    builder: (context, _) => !_delay.isCompleted
        ? const SizedBox.expand()
        : Padding(
            padding: widget.padding,
            child: const Center(
              child: LoadingSpinner(
                key: ValueKey('file-viewer-loading'),
                size: 22,
              ),
            ),
          ),
  );
}
