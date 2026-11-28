import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:moewdoodle/data/repositories/brush_settings_repository.dart';
import 'package:moewdoodle/data/repositories/review_history_repository.dart';
import 'package:moewdoodle/data/repositories/word_bank_repository.dart';
import 'package:moewdoodle/data/services/ipv4_match_service.dart';
import 'package:moewdoodle/domain/models/match_state.dart';
import 'package:moewdoodle/domain/models/stroke.dart';
import 'package:moewdoodle/main.dart';
import 'package:moewdoodle/ui/features/studio/view_models/studio_view_model.dart';

import 'helpers/e2e_harness.dart';

void main() {
  group('Tier 4 — Real-World User Workload Scenarios', () {
    testWidgets(
        'T4.S1 Full 2-player loopback multiplayer match lifecycle through reveal',
        (tester) async {
      setDesktopViewport(tester);
      final hostFixture = createSyncE2eFixture();
      final guestFixture = createSyncE2eFixture();
      final port = await runAsyncValue(tester, allocateFreeLoopbackPort);

      await pumpMoewDoodleApp(tester, hostFixture);
      await tester.tap(find.text('开画室（IPv4:7777）'));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.widgetWithText(TextField, '房主昵称'),
        '画室主人',
      );
      await tester.enterText(
        find.widgetWithText(TextField, '监听端口（1024–65535）'),
        '$port',
      );
      await tester.tap(find.text('创建画室'));
      await pumpRealAsync(tester, rounds: 4);
      expect(find.text('联机等待大厅'), findsOneWidget);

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
          displayName: '猜词小友',
          reduceMotion: true,
        ),
      );
      final guestManaged = ManagedStudioVm(guestVm);

      try {
        await pumpRealAsync(tester, rounds: 4);
        expect(find.text('在线 2/8 人'), findsOneWidget);
        expect(find.text('猜词小友'), findsOneWidget);

        await tester.tap(find.text('开始对局'));
        await pumpRealAsync(tester, rounds: 4);
        expect(find.text('联机等待大厅'), findsNothing);

        // Host draws with Round brush and Fill.
        await tapToolByTooltip(tester, '圆笔');
        await drawNormalizedStrokeOnCanvas(tester, const [
          Offset(0.2, 0.2),
          Offset(0.5, 0.6),
          Offset(0.8, 0.2),
        ]);
        await tapToolByTooltip(tester, '填充');
        await tapNormalizedPointOnCanvas(tester, const Offset(0.5, 0.5));

        await tester.runAsync(() async {
          await waitUntil(() => guestVm.marks.isNotEmpty);
        });
        expect(guestVm.marks.length, greaterThanOrEqualTo(1));

        // Guest submits a guess via chat.
        guestVm.sendChat('苹果');
        await pumpRealAsync(tester, rounds: 3);

        // Cleanly expire the 3.5s toast timer and leave Studio via dispose.
        await tester.pump(const Duration(seconds: 4));
      } finally {
        guestManaged.disposeOnce();
      }
    });

    testWidgets(
        'T4.S2 Solo practice 3-question session, persistence, 2x replay & history reload',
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
          displayName: '练习达人',
          reduceMotion: true,
        ),
        practiceCount: 3,
        practiceSeconds: 0,
      );
      await pumpStudioPage(tester, vm);

      for (var q = 1; q <= 3; q++) {
        expect(find.textContaining('第 $q 题：'), findsOneWidget);
        await tapToolByTooltip(
          tester,
          BrushStyle.drawableBrushes[q % 4].label,
        );
        await drawNormalizedStrokeOnCanvas(tester, [
          Offset(0.15 * q, 0.25),
          Offset(0.25 * q, 0.75),
        ]);
        await tester.tap(find.text('下一题'));
        await pumpRealAsync(tester);
      }

      expect(vm.practiceCompleted, isTrue);
      expect(find.text('单人练习完成'), findsOneWidget);

      await tester.tap(find.text('查看复盘'));
      await tester.pump();
      expect(vm.reviewOpen, isTrue);

      await tester.tap(find.text('2x 回放'));
      await tester.pump(const Duration(milliseconds: 500));
      await tester.tap(find.text('关闭'));
      await tester.pump();
      expect(vm.reviewOpen, isFalse);

      // Verify fresh repository instance reads the persisted 3-record session.
      final freshRepo =
          ReviewHistoryRepository(directoryPath: fixture.historyDirPath);
      final sessions = await tester.runAsync(freshRepo.listSessions);
      expect(sessions!.length, 1);
      expect(sessions.first.records.length, 3);
      expect(sessions.first.records.every((r) => r.marks.isNotEmpty), isTrue);

      await tester.pump(const Duration(seconds: 4));
    });

    testWidgets(
        'T4.S3 Free-draw multi-brush artwork with zoom/pan, eyedropper, grid & undo/redo',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      await pumpMoewDoodleApp(tester, fixture);

      await tester.tap(find.text('自由试画'));
      await tester.pumpAndSettle();

      await tapToolByTooltip(tester, '参考网格');
      await selectPaletteColorAt(tester, 2);
      await tapToolByTooltip(tester, '圆笔');
      await drawNormalizedStrokeOnCanvas(tester, const [
        Offset(0.2, 0.2),
        Offset(0.4, 0.4),
      ]);

      await tapToolByTooltip(tester, '放大');
      await tapToolByTooltip(tester, '放大');
      expect(find.text('200%'), findsOneWidget);

      await selectPaletteColorAt(tester, 5);
      await tapToolByTooltip(tester, '发光笔');
      await tester.tap(find.text('XL'));
      await tester.pump();
      await drawNormalizedStrokeOnCanvas(tester, const [
        Offset(0.5, 0.5),
        Offset(0.7, 0.7),
      ]);

      await tapToolByTooltip(tester, '针管笔');
      await tester.tap(find.text('S'));
      await tester.pump();
      await drawNormalizedStrokeOnCanvas(tester, const [
        Offset(0.6, 0.3),
        Offset(0.8, 0.6),
      ]);

      await tapToolByTooltip(tester, '撤销');
      await tapToolByTooltip(tester, '重做');
      await tester.tap(find.text('复原'));
      await tester.pump();
      expect(find.text('100%'), findsOneWidget);

      await tester.tap(find.text('返回主菜单'));
      await tester.pumpAndSettle();
      expect(find.text('喵朵朵 · MoewDoodle'), findsOneWidget);
    });

    testWidgets(
        'T4.S4 Settings customization propagates across app restart and into Studio',
        (tester) async {
      setDesktopViewport(tester);
      final fixture = createSyncE2eFixture();
      await pumpMoewDoodleApp(tester, fixture);

      await tester.tap(find.text('设置'));
      await tester.pumpAndSettle();
      await tester.enterText(find.widgetWithText(TextField, '昵称'), '持久化喵');
      await tester.enterText(
        find.widgetWithText(TextField, '自定义联机端口 (1024–65535)'),
        '8686',
      );
      await tester.tap(find.text('减少动画'));
      await tester.pump();
      await tester.tap(find.text('保存'));
      await pumpRealAsync(tester);

      // Simulate cold restart with fresh repositories pointing at the same disk path.
      final restartedService = Ipv4MatchService();
      addTearDown(restartedService.dispose);
      await tester.pumpWidget(
        MoewDoodleApp(
          wordBank: WordBankRepository(),
          settingsRepo:
              BrushSettingsRepository(filePath: fixture.settingsFilePath),
          historyRepo:
              ReviewHistoryRepository(directoryPath: fixture.historyDirPath),
          matchService: restartedService,
        ),
      );
      await pumpRealAsync(tester, rounds: 3);

      expect(find.text('开画室（IPv4:8686）'), findsOneWidget);

      await tester.tap(find.text('自由试画'));
      await tester.pumpAndSettle();
      await sendMessageInDynamicIsland(tester, '检查昵称');
      expect(find.text('持久化喵：检查昵称'), findsOneWidget);
    });

    testWidgets(
        'T4.S5 Dynamic Island live social match with toast, expand, chat & collapse',
        (tester) async {
      setDesktopViewport(tester);
      final hostFixture = createSyncE2eFixture();
      final peer = LoopbackJsonPeer();
      addTearDown(peer.dispose);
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
          displayName: '主播喵',
          reduceMotion: true,
        ),
      );
      final hostManaged = await pumpStudioPage(tester, hostVm);

      try {
        // Initial lobby toast expires cleanly after 3.5s.
        await tester.pump(const Duration(seconds: 4));
        expect(find.text('💬 聊天'), findsOneWidget);

        await tester.runAsync(() async {
          await peer.connect(port);
          peer.send({'type': 'hello', 'name': '观众一号'});
          await peer.waitForType('roster');
        });
        await tester.pump();
        expect(find.text('🎉 观众一号 加入'), findsOneWidget);

        await tester.tap(find.text('开始对局'));
        await tester.pump();

        await openDynamicIslandChat(tester);
        await sendMessageInDynamicIsland(tester, '准备开局啦');
        await tester.runAsync(() async {
          await peer.waitForType('chat');
        });
        expect(
          peer.received
              .any((m) => m['type'] == 'chat' && m['text'] == '准备开局啦'),
          isTrue,
        );

        await tester.tap(find.text('收起'));
        await tester.pump();
        expect(find.text('💬 聊天与动态'), findsNothing);
      } finally {
        hostManaged.disposeOnce();
      }
    });

    testWidgets(
        'T4.S6 Multiplayer mid-game resilience: wrong guesses, 3-player roster & departure',
        (tester) async {
      setDesktopViewport(tester);
      final hostFixture = createSyncE2eFixture();
      final peer2 = LoopbackJsonPeer();
      final peer3 = LoopbackJsonPeer();
      addTearDown(() async {
        await peer3.dispose();
        await peer2.dispose();
      });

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
        matchConfig: const MatchConfig(maxPlayers: 4, drawSeconds: 30),
      );
      final hostManaged = await pumpStudioPage(tester, hostVm);

      await tester.runAsync(() async {
        await peer2.connect(port);
        peer2.send({'type': 'hello', 'name': '玩家二'});
        await waitUntil(() => hostVm.matchState.players.length == 2);

        await peer3.connect(port);
        peer3.send({'type': 'hello', 'name': '玩家三'});
        await waitUntil(() => hostVm.matchState.players.length == 3);
      });
      await tester.pump();

      try {
        expect(hostVm.startMultiplayerMatch(), isTrue);
        await pumpRealAsync(tester);
        expect(hostVm.matchState.phase, isNot(MatchPhase.lobby));

        // Peer2 sends an invalid guess; no score should be awarded.
        await tester.runAsync(() async {
          peer2.send({
            'type': 'chat',
            'sender': '玩家二',
            'text': '绝对不是正确答案_XYZ',
          });
          await waitUntil(
            () => hostVm.chatMessages.any((m) => m.text == '绝对不是正确答案_XYZ'),
          );
        });
        await tester.pump();
        expect(hostVm.matchState.players.every((p) => p.score == 0), isTrue);

        // Peer3 disconnects mid-game; host updates roster without crashing.
        await tester.runAsync(() async {
          await peer3.service.disconnect();
          await waitUntil(() => hostVm.matchState.players.length == 2);
        });
        await tester.pump();

        expect(hostVm.matchState.players.length, 2);
        expect(
          hostVm.chatMessages.any((m) => m.text.contains('玩家三')),
          isTrue,
        );
      } finally {
        hostManaged.disposeOnce();
      }
    });
  });
}
