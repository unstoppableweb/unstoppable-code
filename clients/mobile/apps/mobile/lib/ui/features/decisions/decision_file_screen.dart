import 'dart:async';
import 'dart:typed_data';

import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/app-bar/canopy_app_bar.dart';
import 'package:mobile/core/design-system/app-bar/canopy_scaffold.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/spinner/comet_spinner.dart';
import 'package:mobile/ui/core/file_viewer/file_viewer_screen.dart';
import 'package:mobile/ui/core/file_viewer/file_viewer_source.dart';
import 'package:mobile/ui/core/file_viewer/file_viewer_view_model.dart';
import 'package:mobile/ui/core/widgets/state_message_view.dart';

import 'decision_rules.dart';
import 'decisions_source.dart';

class DecisionFileScreen extends StatefulWidget {
  const DecisionFileScreen({
    super.key,
    required this.source,
    required this.decision,
    required this.path,
  });

  final DecisionsSource source;
  final DecisionView decision;
  final String path;

  @override
  State<DecisionFileScreen> createState() => _DecisionFileScreenState();
}

class _DecisionFileScreenState extends State<DecisionFileScreen> {
  FileViewerViewModel? _file;
  DecisionFileProblem? _problem;

  @override
  void initState() {
    super.initState();
    unawaited(_read());
  }

  Future<void> _read() async {
    setState(() => _problem = null);
    DecisionFileOutcome outcome;
    try {
      outcome = await widget.source.readFile(
        botId: widget.decision.botId,
        decisionId: widget.decision.decisionId,
        path: widget.path,
      );
    } catch (error, stack) {
      FlutterError.reportError(
        FlutterErrorDetails(exception: error, stack: stack),
      );
      outcome = const DecisionFileOutcome.problem(
        problem: DecisionFileProblem.unavailable,
      );
    }
    if (!mounted) return;
    setState(() {
      switch (outcome) {
        case DecisionFileOutcome_Document(:final content):
          _file = FileViewerViewModel(
            source: _DecisionFileText(content),
            path: fileNameOf(widget.path),
            online: true,
          );
          unawaited(_file!.load());
        case DecisionFileOutcome_Problem(:final problem):
          _problem = problem;
      }
    });
  }

  @override
  void dispose() {
    _file?.dispose();
    super.dispose();
  }

  String _message(DecisionFileProblem problem) => switch (problem) {
    DecisionFileProblem.notFound => "This file isn't there anymore.",
    DecisionFileProblem.tooLarge => 'This file is too large to preview.',
    DecisionFileProblem.unsupported => "This kind of file can't be previewed.",
    DecisionFileProblem.outdated =>
      'Update the desktop app on ${widget.source.computerName} to open this '
          'file.',
    DecisionFileProblem.offline => '${widget.source.computerName} is offline.',
    DecisionFileProblem.unavailable => "Couldn't open this file.",
  };

  @override
  Widget build(BuildContext context) {
    if (_file case final file?) return FileViewerScreen(file: file);
    final problem = _problem;
    final retryable =
        problem == DecisionFileProblem.offline ||
        problem == DecisionFileProblem.unavailable;
    return CanopyScaffold(
      appBar: CanopyAppBar(
        automaticallyImplyLeading: true,
        content: Text(fileNameOf(widget.path)),
      ),
      body: problem == null
          ? const Center(child: CometSpinner(semanticsLabel: 'Loading file'))
          : StateMessageView(
              glyph: CanopyGlyph.fileText,
              title: _message(problem),
              onRetry: retryable ? _read : null,
              retryLabel: 'Try again',
            ),
    );
  }
}

final class _DecisionFileText implements FileViewerSource {
  const _DecisionFileText(this.content);

  final String content;

  @override
  Future<FileViewerText> readText(String path) async =>
      FileViewerText(contents: content, truncated: false);

  @override
  Future<Uint8List> readBytes(String path) =>
      throw const FileViewerException(FileViewerProblem.notFound);

  @override
  Future<FileViewerChunk> readChunk(
    String path, {
    required int offset,
    required int length,
    String? version,
  }) => throw const FileViewerException(FileViewerProblem.unsupported);
}
