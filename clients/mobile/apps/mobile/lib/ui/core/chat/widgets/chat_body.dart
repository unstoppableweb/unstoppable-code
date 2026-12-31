import 'package:flutter/material.dart';

class ChatBody extends StatelessWidget {
  const ChatBody({
    super.key,
    required this.transcript,
    required this.composer,
    this.minimumTranscriptHeight = 0,
  });

  final Widget transcript;
  final Widget composer;

  final double minimumTranscriptHeight;

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, constraints) => Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Expanded(child: transcript),
        ConstrainedBox(
          constraints: BoxConstraints(
            maxHeight: (constraints.maxHeight - minimumTranscriptHeight).clamp(
              0.0,
              constraints.maxHeight,
            ),
          ),
          child: composer,
        ),
      ],
    ),
  );
}
