import 'package:flutter/material.dart';

class BrainIcon extends StatelessWidget {
  const BrainIcon({super.key, this.size = 14, this.color});

  final double size;
  final Color? color;

  @override
  Widget build(BuildContext context) {
    final resolved =
        color ?? IconTheme.of(context).color ?? const Color(0xFF000000);
    return SizedBox(
      width: size,
      height: size,
      child: CustomPaint(painter: _BrainPainter(color: resolved)),
    );
  }
}

class _BrainPainter extends CustomPainter {
  const _BrainPainter({required this.color});

  final Color color;

  static const List<String> _paths = [
    'M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588'
        'A4 4 0 1 0 12 18Z',
    'M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588'
        'A4 4 0 1 1 12 18Z',
    'M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4',
  ];

  static final List<Path> _parsedPaths = [
    for (final data in _paths) _parseSvgPath(data),
  ];

  @override
  void paint(Canvas canvas, Size size) {
    final scale = size.shortestSide / 24;
    final paint = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.5
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round
      ..color = color;
    canvas.save();
    canvas.scale(scale);
    for (final path in _parsedPaths) {
      canvas.drawPath(path, paint);
    }
    canvas.restore();
  }

  @override
  bool shouldRepaint(_BrainPainter oldDelegate) => oldDelegate.color != color;
}

final RegExp _svgNumber = RegExp(r'[+-]?(?:\d*\.\d+|\d+\.?)(?:[eE][+-]?\d+)?');

Path _parseSvgPath(String data) {
  final path = Path();
  var x = 0.0;
  var y = 0.0;
  var index = 0;

  double nextNumber() {
    final match = _svgNumber.matchAsPrefix(data.substring(index).trimLeft());
    if (match == null) {
      throw FormatException('Expected number at $index in "$data"');
    }
    index = data.length - data.substring(index).trimLeft().length + match.end;
    return double.parse(match.group(0) ?? '0');
  }

  bool hasMoreNumbers() {
    final rest = data.substring(index).trimLeft();
    return rest.isNotEmpty && _svgNumber.matchAsPrefix(rest) != null;
  }

  while (index < data.length) {
    final char = data[index];
    if (char.trim().isEmpty || char == ',') {
      index++;
      continue;
    }
    switch (char) {
      case 'M' || 'm':
        final relative = char == 'm';
        index++;
        final nx = nextNumber();
        final ny = nextNumber();
        x = relative ? x + nx : nx;
        y = relative ? y + ny : ny;
        path.moveTo(x, y);
      case 'A' || 'a':
        final relative = char == 'a';
        index++;
        do {
          final rx = nextNumber();
          final ry = nextNumber();
          final rotation = nextNumber();
          final largeArc = nextNumber() != 0;
          final sweep = nextNumber() != 0;
          final ex = nextNumber();
          final ey = nextNumber();
          x = relative ? x + ex : ex;
          y = relative ? y + ey : ey;
          path.arcToPoint(
            Offset(x, y),
            radius: Radius.elliptical(rx, ry),
            rotation: rotation,
            largeArc: largeArc,
            clockwise: sweep,
          );
        } while (hasMoreNumbers());
      case 'Z' || 'z':
        index++;
        path.close();
      default:
        throw FormatException('Unsupported SVG command "$char" in "$data"');
    }
  }
  return path;
}
