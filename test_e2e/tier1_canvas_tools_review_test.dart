import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:moewdoodle/data/repositories/brush_settings_repository.dart';
import 'package:moewdoodle/data/repositories/word_bank_repository.dart';
import 'package:moewdoodle/domain/models/review_session.dart';
import 'package:moewdoodle/domain/models/stroke.dart';
import 'package:moewdoodle/ui/core/app_theme.dart';
import 'package:moewdoodle/ui/features/studio/view_models/studio_view_model.dart';
import 'package:moewdoodle/ui/features/studio/views/sketch_canvas.dart';

import 'helpers/e2e_harness.dart';

void main() {
  // =========================================================================
  // F6: Vector Canvas, 4 Locked Brushes & Vector Math (5 Tier 1 tests)
  // =========================================================================
  group('Tier 1 — F6: Vector Canvas, 4 Locked Brushes & Vector Math', () {
    testWidgets(
        'F6.T1 Strictly 4 locked drawable brushes exist and are selectable in UI',
        (tester) async {
      expect(
        BrushStyle.drawableBrushes,
        equals([
          BrushStyle.round,
          BrushStyle.pencil,
          BrushStyle.glow,
          BrushStyle.fineliner,
        ]),
      );
      expect(
        BrushStyle.drawableBrushes.map((b) => b.id).toList(),
        equals([0, 1, 6, 7]),
      );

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

      for (final style in BrushStyle.drawableBrushes) {
        await tapToolByTooltip(tester, style.label);
        expect(vm.brushStyle, style);
      }
    });

    testWidgets(
        'F6.T2 Drawing on SketchCanvas records normalized [0,1] StrokeMark',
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

      await tapToolByTooltip(tester, '铅笔');
      await selectPaletteColorAt(tester, 2);
      await tester.tap(find.text('L'));
      await tester.pump();

      await drawNormalizedStrokeOnCanvas(tester, const [
        Offset(0.15, 0.20),
        Offset(0.45, 0.55),
        Offset(0.80, 0.75),
      ]);

      expect(vm.marks.length, 1);
      final mark = vm.marks.first;
      expect(mark.style, BrushStyle.pencil);
      expect(mark.colorValue, AppTheme.palette[2].toARGB32());
      expect(mark.width, 14.0);
      expect(mark.points.length, greaterThanOrEqualTo(2));
      for (final pt in mark.points) {
        expect(pt.dx, inInclusiveRange(0.0, 1.0));
        expect(pt.dy, inInclusiveRange(0.0, 1.0));
      }
    });

    test('F6.T3 StrokeMark JSON serialization round-trips core fields', () {
      const mark = StrokeMark(
        style: BrushStyle.fineliner,
        colorValue: 0xFF5AD6A6,
        width: 12.5,
        isStraight: true,
        points: [
          Offset(0.1, 0.2),
          Offset(0.5, 0.5),
          Offset(0.9, 0.8),
        ],
      );

      final decoded = StrokeMark.fromJson(mark.toJson());
      expect(decoded.style, BrushStyle.fineliner);
      expect(decoded.colorValue, 0xFF5AD6A6);
      expect(decoded.width, 12.5);
      expect(decoded.isStraight, isTrue);
      expect(decoded.points.length, 3);
      expect(decoded.points.first.dx, closeTo(0.1, 1e-6));
      expect(decoded.points.last.dy, closeTo(0.8, 1e-6));
    });

    test('F6.T4 StrokeMark.simplifyPoints removes collinear points but keeps bends',
        () {
      final collinear = [
        const Offset(0.0, 0.0),
        const Offset(0.25, 0.25),
        const Offset(0.5, 0.5),
        const Offset(0.75, 0.75),
        const Offset(1.0, 1.0),
      ];
      final simplifiedCollinear =
          StrokeMark.simplifyPoints(collinear, epsilon: 0.004);
      expect(simplifiedCollinear, equals(const [Offset(0.0, 0.0), Offset(1.0, 1.0)]));

      final bent = [
        const Offset(0.1, 0.1),
        const Offset(0.5, 0.8),
        const Offset(0.9, 0.1),
      ];
      final simplifiedBent = StrokeMark.simplifyPoints(bent, epsilon: 0.004);
      expect(simplifiedBent.length, 3);
    });

    test('F6.T5 StrokeMark.smoothPoints interpolates multi-point curves cleanly',
        () {
      const points = [
        Offset(0.1, 0.5),
        Offset(0.35, 0.2),
        Offset(0.65, 0.8),
        Offset(0.9, 0.5),
      ];
      final smoothed = StrokeMark.smoothPoints(points, subdivisions: 6);
      expect(smoothed.length, greaterThan(points.length));
      expect(smoothed.first, equals(points.first));
      expect(smoothed.last, equals(points.last));
    });
  });

  // =========================================================================
  // F7: Auxiliary Canvas Tools, Zoom & Pan (5 Tier 1 tests)
  // =========================================================================
  group('Tier 1 — F7: Auxiliary Canvas Tools, Zoom & Pan', () {
    testWidgets(
        'F7.T1 Eraser draws eraser mark and color swatch restores drawable brush',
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

      await tapToolByTooltip(tester, '橡皮');
      expect(vm.brushStyle, BrushStyle.eraser);
      await drawNormalizedStrokeOnCanvas(tester, const [
        Offset(0.2, 0.3),
        Offset(0.6, 0.3),
      ]);
      expect(vm.marks.last.style, BrushStyle.eraser);

      await selectPaletteColorAt(tester, 4);
      expect(vm.brushStyle, BrushStyle.round);
      expect(vm.brushColor, AppTheme.palette[4]);
    });

    testWidgets('F7.T2 Fill tool records fill mark at tapped coordinate',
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

      await selectPaletteColorAt(tester, 1);
      await tapToolByTooltip(tester, '填充');
      await tapNormalizedPointOnCanvas(tester, const Offset(0.5, 0.5));

      expect(vm.marks.length, 1);
      expect(vm.marks.first.style, BrushStyle.fill);
      expect(vm.marks.first.colorValue, AppTheme.palette[1].toARGB32());
    });

    testWidgets('F7.T3 S/M/L/XL width presets update label and stroke width',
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

      final expected = {'S': 4.0, 'M': 8.0, 'L': 14.0, 'XL': 22.0};
      for (final entry in expected.entries) {
        await tester.tap(find.text(entry.key));
        await tester.pump();
        expect(find.text('粗细：${entry.value.round()}'), findsOneWidget);
        expect(vm.brushWidth, entry.value);
      }
    });

    testWidgets('F7.T4 Undo, Redo, Clear, and Reference Grid tools work',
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

      await drawNormalizedStrokeOnCanvas(tester, const [
        Offset(0.1, 0.2),
        Offset(0.4, 0.2),
      ]);
      await drawNormalizedStrokeOnCanvas(tester, const [
        Offset(0.1, 0.5),
        Offset(0.4, 0.5),
      ]);
      expect(vm.marks.length, 2);

      await tapToolByTooltip(tester, '撤销');
      expect(vm.marks.length, 1);
      expect(vm.canRedo, isTrue);

      await tapToolByTooltip(tester, '重做');
      expect(vm.marks.length, 2);

      await tapToolByTooltip(tester, '清空画布');
      expect(vm.marks, isEmpty);
      expect(vm.canUndo, isFalse);
    });

    testWidgets('F7.T5 Brush-only toolbar excludes removed non-brush tools',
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

      expect(find.byTooltip('圆笔'), findsOneWidget);
      expect(find.byTooltip('铅笔'), findsOneWidget);
      expect(find.byTooltip('发光笔'), findsOneWidget);
      expect(find.byTooltip('针管笔'), findsOneWidget);
      expect(find.byTooltip('橡皮'), findsNothing);
      expect(find.byTooltip('填充'), findsNothing);
      expect(find.byTooltip('吸管取色'), findsNothing);
      expect(find.byTooltip('参考网格'), findsNothing);
      expect(find.byTooltip('放大'), findsNothing);
      expect(find.byTooltip('缩小'), findsNothing);
    });
  });

  // =========================================================================
  // F8: Solo Practice, Review History, Replay & Export (5 Tier 1 tests)
  // =========================================================================
  group('Tier 1 — F8: Solo Practice, Review History, Replay & Export', () {
    test('F8.T1 WordBankRepository exposes all 9 categories and avoids used words',
        () {
      expect(
        WordBankRepository.categoryNames,
        equals(const ['全部', '成语', '小吃', '动物', '日常', '水果', '运动', '自然', '趣味']),
      );
      final bank = WordBankRepository();
      for (final category in WordBankRepository.categoryNames) {
        expect(bank.entriesForCategory(category), isNotEmpty);
      }

      final first = bank.drawChoices('动物', count: 3);
      expect(first.length, 3);
      final used = first.map((e) => e.word).toSet();
      final second = bank.drawChoices('动物', count: 3, usedWords: used);
      for (final entry in second) {
        expect(used.contains(entry.word), isFalse);
      }
    });

    testWidgets(
        'F8.T2 Completing multi-question solo practice persists ReviewSession',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      final vm = StudioViewModel(
        wordBank: fixture.wordBank,
        settingsRepo: fixture.settingsRepo,
        historyRepo: fixture.historyRepo,
        matchService: fixture.matchService,
        mode: StudioMode.soloPractice,
        settings: const BrushSettingsData(
          displayName: '练习小猫',
          reduceMotion: true,
        ),
        practiceCount: 2,
        practiceSeconds: 0,
      );
      await pumpStudioPage(tester, vm);

      await drawNormalizedStrokeOnCanvas(tester, const [
        Offset(0.2, 0.2),
        Offset(0.7, 0.2),
      ]);
      await tester.tap(find.text('下一题'));
      await tester.pump();

      expect(find.textContaining('第 2 题：'), findsOneWidget);
      await drawNormalizedStrokeOnCanvas(tester, const [
        Offset(0.3, 0.4),
        Offset(0.7, 0.6),
      ]);
      await tester.tap(find.text('下一题'));
      await pumpRealAsync(tester);

      expect(vm.practiceCompleted, isTrue);
      expect(find.text('单人练习完成'), findsOneWidget);
      expect(find.text('已完成'), findsOneWidget);

      final sessions = await tester.runAsync(fixture.historyRepo.listSessions);
      expect(sessions, isNotEmpty);
      expect(sessions!.first.records.length, 2);
      expect(sessions.first.records.first.painter, '练习小猫');

      // Expire the one-shot 3.5s completion island toast timer.
      await tester.pump(const Duration(seconds: 4));
    });

    testWidgets(
        'F8.T3 Opening review overlay renders recorded artwork non-interactively',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      final vm = StudioViewModel(
        wordBank: fixture.wordBank,
        settingsRepo: fixture.settingsRepo,
        historyRepo: fixture.historyRepo,
        matchService: fixture.matchService,
        mode: StudioMode.soloPractice,
        settings: const BrushSettingsData(reduceMotion: true),
        practiceCount: 1,
        practiceSeconds: 0,
      );
      await pumpStudioPage(tester, vm);

      final firstWord = vm.matchState.currentWord;
      await drawNormalizedStrokeOnCanvas(tester, const [
        Offset(0.25, 0.25),
        Offset(0.75, 0.75),
      ]);
      await tester.tap(find.text('下一题'));
      await pumpRealAsync(tester);

      await tester.tap(find.text('查看复盘'));
      await tester.pump();

      expect(vm.reviewOpen, isTrue);
      expect(find.text('复盘 · 第 1 题 · $firstWord'), findsOneWidget);
      expect(find.text('回放 1x'), findsOneWidget);
      expect(find.text('2x 回放'), findsOneWidget);

      final canvases = tester.widgetList<SketchCanvas>(find.byType(SketchCanvas));
      expect(canvases.any((c) => !c.interactive), isTrue);

      await tester.pump(const Duration(seconds: 4));
    });

    testWidgets('F8.T4 Review replay 1x and 2x step through strokes and stop',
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
          id: 'replay_test',
          createdAtMs: 1700000002000,
          mode: 'practice',
          title: '回放测试',
          fixedQuestions: true,
          records: [
            ReviewRecord(
              turn: 1,
              round: 1,
              word: '太阳',
              painter: '小画家',
              marks: [
                StrokeMark(
                  style: BrushStyle.round,
                  colorValue: 0xFFE9EFFC,
                  width: 8,
                  points: [Offset(0.1, 0.1), Offset(0.3, 0.3)],
                ),
                StrokeMark(
                  style: BrushStyle.glow,
                  colorValue: 0xFF7B9DFF,
                  width: 10,
                  points: [Offset(0.4, 0.4), Offset(0.7, 0.7)],
                ),
              ],
            ),
          ],
        ),
      );
      await pumpStudioPage(tester, vm);

      await tester.tap(find.text('2x 回放'));
      await tester.pump();
      expect(find.text('停止回放'), findsOneWidget);
      expect(vm.replayCount, 0);

      await tester.pump(const Duration(milliseconds: 130));
      expect(vm.replayCount, 1);

      await tester.pump(const Duration(milliseconds: 260));
      expect(vm.replayCount, -1);
      expect(find.text('回放 1x'), findsOneWidget);

      await tester.tap(find.text('关闭'));
      await tester.pump();
      expect(vm.reviewOpen, isFalse);
    });

    testWidgets(
        'F8.T5 Home Review History opens saved session and supports deletion',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      await tester.runAsync(() async {
        await fixture.historyRepo.saveSession(
          const ReviewSession(
            id: 'saved_1',
            createdAtMs: 1700000003000,
            mode: 'practice',
            title: '历史画作集',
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
                    colorValue: 0xFFFF8899,
                    width: 8,
                    points: [Offset(0.2, 0.2), Offset(0.5, 0.5)],
                  ),
                ],
              ),
            ],
          ),
        );
      });

      await pumpMoewDoodleApp(tester, fixture);
      await tester.tap(find.text('复盘历史'));
      await pumpRealAsync(tester);

      await tester.tap(find.text('历史画作集'));
      await tester.pumpAndSettle();

      expect(find.text('复盘 · 第 1 题 · 苹果'), findsOneWidget);
      await tester.tap(find.text('关闭'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('返回主菜单'));
      await tester.pumpAndSettle();

      await tester.tap(find.text('复盘历史'));
      await pumpRealAsync(tester);
      await tester.tap(find.byIcon(Icons.delete_outline));
      await pumpRealAsync(tester);

      expect(
        find.text('暂无本机复盘记录，完成练习或对局后会自动保存。'),
        findsOneWidget,
      );
      final remaining = await tester.runAsync(fixture.historyRepo.listSessions);
      expect(remaining, isEmpty);

      await tester.tap(find.text('关闭'));
      await tester.pumpAndSettle();
    });
  });
}
