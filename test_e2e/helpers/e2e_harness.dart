import 'dart:async';
import 'dart:io';
import 'dart:math';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:moewdoodle/data/repositories/brush_settings_repository.dart';
import 'package:moewdoodle/data/repositories/review_history_repository.dart';
import 'package:moewdoodle/data/repositories/word_bank_repository.dart';
import 'package:moewdoodle/data/services/ipv4_match_service.dart';
import 'package:moewdoodle/main.dart';
import 'package:moewdoodle/ui/core/app_theme.dart';
import 'package:moewdoodle/ui/features/studio/view_models/studio_view_model.dart';
import 'package:moewdoodle/ui/features/studio/views/dynamic_island_chat.dart';
import 'package:moewdoodle/ui/features/studio/views/sketch_canvas.dart';
import 'package:moewdoodle/ui/features/studio/views/studio_page.dart';

/// Isolated per-test fixture backing repositories with temporary filesystem paths
/// and a disposable [Ipv4MatchService].
class E2eTestFixture {
  E2eTestFixture({
    required this.tempDir,
    required this.wordBank,
    required this.settingsRepo,
    required this.historyRepo,
    Ipv4MatchService? matchService,
  }) : _providedService = matchService;

  final Directory tempDir;
  final WordBankRepository wordBank;
  final BrushSettingsRepository settingsRepo;
  final ReviewHistoryRepository historyRepo;
  final Ipv4MatchService? _providedService;
  Ipv4MatchService? _lazyService;

  Ipv4MatchService get matchService =>
      _lazyService ??= (_providedService ?? Ipv4MatchService());

  String get settingsFilePath =>
      '${tempDir.path}${Platform.pathSeparator}settings.json';

  String get historyDirPath =>
      '${tempDir.path}${Platform.pathSeparator}review_history';

  Future<void> dispose() async {
    await (_lazyService ?? _providedService)?.dispose();
    if (await tempDir.exists()) {
      await tempDir.delete(recursive: true);
    }
  }
}

/// Creates an isolated [E2eTestFixture] under [Directory.systemTemp] and
/// registers automatic cleanup via [addTearDown].
Future<E2eTestFixture> createManagedE2eFixture({
  BrushSettingsData? initialSettings,
  Random? random,
}) async {
  final tempDir = Directory.systemTemp.createTempSync('moewdoodle_e2e_');
  final settingsFile = '${tempDir.path}${Platform.pathSeparator}settings.json';
  final historyDir =
      '${tempDir.path}${Platform.pathSeparator}review_history';
  final settingsRepo = BrushSettingsRepository(filePath: settingsFile);
  if (initialSettings != null) {
    await settingsRepo.save(initialSettings);
  }
  final fixture = E2eTestFixture(
    tempDir: tempDir,
    wordBank: WordBankRepository(random: random ?? Random(42)),
    settingsRepo: settingsRepo,
    historyRepo: ReviewHistoryRepository(directoryPath: historyDir),
    matchService: Ipv4MatchService(),
  );
  addTearDown(fixture.dispose);
  return fixture;
}

E2eTestFixture createSyncE2eFixture({Random? random}) {
  final tempDir = Directory.systemTemp.createTempSync('moewdoodle_e2e_');
  final settingsFile = '${tempDir.path}${Platform.pathSeparator}settings.json';
  final historyDir =
      '${tempDir.path}${Platform.pathSeparator}review_history';
  final fixture = E2eTestFixture(
    tempDir: tempDir,
    wordBank: WordBankRepository(random: random ?? Random(42)),
    settingsRepo: BrushSettingsRepository(filePath: settingsFile),
    historyRepo: ReviewHistoryRepository(directoryPath: historyDir),
  );
  addTearDown(fixture.dispose);
  return fixture;
}

/// Allocates a free ephemeral IPv4 loopback port in [1024..65535].
/// Always use this instead of `Ipv4MatchService.host(0)` because `host(0)`
/// clamps to 1024.
Future<int> allocateFreeLoopbackPort() async {
  final probe = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
  final port = probe.port;
  await probe.close();
  return port;
}

/// Runs [callback] inside [WidgetTester.runAsync] and returns the non-null [T].
Future<T> runAsyncValue<T>(
  WidgetTester tester,
  Future<T> Function() callback,
) async {
  final result = await tester.runAsync<T>(callback);
  return result as T;
}

/// Configures standard desktop/landscape E2E viewport (`1280x800`, DPR `1.0`).
void setDesktopViewport(WidgetTester tester) {
  tester.view.physicalSize = const Size(1280, 800);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(() {
    tester.view.resetPhysicalSize();
    tester.view.resetDevicePixelRatio();
  });
}

/// Configures compact mobile landscape viewport (`667x375`, DPR `1.0`).
void setCompactMobileViewport(WidgetTester tester) {
  tester.view.physicalSize = const Size(667, 375);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(() {
    tester.view.resetPhysicalSize();
    tester.view.resetDevicePixelRatio();
  });
}

/// Pumps real async OS/file/socket work inside `testWidgets` [FakeAsync].
Future<void> pumpRealAsync(
  WidgetTester tester, {
  Duration step = const Duration(milliseconds: 15),
  int rounds = 12,
}) async {
  for (var i = 0; i < rounds; i++) {
    await tester.runAsync(() => Future<void>.delayed(step));
    await tester.pump();
  }
}

/// Polls [condition] using real wall-clock waits until true or [timeout].
Future<void> waitUntil(
  bool Function() condition, {
  Duration timeout = const Duration(seconds: 3),
  Duration poll = const Duration(milliseconds: 20),
}) async {
  final deadline = DateTime.now().add(timeout);
  while (!condition()) {
    if (DateTime.now().isAfter(deadline)) {
      throw TimeoutException('Condition not met within $timeout');
    }
    await Future<void>.delayed(poll);
  }
}

/// Pumps [MoewDoodleApp] with isolated dependencies and waits for initial
/// async settings loading.
Future<void> pumpMoewDoodleApp(
  WidgetTester tester,
  E2eTestFixture fixture,
) async {
  await tester.pumpWidget(
    MoewDoodleApp(
      wordBank: fixture.wordBank,
      settingsRepo: fixture.settingsRepo,
      historyRepo: fixture.historyRepo,
      matchService: fixture.matchService,
    ),
  );
  await pumpRealAsync(tester, step: const Duration(milliseconds: 15), rounds: 8);
}

/// Disposable handle for [StudioViewModel] so tests can dispose timers BEFORE
/// `WidgetTester._verifyInvariants` runs, while still cleaning up on early throw.
class ManagedStudioVm {
  ManagedStudioVm(this.vm) {
    addTearDown(disposeOnce);
  }

  final StudioViewModel vm;
  bool _disposed = false;

  void disposeOnce() {
    if (_disposed) return;
    _disposed = true;
    vm.dispose();
  }
}

/// Pumps [StudioPage] directly with [viewModel] wrapped in [MaterialApp] +
/// [AppTheme.buildTheme]. Returns a [ManagedStudioVm] so callers can call
/// `.disposeOnce()` before the test body ends when timers are active.
Future<ManagedStudioVm> pumpStudioPage(
  WidgetTester tester,
  StudioViewModel viewModel,
) async {
  final managed = ManagedStudioVm(viewModel);
  await tester.pumpWidget(
    MaterialApp(
      theme: AppTheme.buildTheme(),
      home: StudioPage(viewModel: viewModel),
    ),
  );
  await tester.pump();
  return managed;
}

/// Taps a toolbar button by its tooltip/semantics label.
Future<void> tapToolByTooltip(WidgetTester tester, String tooltip) async {
  final finder = find.byTooltip(tooltip);
  expect(finder, findsOneWidget);
  await tester.tap(finder);
  await tester.pump();
}

/// Finds and taps the color swatch matching [AppTheme.palette] at [index].
Future<void> selectPaletteColorAt(WidgetTester tester, int index) async {
  final targetColor = AppTheme.palette[index];
  final finder = find.byWidgetPredicate((widget) {
    if (widget is Container && widget.decoration is BoxDecoration) {
      final box = widget.decoration! as BoxDecoration;
      return box.shape == BoxShape.circle && box.color == targetColor;
    }
    return false;
  });
  expect(finder, findsOneWidget);
  await tester.tap(finder);
  await tester.pump();
}

/// Draws a continuous stroke across normalized `[0.0, 1.0]` coordinates on
/// [SketchCanvas].
Future<void> drawNormalizedStrokeOnCanvas(
  WidgetTester tester,
  List<Offset> normalizedPoints, {
  Finder? canvasFinder,
}) async {
  assert(normalizedPoints.length >= 2);
  final target = canvasFinder ?? find.byType(SketchCanvas).first;
  final topLeft = tester.getTopLeft(target);
  final size = tester.getSize(target);
  Offset toGlobal(Offset normalized) => Offset(
        topLeft.dx + normalized.dx * size.width,
        topLeft.dy + normalized.dy * size.height,
      );

  final gesture = await tester.startGesture(toGlobal(normalizedPoints.first));
  await tester.pump();
  for (var i = 1; i < normalizedPoints.length; i++) {
    await gesture.moveTo(toGlobal(normalizedPoints[i]));
    await tester.pump();
  }
  await gesture.up();
  await tester.pump();
}

/// Taps a single normalized `[0.0, 1.0]` point on [SketchCanvas].
Future<void> tapNormalizedPointOnCanvas(
  WidgetTester tester,
  Offset normalizedPoint, {
  Finder? canvasFinder,
}) async {
  final target = canvasFinder ?? find.byType(SketchCanvas).first;
  final topLeft = tester.getTopLeft(target);
  final size = tester.getSize(target);
  final global = Offset(
    topLeft.dx + normalizedPoint.dx * size.width,
    topLeft.dy + normalizedPoint.dy * size.height,
  );
  await tester.tapAt(global);
  await tester.pump();
}

/// Expands [DynamicIslandChat] from its collapsed pill state.
Future<void> openDynamicIslandChat(WidgetTester tester) async {
  final islandFinder = find.byType(DynamicIslandChat);
  expect(islandFinder, findsOneWidget);
  if (find.text('💬 聊天与动态').evaluate().isEmpty) {
    final pillFinder = find.descendant(
      of: islandFinder,
      matching: find.byType(AnimatedContainer),
    );
    await tester.tap(pillFinder);
    await tester.pump();
  }
  expect(find.text('💬 聊天与动态'), findsOneWidget);
}

/// Opens [DynamicIslandChat] if needed, enters [text], and taps `'发送'`.
Future<void> sendMessageInDynamicIsland(
  WidgetTester tester,
  String text,
) async {
  await openDynamicIslandChat(tester);
  final fieldFinder = find.descendant(
    of: find.byType(DynamicIslandChat),
    matching: find.byType(TextField),
  );
  await tester.enterText(fieldFinder, text);
  await tester.pump();
  await tester.tap(find.text('发送'));
  await tester.pump();
}

/// Raw JSON loopback client built directly over [Ipv4MatchService] for
/// opaque-box multiplayer protocol verification.
class LoopbackJsonPeer {
  Ipv4MatchService? _service;
  Ipv4MatchService get service => _service ??= Ipv4MatchService();
  final List<Map<String, dynamic>> received = [];
  StreamSubscription<Map<String, dynamic>>? _sub;

  Future<void> connect(int port, {String host = '127.0.0.1'}) async {
    final svc = service;
    _sub ??= svc.messages.listen(received.add);
    await svc.join(Ipv4Endpoint(host: host, port: port));
  }

  void send(Map<String, dynamic> payload) {
    service.send(payload);
  }

  Future<Map<String, dynamic>> waitForType(
    String type, {
    Duration timeout = const Duration(seconds: 3),
  }) async {
    await waitUntil(
      () => received.any((m) => m['type'] == type),
      timeout: timeout,
    );
    return received.firstWhere((m) => m['type'] == type);
  }

  Future<void> dispose() async {
    await _sub?.cancel();
    await _service?.dispose();
  }
}
