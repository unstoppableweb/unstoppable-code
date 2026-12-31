import 'dart:async';
import 'dart:convert';
import 'dart:isolate';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:mobile/data/models/shared_artifact.dart';
import 'package:mobile/ui/core/widgets/message_markdown.dart';

const _parseLimit = Duration(seconds: 10);
const _maxBlockCost = 2000;
const _texPerCost = 2;

Iterable<MessageSpan> _spans(MessageBlock block) => switch (block) {
  MessageParagraph(:final spans) ||
  MessageHeading(:final spans) ||
  MessageListItem(:final spans) ||
  MessageQuote(:final spans) => spans,
  MessageTable(:final header, :final rows) => [
    header,
    ...rows,
  ].expand((row) => row).expand((cell) => cell),
  MessageMathBlock() || MessageCodeBlock() => const [],
};

int _texCost(String tex) => tex.length ~/ _texPerCost;

int _cost(MessageBlock block) => _spans(block).fold(
  block is MessageMathBlock ? _texCost(block.tex) : 0,
  (cost, span) => cost + 1 + (span is MessageMath ? _texCost(span.tex) : 0),
);

void _parse((SendPort, Uint8List) request) {
  final (port, bytes) = request;
  final blocks = parseMessageMarkdown(utf8.decode(bytes, allowMalformed: true));
  Isolate.exit(
    port,
    blocks.any((block) => _cost(block) > _maxBlockCost) ? null : blocks,
  );
}

Future<List<MessageBlock>> readArtifactMarkdown(
  Uint8List bytes, {
  required Future<void> closed,
  required void Function(Object error, StackTrace stack) report,
}) async {
  final port = ReceivePort();
  final isolate = await Isolate.spawn(_parse, (
    port.sendPort,
    bytes,
  ), onError: port.sendPort);
  try {
    final answer = await Future.any<Object?>([
      port.first,
      closed,
    ]).timeout(_parseLimit, onTimeout: () => null);
    switch (answer) {
      case final List<MessageBlock> blocks:
        return blocks;
      case [final String error, final Object? stack]:
        report(RemoteError(error, '$stack'), StackTrace.current);
        throw const SharedArtifactException(SharedArtifactProblem.failed);
      default:
        throw const SharedArtifactException(SharedArtifactProblem.tooLarge);
    }
  } finally {
    isolate.kill(priority: Isolate.immediate);
    port.close();
  }
}

class ArtifactMarkdownView extends StatelessWidget {
  const ArtifactMarkdownView({
    super.key,
    required this.blocks,
    required this.padding,
    required this.imageResolver,
    required this.onImageTap,
    required this.onLink,
  });

  static const _maxWidth = 720.0;

  final List<MessageBlock> blocks;
  final EdgeInsets padding;
  final MessageImageResolver imageResolver;
  final MessageImageTap onImageTap;
  final ValueChanged<String> onLink;

  @override
  Widget build(BuildContext context) => ListView.separated(
    padding: padding,
    itemCount: blocks.length,
    separatorBuilder: (_, index) =>
        SizedBox(height: MessageMarkdown.gapAbove(blocks[index + 1])),
    itemBuilder: (_, index) => Align(
      alignment: Alignment.topCenter,
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: _maxWidth),
        child: SizedBox(
          width: double.infinity,
          child: _Kept(
            keep: _spans(blocks[index]).any((span) => span is MessageImage),
            child: MessageMarkdown.block(
              blocks[index],
              selectable: true,
              imageResolver: imageResolver,
              onImageTap: onImageTap,
              onLink: onLink,
            ),
          ),
        ),
      ),
    ),
  );
}

class _Kept extends StatefulWidget {
  const _Kept({required this.keep, required this.child});

  final bool keep;
  final Widget child;

  @override
  State<_Kept> createState() => _KeptState();
}

class _KeptState extends State<_Kept> with AutomaticKeepAliveClientMixin {
  @override
  bool get wantKeepAlive => widget.keep;

  @override
  Widget build(BuildContext context) {
    super.build(context);
    return widget.child;
  }
}
