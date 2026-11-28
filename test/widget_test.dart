import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:moewdoodle/data/repositories/brush_settings_repository.dart';
import 'package:moewdoodle/data/repositories/review_history_repository.dart';
import 'package:moewdoodle/data/repositories/word_bank_repository.dart';
import 'package:moewdoodle/data/services/cloud_match_service.dart';
import 'package:moewdoodle/data/services/ipv4_match_service.dart';
import 'package:moewdoodle/domain/models/stroke.dart';
import 'package:moewdoodle/ui/core/app_theme.dart';
import 'package:moewdoodle/ui/core/image_exporter.dart';
import 'package:moewdoodle/ui/core/moew_motion.dart';
import 'package:moewdoodle/ui/core/simple_markdown_view.dart';
import 'package:moewdoodle/ui/features/history/views/review_history_page.dart';
import 'package:moewdoodle/ui/features/studio/view_models/studio_view_model.dart';
import 'package:moewdoodle/ui/features/studio/views/studio_page.dart';

void main() {
  testWidgets('StudioPage renders 4 brushes & Dynamic Island chat',
      (WidgetTester tester) async {
    tester.view.physicalSize = const Size(1280, 800);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);

    final tempDir = Directory.systemTemp.createTempSync('moew_widget_');
    addTearDown(() {
      if (tempDir.existsSync()) {
        tempDir.deleteSync(recursive: true);
      }
    });

    final vm = StudioViewModel(
      wordBank: WordBankRepository(),
      settingsRepo: BrushSettingsRepository(filePath: '${tempDir.path}/cfg.json'),
      historyRepo: ReviewHistoryRepository(directoryPath: '${tempDir.path}/hist'),
      matchService: Ipv4MatchService(),
      mode: StudioMode.freeDraw,
      settings: const BrushSettingsData(reduceMotion: true),
    );
    addTearDown(vm.dispose);

    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.buildTheme(),
      home: StudioPage(viewModel: vm),
    ));
    await tester.pump();

    expect(find.text('自由试画'), findsOneWidget);
    expect(find.byTooltip('圆笔'), findsOneWidget);
    expect(find.byTooltip('铅笔'), findsOneWidget);
    expect(find.byTooltip('发光笔'), findsOneWidget);
    expect(find.byTooltip('针管笔'), findsOneWidget);
    expect(find.byTooltip('橡皮（快捷键 E）'), findsOneWidget);
    expect(find.byTooltip('吸管取色（快捷键 I）'), findsOneWidget);
    expect(find.byTooltip('辅助线：无辅助线'), findsOneWidget);
    expect(find.byTooltip('填充'), findsOneWidget);
    expect(find.byTooltip('自由选色'), findsOneWidget);
    expect(find.byTooltip('返回主菜单'), findsOneWidget);
    expect(find.byTooltip('设置'), findsOneWidget);
    expect(find.byTooltip('吸管取色'), findsNothing);
    expect(find.byTooltip('参考网格'), findsNothing);
    expect(find.byTooltip('缩小'), findsNothing);
    expect(find.byTooltip('放大'), findsNothing);
    expect(find.text('💬 聊天'), findsOneWidget);

    await tester.tap(find.text('💬 聊天'));
    await tester.pump();
    expect(find.text('💬 聊天与动态'), findsOneWidget);

    await tester.enterText(find.byType(TextField), '大家好呀');
    await tester.tap(find.text('发送'));
    await tester.pump();
    expect(find.textContaining('大家好呀'), findsOneWidget);

    await tester.tap(find.text('收起'));
    await tester.pump();
    expect(find.text('💬 聊天'), findsOneWidget);

    // Verify all 4 brushes can be selected and drawn on SketchCanvas without error.
    for (final tooltip in ['圆笔', '铅笔', '发光笔', '针管笔']) {
      await tester.tap(find.byTooltip(tooltip));
      await tester.pump();
      final canvasFinder = find.byType(CustomPaint).first;
      await tester.drag(canvasFinder, const Offset(60, 40));
      await tester.pump();
    }
    expect(vm.marks.length, 4);

    // Verify theme toggle & viewport panning at 100% zoom.
    AppTheme.darkModeNotifier.value = true;
    await tester.tap(find.byTooltip('切换明暗界面'));
    await tester.pump();
    expect(AppTheme.darkModeNotifier.value, isFalse);
    expect(vm.settings.darkMode, isFalse);

    vm.panBy(const Offset(48, -32));
    await tester.pump();
    expect(vm.panOffset, const Offset(48, -32));
    expect(find.byTooltip('画板上移'), findsOneWidget);
    expect(find.byTooltip('画板下移'), findsOneWidget);
    expect(find.byTooltip('画板左移'), findsOneWidget);
    expect(find.byTooltip('画板右移'), findsOneWidget);

    vm.resetViewport();
    await tester.pump();
    expect(vm.panOffset, Offset.zero);
  });

  test('ImageExporter exports white-background PNG from dark-canvas strokes', () async {
    final msg = await ImageExporter.exportPng(
      [
        StrokeMark(
          style: BrushStyle.round,
          colorValue: AppTheme.textPrimary.toARGB32(),
          width: 6,
          points: const [Offset(0.2, 0.2), Offset(0.8, 0.8)],
        ),
      ],
      whiteBackground: true,
      filenamePrefix: 'moewdoodle_test_white',
    );
    expect(msg, contains('白底高清 PNG'));
    final path = msg.split('：').last;
    final file = File(path);
    expect(await file.exists(), isTrue);
    expect(await file.length(), greaterThan(100));
    await file.delete();
  });

  testWidgets('SimpleMarkdownView renders headings, bold, and bullet lists',
      (WidgetTester tester) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: SimpleMarkdownView(
            data: '# 欢迎来到喵朵朵\n- 支持 **Markdown** 公告\n> 开心画画',
          ),
        ),
      ),
    );
    expect(find.textContaining('欢迎来到喵朵朵'), findsOneWidget);
    expect(find.textContaining('Markdown'), findsOneWidget);
    expect(find.textContaining('开心画画'), findsOneWidget);
  });

  test('StudioViewModel supports eyedropper, guide modes, and mute filtering', () {
    final vm = StudioViewModel(
      mode: StudioMode.freeDraw,
      wordBank: WordBankRepository(),
      settingsRepo: BrushSettingsRepository(),
      historyRepo: ReviewHistoryRepository(),
      matchService: Ipv4MatchService(),
      settings: const BrushSettingsData(),
    );
    vm.toggleEyedropper();
    expect(vm.eyedropperMode, isTrue);
    vm.pickColorFromCanvas(const Color(0xFFFF0000));
    expect(vm.eyedropperMode, isFalse);
    expect(vm.brushColor, const Color(0xFFFF0000));

    expect(vm.guideMode, CanvasGuideMode.none);
    vm.cycleGuideMode();
    expect(vm.guideMode, CanvasGuideMode.perspective);
    vm.cycleGuideMode();
    expect(vm.guideMode, CanvasGuideMode.symmetry);

    vm.toggleMuteSender('吵闹玩家');
    expect(vm.mutedSenders.contains('吵闹玩家'), isTrue);
    vm.toggleMuteSender('吵闹玩家');
    expect(vm.mutedSenders.contains('吵闹玩家'), isFalse);
    vm.dispose();
  });

  test('MoewSpringCurve starts at 0 and settles near 1', () {
    final spring = MoewSpringCurve();
    expect(spring.transform(0.0), closeTo(0.0, 0.01));
    expect(spring.transform(1.0), closeTo(1.0, 0.02));
  });

  testWidgets('ReviewHistoryPage renders dedicated archive view',
      (WidgetTester tester) async {
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.buildDarkTheme(),
        home: ReviewHistoryPage(
          historyRepo: ReviewHistoryRepository(),
          cloudService: CloudMatchService(),
          onOpenSavedReview: (_) async {},
        ),
      ),
    );
    await tester.pump();
    expect(find.text('复盘历史档案'), findsOneWidget);
    expect(find.text('全部记录'), findsOneWidget);
  });
}
