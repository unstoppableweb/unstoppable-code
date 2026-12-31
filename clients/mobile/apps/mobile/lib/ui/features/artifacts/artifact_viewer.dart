import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/app-bar/canopy_scaffold.dart';
import 'package:mobile/core/design-system/icon-button/canopy_icon_button.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/data/models/shared_artifact.dart';
import 'package:mobile/ui/core/artifacts/artifact_host_page.dart';
import 'package:mobile/ui/core/artifacts/artifact_link.dart';
import 'package:mobile/ui/core/artifacts/artifact_tap_gate.dart';
import 'package:mobile/ui/core/artifacts/artifact_viewer_scaffold.dart';
import 'package:mobile/ui/core/artifacts/artifact_web_view.dart';
import 'package:mobile/ui/core/artifacts/artifacts_scope.dart';
import 'package:mobile/ui/core/artifacts/image_pixels.dart';
import 'package:mobile/ui/core/file_viewer/file_image_screen.dart';
import 'package:mobile/ui/core/widgets/message_markdown.dart' show MessageBlock;
import 'package:mobile/ui/core/widgets/state_message_view.dart';
import 'package:mobile/ui/features/artifacts/artifact_card.dart';
import 'package:mobile/ui/features/artifacts/artifact_images.dart';
import 'package:mobile/ui/features/artifacts/artifact_markdown.dart';
import 'package:mobile/ui/features/artifacts/artifact_pdf_view.dart';
import 'package:mobile/ui/features/artifacts/artifact_site_view.dart';
import 'package:mobile/ui/features/artifacts/artifact_text.dart';
import 'package:mobile/ui/features/artifacts/artifacts_session.dart';

class ArtifactViewer extends StatefulWidget {
  const ArtifactViewer({
    super.key,
    required this.link,
    required this.source,
    required this.ports,
    required this.onRefused,
    this.known,
    this.now = DateTime.now,
  });

  final ArtifactLink link;
  final SharedArtifactSource source;
  final ArtifactPorts ports;
  final VoidCallback onRefused;
  final SharedArtifact? known;
  final DateTime Function() now;

  @override
  State<ArtifactViewer> createState() => _ArtifactViewerState();
}

class _ArtifactViewerState extends State<ArtifactViewer> {
  static const _maxMarkdownBytes = 1024 * 1024;

  final _shareKey = GlobalKey();
  late SharedArtifact? _artifact = widget.known;
  Uint8List? _bytes;
  List<MessageBlock> _blocks = const [];
  final _closed = Completer<void>();
  bool _loaded = false;
  SharedArtifactProblem? _problem;
  late final _source = widget.source.forView();
  late final _images = _ports.images.forArtifact();

  ArtifactPorts get _ports => widget.ports;
  String get _id => widget.link.id;
  String get _url => artifactUrl(_id, appOrigin: _ports.appOrigin);

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    _closed.complete();
    _source.close();
    _images.close();
    super.dispose();
  }

  Future<void> _load() async {
    if (_problem != null) setState(() => _problem = null);
    try {
      final (artifact, bytes, blocks) = await _read(retry: true);
      if (!mounted) return;
      setState(() {
        _artifact = artifact;
        _bytes = bytes;
        _blocks = blocks;
        _loaded = true;
      });
    } on SharedArtifactException catch (error) {
      if (!mounted) return;
      setState(() {
        if (error.problem == SharedArtifactProblem.noAccess) _artifact = null;
        _problem = error.problem;
      });
      if (error.problem.endsSession) widget.onRefused();
    }
  }

  Future<(SharedArtifact, Uint8List?, List<MessageBlock>)> _read({
    required bool retry,
  }) async {
    final artifact = await _source.artifact(_id);
    if (artifact.kind == SharedArtifactKind.live || artifact.takenDown) {
      return (artifact, null, const <MessageBlock>[]);
    }
    if (artifact.kind == SharedArtifactKind.markdown &&
        (artifact.revision?.byteLength ?? 0) > _maxMarkdownBytes) {
      throw const SharedArtifactException(SharedArtifactProblem.tooLarge);
    }
    try {
      final bytes = await _source.content(artifact);
      if (artifact.kind == SharedArtifactKind.image &&
          !_isSvg(artifact) &&
          await _isTooLargeToDraw(bytes)) {
        throw const SharedArtifactException(SharedArtifactProblem.tooLarge);
      }
      return (
        artifact,
        bytes,
        artifact.kind == SharedArtifactKind.markdown
            ? await readArtifactMarkdown(
                bytes,
                closed: _closed.future,
                report: _ports.report,
              )
            : const <MessageBlock>[],
      );
    } on SharedArtifactException catch (error) {
      if (!retry || error.problem != SharedArtifactProblem.changed) rethrow;
      return _read(retry: false);
    }
  }

  static bool _isSvg(SharedArtifact artifact) =>
      artifact.revision?.mediaType == 'image/svg+xml';

  Future<bool> _isTooLargeToDraw(Uint8List bytes) async {
    final report = _ports.report;
    try {
      return await imagePixels(bytes) > ArtifactImages.maxPixelsPerArtifact;
    } on Exception catch (error, stack) {
      report(error, stack);
      return false;
    }
  }

  void _fail() {
    if (!mounted) return;
    setState(() {
      _bytes = null;
      _loaded = false;
      _problem = SharedArtifactProblem.failed;
    });
  }

  void _openLink(String url) {
    final artifacts = ArtifactsScope.maybeRead(context);
    final artifact = artifacts?.linkedArtifact(url);
    if (artifacts != null && artifact != null) {
      return artifacts.openArtifact(context, artifact);
    }
    _follow(url, confirm: false);
  }

  void _follow(String url, {required bool confirm}) => unawaited(
    followArtifactLink(
      context,
      url,
      confirm: confirm,
      appOrigin: _ports.appOrigin,
      open: _ports.openLink,
    ),
  );

  void _share(SharedArtifact artifact) {
    final box = _shareKey.currentContext?.findRenderObject();
    unawaited(
      _ports.sharer.share(
        text: _url,
        subject: artifact.title,
        origin: box is RenderBox && box.hasSize
            ? box.localToGlobal(Offset.zero) & box.size
            : null,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final artifact = _artifact;
    return ArtifactViewerScaffold(
      title: artifact?.title ?? 'Artifact',
      subtitle: artifact == null
          ? null
          : '${artifactAudienceText(artifact)} · '
                '${artifactUpdatedText(artifact.updatedAt, now: widget.now())}',
      trailing: artifact == null || artifact.takenDown
          ? null
          : CanopyIconButton(
              key: _shareKey,
              glyph: Theme.of(context).platform == TargetPlatform.iOS
                  ? CanopyGlyph.arrowOutOfBox
                  : CanopyGlyph.shareAndroid,
              tooltip: 'Share link',
              onPressed: () => _share(artifact),
            ),
      child: _content(context),
    );
  }

  Widget _content(BuildContext context) {
    if (_problem case final problem?) return _problemView(problem);
    final artifact = _artifact;
    if (!_loaded || artifact == null) return const ArtifactLoading();
    if (artifact.takenDown) {
      return StateMessageView(
        glyph: artifactGlyph(artifact.kind),
        title: 'This artifact was taken down',
        message: 'Only people who manage it can see this notice.',
      );
    }
    final bytes = _bytes;
    if (bytes == null) {
      return StateMessageView(
        glyph: artifactGlyph(artifact.kind),
        title: artifact.connected
            ? 'This app is running'
            : 'This app is offline',
        message: artifact.connected
            ? 'Live apps open in your browser.'
            : "The computer it runs on isn't serving it right now.",
        actionLabel: 'Open in browser',
        onAction: () => unawaited(_ports.openLink(_url)),
      );
    }
    return switch (artifact.kind) {
      SharedArtifactKind.html => _page(
        artifact,
        utf8.decode(bytes, allowMalformed: true),
      ),
      SharedArtifactKind.site => ArtifactSiteView(
        title: artifact.title,
        bytes: bytes,
        page: widget.link.page,
        fragment: widget.link.fragment,
        onLink: (url) => _follow(url, confirm: true),
        onFailed: _fail,
      ),
      SharedArtifactKind.markdown => _markdown(context),
      SharedArtifactKind.image when _isSvg(artifact) => _page(
        artifact,
        _svgPage(utf8.decode(bytes, allowMalformed: true)),
      ),
      SharedArtifactKind.image => ArtifactImageView(
        bytes: bytes,
        label: artifact.title,
      ),
      SharedArtifactKind.pdf => ArtifactPdfView(
        title: artifact.title,
        bytes: bytes,
        files: _ports.files,
        onOpenBrowser: () => unawaited(_ports.openLink(_url)),
      ),
      SharedArtifactKind.live => const SizedBox.shrink(),
    };
  }

  Widget _page(SharedArtifact artifact, String html) => ArtifactWebView(
    html: html,
    title: artifact.title,
    network: ArtifactNetwork.web,
    scroll: switch (widget.link.fragment) {
      final fragment? => (fragment: fragment, key: 0),
      null => null,
    },
    onState: (state) {
      if (state.phase.failed) _fail();
    },
    onRequest: (request) {
      if (request is ArtifactLinkRequest) _follow(request.url, confirm: true);
    },
    onStopped: _fail,
  );

  Widget _markdown(BuildContext context) => ArtifactMarkdownView(
    blocks: _blocks,
    padding: EdgeInsets.fromLTRB(
      16,
      16,
      16,
      CanopyScaffold.contentPaddingOf(context).bottom + 24,
    ),
    imageResolver: _images.read,
    onImageTap: (_, bytes) => unawaited(
      Navigator.of(context).push(
        MaterialPageRoute<void>(
          fullscreenDialog: true,
          builder: (_) => ArtifactSessionGuard(
            child: FileImageScreen(bytes: bytes, label: 'Image'),
          ),
        ),
      ),
    ),
    onLink: _openLink,
  );

  Widget _problemView(SharedArtifactProblem problem) {
    final text = artifactProblemText(problem);
    final inBrowser = problem == SharedArtifactProblem.tooLarge;
    return StateMessageView(
      glyph: CanopyGlyph.files,
      title: text.title,
      message: text.message,
      actionLabel: inBrowser ? 'Open in browser' : null,
      onAction: inBrowser ? () => unawaited(_ports.openLink(_url)) : null,
      retryLabel: 'Try again',
      onRetry: _load,
    );
  }
}

String _svgPage(String svg) {
  final body = svg
      .replaceFirst('\u{feff}', '')
      .replaceFirst(RegExp(r'^\s*<\?xml[^>]*\?>', caseSensitive: false), '')
      .replaceFirst(
        RegExp(r'^\s*<!DOCTYPE[^>[]*(\[[\s\S]*?\])?\s*>', caseSensitive: false),
        '',
      );
  return '<style>html,body{margin:0;background:transparent}'
      'svg{display:block;width:100%;height:auto;max-width:100%}</style>$body';
}

class ArtifactImageView extends StatelessWidget {
  const ArtifactImageView({
    super.key,
    required this.bytes,
    required this.label,
  });

  static const _maxDecodedWidth = 4096;

  final Uint8List bytes;
  final String label;

  @override
  Widget build(BuildContext context) => InteractiveViewer(
    maxScale: FileImageScreen.maxScale,
    child: Center(
      child: Image.memory(
        bytes,
        fit: BoxFit.contain,
        cacheWidth: _maxDecodedWidth,
        semanticLabel: label,
        errorBuilder: (_, _, _) => const StateMessageView(
          glyph: CanopyGlyph.images1,
          title: "Couldn't show this image",
        ),
      ),
    ),
  );
}
