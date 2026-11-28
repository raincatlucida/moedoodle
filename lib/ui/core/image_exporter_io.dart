import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';

import '../../domain/models/stroke.dart';
import '../features/studio/views/sketch_canvas.dart';
import 'app_theme.dart';

class ImageExporter {
  const ImageExporter._();

  static Future<String> exportPng(
    List<StrokeMark> marks, {
    bool whiteBackground = true,
    String filenamePrefix = 'moewdoodle',
  }) async {
    const size = Size(1600, 1200);
    final bg = whiteBackground ? Colors.white : AppTheme.background;
    final recorder = ui.PictureRecorder();
    final canvas = Canvas(recorder, Offset.zero & size);
    canvas.drawRect(Offset.zero & size, Paint()..color = bg);
    for (var i = 0; i < marks.length; i++) {
      SketchCanvasPainterHelper.drawMark(
        canvas,
        size,
        marks[i],
        priorMarks: marks.sublist(0, i),
        backgroundColor: bg,
      );
    }
    final picture = recorder.endRecording();
    final img = await picture.toImage(1600, 1200);
    final bytes = await img.toByteData(format: ui.ImageByteFormat.png);
    picture.dispose();
    img.dispose();
    if (bytes == null) return '导出失败';
    final path =
        '${Directory.systemTemp.path}${Platform.pathSeparator}${filenamePrefix}_${DateTime.now().millisecondsSinceEpoch}.png';
    await File(path).writeAsBytes(bytes.buffer.asUint8List());
    return '已导出${whiteBackground ? '白底' : '暗色底'}高清 PNG：$path';
  }
}
