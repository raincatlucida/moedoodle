import 'dart:collection';
import 'dart:math' as math;
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../../../domain/models/stroke.dart';
import '../../../core/app_theme.dart';

typedef StrokePointCallback = void Function(Offset point, double pressure);
typedef ViewportCallback = void Function(double zoom, Offset panOffset);

class SketchCanvas extends StatefulWidget {
  const SketchCanvas({
    super.key,
    required this.marks,
    required this.activePoints,
    this.activePressures = const [],
    required this.activeStyle,
    required this.activeColor,
    required this.activeWidth,
    this.smoothing = 0.65,
    this.zoom = 1.0,
    this.panOffset = Offset.zero,
    this.panMode = false,
    this.eyedropperMode = false,
    this.guideMode = CanvasGuideMode.none,
    this.stylusOnly = false,
    this.interactive = true,
    this.onStrokeStart,
    this.onStrokeUpdate,
    this.onStrokeEnd,
    this.onStrokeCancel,
    this.onViewportChanged,
    this.onColorPicked,
    this.onSelectBrush,
    this.onSelectEraser,
    this.onSelectFill,
    this.onToggleEyedropper,
    this.onUndo,
    this.onRedo,
  });

  final List<StrokeMark> marks;
  final List<Offset> activePoints;
  final List<double> activePressures;
  final BrushStyle activeStyle;
  final Color activeColor;
  final double activeWidth;
  final double smoothing;
  final double zoom;
  final Offset panOffset;
  final bool panMode;
  final bool eyedropperMode;
  final CanvasGuideMode guideMode;
  final bool stylusOnly;
  final bool interactive;
  final StrokePointCallback? onStrokeStart;
  final StrokePointCallback? onStrokeUpdate;
  final VoidCallback? onStrokeEnd;
  final VoidCallback? onStrokeCancel;
  final ViewportCallback? onViewportChanged;
  final ValueChanged<Color>? onColorPicked;
  final VoidCallback? onSelectBrush;
  final VoidCallback? onSelectEraser;
  final VoidCallback? onSelectFill;
  final VoidCallback? onToggleEyedropper;
  final VoidCallback? onUndo;
  final VoidCallback? onRedo;

  @override
  State<SketchCanvas> createState() => _SketchCanvasState();
}

class _SketchCanvasState extends State<SketchCanvas> {
  final FocusNode _focusNode = FocusNode(debugLabel: 'SketchCanvasFocus');
  final ValueNotifier<Offset?> _hoverPos = ValueNotifier<Offset?>(null);
  int? _panPointer;
  bool _spacePressed = false;
  double _panZoomBaseScale = 1.0;
  final Map<int, Offset> _touchPointers = {};
  bool _wasMultiTouch = false;
  ui.Picture? _cachedPicture;
  int _cachedKey = 0;
  Size _cachedSize = Size.zero;

  @override
  void dispose() {
    _focusNode.dispose();
    _hoverPos.dispose();
    _cachedPicture?.dispose();
    super.dispose();
  }

  ui.Picture _ensureCachedPicture(Size size, Color backgroundColor) {
    final key = Object.hash(
      widget.marks.length,
      widget.marks.isEmpty ? 0 : widget.marks.last.hashCode,
      size.width.round(),
      size.height.round(),
      backgroundColor.toARGB32(),
    );
    if (_cachedPicture != null && _cachedKey == key && _cachedSize == size) {
      return _cachedPicture!;
    }
    _cachedPicture?.dispose();
    final recorder = ui.PictureRecorder();
    final canvas = Canvas(recorder, Offset.zero & size);
    canvas.drawRect(
      Offset.zero & size,
      Paint()..color = backgroundColor,
    );
    for (var i = 0; i < widget.marks.length; i++) {
      _VectorSketchPainter.drawMark(
        canvas,
        size,
        widget.marks[i],
        priorMarks: widget.marks.sublist(0, i),
        backgroundColor: backgroundColor,
      );
    }
    _cachedPicture = recorder.endRecording();
    _cachedKey = key;
    _cachedSize = size;
    return _cachedPicture!;
  }

  Future<void> _sampleColorAt(
    Offset normalizedPoint,
    Size size,
    Color fallbackBg,
  ) async {
    final pic = _cachedPicture;
    if (pic == null || size.width <= 0 || size.height <= 0) {
      widget.onColorPicked?.call(fallbackBg);
      return;
    }
    final w = size.width.round().clamp(1, 1600);
    final h = size.height.round().clamp(1, 1200);
    final img = await pic.toImage(w, h);
    final data = await img.toByteData(format: ui.ImageByteFormat.rawRgba);
    img.dispose();
    if (data == null) {
      widget.onColorPicked?.call(fallbackBg);
      return;
    }
    final px = (normalizedPoint.dx * (w - 1)).round().clamp(0, w - 1);
    final py = (normalizedPoint.dy * (h - 1)).round().clamp(0, h - 1);
    final offset = (py * w + px) * 4;
    final r = data.getUint8(offset);
    final g = data.getUint8(offset + 1);
    final b = data.getUint8(offset + 2);
    final a = data.getUint8(offset + 3);
    widget.onColorPicked?.call(Color.fromARGB(a, r, g, b));
  }

  double _extractPressure(PointerEvent event) {
    final p = event.pressure;
    if (p > 0.0 && p != 1.0) {
      return p.clamp(0.25, 1.35);
    }
    return 1.0;
  }

  bool _acceptsPointer(PointerEvent event) {
    if (!widget.interactive) return false;
    if (widget.stylusOnly && event.kind != PointerDeviceKind.stylus) {
      return false;
    }
    return true;
  }

  @override
  Widget build(BuildContext context) {
    final canvasBg = AppTheme.canvasBgOf(context);
    final isGrabActive = widget.panMode || _spacePressed;
    return AspectRatio(
      aspectRatio: 4 / 3,
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: canvasBg,
          borderRadius: BorderRadius.circular(2),
          border: Border.all(
            color: AppTheme.borderOf(context),
            width: 1.5,
          ),
        ),
        child: ClipRRect(
          borderRadius: BorderRadius.circular(1),
          child: Focus(
            focusNode: _focusNode,
            onKeyEvent: (_, event) {
              if (!widget.interactive ||
                  widget.onViewportChanged == null ||
                  !_focusNode.hasPrimaryFocus) {
                return KeyEventResult.ignored;
              }
              if (event.logicalKey == LogicalKeyboardKey.space) {
                final pressed = event is KeyDownEvent || event is KeyRepeatEvent;
                if (pressed != _spacePressed) {
                  setState(() => _spacePressed = pressed);
                }
                return KeyEventResult.handled;
              }
              if (event is KeyDownEvent || event is KeyRepeatEvent) {
                const step = 32.0;
                Offset? delta;
                if (event.logicalKey == LogicalKeyboardKey.arrowUp) {
                  delta = const Offset(0, step);
                } else if (event.logicalKey == LogicalKeyboardKey.arrowDown) {
                  delta = const Offset(0, -step);
                } else if (event.logicalKey == LogicalKeyboardKey.arrowLeft) {
                  delta = const Offset(step, 0);
                } else if (event.logicalKey == LogicalKeyboardKey.arrowRight) {
                  delta = const Offset(-step, 0);
                }
                if (delta != null) {
                  widget.onViewportChanged!(widget.zoom, widget.panOffset + delta);
                  return KeyEventResult.handled;
                }
                final hw = HardwareKeyboard.instance;
                final isCtrlOrMeta = hw.isControlPressed || hw.isMetaPressed;
                if (isCtrlOrMeta && event.logicalKey == LogicalKeyboardKey.keyZ) {
                  if (hw.isShiftPressed) {
                    widget.onRedo?.call();
                  } else {
                    widget.onUndo?.call();
                  }
                  return KeyEventResult.handled;
                }
                if (isCtrlOrMeta && event.logicalKey == LogicalKeyboardKey.keyY) {
                  widget.onRedo?.call();
                  return KeyEventResult.handled;
                }
                if (!isCtrlOrMeta && !hw.isAltPressed) {
                  if (event.logicalKey == LogicalKeyboardKey.keyB) {
                    widget.onSelectBrush?.call();
                    return KeyEventResult.handled;
                  } else if (event.logicalKey == LogicalKeyboardKey.keyE) {
                    widget.onSelectEraser?.call();
                    return KeyEventResult.handled;
                  } else if (event.logicalKey == LogicalKeyboardKey.keyF) {
                    widget.onSelectFill?.call();
                    return KeyEventResult.handled;
                  } else if (event.logicalKey == LogicalKeyboardKey.keyI) {
                    widget.onToggleEyedropper?.call();
                    return KeyEventResult.handled;
                  }
                }
              }
              return KeyEventResult.ignored;
            },
            child: LayoutBuilder(
              builder: (context, constraints) {
                final size = constraints.biggest;
                final cached = _ensureCachedPicture(size, canvasBg);
                Offset normalize(Offset local) {
                  if (size.width <= 0 || size.height <= 0) return Offset.zero;
                  final center = Offset(size.width / 2, size.height / 2);
                  final adjusted =
                      (local - center - widget.panOffset) / widget.zoom + center;
                  return Offset(
                    (adjusted.dx / size.width).clamp(0.0, 1.0),
                    (adjusted.dy / size.height).clamp(0.0, 1.0),
                  );
                }

                return MouseRegion(
                  cursor: _panPointer != null
                      ? SystemMouseCursors.grabbing
                      : (isGrabActive
                          ? SystemMouseCursors.grab
                          : (widget.eyedropperMode
                              ? SystemMouseCursors.precise
                              : MouseCursor.defer)),
                  onHover: widget.interactive
                      ? (e) => _hoverPos.value = e.localPosition
                      : null,
                  onExit: (_) => _hoverPos.value = null,
                  child: Listener(
                    behavior: HitTestBehavior.opaque,
                    onPointerPanZoomStart: (event) {
                      _panZoomBaseScale = widget.zoom;
                    },
                    onPointerPanZoomUpdate: (event) {
                      if (!widget.interactive ||
                          widget.onViewportChanged == null) {
                        return;
                      }
                      final nextZoom =
                          (_panZoomBaseScale * event.scale).clamp(1.0, 4.0);
                      widget.onViewportChanged!(
                        nextZoom,
                        widget.panOffset + event.panDelta,
                      );
                    },
                    onPointerSignal: (signal) {
                      if (!widget.interactive ||
                          signal is! PointerScrollEvent ||
                          widget.onViewportChanged == null) {
                        return;
                      }
                      final factor = signal.scrollDelta.dy < 0 ? 1.10 : 0.91;
                      final nextZoom = (widget.zoom * factor).clamp(1.0, 4.0);
                      if (nextZoom == widget.zoom) return;
                      final center = Offset(size.width / 2, size.height / 2);
                      final anchor =
                          (signal.localPosition - center - widget.panOffset) /
                              widget.zoom;
                      final nextPan =
                          signal.localPosition - center - anchor * nextZoom;
                      widget.onViewportChanged!(nextZoom, nextPan);
                    },
                    onPointerDown: (event) {
                      if (!widget.interactive) return;
                      if (!_focusNode.hasFocus) {
                        _focusNode.requestFocus();
                      }
                      final isSecondaryOrMiddle =
                          (event.buttons & kSecondaryMouseButton) != 0 ||
                              (event.buttons & kMiddleMouseButton) != 0;
                      if ((isSecondaryOrMiddle || isGrabActive) &&
                          _panPointer == null) {
                        setState(() => _panPointer = event.pointer);
                        return;
                      }
                      if (widget.eyedropperMode) {
                        _sampleColorAt(
                          normalize(event.localPosition),
                          size,
                          canvasBg,
                        );
                        return;
                      }
                      if (!_acceptsPointer(event)) return;
                      _touchPointers[event.pointer] = event.localPosition;
                      if (_touchPointers.length == 1 && !_wasMultiTouch) {
                        widget.onStrokeStart?.call(
                          normalize(event.localPosition),
                          _extractPressure(event),
                        );
                      } else if (_touchPointers.length >= 2) {
                        _wasMultiTouch = true;
                        widget.onStrokeCancel?.call();
                      }
                    },
                  onPointerMove: (event) {
                    if (widget.interactive) {
                      _hoverPos.value = event.localPosition;
                    }
                    if (event.pointer == _panPointer) {
                      widget.onViewportChanged?.call(
                        widget.zoom,
                        widget.panOffset + event.delta,
                      );
                      return;
                    }
                    if (!_touchPointers.containsKey(event.pointer)) return;
                    if (_touchPointers.length >= 2) {
                      final keys = _touchPointers.keys.toList();
                      final prevA = _touchPointers[keys[0]]!;
                      final prevB = _touchPointers[keys[1]]!;
                      _touchPointers[event.pointer] = event.localPosition;
                      final nextA = _touchPointers[keys[0]]!;
                      final nextB = _touchPointers[keys[1]]!;

                      final prevMid = (prevA + prevB) / 2;
                      final nextMid = (nextA + nextB) / 2;
                      final prevDist = (prevA - prevB).distance;
                      final nextDist = (nextA - nextB).distance;
                      final scaleRatio =
                          prevDist > 1.0 ? (nextDist / prevDist) : 1.0;
                      final nextZoom =
                          (widget.zoom * scaleRatio).clamp(1.0, 4.0);
                      final center = Offset(size.width / 2, size.height / 2);
                      final anchor =
                          (prevMid - center - widget.panOffset) / widget.zoom;
                      final nextPan =
                          nextMid - center - anchor * nextZoom;
                      widget.onViewportChanged?.call(nextZoom, nextPan);
                      return;
                    }
                    _touchPointers[event.pointer] = event.localPosition;
                    if (_touchPointers.length == 1 && !_wasMultiTouch) {
                      widget.onStrokeUpdate?.call(
                        normalize(event.localPosition),
                        _extractPressure(event),
                      );
                    }
                  },
                  onPointerUp: (event) {
                    if (event.pointer == _panPointer) {
                      setState(() => _panPointer = null);
                      return;
                    }
                    if (_touchPointers.remove(event.pointer) != null) {
                      if (_touchPointers.isEmpty) {
                        if (!_wasMultiTouch) {
                          widget.onStrokeEnd?.call();
                        }
                        _wasMultiTouch = false;
                      }
                    }
                  },
                  onPointerCancel: (event) {
                    if (event.pointer == _panPointer) {
                      setState(() => _panPointer = null);
                      return;
                    }
                    if (_touchPointers.remove(event.pointer) != null) {
                      if (_touchPointers.isEmpty) {
                        if (!_wasMultiTouch) {
                          widget.onStrokeEnd?.call();
                        }
                        _wasMultiTouch = false;
                      }
                    }
                  },
                  child: RepaintBoundary(
                    child: CustomPaint(
                      size: size,
                      painter: _VectorSketchPainter(
                        cachedPicture: cached,
                        marks: widget.marks,
                        activePoints: widget.activePoints,
                        activePressures: widget.activePressures,
                        activeStyle: widget.activeStyle,
                        activeColor: widget.activeColor,
                        activeWidth: widget.activeWidth,
                        smoothing: widget.smoothing,
                        zoom: widget.zoom,
                        panOffset: widget.panOffset,
                        hoverPosListenable: _hoverPos,
                        backgroundColor: canvasBg,
                        guideMode: widget.guideMode,
                      ),
                    ),
                  ),
                ),
              );
            },
          ),
        ),
      ),
    ),
    );
  }
}

class SketchCanvasPainterHelper {
  const SketchCanvasPainterHelper._();

  static void drawMark(
    Canvas canvas,
    Size size,
    StrokeMark mark, {
    required List<StrokeMark> priorMarks,
    Color backgroundColor = AppTheme.background,
  }) =>
      _VectorSketchPainter.drawMark(
        canvas,
        size,
        mark,
        priorMarks: priorMarks,
        backgroundColor: backgroundColor,
      );
}

class _VectorSketchPainter extends CustomPainter {
  _VectorSketchPainter({
    required this.cachedPicture,
    required this.marks,
    required this.activePoints,
    required this.activePressures,
    required this.activeStyle,
    required this.activeColor,
    required this.activeWidth,
    required this.smoothing,
    required this.zoom,
    required this.panOffset,
    required this.hoverPosListenable,
    required this.backgroundColor,
    required this.guideMode,
  }) : super(repaint: hoverPosListenable);

  final ui.Picture cachedPicture;
  final List<StrokeMark> marks;
  final List<Offset> activePoints;
  final List<double> activePressures;
  final BrushStyle activeStyle;
  final Color activeColor;
  final double activeWidth;
  final double smoothing;
  final double zoom;
  final Offset panOffset;
  final ValueNotifier<Offset?> hoverPosListenable;
  final Color backgroundColor;
  final CanvasGuideMode guideMode;

  @override
  void paint(Canvas canvas, Size size) {
    canvas.save();
    final center = Offset(size.width / 2, size.height / 2);
    canvas.translate(center.dx + panOffset.dx, center.dy + panOffset.dy);
    canvas.scale(zoom);
    canvas.translate(-center.dx, -center.dy);

    canvas.drawPicture(cachedPicture);

    if (activePoints.isNotEmpty) {
      drawMark(
        canvas,
        size,
        StrokeMark(
          style: activeStyle,
          colorValue: activeColor.toARGB32(),
          width: activeWidth,
          points: activePoints,
          pressures: activePressures,
          smoothing: smoothing,
        ),
        priorMarks: marks,
        backgroundColor: backgroundColor,
      );
    }
    if (guideMode != CanvasGuideMode.none) {
      _drawGuides(canvas, size, guideMode, backgroundColor);
    }
    canvas.restore();

    final hoverPos = hoverPosListenable.value;
    if (hoverPos != null && activeStyle != BrushStyle.fill) {
      final scaleFactor = size.width / 800.0;
      final previewRadius =
          ((activeWidth * activeStyle.widthScale * scaleFactor * zoom) / 2)
              .clamp(1.5, 60.0);
      canvas.drawCircle(
        hoverPos,
        previewRadius,
        Paint()
          ..color = activeColor.withValues(alpha: 0.55)
          ..style = PaintingStyle.stroke
          ..strokeWidth = 1.2,
      );
    }
  }

  static void _drawGuides(
    Canvas canvas,
    Size size,
    CanvasGuideMode mode,
    Color bg,
  ) {
    final guideColor = (bg.computeLuminance() > 0.5
            ? Colors.blueGrey
            : Colors.cyanAccent)
        .withValues(alpha: 0.28);
    final p = Paint()
      ..color = guideColor
      ..strokeWidth = 1.0
      ..style = PaintingStyle.stroke;
    final w = size.width;
    final h = size.height;
    switch (mode) {
      case CanvasGuideMode.none:
        break;
      case CanvasGuideMode.perspective:
        final center = Offset(w / 2, h / 2);
        canvas.drawLine(Offset(0, h / 2), Offset(w, h / 2), p);
        canvas.drawLine(Offset(w / 2, 0), Offset(w / 2, h), p);
        for (final pt in [
          Offset.zero,
          Offset(w, 0),
          Offset(0, h),
          Offset(w, h),
          Offset(w * 0.25, 0),
          Offset(w * 0.75, 0),
          Offset(w * 0.25, h),
          Offset(w * 0.75, h),
        ]) {
          canvas.drawLine(center, pt, p);
        }
      case CanvasGuideMode.symmetry:
        canvas.drawLine(Offset(w / 2, 0), Offset(w / 2, h), p);
        canvas.drawLine(Offset(0, h / 2), Offset(w, h / 2), p);
      case CanvasGuideMode.thirds:
        canvas.drawLine(Offset(w / 3, 0), Offset(w / 3, h), p);
        canvas.drawLine(Offset(w * 2 / 3, 0), Offset(w * 2 / 3, h), p);
        canvas.drawLine(Offset(0, h / 3), Offset(w, h / 3), p);
        canvas.drawLine(Offset(0, h * 2 / 3), Offset(w, h * 2 / 3), p);
    }
  }

  static final Map<int, ui.Path> _fillPathCache = {};

  static void drawMark(
    Canvas canvas,
    Size size,
    StrokeMark mark, {
    required List<StrokeMark> priorMarks,
    Color backgroundColor = AppTheme.background,
  }) {
    final isLightBg = backgroundColor.computeLuminance() > 0.5;
    final effectiveColor = mark.style == BrushStyle.eraser
        ? backgroundColor
        : (isLightBg && mark.colorValue == AppTheme.textPrimary.toARGB32()
            ? AppTheme.lightInkDefault
            : (!isLightBg && mark.colorValue == AppTheme.lightInkDefault.toARGB32()
                ? AppTheme.textPrimary
                : mark.color));
    if (mark.style == BrushStyle.fill) {
      final seed = mark.points.isNotEmpty ? mark.points.first : const Offset(0.5, 0.5);
      final cacheKey = Object.hash(
        mark.colorValue,
        seed.dx,
        seed.dy,
        priorMarks.length,
        priorMarks.isEmpty ? 0 : priorMarks.last.hashCode,
        backgroundColor.toARGB32(),
      );
      final unitPath = _fillPathCache.putIfAbsent(
        cacheKey,
        () => _computeFloodFillUnitPath(
          seed,
          priorMarks,
          backgroundColor: backgroundColor,
        ),
      );
      if (_fillPathCache.length > 64) {
        _fillPathCache.remove(_fillPathCache.keys.first);
      }
      canvas.save();
      canvas.scale(size.width, size.height);
      canvas.drawPath(
        unitPath,
        Paint()
          ..color = effectiveColor
          ..style = PaintingStyle.fill
          ..isAntiAlias = true
          ..maskFilter = const MaskFilter.blur(BlurStyle.normal, 0.0022),
      );
      canvas.restore();
      return;
    }
    if (mark.points.isEmpty) return;

    final scaleFactor = size.width / 800.0;
    final baseWidth =
        (mark.width * mark.style.widthScale * scaleFactor).clamp(1.0, 80.0);
    final preSmoothed = _applyChaikinSmoothing(mark.points, mark.smoothing);
    final subdivisions = 2 + (mark.smoothing * 6).round();
    final smoothed = preSmoothed.length > 2
        ? StrokeMark.smoothPoints(preSmoothed, subdivisions: subdivisions)
        : preSmoothed;
    final scaled = smoothed
        .map((p) => Offset(p.dx * size.width, p.dy * size.height))
        .toList(growable: false);

    if (scaled.length == 1) {
      if (mark.style == BrushStyle.glow) {
        canvas.drawCircle(
          scaled.first,
          baseWidth * 1.2,
          Paint()
            ..color = mark.color.withValues(alpha: 0.45)
            ..maskFilter = MaskFilter.blur(BlurStyle.normal, baseWidth * 0.7),
        );
      }
      canvas.drawCircle(
        scaled.first,
        baseWidth / 2,
        Paint()
          ..color = mark.style == BrushStyle.glow
              ? (Color.lerp(mark.color, Colors.white, 0.78) ?? Colors.white)
              : mark.color,
      );
      return;
    }

    switch (mark.style) {
      case BrushStyle.glow:
        _drawGlowStroke(canvas, scaled, effectiveColor, baseWidth);
      case BrushStyle.pencil:
        _drawPencilStroke(canvas, scaled, effectiveColor, baseWidth);
      case BrushStyle.marker:
        _drawMarkerStroke(canvas, scaled, effectiveColor, baseWidth);
      case BrushStyle.watercolor:
        _drawWatercolorStroke(canvas, scaled, effectiveColor, baseWidth);
      case BrushStyle.spray:
        _drawSprayStroke(canvas, scaled, effectiveColor, baseWidth);
      case BrushStyle.fineliner:
        _drawFinelinerStroke(canvas, scaled, effectiveColor, baseWidth);
      case BrushStyle.round:
      case BrushStyle.eraser:
      case BrushStyle.fill:
        _drawVariableWidthStroke(
          canvas,
          scaled,
          effectiveColor,
          baseWidth,
          pressures: mark.pressures,
        );
    }
  }

  static ui.Path _buildSmoothPath(List<Offset> points) {
    final path = ui.Path()..moveTo(points.first.dx, points.first.dy);
    if (points.length == 2) {
      path.lineTo(points[1].dx, points[1].dy);
      return path;
    }
    for (var i = 1; i < points.length - 1; i++) {
      final mid = Offset(
        (points[i].dx + points[i + 1].dx) / 2,
        (points[i].dy + points[i + 1].dy) / 2,
      );
      path.quadraticBezierTo(points[i].dx, points[i].dy, mid.dx, mid.dy);
    }
    path.lineTo(points.last.dx, points.last.dy);
    return path;
  }

  static void _drawVariableWidthStroke(
    Canvas canvas,
    List<Offset> points,
    Color color,
    double baseWidth, {
    List<double> pressures = const [],
  }) {
    final paint = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round
      ..isAntiAlias = true;

    final hasPressures = pressures.length >= 2;
    var prevWidth = baseWidth * 0.85;
    for (var i = 0; i < points.length - 1; i++) {
      final p0 = points[i];
      final p1 = points[i + 1];
      final progress = i / (points.length - 1);
      final pressureFactor = hasPressures
          ? (ui.lerpDouble(
                pressures[
                    (progress * (pressures.length - 1)).floor().clamp(0, pressures.length - 1)],
                pressures[
                    (progress * (pressures.length - 1)).ceil().clamp(0, pressures.length - 1)],
                (progress * (pressures.length - 1)) % 1.0,
              ) ??
              1.0)
          : 1.0;
      // Gentle taper at start and end of stroke (independent of RDP point spacing).
      final taper = progress < 0.08
          ? (0.72 + 0.28 * (progress / 0.08))
          : (progress > 0.92 ? (0.72 + 0.28 * ((1.0 - progress) / 0.08)) : 1.0);
      final targetWidth = (baseWidth * pressureFactor * taper).clamp(0.8, 80.0);
      final segWidth = ui.lerpDouble(prevWidth, targetWidth, 0.5) ?? targetWidth;
      prevWidth = segWidth;

      paint.strokeWidth = segWidth;
      canvas.drawLine(p0, p1, paint);
    }
  }

  static List<Offset> _applyChaikinSmoothing(List<Offset> pts, double amount) {
    if (pts.length < 3 || amount <= 0.05) return pts;
    final passes = (amount * 3).round().clamp(1, 3);
    var current = pts;
    for (var pass = 0; pass < passes; pass++) {
      final next = <Offset>[current.first];
      for (var i = 0; i < current.length - 1; i++) {
        final p0 = current[i];
        final p1 = current[i + 1];
        next.add(Offset.lerp(p0, p1, 0.25)!);
        next.add(Offset.lerp(p0, p1, 0.75)!);
      }
      next.add(current.last);
      current = next;
    }
    return current;
  }

  static double _hash(double a, double b, int seed) {
    final v = math.sin(a * 12.9898 + b * 78.233 + seed * 43.12) * 43758.5453;
    return v - v.floorToDouble();
  }

  static void _drawPencilStroke(
    Canvas canvas,
    List<Offset> points,
    Color color,
    double baseWidth,
  ) {
    // Subtle low-opacity graphite base.
    canvas.drawPath(
      _buildSmoothPath(points),
      Paint()
        ..color = color.withValues(alpha: 0.24)
        ..style = PaintingStyle.stroke
        ..strokeWidth = baseWidth * 0.72
        ..strokeCap = StrokeCap.round
        ..strokeJoin = StrokeJoin.round
        ..isAntiAlias = true,
    );

    // Dense micro-graphite particles simulating paper tooth.
    final speckPaint = Paint()
      ..color = color.withValues(alpha: 0.34)
      ..style = PaintingStyle.fill;
    final radius = math.max(1.0, baseWidth * 0.52);
    final speckSize = (baseWidth * 0.09).clamp(0.8, 1.8);
    final stepDist = math.max(1.2, baseWidth * 0.22);

    for (var i = 0; i < points.length - 1; i++) {
      final p0 = points[i];
      final p1 = points[i + 1];
      final dist = (p1 - p0).distance;
      final steps = (dist / stepDist).ceil().clamp(1, 24);
      for (var s = 0; s < steps; s++) {
        final t = s / steps;
        final cx = ui.lerpDouble(p0.dx, p1.dx, t) ?? p0.dx;
        final cy = ui.lerpDouble(p0.dy, p1.dy, t) ?? p0.dy;
        for (var g = 0; g < 4; g++) {
          final rx = _hash(cx, cy, g * 2 + 1) - 0.5;
          final ry = _hash(cy, cx, g * 2 + 2) - 0.5;
          final px = cx + rx * radius * 2.0;
          final py = cy + ry * radius * 2.0;
          canvas.drawRect(
            Rect.fromCenter(center: Offset(px, py), width: speckSize, height: speckSize),
            speckPaint,
          );
        }
      }
    }
  }

  static void _drawMarkerStroke(
    Canvas canvas,
    List<Offset> points,
    Color color,
    double baseWidth,
  ) {
    // Chisel-tip translucent ink stamps so crossing or overlapping strokes
    // smoothly build up richer intensity without muddy double-pass artifacts.
    final paint = Paint()
      ..color = color.withValues(alpha: 0.16)
      ..style = PaintingStyle.fill
      ..isAntiAlias = true;
    final halfW = math.max(2.0, baseWidth * 0.5);
    final halfH = math.max(1.2, baseWidth * 0.24);
    final stepDist = math.max(2.0, baseWidth * 0.28);

    for (var i = 0; i < points.length - 1; i++) {
      final p0 = points[i];
      final p1 = points[i + 1];
      final dist = (p1 - p0).distance;
      final steps = (dist / stepDist).ceil().clamp(1, 20);
      for (var s = 0; s < steps; s++) {
        final t = s / steps;
        final cx = ui.lerpDouble(p0.dx, p1.dx, t) ?? p0.dx;
        final cy = ui.lerpDouble(p0.dy, p1.dy, t) ?? p0.dy;
        canvas.save();
        canvas.translate(cx, cy);
        canvas.rotate(-math.pi / 6);
        canvas.drawRRect(
          RRect.fromRectAndRadius(
            Rect.fromCenter(center: Offset.zero, width: halfW * 2, height: halfH * 2),
            const Radius.circular(2.0),
          ),
          paint,
        );
        canvas.restore();
      }
    }
  }

  static void _drawWatercolorStroke(
    Canvas canvas,
    List<Offset> points,
    Color color,
    double baseWidth,
  ) {
    // Stamp soft translucent pigment dabs along the path so self-overlapping
    // regions within the same stroke naturally build up and darken.
    final dabPaint = Paint()
      ..color = color.withValues(alpha: 0.085)
      ..style = PaintingStyle.fill
      ..maskFilter = MaskFilter.blur(BlurStyle.normal, baseWidth * 0.22);
    final edgePaint = Paint()
      ..color = color.withValues(alpha: 0.05)
      ..style = PaintingStyle.stroke
      ..strokeWidth = math.max(1.0, baseWidth * 0.12);
    final radius = math.max(2.5, baseWidth * 0.56);
    final stepDist = math.max(2.2, baseWidth * 0.28);

    for (var i = 0; i < points.length - 1; i++) {
      final p0 = points[i];
      final p1 = points[i + 1];
      final dist = (p1 - p0).distance;
      final steps = (dist / stepDist).ceil().clamp(1, 20);
      for (var s = 0; s < steps; s++) {
        final t = s / steps;
        final cx = ui.lerpDouble(p0.dx, p1.dx, t) ?? p0.dx;
        final cy = ui.lerpDouble(p0.dy, p1.dy, t) ?? p0.dy;
        final jitter = (_hash(cx, cy, i + s) - 0.5) * baseWidth * 0.14;
        final center = Offset(cx + jitter, cy - jitter * 0.6);
        canvas.drawCircle(center, radius, dabPaint);
        canvas.drawCircle(center, radius * 0.96, edgePaint);
      }
    }
  }

  static ui.Path _computeFloodFillUnitPath(
    Offset normalizedSeed,
    List<StrokeMark> priorMarks, {
    Color backgroundColor = AppTheme.background,
  }) {
    const w = 400;
    const h = 300;
    final bg = backgroundColor.toARGB32();
    final grid = Uint32List(w * h)..fillRange(0, w * h, bg);

    void paintDisk(int cx, int cy, int r, int colorVal) {
      final r2 = r * r;
      final minY = math.max(0, cy - r);
      final maxY = math.min(h - 1, cy + r);
      final minX = math.max(0, cx - r);
      final maxX = math.min(w - 1, cx + r);
      for (var y = minY; y <= maxY; y++) {
        final dy = y - cy;
        for (var x = minX; x <= maxX; x++) {
          final dx = x - cx;
          if (dx * dx + dy * dy <= r2) {
            grid[y * w + x] = colorVal;
          }
        }
      }
    }

    for (final m in priorMarks) {
      if (m.style == BrushStyle.fill) {
        final fSeed = m.points.isNotEmpty ? m.points.first : const Offset(0.5, 0.5);
        _floodGrid(
          grid,
          w,
          h,
          (fSeed.dx * (w - 1)).round().clamp(0, w - 1),
          (fSeed.dy * (h - 1)).round().clamp(0, h - 1),
          m.colorValue,
        );
        continue;
      }
      if (m.points.isEmpty) continue;
      // Use a thin core along the stroke centerline so flood fill extends
      // cleanly to the center of the brush path without leaving gaps.
      final radius =
          (m.width * m.style.widthScale * (w / 800.0) * 0.15).round().clamp(1, 2);
      final strokeColorVal =
          m.style == BrushStyle.eraser ? bg : m.colorValue;
      for (var i = 0; i < m.points.length; i++) {
        final p0 = m.points[i];
        final x0 = (p0.dx * (w - 1)).round().clamp(0, w - 1);
        final y0 = (p0.dy * (h - 1)).round().clamp(0, h - 1);
        if (i == 0) {
          paintDisk(x0, y0, radius, strokeColorVal);
        } else {
          final prev = m.points[i - 1];
          final px = (prev.dx * (w - 1)).round().clamp(0, w - 1);
          final py = (prev.dy * (h - 1)).round().clamp(0, h - 1);
          final steps = math.max((x0 - px).abs(), (y0 - py).abs()).clamp(1, 300);
          for (var s = 1; s <= steps; s++) {
            final t = s / steps;
            final ix = (px + (x0 - px) * t).round();
            final iy = (py + (y0 - py) * t).round();
            paintDisk(ix, iy, radius, strokeColorVal);
          }
        }
      }
    }

    final sx = (normalizedSeed.dx * (w - 1)).round().clamp(0, w - 1);
    final sy = (normalizedSeed.dy * (h - 1)).round().clamp(0, h - 1);
    final filledMask = _floodGrid(grid, w, h, sx, sy, 0xFFFFFFFF, returnMask: true);

    final path = ui.Path();
    if (filledMask == null) return path;
    for (var y = 0; y < h; y++) {
      var x = 0;
      while (x < w) {
        if (filledMask[y * w + x] == 1) {
          final start = x;
          while (x < w && filledMask[y * w + x] == 1) {
            x++;
          }
          path.addRect(
            Rect.fromLTRB(
              start / w,
              y / h,
              x / w,
              (y + 1) / h,
            ),
          );
        } else {
          x++;
        }
      }
    }
    return path;
  }

  static Uint8List? _floodGrid(
    Uint32List grid,
    int w,
    int h,
    int sx,
    int sy,
    int replacement, {
    bool returnMask = false,
  }) {
    final target = grid[sy * w + sx];
    if (!returnMask && target == replacement) return null;
    final mask = returnMask ? Uint8List(w * h) : null;
    final visited = Uint8List(w * h);
    final queue = Queue<int>()..add(sy * w + sx);
    visited[sy * w + sx] = 1;

    while (queue.isNotEmpty) {
      final idx = queue.removeFirst();
      final y = idx ~/ w;
      final x = idx % w;
      if (grid[idx] != target) continue;

      var left = x;
      while (left > 0 && grid[y * w + left - 1] == target && visited[y * w + left - 1] == 0) {
        left--;
      }
      var right = x;
      while (right < w - 1 && grid[y * w + right + 1] == target && visited[y * w + right + 1] == 0) {
        right++;
      }

      for (var xi = left; xi <= right; xi++) {
        final cur = y * w + xi;
        visited[cur] = 1;
        grid[cur] = replacement;
        if (mask != null) mask[cur] = 1;

        if (y > 0) {
          final up = (y - 1) * w + xi;
          if (visited[up] == 0 && grid[up] == target) {
            visited[up] = 1;
            queue.add(up);
          }
        }
        if (y < h - 1) {
          final down = (y + 1) * w + xi;
          if (visited[down] == 0 && grid[down] == target) {
            visited[down] = 1;
            queue.add(down);
          }
        }
      }
    }
    return mask;
  }

  static void _drawSprayStroke(
    Canvas canvas,
    List<Offset> points,
    Color color,
    double baseWidth,
  ) {
    final dotPaint = Paint()
      ..color = color.withValues(alpha: 0.36)
      ..style = PaintingStyle.fill;
    final radius = math.max(4.0, baseWidth * 0.85);
    final dotRadius = (baseWidth * 0.07).clamp(0.7, 1.6);
    final stepDist = math.max(3.0, baseWidth * 0.45);

    for (var i = 0; i < points.length - 1; i++) {
      final p0 = points[i];
      final p1 = points[i + 1];
      final dist = (p1 - p0).distance;
      final steps = (dist / stepDist).ceil().clamp(1, 16);
      for (var s = 0; s < steps; s++) {
        final t = s / steps;
        final cx = ui.lerpDouble(p0.dx, p1.dx, t) ?? p0.dx;
        final cy = ui.lerpDouble(p0.dy, p1.dy, t) ?? p0.dy;
        for (var g = 0; g < 12; g++) {
          final theta = _hash(cx, cy, g * 3 + 1) * math.pi * 2;
          final u = _hash(cy, cx, g * 3 + 2);
          final r = u * u * radius; // Polar Gaussian-like center clustering
          canvas.drawCircle(
            Offset(cx + math.cos(theta) * r, cy + math.sin(theta) * r),
            dotRadius,
            dotPaint,
          );
        }
      }
    }
  }

  static void _drawGlowStroke(
    Canvas canvas,
    List<Offset> points,
    Color color,
    double baseWidth,
  ) {
    final path = _buildSmoothPath(points);
    final outer = Paint()
      ..color = color.withValues(alpha: 0.32)
      ..style = PaintingStyle.stroke
      ..strokeWidth = baseWidth * 2.3
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round
      ..maskFilter = MaskFilter.blur(BlurStyle.normal, baseWidth * 0.65);
    final mid = Paint()
      ..color = color.withValues(alpha: 0.65)
      ..style = PaintingStyle.stroke
      ..strokeWidth = baseWidth * 1.35
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;
    final core = Paint()
      ..color = (Color.lerp(color, Colors.white, 0.78) ?? Colors.white)
          .withValues(alpha: 0.94)
      ..style = PaintingStyle.stroke
      ..strokeWidth = baseWidth * 0.58
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;
    canvas.drawPath(path, outer);
    canvas.drawPath(path, mid);
    canvas.drawPath(path, core);
  }

  static void _drawFinelinerStroke(
    Canvas canvas,
    List<Offset> points,
    Color color,
    double baseWidth,
  ) {
    final path = _buildSmoothPath(points);
    final paint = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = baseWidth
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round
      ..isAntiAlias = true;
    canvas.drawPath(path, paint);
  }

  @override
  bool shouldRepaint(covariant _VectorSketchPainter oldDelegate) {
    return oldDelegate.cachedPicture != cachedPicture ||
        oldDelegate.marks != marks ||
        oldDelegate.activePoints != activePoints ||
        oldDelegate.activePressures != activePressures ||
        oldDelegate.activeStyle != activeStyle ||
        oldDelegate.activeColor != activeColor ||
        oldDelegate.activeWidth != activeWidth ||
        oldDelegate.smoothing != smoothing ||
        oldDelegate.zoom != zoom ||
        oldDelegate.panOffset != panOffset ||
        oldDelegate.hoverPosListenable != hoverPosListenable ||
        oldDelegate.guideMode != guideMode ||
        oldDelegate.backgroundColor != backgroundColor;
  }
}
