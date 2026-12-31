import 'package:flutter/material.dart';

class StepWords extends StatelessWidget {
  const StepWords({super.key, required this.words, this.detail});

  final Widget words;
  final Widget? detail;

  static const double wordsShare = 0.6;

  @override
  Widget build(BuildContext context) {
    final detail = this.detail;
    if (detail == null) return words;
    return LayoutBuilder(
      builder: (context, constraints) => Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          ConstrainedBox(
            constraints: BoxConstraints(
              maxWidth: constraints.maxWidth * wordsShare,
            ),
            child: words,
          ),
          const SizedBox(width: 6),
          Flexible(child: detail),
        ],
      ),
    );
  }
}
