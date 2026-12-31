import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/ui/core/widgets/state_message_view.dart';
import 'package:mobile/ui/features/artifacts/artifact_files.dart';

const _maxNameBytes = 120;

String artifactPdfName(String title) {
  final name = title
      .replaceAll(RegExp('[\\\\/:*?"<>|\u0000-\u001f\u007f]'), ' ')
      .replaceAll(RegExp(r'\s+'), ' ')
      .replaceFirst(RegExp(r'^[.\s]+'), '')
      .replaceFirst(RegExp(r'\.pdf$', caseSensitive: false), '')
      .trim();
  var length = 0;
  final short = name.characters
      .takeWhile((c) => (length += utf8.encode(c).length) <= _maxNameBytes)
      .string
      .trim();
  return '${short.isEmpty ? 'Artifact' : short}.pdf';
}

class ArtifactPdfView extends StatefulWidget {
  const ArtifactPdfView({
    super.key,
    required this.title,
    required this.bytes,
    required this.files,
    required this.onOpenBrowser,
  });

  final String title;
  final Uint8List bytes;
  final ArtifactFiles files;
  final VoidCallback onOpenBrowser;

  @override
  State<ArtifactPdfView> createState() => _ArtifactPdfViewState();
}

class _ArtifactPdfViewState extends State<ArtifactPdfView> {
  OpenedArtifactFile? _result;
  bool _opening = false;

  Future<void> _open() async {
    if (_opening) return;
    _opening = true;
    try {
      final result = await widget.files.open(
        owner: this,
        name: artifactPdfName(widget.title),
        mimeType: 'application/pdf',
        bytes: widget.bytes,
      );
      if (mounted) setState(() => _result = result);
    } finally {
      _opening = false;
    }
  }

  @override
  void dispose() {
    unawaited(widget.files.close(this));
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final noApp = _result == OpenedArtifactFile.noApp;
    return StateMessageView(
      glyph: CanopyGlyph.fileText,
      title: 'PDFs open in another app',
      message: switch (_result) {
        OpenedArtifactFile.noApp => 'No app on this phone opens PDFs.',
        OpenedArtifactFile.failed => "Couldn't open this PDF.",
        _ => null,
      },
      actionLabel: noApp
          ? 'Open in browser'
          : _result == OpenedArtifactFile.failed
          ? 'Try again'
          : 'Open PDF',
      onAction: noApp ? widget.onOpenBrowser : () => unawaited(_open()),
    );
  }
}
