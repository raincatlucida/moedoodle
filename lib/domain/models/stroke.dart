import 'dart:math' as math;
import 'dart:ui';

/// 矢量笔刷枚举。
enum BrushStyle {
  round(0, '圆笔', 1.0),
  pencil(1, '铅笔', 0.65),
  marker(2, '马克笔', 1.45),
  watercolor(3, '水彩笔', 1.75),
  spray(4, '喷枪', 1.85),
  glow(6, '发光笔', 1.0),
  fineliner(7, '针管笔', 0.28),
  eraser(-1, '橡皮', 1.0),
  fill(8, '填充', 1.0);

  const BrushStyle(this.id, this.label, this.widthScale);

  final int id;
  final String label;
  final double widthScale;

  static BrushStyle fromId(int id) {
    for (final style in values) {
      if (style.id == id) return style;
    }
    return BrushStyle.round;
  }

  static List<BrushStyle> get drawableBrushes => const [
        BrushStyle.round,
        BrushStyle.pencil,
        BrushStyle.marker,
        BrushStyle.watercolor,
        BrushStyle.spray,
        BrushStyle.glow,
        BrushStyle.fineliner,
      ];
}

/// 归一化矢量笔迹模型（逻辑画布 4:3，坐标范围 [0.0, 1.0]）。
class StrokeMark {
  const StrokeMark({
    required this.style,
    required this.colorValue,
    required this.width,
    required this.points,
    this.pressures = const [],
    this.smoothing = 0.65,
    this.isStraight = false,
  });

  final BrushStyle style;
  final int colorValue;
  final double width;
  final List<Offset> points;
  final List<double> pressures;
  final double smoothing;
  final bool isStraight;

  Color get color => Color(colorValue);

  /// 与 [points] 等长的归一化压感序列（当未提供压感时回退为全 1.0）。
  List<double> get normalizedPressures {
    if (points.isEmpty) return const [];
    if (pressures.isEmpty) return List<double>.filled(points.length, 1.0);
    return _normalizePressures(pressures, points.length);
  }

  StrokeMark copyWith({
    BrushStyle? style,
    int? colorValue,
    double? width,
    List<Offset>? points,
    List<double>? pressures,
    double? smoothing,
    bool? isStraight,
  }) {
    return StrokeMark(
      style: style ?? this.style,
      colorValue: colorValue ?? this.colorValue,
      width: width ?? this.width,
      points: points ?? this.points,
      pressures: pressures ?? this.pressures,
      smoothing: smoothing ?? this.smoothing,
      isStraight: isStraight ?? this.isStraight,
    );
  }

  Map<String, dynamic> toJson() => {
        'style': style.id,
        'color': colorValue,
        'width': width,
        'straight': isStraight,
        'smoothing': smoothing,
        'points': points.map((p) => [p.dx, p.dy]).toList(),
        'pressures': pressures
            .map((p) => p.isFinite ? p.clamp(0.0, 1.0).toDouble() : 1.0)
            .toList(),
      };

  factory StrokeMark.fromJson(Map<String, dynamic> json) {
    final rawPoints = json['points'];
    final parsedPoints = <Offset>[];
    if (rawPoints is List) {
      for (final item in rawPoints) {
        if (item is List &&
            item.length >= 2 &&
            item[0] is num &&
            item[1] is num) {
          final dx = (item[0] as num).toDouble();
          final dy = (item[1] as num).toDouble();
          if (dx.isFinite && dy.isFinite) {
            parsedPoints.add(
              Offset(
                dx.clamp(0.0, 1.0).toDouble(),
                dy.clamp(0.0, 1.0).toDouble(),
              ),
            );
          }
        }
      }
    }

    final rawWidth = (json['width'] as num?)?.toDouble() ?? 7.0;
    final safeWidth =
        (rawWidth.isFinite ? rawWidth : 7.0).clamp(1.0, 80.0).toDouble();

    final rawPressures = json['pressures'];
    var parsedPressures = const <double>[];
    if (rawPressures is List &&
        rawPressures.isNotEmpty &&
        parsedPoints.isNotEmpty) {
      final extracted = <double>[];
      for (final item in rawPressures) {
        if (item is num && item.isFinite) {
          extracted.add(item.toDouble().clamp(0.0, 1.0).toDouble());
        } else {
          extracted.add(1.0);
        }
      }
      parsedPressures = _normalizePressures(extracted, parsedPoints.length);
    }

    return StrokeMark(
      style: BrushStyle.fromId((json['style'] as num?)?.toInt() ?? 0),
      colorValue: (json['color'] as num?)?.toInt() ?? 0xFFE9EFFC,
      width: safeWidth,
      isStraight: json['straight'] as bool? ?? false,
      smoothing: ((json['smoothing'] as num?)?.toDouble() ?? 0.65).clamp(0.0, 1.0),
      points: parsedPoints,
      pressures: parsedPressures,
    );
  }

  @override
  bool operator ==(Object other) {
    if (identical(this, other)) return true;
    return other is StrokeMark &&
        other.runtimeType == runtimeType &&
        other.style == style &&
        other.colorValue == colorValue &&
        other.width == width &&
        other.isStraight == isStraight &&
        _listEquals(other.points, points) &&
        _listEquals(other.pressures, pressures);
  }

  @override
  int get hashCode => Object.hash(
        style,
        colorValue,
        width,
        isStraight,
        Object.hashAll(points),
        Object.hashAll(pressures),
      );

  static bool _listEquals<T>(List<T> a, List<T> b) {
    if (identical(a, b)) return true;
    if (a.length != b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i] != b[i]) return false;
    }
    return true;
  }

  static List<double> _normalizePressures(
    List<double> raw,
    int targetLength,
  ) {
    if (targetLength <= 0) return const <double>[];
    if (raw.isEmpty) return List<double>.filled(targetLength, 1.0);
    final result = <double>[];
    var lastValid = 1.0;
    final copyCount = math.min(raw.length, targetLength);
    for (var i = 0; i < copyCount; i++) {
      final v = raw[i];
      if (v.isFinite) {
        lastValid = v.clamp(0.0, 1.0).toDouble();
      }
      result.add(lastValid);
    }
    while (result.length < targetLength) {
      result.add(lastValid);
    }
    return result;
  }

  /// Ramer-Douglas-Peucker 矢量路径简化。
  static List<Offset> simplifyPoints(
    List<Offset> points, {
    double epsilon = 0.004,
  }) {
    if (points.length <= 2) return List<Offset>.from(points);
    final first = points.first;
    final last = points.last;
    final line = last - first;
    final lenSq = line.dx * line.dx + line.dy * line.dy;

    var maxDist = 0.0;
    var splitIndex = 0;
    for (var i = 1; i < points.length - 1; i++) {
      final pt = points[i];
      final double dist;
      if (lenSq <= 1e-8) {
        dist = (pt - first).distance;
      } else {
        final t = (((pt.dx - first.dx) * line.dx +
                    (pt.dy - first.dy) * line.dy) /
                lenSq)
            .clamp(0.0, 1.0);
        final proj = Offset(first.dx + line.dx * t, first.dy + line.dy * t);
        dist = (pt - proj).distance;
      }
      if (dist > maxDist) {
        maxDist = dist;
        splitIndex = i;
      }
    }

    if (maxDist > epsilon) {
      final left = simplifyPoints(
        points.sublist(0, splitIndex + 1),
        epsilon: epsilon,
      );
      final right = simplifyPoints(
        points.sublist(splitIndex),
        epsilon: epsilon,
      );
      return [...left.sublist(0, left.length - 1), ...right];
    }
    return [first, last];
  }

  /// 联合空间坐标与压感的 Ramer-Douglas-Peucker 路径简化。
  static ({List<Offset> points, List<double> pressures}) simplifyWithPressures(
    List<Offset> points,
    List<double> pressures, {
    double epsilon = 0.004,
    double pressureEpsilon = 0.08,
  }) {
    if (points.isEmpty) {
      return (points: const <Offset>[], pressures: const <double>[]);
    }
    if (pressures.isEmpty) {
      return (
        points: simplifyPoints(points, epsilon: epsilon),
        pressures: const <double>[],
      );
    }
    final normPressures = _normalizePressures(pressures, points.length);
    if (points.length <= 2) {
      return (
        points: List<Offset>.from(points),
        pressures: normPressures,
      );
    }
    return _simplifyPairedRdp(
      points,
      normPressures,
      epsilon,
      pressureEpsilon,
    );
  }

  static ({List<Offset> points, List<double> pressures}) _simplifyPairedRdp(
    List<Offset> points,
    List<double> pressures,
    double epsilon,
    double pressureEpsilon,
  ) {
    if (points.length <= 2) {
      return (
        points: List<Offset>.from(points),
        pressures: List<double>.from(pressures),
      );
    }
    final first = points.first;
    final last = points.last;
    final pFirst = pressures.first;
    final pLast = pressures.last;
    final line = last - first;
    final lenSq = line.dx * line.dx + line.dy * line.dy;
    final safePosEps = math.max(epsilon, 1e-6);
    final safePressEps = math.max(pressureEpsilon, 1e-4);

    var maxScore = 0.0;
    var splitIndex = -1;
    for (var i = 1; i < points.length - 1; i++) {
      final pt = points[i];
      final double t;
      final double dist;
      if (lenSq <= 1e-8) {
        t = 0.0;
        dist = (pt - first).distance;
      } else {
        t = (((pt.dx - first.dx) * line.dx + (pt.dy - first.dy) * line.dy) /
                lenSq)
            .clamp(0.0, 1.0);
        final proj = Offset(first.dx + line.dx * t, first.dy + line.dy * t);
        dist = (pt - proj).distance;
      }
      final pErr = (pressures[i] - (pFirst + (pLast - pFirst) * t)).abs();
      final score = math.max(dist / safePosEps, pErr / safePressEps);
      if ((dist > epsilon || pErr > pressureEpsilon) && score > maxScore) {
        maxScore = score;
        splitIndex = i;
      }
    }

    if (splitIndex >= 0) {
      final left = _simplifyPairedRdp(
        points.sublist(0, splitIndex + 1),
        pressures.sublist(0, splitIndex + 1),
        epsilon,
        pressureEpsilon,
      );
      final right = _simplifyPairedRdp(
        points.sublist(splitIndex),
        pressures.sublist(splitIndex),
        epsilon,
        pressureEpsilon,
      );
      return (
        points: [
          ...left.points.sublist(0, left.points.length - 1),
          ...right.points,
        ],
        pressures: [
          ...left.pressures.sublist(0, left.pressures.length - 1),
          ...right.pressures,
        ],
      );
    }
    return (points: [first, last], pressures: [pFirst, pLast]);
  }

  /// Barry-Goldman 向心 Catmull-Rom 样条单点求值（alpha = 0.5）。
  static Offset _centripetalCatmullRom(
    Offset p0,
    Offset p1,
    Offset p2,
    Offset p3,
    double tNorm,
  ) {
    final dx12 = p2.dx - p1.dx;
    final dy12 = p2.dy - p1.dy;
    if (dx12 * dx12 + dy12 * dy12 <= 1e-12) {
      return p1;
    }

    final dt0 = math.max(math.sqrt((p1 - p0).distance), 1e-4);
    final dt1 = math.max(math.sqrt((p2 - p1).distance), 1e-4);
    final dt2 = math.max(math.sqrt((p3 - p2).distance), 1e-4);

    const t0 = 0.0;
    final t1 = t0 + dt0;
    final t2 = t1 + dt1;
    final t3 = t2 + dt2;
    final t = t1 + dt1 * tNorm;

    final d01x = p1.dx - p0.dx;
    final d01y = p1.dy - p0.dy;
    final a1 = (d01x * d01x + d01y * d01y <= 1e-12)
        ? p1
        : Offset(
            ((t1 - t) / dt0) * p0.dx + ((t - t0) / dt0) * p1.dx,
            ((t1 - t) / dt0) * p0.dy + ((t - t0) / dt0) * p1.dy,
          );

    final a2 = Offset(
      ((t2 - t) / dt1) * p1.dx + ((t - t1) / dt1) * p2.dx,
      ((t2 - t) / dt1) * p1.dy + ((t - t1) / dt1) * p2.dy,
    );

    final d23x = p3.dx - p2.dx;
    final d23y = p3.dy - p2.dy;
    final a3 = (d23x * d23x + d23y * d23y <= 1e-12)
        ? p2
        : Offset(
            ((t3 - t) / dt2) * p2.dx + ((t - t2) / dt2) * p3.dx,
            ((t3 - t) / dt2) * p2.dy + ((t - t2) / dt2) * p3.dy,
          );

    final span02 = t2 - t0;
    final span13 = t3 - t1;
    final b1 = Offset(
      ((t2 - t) / span02) * a1.dx + ((t - t0) / span02) * a2.dx,
      ((t2 - t) / span02) * a1.dy + ((t - t0) / span02) * a2.dy,
    );
    final b2 = Offset(
      ((t3 - t) / span13) * a2.dx + ((t - t1) / span13) * a3.dx,
      ((t3 - t) / span13) * a2.dy + ((t - t1) / span13) * a3.dy,
    );

    return Offset(
      ((t2 - t) / dt1) * b1.dx + ((t - t1) / dt1) * b2.dx,
      ((t2 - t) / dt1) * b1.dy + ((t - t1) / dt1) * b2.dy,
    );
  }

  /// 向心 Catmull-Rom（alpha = 0.5）样条平滑插值（带镜像虚拟端点）。
  static List<Offset> smoothPoints(
    List<Offset> points, {
    int subdivisions = 6,
  }) {
    if (points.length <= 2 || subdivisions <= 1) {
      return List<Offset>.from(points);
    }
    final result = <Offset>[];
    for (var i = 0; i < points.length - 1; i++) {
      final p1 = points[i];
      final p2 = points[i + 1];
      final p0 = i > 0 ? points[i - 1] : p1 + (p1 - p2);
      final p3 = i + 2 < points.length ? points[i + 2] : p2 + (p2 - p1);
      for (var s = 0; s < subdivisions; s++) {
        if (s == 0) {
          result.add(p1);
        } else {
          final tNorm = s / subdivisions;
          result.add(_centripetalCatmullRom(p0, p1, p2, p3, tNorm));
        }
      }
    }
    result.add(points.last);
    return result;
  }

  /// 与 [smoothPoints] 步长对齐的线性压感插值。
  static List<double> smoothPressures(
    List<double> pressures, {
    int subdivisions = 6,
  }) {
    if (pressures.isEmpty) return const <double>[];
    final clamped = pressures
        .map((p) => p.isFinite ? p.clamp(0.0, 1.0).toDouble() : 1.0)
        .toList();
    if (clamped.length <= 2 || subdivisions <= 1) {
      return clamped;
    }
    final result = <double>[];
    for (var i = 0; i < clamped.length - 1; i++) {
      final w1 = clamped[i];
      final w2 = clamped[i + 1];
      for (var s = 0; s < subdivisions; s++) {
        final t = s / subdivisions;
        result.add((w1 + (w2 - w1) * t).clamp(0.0, 1.0).toDouble());
      }
    }
    result.add(clamped.last);
    return result;
  }

  /// 同步平滑点位（向心 Catmull-Rom）与压感序列，确保两者输出长度严格一致。
  static ({List<Offset> points, List<double> pressures}) smoothStroke(
    List<Offset> points,
    List<double> pressures, {
    int subdivisions = 6,
  }) {
    if (points.isEmpty) {
      return (points: const <Offset>[], pressures: const <double>[]);
    }
    final smoothedPoints = smoothPoints(points, subdivisions: subdivisions);
    if (pressures.isEmpty) {
      return (points: smoothedPoints, pressures: const <double>[]);
    }
    final normPressures = _normalizePressures(pressures, points.length);
    final smoothedPressures = smoothPressures(
      normPressures,
      subdivisions: subdivisions,
    );
    return (points: smoothedPoints, pressures: smoothedPressures);
  }
}
