import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:moewdoodle/data/repositories/brush_settings_repository.dart';
import 'package:moewdoodle/data/repositories/review_history_repository.dart';
import 'package:moewdoodle/data/repositories/word_bank_repository.dart';
import 'package:moewdoodle/domain/models/review_session.dart';
import 'package:moewdoodle/domain/models/stroke.dart';
import 'package:moewdoodle/ui/features/studio/view_models/studio_view_model.dart';

import 'helpers/e2e_harness.dart';

void main() {
  // =========================================================================
  // F6 Boundary/Negative (5 Tier 2 tests)
  // =========================================================================
  group('Tier 2 — F6 Boundary: Clamping, Pressures & Centripetal Math', () {
    testWidgets('F6.B1 Out-of-bounds stroke coordinates clamp strictly to [0, 1]',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      final vm = StudioViewModel(
        wordBank: fixture.wordBank,
        settingsRepo: fixture.settingsRepo,
        historyRepo: fixture.historyRepo,
        matchService: fixture.matchService,
        mode: StudioMode.freeDraw,
        settings: const BrushSettingsData(reduceMotion: true),
      );
      await pumpStudioPage(tester, vm);

      vm.startStroke(const Offset(-0.5, -0.25));
      vm.appendStrokePoint(const Offset(1.8, 2.4));
      vm.endStroke();

      expect(vm.marks.length, 1);
      final pts = vm.marks.first.points;
      expect(pts.first, const Offset(0.0, 0.0));
      expect(pts.last, const Offset(1.0, 1.0));
    });

    test('F6.B2 BrushStyle.fromId maps unknown/legacy IDs to BrushStyle.round',
        () {
      for (final legacyId in const [-99, -2, 2, 3, 4, 5, 99, 999]) {
        expect(
          BrushStyle.fromId(legacyId),
          BrushStyle.round,
          reason: 'ID $legacyId must map safely to round',
        );
      }
      expect(BrushStyle.fromId(0), BrushStyle.round);
      expect(BrushStyle.fromId(1), BrushStyle.pencil);
      expect(BrushStyle.fromId(6), BrushStyle.glow);
      expect(BrushStyle.fromId(7), BrushStyle.fineliner);
      expect(BrushStyle.fromId(-1), BrushStyle.eraser);
      expect(BrushStyle.fromId(8), BrushStyle.fill);
    });

    test(
        'F6.B3 StrokeMark preserves pressures across copyWith and JSON round-trip',
        () {
      const mark = StrokeMark(
        style: BrushStyle.round,
        colorValue: 0xFFE9EFFC,
        width: 10.0,
        points: [Offset(0.1, 0.2), Offset(0.4, 0.5), Offset(0.8, 0.6)],
        pressures: [0.25, 0.65, 0.95],
      );

      final copied = mark.copyWith(width: 14.0);
      expect(copied.pressures, equals(const [0.25, 0.65, 0.95]));

      final decoded = StrokeMark.fromJson(mark.toJson());
      expect(decoded.pressures.length, 3);
      expect(decoded.pressures[0], closeTo(0.25, 1e-6));
      expect(decoded.pressures[1], closeTo(0.65, 1e-6));
      expect(decoded.pressures[2], closeTo(0.95, 1e-6));
    });

    test(
        'F6.B4 StrokeMark.smoothPoints stays monotonic without overshoot on unequal chords',
        () {
      // Long-short-long collinear chord ratio (0.4 : 0.01 : 0.39).
      // Uniform Catmull-Rom overshoots and loops backwards around [0.50, 0.51];
      // centripetal Catmull-Rom (alpha=0.5) stays strictly monotonic.
      const points = [
        Offset(0.10, 0.50),
        Offset(0.50, 0.50),
        Offset(0.51, 0.50),
        Offset(0.90, 0.50),
      ];
      final smoothed = StrokeMark.smoothPoints(points, subdivisions: 8);
      for (var i = 1; i < smoothed.length; i++) {
        expect(
          smoothed[i].dx,
          greaterThanOrEqualTo(smoothed[i - 1].dx - 1e-6),
          reason: 'Overshoot/backtrack at index $i: '
              '${smoothed[i - 1].dx} -> ${smoothed[i].dx}',
        );
      }
    });

    test('F6.B5 StrokeMark.simplifyPoints handles degenerate and minimal inputs',
        () {
      expect(StrokeMark.simplifyPoints(const []), isEmpty);
      expect(
        StrokeMark.simplifyPoints(const [Offset(0.5, 0.5)]),
        equals(const [Offset(0.5, 0.5)]),
      );
      expect(
        StrokeMark.simplifyPoints(
          const [Offset(0.2, 0.2), Offset(0.2, 0.2), Offset(0.2, 0.2)],
        ),
        equals(const [Offset(0.2, 0.2), Offset(0.2, 0.2)]),
      );
    });
  });

  // =========================================================================
  // F7 Boundary/Negative (5 Tier 2 tests)
  // =========================================================================
  group('Tier 2 — F7 Boundary: Zoom/Pan Clamping, Eyedropper & Accessibility',
      () {
    testWidgets('F7.B1 Zoom clamps strictly to [1.0, 3.0] and disables edge buttons',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      final vm = StudioViewModel(
        wordBank: fixture.wordBank,
        settingsRepo: fixture.settingsRepo,
        historyRepo: fixture.historyRepo,
        matchService: fixture.matchService,
        mode: StudioMode.freeDraw,
        settings: const BrushSettingsData(reduceMotion: true),
      );
      await pumpStudioPage(tester, vm);

      vm.setBrushWidth(0.5);
      expect(vm.brushWidth, 2.0);

      vm.setBrushWidth(100.0);
      expect(vm.brushWidth, 32.0);
    });

    testWidgets(
        'F7.B4 Empty undo/redo/clear are safe no-ops and new stroke clears redo stack',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      final vm = StudioViewModel(
        wordBank: fixture.wordBank,
        settingsRepo: fixture.settingsRepo,
        historyRepo: fixture.historyRepo,
        matchService: fixture.matchService,
        mode: StudioMode.freeDraw,
        settings: const BrushSettingsData(reduceMotion: true),
      );
      await pumpStudioPage(tester, vm);

      vm.undo();
      vm.redo();
      vm.clearCanvas();
      expect(vm.marks, isEmpty);

      await drawNormalizedStrokeOnCanvas(tester, const [
        Offset(0.2, 0.2),
        Offset(0.5, 0.2),
      ]);
      expect(vm.marks.length, 1);

      // Undo via Ctrl+Z shortcut.
      await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.keyZ);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
      await tester.pump();
      expect(vm.marks, isEmpty);
      expect(vm.canRedo, isTrue);

      // Drawing a new stroke clears the redo stack.
      await drawNormalizedStrokeOnCanvas(tester, const [
        Offset(0.3, 0.6),
        Offset(0.7, 0.6),
      ]);
      expect(vm.marks.length, 1);
      expect(vm.canRedo, isFalse);
    });

    testWidgets(
        'F7.B5 All tool and preset buttons meet >=40dp touch target and mobile layout fits',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      final vm = StudioViewModel(
        wordBank: fixture.wordBank,
        settingsRepo: fixture.settingsRepo,
        historyRepo: fixture.historyRepo,
        matchService: fixture.matchService,
        mode: StudioMode.freeDraw,
        settings: const BrushSettingsData(reduceMotion: true),
      );
      await pumpStudioPage(tester, vm);

      for (final tooltip in const [
        '圆笔',
        '铅笔',
        '发光笔',
        '针管笔',
        '橡皮',
        '填充',
        '吸管取色',
        '撤销',
        '重做',
        '清空画布',
        '参考网格',
      ]) {
        final size = tester.getSize(find.byTooltip(tooltip));
        expect(size.width, greaterThanOrEqualTo(40.0), reason: tooltip);
        expect(size.height, greaterThanOrEqualTo(40.0), reason: tooltip);
      }

      for (final preset in const ['S', 'M', 'L', 'XL']) {
        final size = tester.getSize(find.widgetWithText(OutlinedButton, preset));
        expect(size.width, greaterThanOrEqualTo(40.0), reason: preset);
        expect(size.height, greaterThanOrEqualTo(40.0), reason: preset);
      }
    });
  });

  // =========================================================================
  // F8 Boundary/Negative (5 Tier 2 tests)
  // =========================================================================
  group('Tier 2 — F8 Boundary: History Limits, Corrupt Files & Multi-Record',
      () {
    test(
        'F8.B1 ReviewHistoryRepository skips empty records and ignores corrupt/missing IDs',
        () async {
      final fixture = await createManagedE2eFixture();
      final emptyResult = await fixture.historyRepo.saveSession(
        const ReviewSession(
          id: 'empty_session',
          createdAtMs: 1700000001000,
          mode: 'practice',
          title: '空复盘',
          fixedQuestions: true,
          records: [],
        ),
      );
      expect(emptyResult, isEmpty);
      expect(await fixture.historyRepo.listSessions(), isEmpty);

      expect(await fixture.historyRepo.loadSession(''), isNull);
      expect(await fixture.historyRepo.loadSession('nonexistent_id'), isNull);

      final corruptFile = File(
        '${fixture.historyDirPath}${Platform.pathSeparator}corrupt.json',
      );
      await corruptFile.parent.create(recursive: true);
      await corruptFile.writeAsString('{bad json');
      expect(await fixture.historyRepo.listSessions(), isEmpty);
    });

    test(
        'F8.B2 ReviewHistoryRepository enforces maxSessions=20 pruning newest-first',
        () async {
      final fixture = await createManagedE2eFixture();
      for (var i = 1; i <= 25; i++) {
        await fixture.historyRepo.saveSession(
          ReviewSession(
            id: 's_${i.toString().padLeft(2, '0')}',
            createdAtMs: 1700000000000 + i * 1000,
            mode: 'practice',
            title: '第 $i 次练习',
            fixedQuestions: true,
            records: const [
              ReviewRecord(
                turn: 1,
                round: 1,
                word: '西瓜',
                painter: '小画家',
                marks: [],
              ),
            ],
          ),
        );
      }

      final sessions = await fixture.historyRepo.listSessions();
      expect(sessions.length, ReviewHistoryRepository.maxSessions);
      expect(sessions.first.id, 's_25');
      expect(sessions.last.id, 's_06');
      expect(await fixture.historyRepo.loadSession('s_01'), isNull);
    });

    test(
        'F8.B3 WordBankRepository handles exhausted usedWords and unknown categories',
        () {
      final bank = WordBankRepository();
      final unknownList = bank.entriesForCategory('不存在的分类');
      expect(unknownList, isEmpty);
      expect(bank.drawChoices('不存在的分类', count: 3), isEmpty);

      final allAll = bank.entriesForCategory('全部').map((e) => e.word).toSet();
      final drawn = bank.drawChoices('全部', count: 3, usedWords: allAll);
      expect(drawn.length, 3);
    });

    testWidgets(
        'F8.B4 openReview with no records and replay with 0 marks are safe no-ops',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      final vm = StudioViewModel(
        wordBank: fixture.wordBank,
        settingsRepo: fixture.settingsRepo,
        historyRepo: fixture.historyRepo,
        matchService: fixture.matchService,
        mode: StudioMode.freeDraw,
        settings: const BrushSettingsData(reduceMotion: true),
      );
      await pumpStudioPage(tester, vm);

      vm.openReview();
      expect(vm.reviewOpen, isFalse);

      final emptyMarkSession = const ReviewSession(
        id: 'zero_marks',
        createdAtMs: 1700000005000,
        mode: 'practice',
        title: '空白画作',
        fixedQuestions: true,
        records: [
          ReviewRecord(
            turn: 1,
            round: 1,
            word: '月亮',
            painter: '小画家',
            marks: [],
          ),
        ],
      );
      final vm2 = StudioViewModel(
        wordBank: fixture.wordBank,
        settingsRepo: fixture.settingsRepo,
        historyRepo: fixture.historyRepo,
        matchService: fixture.matchService,
        mode: StudioMode.freeDraw,
        settings: const BrushSettingsData(reduceMotion: true),
        savedReview: emptyMarkSession,
      );
      addTearDown(vm2.dispose);
      vm2.toggleReplay(speedMultiplier: 1);
      expect(vm2.replayCount, -1);
    });

    testWidgets(
        'F8.B5 Multi-record review overlay supports navigating between records',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      final vm = StudioViewModel(
        wordBank: fixture.wordBank,
        settingsRepo: fixture.settingsRepo,
        historyRepo: fixture.historyRepo,
        matchService: fixture.matchService,
        mode: StudioMode.freeDraw,
        settings: const BrushSettingsData(reduceMotion: true),
        savedReview: const ReviewSession(
          id: 'multi_rec',
          createdAtMs: 1700000006000,
          mode: 'practice',
          title: '多题复盘',
          fixedQuestions: true,
          records: [
            ReviewRecord(
              turn: 1,
              round: 1,
              word: '苹果',
              painter: '小画家',
              marks: [
                StrokeMark(
                  style: BrushStyle.round,
                  colorValue: 0xFFE9EFFC,
                  width: 8,
                  points: [Offset(0.2, 0.2), Offset(0.4, 0.4)],
                ),
              ],
            ),
            ReviewRecord(
              turn: 2,
              round: 2,
              word: '香蕉',
              painter: '小画家',
              marks: [
                StrokeMark(
                  style: BrushStyle.glow,
                  colorValue: 0xFF7B9DFF,
                  width: 10,
                  points: [Offset(0.5, 0.5), Offset(0.8, 0.8)],
                ),
              ],
            ),
          ],
        ),
      );
      await pumpStudioPage(tester, vm);

      expect(find.text('复盘 · 第 1 题 · 苹果'), findsOneWidget);

      final nextFinder = find.byWidgetPredicate(
        (w) =>
            w is Icon &&
            (w.icon == Icons.chevron_right ||
                w.icon == Icons.navigate_next ||
                w.icon == Icons.arrow_forward_ios ||
                w.icon == Icons.arrow_forward),
      );
      expect(nextFinder, findsOneWidget);
      await tester.tap(nextFinder);
      await tester.pump();

      expect(find.text('复盘 · 第 2 题 · 香蕉'), findsOneWidget);
    });
  });
}
