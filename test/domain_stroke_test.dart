import 'package:flutter_test/flutter_test.dart';
import 'package:moewdoodle/domain/models/stroke.dart';

void main() {
  group('BrushStyle constraints', () {
    test('drawableBrushes equals [0, 1, 2, 3, 4, 6, 7] with expected metadata', () {
      expect(
        BrushStyle.drawableBrushes,
        equals(const [
          BrushStyle.round,
          BrushStyle.pencil,
          BrushStyle.marker,
          BrushStyle.watercolor,
          BrushStyle.spray,
          BrushStyle.glow,
          BrushStyle.fineliner,
        ]),
      );
      expect(
        BrushStyle.drawableBrushes.map((b) => b.id).toList(),
        equals([0, 1, 2, 3, 4, 6, 7]),
      );
      expect(BrushStyle.round.label, '圆笔');
      expect(BrushStyle.round.widthScale, 1.0);
      expect(BrushStyle.pencil.label, '铅笔');
      expect(BrushStyle.pencil.widthScale, 0.65);
      expect(BrushStyle.marker.label, '马克笔');
      expect(BrushStyle.watercolor.label, '水彩笔');
      expect(BrushStyle.spray.label, '喷枪');
      expect(BrushStyle.glow.label, '发光笔');
      expect(BrushStyle.glow.widthScale, 1.0);
      expect(BrushStyle.fineliner.label, '针管笔');
      expect(BrushStyle.fineliner.widthScale, 0.28);
    });

    test('fromId resolves known IDs and falls back to round for legacy/unknown IDs', () {
      expect(BrushStyle.fromId(0), BrushStyle.round);
      expect(BrushStyle.fromId(1), BrushStyle.pencil);
      expect(BrushStyle.fromId(2), BrushStyle.marker);
      expect(BrushStyle.fromId(3), BrushStyle.watercolor);
      expect(BrushStyle.fromId(4), BrushStyle.spray);
      expect(BrushStyle.fromId(6), BrushStyle.glow);
      expect(BrushStyle.fromId(7), BrushStyle.fineliner);
      expect(BrushStyle.fromId(-1), BrushStyle.eraser);
      expect(BrushStyle.fromId(8), BrushStyle.fill);

      for (final legacyId in [5, 999, -99]) {
        expect(BrushStyle.fromId(legacyId), BrushStyle.round);
      }
    });
  });

  group('StrokeMark serialization, copyWith & equality', () {
    test('defaults, normalizedPressures, copyWith, and value equality', () {
      const base = StrokeMark(
        style: BrushStyle.pencil,
        colorValue: 0xFF112233,
        width: 10.0,
        points: [Offset(0.1, 0.2), Offset(0.5, 0.6)],
      );
      expect(base.pressures, isEmpty);
      expect(base.isStraight, isFalse);
      expect(base.normalizedPressures, equals([1.0, 1.0]));

      final withPressures = base.copyWith(pressures: const [0.3, 0.9]);
      expect(withPressures.pressures, equals([0.3, 0.9]));
      expect(withPressures.normalizedPressures, equals([0.3, 0.9]));

      final widthUpdated = withPressures.copyWith(width: 14.0);
      expect(widthUpdated.pressures, equals([0.3, 0.9]));
      expect(widthUpdated.width, 14.0);

      const identicalMark = StrokeMark(
        style: BrushStyle.pencil,
        colorValue: 0xFF112233,
        width: 10.0,
        points: [Offset(0.1, 0.2), Offset(0.5, 0.6)],
        pressures: [0.3, 0.9],
      );
      expect(withPressures, equals(identicalMark));
      expect(withPressures.hashCode, equals(identicalMark.hashCode));

      final differentPressures = withPressures.copyWith(pressures: const [0.4, 0.9]);
      expect(withPressures == differentPressures, isFalse);

      final differentPoints = withPressures.copyWith(
        points: const [Offset(0.1, 0.2), Offset(0.6, 0.6)],
      );
      expect(withPressures == differentPoints, isFalse);
    });

    test('toJson and fromJson round-trip preserves all fields including pressures', () {
      const mark = StrokeMark(
        style: BrushStyle.glow,
        colorValue: 0xFF67DFBD,
        width: 12.5,
        points: [Offset(0.1, 0.2), Offset(0.4, 0.5), Offset(0.8, 0.9)],
        pressures: [0.25, 0.75, 0.5],
        isStraight: true,
      );

      final json = mark.toJson();
      final decoded = StrokeMark.fromJson(json);

      expect(decoded, equals(mark));
      expect(decoded.style, BrushStyle.glow);
      expect(decoded.colorValue, 0xFF67DFBD);
      expect(decoded.width, 12.5);
      expect(decoded.isStraight, isTrue);
      expect(decoded.points, equals(mark.points));
      expect(decoded.pressures, equals(mark.pressures));
    });

    test('fromJson is backward-compatible when pressures is missing or null', () {
      final withoutPressures = StrokeMark.fromJson({
        'style': 7,
        'color': 0xFFE9EFFC,
        'width': 5.0,
        'straight': false,
        'points': [
          [0.2, 0.3],
          [0.7, 0.8],
        ],
      });
      expect(withoutPressures.style, BrushStyle.fineliner);
      expect(withoutPressures.pressures, isEmpty);
      expect(withoutPressures.normalizedPressures, equals([1.0, 1.0]));

      final withNullPressures = StrokeMark.fromJson({
        'style': 0,
        'color': 0xFFE9EFFC,
        'width': 6.0,
        'points': [
          [0.1, 0.1],
        ],
        'pressures': null,
      });
      expect(withNullPressures.pressures, isEmpty);
    });

    test('fromJson clamps out-of-range coordinates/width/pressures and aligns length', () {
      final decodedShort = StrokeMark.fromJson({
        'style': 0,
        'color': 0xFFE9EFFC,
        'width': 150.0,
        'points': [
          [-0.4, 1.5],
          [0.5, 0.5],
          ['bad', 0.2],
          [0.9, 0.8],
        ],
        'pressures': [-0.5, 1.8],
      });
      expect(decodedShort.width, 80.0);
      expect(
        decodedShort.points,
        equals(const [
          Offset(0.0, 1.0),
          Offset(0.5, 0.5),
          Offset(0.9, 0.8),
        ]),
      );
      expect(decodedShort.pressures, equals([0.0, 1.0, 1.0]));

      final decodedLong = StrokeMark.fromJson({
        'style': 1,
        'color': 0xFFE9EFFC,
        'width': 0.2,
        'points': [
          [0.1, 0.2],
          [0.3, 0.4],
        ],
        'pressures': [0.2, double.nan, 0.8, 0.9],
      });
      expect(decodedLong.width, 1.0);
      expect(decodedLong.pressures.length, 2);
      expect(decodedLong.pressures, equals([0.2, 1.0]));
    });
  });

  group('simplifyPoints & simplifyWithPressures (Paired RDP)', () {
    test('handles empty, 1-point, and 2-point inputs cleanly', () {
      expect(StrokeMark.simplifyWithPressures(const [], const []).points, isEmpty);
      expect(StrokeMark.simplifyWithPressures(const [], const []).pressures, isEmpty);

      final single = StrokeMark.simplifyWithPressures(
        const [Offset(0.2, 0.3)],
        const [0.6],
      );
      expect(single.points, equals(const [Offset(0.2, 0.3)]));
      expect(single.pressures, equals([0.6]));

      final pair = StrokeMark.simplifyWithPressures(
        const [Offset(0.1, 0.1), Offset(0.9, 0.9)],
        const [0.2, 0.8],
      );
      expect(pair.points, equals(const [Offset(0.1, 0.1), Offset(0.9, 0.9)]));
      expect(pair.pressures, equals([0.2, 0.8]));
    });

    test('collinear points with constant pressure reduce to endpoints', () {
      const pts = [
        Offset(0.0, 0.0),
        Offset(0.25, 0.25),
        Offset(0.5, 0.5),
        Offset(0.75, 0.75),
        Offset(1.0, 1.0),
      ];
      const pressures = [0.5, 0.5, 0.5, 0.5, 0.5];

      final simplified = StrokeMark.simplifyWithPressures(pts, pressures);
      expect(simplified.points, equals(const [Offset(0.0, 0.0), Offset(1.0, 1.0)]));
      expect(simplified.pressures, equals([0.5, 0.5]));
    });

    test('collinear points with central pressure peak retain pressure inflection vertices', () {
      const pts = [
        Offset(0.0, 0.5),
        Offset(0.25, 0.5),
        Offset(0.5, 0.5),
        Offset(0.75, 0.5),
        Offset(1.0, 0.5),
      ];
      // Linear triangle pressure ramp reduces strictly to start, peak, and end.
      const trianglePressures = [0.2, 0.6, 1.0, 0.6, 0.2];
      final simplifiedRamp = StrokeMark.simplifyWithPressures(
        pts,
        trianglePressures,
        epsilon: 0.004,
        pressureEpsilon: 0.08,
      );
      expect(
        simplifiedRamp.points,
        equals(const [Offset(0.0, 0.5), Offset(0.5, 0.5), Offset(1.0, 0.5)]),
      );
      expect(simplifiedRamp.pressures, equals([0.2, 1.0, 0.2]));

      // Narrow central spike retains shoulder vertices where pressure diverges from ramp.
      const spikePressures = [0.2, 0.2, 1.0, 0.2, 0.2];
      final simplifiedSpike = StrokeMark.simplifyWithPressures(
        pts,
        spikePressures,
        epsilon: 0.004,
        pressureEpsilon: 0.08,
      );
      expect(simplifiedSpike.points, equals(pts));
      expect(simplifiedSpike.pressures, equals(spikePressures));
    });

    test('sharp geometric corner with constant pressure retains corner', () {
      const pts = [
        Offset(0.1, 0.1),
        Offset(0.3, 0.1),
        Offset(0.5, 0.1),
        Offset(0.5, 0.5),
        Offset(0.5, 0.9),
      ];
      const pressures = [0.6, 0.6, 0.6, 0.6, 0.6];

      final simplified = StrokeMark.simplifyWithPressures(pts, pressures);
      expect(
        simplified.points,
        equals(const [Offset(0.1, 0.1), Offset(0.5, 0.1), Offset(0.5, 0.9)]),
      );
      expect(simplified.pressures, equals([0.6, 0.6, 0.6]));
    });

    test('coincident/zero-length segments do not produce NaN or infinite recursion', () {
      const loopPts = [
        Offset(0.4, 0.4),
        Offset(0.8, 0.4),
        Offset(0.4, 0.4),
      ];
      const loopPressures = [0.2, 0.9, 0.2];
      final simplifiedLoop = StrokeMark.simplifyWithPressures(loopPts, loopPressures);
      expect(simplifiedLoop.points.length, 3);
      expect(simplifiedLoop.pressures.length, 3);

      const samePts = [
        Offset(0.4, 0.4),
        Offset(0.4, 0.4),
        Offset(0.4, 0.4),
      ];
      final simplifiedSame = StrokeMark.simplifyWithPressures(
        samePts,
        const [0.3, 0.3, 0.3],
      );
      expect(simplifiedSame.points.length, 2);
      expect(simplifiedSame.pressures.length, 2);
      for (final p in simplifiedSame.points) {
        expect(p.dx.isFinite && p.dy.isFinite, isTrue);
      }
    });

    test('empty pressures preserves empty pressures and simplifies points', () {
      const pts = [
        Offset(0.0, 0.0),
        Offset(0.5, 0.5),
        Offset(1.0, 1.0),
      ];
      final res = StrokeMark.simplifyWithPressures(pts, const []);
      expect(res.points, equals(const [Offset(0.0, 0.0), Offset(1.0, 1.0)]));
      expect(res.pressures, isEmpty);
    });
  });

  group('smoothPoints, smoothPressures & smoothStroke (Centripetal Catmull-Rom)', () {
    test('short-list and low-subdivision edge cases return expected lengths', () {
      expect(StrokeMark.smoothPoints(const []), isEmpty);
      expect(StrokeMark.smoothPoints(const [Offset(0.2, 0.3)]),
          equals(const [Offset(0.2, 0.3)]));
      expect(
        StrokeMark.smoothPoints(const [Offset(0.1, 0.1), Offset(0.9, 0.9)]),
        equals(const [Offset(0.1, 0.1), Offset(0.9, 0.9)]),
      );

      const three = [Offset(0.1, 0.1), Offset(0.5, 0.6), Offset(0.9, 0.2)];
      expect(StrokeMark.smoothPoints(three, subdivisions: 1), equals(three));
      expect(StrokeMark.smoothPoints(three, subdivisions: 0), equals(three));
    });

    test('default subdivisions=6 produces (n - 1) * 6 + 1 points preserving endpoints', () {
      const pts = [
        Offset(0.1, 0.2),
        Offset(0.3, 0.7),
        Offset(0.6, 0.4),
        Offset(0.9, 0.8),
      ];
      final smoothed = StrokeMark.smoothPoints(pts);
      expect(smoothed.length, (pts.length - 1) * 6 + 1);
      expect(smoothed.first, pts.first);
      expect(smoothed.last, pts.last);
    });

    test('reflected phantom endpoints keep unevenly spaced collinear points strictly collinear', () {
      const pts = [
        Offset(0.1, 0.1),
        Offset(0.15, 0.15),
        Offset(0.6, 0.6),
        Offset(0.9, 0.9),
      ];
      final smoothed = StrokeMark.smoothPoints(pts, subdivisions: 6);
      for (final p in smoothed) {
        expect((p.dx - p.dy).abs(), lessThan(1e-9));
      }
    });

    test('centripetal Catmull-Rom avoids overshoot on tight-then-long segments', () {
      const pts = [
        Offset(0.0, 0.0),
        Offset(0.5, 0.0),
        Offset(0.505, 0.005),
        Offset(0.9, 0.0),
      ];
      final smoothed = StrokeMark.smoothPoints(pts, subdivisions: 8);
      for (final p in smoothed) {
        expect(p.dx.isFinite && p.dy.isFinite, isTrue);
        expect(p.dx, inInclusiveRange(-0.02, 0.92));
        expect(p.dy, inInclusiveRange(-0.02, 0.05));
      }
    });

    test('zero-distance duplicate control points yield finite coordinates', () {
      const cases = [
        [Offset(0.2, 0.2), Offset(0.2, 0.2), Offset(0.6, 0.5), Offset(0.9, 0.3)],
        [Offset(0.2, 0.2), Offset(0.5, 0.5), Offset(0.5, 0.5), Offset(0.9, 0.3)],
        [Offset(0.4, 0.4), Offset(0.4, 0.4), Offset(0.4, 0.4)],
      ];
      for (final pts in cases) {
        final smoothed = StrokeMark.smoothPoints(pts, subdivisions: 6);
        expect(smoothed.length, (pts.length - 1) * 6 + 1);
        for (final p in smoothed) {
          expect(p.dx.isFinite && p.dy.isFinite, isTrue);
        }
      }
    });

    test('smoothStroke & smoothPressures keep matching lengths and interpolate pressures linearly', () {
      const pts = [
        Offset(0.1, 0.2),
        Offset(0.4, 0.8),
        Offset(0.8, 0.3),
      ];
      const pressures = [0.2, 0.8, 0.5];
      final result = StrokeMark.smoothStroke(pts, pressures, subdivisions: 4);

      expect(result.points.length, (pts.length - 1) * 4 + 1);
      expect(result.pressures.length, result.points.length);
      expect(result.pressures.first, closeTo(0.2, 1e-9));
      expect(result.pressures[4], closeTo(0.8, 1e-9));
      expect(result.pressures.last, closeTo(0.5, 1e-9));
      for (final w in result.pressures) {
        expect(w, inInclusiveRange(0.0, 1.0));
      }

      final noPressures = StrokeMark.smoothStroke(pts, const [], subdivisions: 4);
      expect(noPressures.points.length, result.points.length);
      expect(noPressures.pressures, isEmpty);

      final empty = StrokeMark.smoothStroke(const [], const [0.5]);
      expect(empty.points, isEmpty);
      expect(empty.pressures, isEmpty);
    });
  });
}
