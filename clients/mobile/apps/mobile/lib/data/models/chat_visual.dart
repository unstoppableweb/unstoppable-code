import 'dart:math' as math;

import 'package:flutter/foundation.dart';

@immutable
final class ChatVisual {
  const ChatVisual({
    required this.projectId,
    required this.worktreeId,
    required this.chatId,
    required this.messageId,
    required this.toolUseId,
    required this.visualId,
    required this.title,
    required this.byteLength,
    required this.sha256,
    required this.maxHeight,
    this.heights,
  });

  final String projectId;
  final String worktreeId;
  final String chatId;
  final String messageId;
  final String toolUseId;
  final String visualId;
  final String title;
  final int byteLength;
  final String sha256;
  final int maxHeight;
  final List<({double width, double height})>? heights;

  static const minHeight = 80.0;

  double clampHeight(double height) => height.ceilToDouble().clamp(
    minHeight,
    math.max(minHeight, maxHeight.toDouble()),
  );

  double heightAt(double width) {
    final hints = heights;
    if (hints == null || hints.isEmpty) {
      return clampHeight(maxHeight.toDouble());
    }
    var best = hints.first;
    for (final hint in hints.skip(1)) {
      final distance = (hint.width - width).abs();
      final bestDistance = (best.width - width).abs();
      if (distance < bestDistance ||
          (distance == bestDistance && hint.height > best.height)) {
        best = hint;
      }
    }
    return clampHeight(best.height);
  }

  @override
  bool operator ==(Object other) =>
      other is ChatVisual &&
      other.projectId == projectId &&
      other.worktreeId == worktreeId &&
      other.chatId == chatId &&
      other.messageId == messageId &&
      other.toolUseId == toolUseId &&
      other.visualId == visualId &&
      other.title == title &&
      other.byteLength == byteLength &&
      other.sha256 == sha256 &&
      other.maxHeight == maxHeight &&
      listEquals(other.heights, heights);

  @override
  int get hashCode => Object.hash(
    projectId,
    worktreeId,
    chatId,
    messageId,
    toolUseId,
    visualId,
    sha256,
  );
}

enum ChatVisualProblem { outdatedHost, offline, unavailable, damaged }

final class ChatVisualException implements Exception {
  const ChatVisualException(this.problem);

  final ChatVisualProblem problem;
}

abstract interface class ChatVisualRead {
  Future<String?> get document;

  void cancel();
}

abstract interface class ChatVisualSource {
  ChatVisualRead read(ChatVisual visual);
}
