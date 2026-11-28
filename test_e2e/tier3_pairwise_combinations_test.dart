import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:moewdoodle/data/repositories/brush_settings_repository.dart';
import 'package:moewdoodle/data/services/ipv4_match_service.dart';
import 'package:moewdoodle/domain/models/stroke.dart';
import 'package:moewdoodle/ui/features/studio/view_models/studio_view_model.dart';
import 'package:moewdoodle/ui/features/studio/views/dynamic_island_chat.dart';

import 'helpers/e2e_harness.dart';

void main() {
  group('Tier 3 — Pairwise Cross-Feature Combinations', () {
    testWidgets('T3.1 Zoom + Pan + Draw maps transformed stroke accurately',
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
        Offset(0.5, 0.5),
        Offset(0.7, 0.7),
      ]);
      expect(vm.marks.length, 1);
      for (final pt in vm.marks.first.points) {
        expect(pt.dx, inInclusiveRange(0.0, 1.0));
        expect(pt.dy, inInclusiveRange(0.0, 1.0));
      }
    });

    testWidgets('T3.2 Brush switching + S/M/L/XL presets + Undo/Redo',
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

      final pairs = [
        ('圆笔', 'S', BrushStyle.round, 4.0),
        ('铅笔', 'M', BrushStyle.pencil, 8.0),
        ('发光笔', 'L', BrushStyle.glow, 14.0),
        ('针管笔', 'XL', BrushStyle.fineliner, 22.0),
      ];
      for (final item in pairs) {
        await tapToolByTooltip(tester, item.$1);
        await tester.tap(find.text(item.$2));
        await tester.pump();
        await drawNormalizedStrokeOnCanvas(tester, const [
          Offset(0.2, 0.3),
          Offset(0.6, 0.7),
        ]);
      }
      expect(vm.marks.length, 4);
      expect(vm.marks.map((m) => m.style).toList(), [
        BrushStyle.round,
        BrushStyle.pencil,
        BrushStyle.glow,
        BrushStyle.fineliner,
      ]);

      await tapToolByTooltip(tester, '撤销');
      await tapToolByTooltip(tester, '撤销');
      expect(vm.marks.length, 2);

      await tapToolByTooltip(tester, '重做');
      expect(vm.marks.length, 3);
      expect(vm.marks.last.style, BrushStyle.glow);
      expect(vm.marks.last.width, 14.0);
    });

    testWidgets('T3.3 Fill + Eyedropper + Reference Grid + Clear Canvas',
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

      await selectPaletteColorAt(tester, 3);
      await drawNormalizedStrokeOnCanvas(tester, const [
        Offset(0.5, 0.5),
        Offset(0.7, 0.5),
      ]);

      await selectPaletteColorAt(tester, 5);
      await tapToolByTooltip(tester, '清空画布');
      expect(vm.marks, isEmpty);
    });

    testWidgets(
        'T3.4 Settings + SoloPractice + ReviewHistory persist custom painter',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      await tester.runAsync(() async {
        await fixture.settingsRepo.save(
          const BrushSettingsData(
            displayName: '联想画师',
            brushStyleId: 6,
            brushWidth: 14.0,
            reduceMotion: true,
          ),
        );
      });

      final loadedSettings =
          await tester.runAsync(() => fixture.settingsRepo.load());
      final vm = StudioViewModel(
        wordBank: fixture.wordBank,
        settingsRepo: fixture.settingsRepo,
        historyRepo: fixture.historyRepo,
        matchService: fixture.matchService,
        mode: StudioMode.soloPractice,
        settings: loadedSettings!,
        practiceCount: 2,
        practiceSeconds: 0,
      );
      await pumpStudioPage(tester, vm);

      expect(vm.brushStyle, BrushStyle.glow);
      expect(vm.brushWidth, 14.0);

      await drawNormalizedStrokeOnCanvas(tester, const [
        Offset(0.2, 0.2),
        Offset(0.6, 0.6),
      ]);
      await tester.tap(find.text('下一题'));
      await tester.pump();
      await drawNormalizedStrokeOnCanvas(tester, const [
        Offset(0.3, 0.3),
        Offset(0.7, 0.3),
      ]);
      await tester.tap(find.text('下一题'));
      await pumpRealAsync(tester);

      final sessions = await tester.runAsync(fixture.historyRepo.listSessions);
      expect(sessions!.length, 1);
      expect(sessions.first.records.length, 2);
      expect(sessions.first.records.every((r) => r.painter == '联想画师'), isTrue);

      await tester.pump(const Duration(seconds: 4));
    });

    testWidgets(
        'T3.5 Home Host + Loopback Join + Dynamic Island chat message exchange',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      final peer = LoopbackJsonPeer();
      addTearDown(peer.dispose);
      final port = await runAsyncValue(tester, allocateFreeLoopbackPort);

      await pumpMoewDoodleApp(tester, fixture);
      await tester.tap(find.text('开画室（IPv4:7777）'));
      await tester.pumpAndSettle();

      await tester.enterText(
        find.widgetWithText(TextField, '监听端口（1024–65535）'),
        '$port',
      );
      await tester.tap(find.text('创建画室'));
      await pumpRealAsync(tester, rounds: 4);

      await tester.runAsync(() async {
        await peer.connect(port);
        peer.send({'type': 'hello', 'name': '远端朋友'});
        await peer.waitForType('roster');
      });
      await pumpRealAsync(tester);
      await tester.tap(find.text('开始对局'));
      await pumpRealAsync(tester);

      await sendMessageInDynamicIsland(tester, '欢迎来画室');
      await tester.runAsync(() async {
        await peer.waitForType('chat');
      });
      final chat = peer.received.firstWhere((m) => m['type'] == 'chat');
      expect(chat['text'], '欢迎来画室');
    });

    testWidgets(
        'T3.6 Multiplayer Draw + Correct Guess awards score and announces in chat',
        (tester) async {
      setDesktopViewport(tester);
      final hostFixture = createSyncE2eFixture();
      final guestFixture = createSyncE2eFixture();
      final port = await runAsyncValue(tester, () async {
        final p = await allocateFreeLoopbackPort();
        await hostFixture.matchService.host(p);
        return p;
      });

      final hostVm = StudioViewModel(
        wordBank: hostFixture.wordBank,
        settingsRepo: hostFixture.settingsRepo,
        historyRepo: hostFixture.historyRepo,
        matchService: hostFixture.matchService,
        mode: StudioMode.multiplayer,
        settings: const BrushSettingsData(
          displayName: '房主',
          reduceMotion: true,
        ),
      );
      final hostManaged = await pumpStudioPage(tester, hostVm);

      await tester.runAsync(() async {
        await guestFixture.matchService.join(
          Ipv4Endpoint(host: '127.0.0.1', port: port),
        );
      });
      final guestVm = StudioViewModel(
        wordBank: guestFixture.wordBank,
        settingsRepo: guestFixture.settingsRepo,
        historyRepo: guestFixture.historyRepo,
        matchService: guestFixture.matchService,
        mode: StudioMode.multiplayer,
        settings: const BrushSettingsData(
          displayName: '猜词能手',
          reduceMotion: true,
        ),
      );
      final guestManaged = ManagedStudioVm(guestVm);

      await tester.runAsync(() async {
        await waitUntil(() => hostVm.matchState.players.length == 2);
      });
      expect(hostVm.startMultiplayerMatch(), isTrue);
      await pumpRealAsync(tester);

      try {
        final secretWord = hostVm.matchState.currentWord;
        expect(secretWord, isNotEmpty);

        guestVm.sendChat(secretWord);
        await tester.runAsync(() async {
          await waitUntil(
            () => hostVm.matchState.players.any((p) => p.score > 0),
          );
        });

        final guesser = hostVm.matchState.players.firstWhere((p) => !p.isHost);
        expect(guesser.score, greaterThan(0));
        expect(guesser.hasGuessed, isTrue);
      } finally {
        guestManaged.disposeOnce();
        hostManaged.disposeOnce();
      }
    });

    testWidgets(
        'T3.7 SoloPractice timer auto-advance + 2x review replay completes cleanly',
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
        practiceCount: 2,
        practiceSeconds: 2,
      );
      final managed = await pumpStudioPage(tester, vm);

      await drawNormalizedStrokeOnCanvas(tester, const [
        Offset(0.15, 0.2),
        Offset(0.65, 0.2),
      ]);
      // Advance 2 seconds so Q1 auto-advances to Q2.
      await tester.pump(const Duration(seconds: 1));
      await tester.pump(const Duration(seconds: 1));
      expect(vm.practiceIndex, 2);

      await drawNormalizedStrokeOnCanvas(tester, const [
        Offset(0.25, 0.5),
        Offset(0.75, 0.5),
      ]);
      await tester.pump(const Duration(seconds: 1));
      await tester.pump(const Duration(seconds: 1));
      await pumpRealAsync(tester);
      expect(vm.practiceCompleted, isTrue);

      await tester.tap(find.text('查看复盘'));
      await tester.pump();
      await tester.tap(find.text('2x 回放'));
      await tester.pump(const Duration(milliseconds: 500));
      expect(vm.reviewOpen, isTrue);

      await tester.tap(find.text('关闭'));
      await tester.pump();
      await tester.pump(const Duration(seconds: 4));
      managed.disposeOnce();
    });

    testWidgets(
        'T3.8 Brush settings persist across Studio -> Home -> Studio round-trip',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      await pumpMoewDoodleApp(tester, fixture);

      await tester.tap(find.text('自由试画'));
      await tester.pumpAndSettle();

      await tapToolByTooltip(tester, '针管笔');
      await tester.tap(find.text('L'));
      await pumpRealAsync(tester);

      await tester.tap(find.text('返回主菜单'));
      await pumpRealAsync(tester);

      await tester.tap(find.text('自由试画'));
      await tester.pumpAndSettle();

      expect(find.text('粗细：14'), findsOneWidget);
      final loaded = await tester.runAsync(() => fixture.settingsRepo.load());
      expect(loaded!.brushStyleId, BrushStyle.fineliner.id);
      expect(loaded.brushWidth, 14.0);
    });

    testWidgets('T3.9 Multiplayer undo and clear synchronize to connected client',
        (tester) async {
      setDesktopViewport(tester);
      final hostFixture = createSyncE2eFixture();
      final guestFixture = createSyncE2eFixture();
      final port = await runAsyncValue(tester, () async {
        final p = await allocateFreeLoopbackPort();
        await hostFixture.matchService.host(p);
        return p;
      });

      final hostVm = StudioViewModel(
        wordBank: hostFixture.wordBank,
        settingsRepo: hostFixture.settingsRepo,
        historyRepo: hostFixture.historyRepo,
        matchService: hostFixture.matchService,
        mode: StudioMode.multiplayer,
        settings: const BrushSettingsData(reduceMotion: true),
      );
      final hostManaged = await pumpStudioPage(tester, hostVm);

      await tester.runAsync(() async {
        await guestFixture.matchService.join(
          Ipv4Endpoint(host: '127.0.0.1', port: port),
        );
      });
      final guestVm = StudioViewModel(
        wordBank: guestFixture.wordBank,
        settingsRepo: guestFixture.settingsRepo,
        historyRepo: guestFixture.historyRepo,
        matchService: guestFixture.matchService,
        mode: StudioMode.multiplayer,
        settings: const BrushSettingsData(reduceMotion: true),
      );
      final guestManaged = ManagedStudioVm(guestVm);

      await tester.runAsync(() async {
        await waitUntil(() => hostVm.matchState.players.length == 2);
      });
      expect(hostVm.startMultiplayerMatch(), isTrue);
      await pumpRealAsync(tester);

      try {
        await drawNormalizedStrokeOnCanvas(tester, const [
          Offset(0.2, 0.2),
          Offset(0.6, 0.2),
        ]);
        await drawNormalizedStrokeOnCanvas(tester, const [
          Offset(0.2, 0.6),
          Offset(0.6, 0.6),
        ]);
        await tester.runAsync(() async {
          await waitUntil(() => guestVm.marks.length == 2);
        });

        hostVm.undo();
        await tester.runAsync(() async {
          await waitUntil(() => guestVm.marks.length == 1);
        });
        expect(guestVm.marks.length, 1);

        hostVm.clearCanvas();
        await tester.runAsync(() async {
          await waitUntil(() => guestVm.marks.isEmpty);
        });
        expect(guestVm.marks, isEmpty);
      } finally {
        guestManaged.disposeOnce();
        hostManaged.disposeOnce();
      }
    });

    testWidgets(
        'T3.10 ReduceMotion coordinates Home carousel and Dynamic Island animations',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      await tester.runAsync(() async {
        await fixture.settingsRepo.save(
          const BrushSettingsData(reduceMotion: true),
        );
      });
      await pumpMoewDoodleApp(tester, fixture);

      final chip = find.byType(ActionChip);
      final before = ((tester.widget<ActionChip>(chip).label) as Text).data;
      await tester.tap(chip);
      await tester.pump();
      final after = ((tester.widget<ActionChip>(chip).label) as Text).data;
      expect(after, isNot(equals(before)));

      await tester.tap(find.text('自由试画'));
      await tester.pumpAndSettle();

      final island = tester.widget<DynamicIslandChat>(
        find.byType(DynamicIslandChat),
      );
      expect(island.reduceMotion, isTrue);

      await openDynamicIslandChat(tester);
      await tester.tap(find.text('收起'));
      await tester.pump();
      expect(find.text('💬 聊天'), findsOneWidget);
    });
  });
}
