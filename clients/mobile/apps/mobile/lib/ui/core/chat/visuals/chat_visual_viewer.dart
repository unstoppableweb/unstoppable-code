import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/config/app_config.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/data/models/chat_visual.dart';
import 'package:mobile/ui/core/artifacts/artifact_host_page.dart';
import 'package:mobile/ui/core/artifacts/artifact_tap_gate.dart';
import 'package:mobile/ui/core/artifacts/artifact_viewer_scaffold.dart';
import 'package:mobile/ui/core/artifacts/artifact_web_view.dart';
import 'package:mobile/ui/core/artifacts/artifacts_scope.dart';
import 'package:mobile/ui/core/chat/visuals/chat_visual_row.dart';
import 'package:mobile/ui/core/widgets/state_message_view.dart';

class ChatVisualViewer extends StatefulWidget {
  const ChatVisualViewer({
    super.key,
    required this.visual,
    required this.source,
    this.openLink = openArtifactLink,
  });

  final ChatVisual visual;
  final ChatVisualSource source;
  final OpenArtifactLink openLink;

  static Route<void> route(ChatVisual visual, ChatVisualSource source) =>
      MaterialPageRoute<void>(
        fullscreenDialog: true,
        builder: (_) => ArtifactSessionGuard(
          child: ChatVisualViewer(visual: visual, source: source),
        ),
      );

  @override
  State<ChatVisualViewer> createState() => _ChatVisualViewerState();
}

class _ChatVisualViewerState extends State<ChatVisualViewer> {
  ChatVisualRead? _reading;
  String? _html;
  ChatVisualProblem? _problem;

  @override
  void initState() {
    super.initState();
    unawaited(_read());
  }

  @override
  void dispose() {
    _reading?.cancel();
    super.dispose();
  }

  Future<void> _read() async {
    setState(() => _problem = null);
    final read = _reading = widget.source.read(widget.visual);
    try {
      final html = await read.document;
      if (mounted) setState(() => _html = html);
    } on ChatVisualException catch (error) {
      if (mounted) setState(() => _problem = error.problem);
    }
  }

  void _fail() => setState(() {
    _html = null;
    _problem = ChatVisualProblem.damaged;
  });

  void _request(ArtifactRequest request) {
    if (request is! ArtifactLinkRequest) return;
    unawaited(
      followArtifactLink(
        context,
        request.url,
        confirm: true,
        appOrigin: AppConfig.apiBaseUrl,
        open: widget.openLink,
      ),
    );
  }

  @override
  Widget build(BuildContext context) => ArtifactViewerScaffold(
    title: widget.visual.title,
    subtitle: 'From this chat',
    child: switch ((_html, _problem)) {
      (_, final problem?) => StateMessageView(
        glyph: CanopyGlyph.chart4,
        title: chatVisualProblemText(problem),
        retryLabel: 'Try again',
        onRetry: problem == ChatVisualProblem.outdatedHost ? null : _read,
      ),
      (final html?, _) => Padding(
        padding: const EdgeInsets.symmetric(horizontal: 16),
        child: ArtifactWebView(
          html: html,
          title: widget.visual.title,
          network: ArtifactNetwork.cdn,
          onRequest: _request,
          onState: (state) {
            if (state.phase.failed) _fail();
          },
          onStopped: _fail,
        ),
      ),
      _ => const ArtifactLoading(),
    },
  );
}
