import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import '../../../../data/repositories/brush_settings_repository.dart';
import '../../../../data/repositories/review_history_repository.dart';
import '../../../../data/repositories/word_bank_repository.dart';
import '../../../../data/services/cloud_match_service.dart';
import '../../../../data/services/ipv4_match_service.dart';
import '../../../../domain/models/match_state.dart';
import '../../../../domain/models/review_session.dart';
import '../../../../domain/models/stroke.dart';
import '../../../core/app_theme.dart';
import '../../../core/sound_fx.dart';

enum StudioMode { freeDraw, soloPractice, multiplayer }

class ChatMessageItem {
  const ChatMessageItem({
    required this.sender,
    required this.text,
    this.isSystem = false,
  });

  final String sender;
  final String text;
  final bool isSystem;
}

class StudioViewModel extends ChangeNotifier {
  StudioViewModel({
    required this.wordBank,
    required this.settingsRepo,
    required this.historyRepo,
    required this.matchService,
    this.cloudService,
    required this.mode,
    required this.settings,
    this.practiceCategory = '全部',
    this.practiceCount = 5,
    this.practiceSeconds = 60,
    this.matchConfig = const MatchConfig(),
    ReviewSession? savedReview,
  }) {
    brushStyle = BrushStyle.fromId(settings.brushStyleId);
    brushWidth = settings.brushWidth;
    if (savedReview != null) {
      _reviewRecords.addAll(savedReview.records);
      reviewOpen = true;
    } else if (mode == StudioMode.soloPractice) {
      _startNextPracticeWord();
    } else if (mode == StudioMode.multiplayer) {
      _initMultiplayer();
    }
  }

  final WordBankRepository wordBank;
  final BrushSettingsRepository settingsRepo;
  final ReviewHistoryRepository historyRepo;
  final Ipv4MatchService matchService;
  final CloudMatchService? cloudService;
  final StudioMode mode;
  BrushSettingsData settings;
  final String practiceCategory;
  final int practiceCount;
  final int practiceSeconds;
  MatchConfig matchConfig;

  StreamSubscription<Map<String, dynamic>>? _msgSub;
  StreamSubscription<int>? _disconnectSub;
  List<String> hostAddresses = const ['127.0.0.1'];

  // 画板状态
  final List<StrokeMark> _marks = [];
  final List<StrokeMark> _redoStack = [];
  List<Offset> _activePoints = [];
  List<double> _activePressures = [];
  final ValueNotifier<int> activeStrokeRevision = ValueNotifier<int>(0);
  BrushStyle brushStyle = BrushStyle.round;
  Color brushColor = AppTheme.palette.first;
  double brushWidth = 7.0;
  double smoothing = 0.65;
  bool smoothingExpanded = false;
  double zoom = 1.0;
  Offset panOffset = Offset.zero;
  bool panMode = false;
  bool eyedropperMode = false;
  CanvasGuideMode guideMode = CanvasGuideMode.none;
  final Set<String> mutedSenders = {};

  // 练习与对局状态
  MatchState matchState = const MatchState();
  List<WordEntry> wordChoices = const [];
  final Set<String> _usedWords = {};
  int _practiceIndex = 0;
  bool practiceCompleted = false;
  Timer? _roundTimer;
  final List<ReviewRecord> _reviewRecords = [];
  String _savedSessionId = '';
  bool reviewOpen = false;
  int reviewIndex = 0;
  int replayCount = -1; // -1 表示显示全部
  Timer? _replayTimer;

  // 灵动岛与悬浮聊天
  final List<ChatMessageItem> chatMessages = [];
  bool chatOpen = false;
  String? islandToast;
  Timer? _islandTimer;

  List<StrokeMark> get marks => List.unmodifiable(_marks);
  List<Offset> get activePoints => List.unmodifiable(_activePoints);
  List<double> get activePressures => List.unmodifiable(_activePressures);
  bool get canUndo => _marks.isNotEmpty;
  bool get canRedo => _redoStack.isNotEmpty;
  List<ReviewRecord> get reviewRecords => List.unmodifiable(_reviewRecords);
  int get practiceIndex => _practiceIndex;
  bool get isCloudMode => cloudService?.isConnected ?? false;
  bool get isTeaMode => isCloudMode && cloudService?.currentRoomMode == 'tea';
  bool get hostOnlyDraw =>
      isCloudMode && (cloudService?.currentHostOnlyDraw ?? false);
  bool get canDrawOnCanvas =>
      mode != StudioMode.multiplayer || !hostOnlyDraw || isHost;
  String? get cloudRoomCode => cloudService?.currentRoomCode;
  bool get isHost =>
      isCloudMode ? (cloudService?.isHost ?? false) : matchService.isHosting;
  bool get isNetworkConnected => isCloudMode || matchService.isConnected;
  bool get canStartMatch =>
      mode == StudioMode.multiplayer &&
      isHost &&
      matchState.players.length >= 2;

  void _sendNet(Map<String, dynamic> payload) {
    if (isCloudMode) {
      cloudService!.send(payload);
    } else if (matchService.isConnected) {
      _sendNet(payload);
    }
  }

  void selectBrush(BrushStyle style) {
    HapticFeedback.selectionClick();
    SoundFx.click(enabled: settings.soundEnabled);
    eyedropperMode = false;
    brushStyle = style;
    settingsRepo.save(settings.copyWith(brushStyleId: style.id));
    notifyListeners();
  }

  void toggleEyedropper() {
    HapticFeedback.selectionClick();
    eyedropperMode = !eyedropperMode;
    notifyListeners();
  }

  void pickColorFromCanvas(Color color) {
    HapticFeedback.selectionClick();
    SoundFx.click(enabled: settings.soundEnabled);
    brushColor = color;
    eyedropperMode = false;
    if (brushStyle == BrushStyle.eraser) {
      brushStyle = BrushStyle.round;
    }
    notifyListeners();
  }

  void cycleGuideMode() {
    HapticFeedback.selectionClick();
    final values = CanvasGuideMode.values;
    guideMode = values[(guideMode.index + 1) % values.length];
    notifyListeners();
  }

  void toggleMuteSender(String senderName) {
    if (senderName.isEmpty) return;
    if (!mutedSenders.add(senderName)) {
      mutedSenders.remove(senderName);
    }
    notifyListeners();
  }

  void toggleHostOnlyDraw() {
    if (!isCloudMode || !isHost) return;
    _sendNet({'type': 'toggle_host_only_draw', 'enabled': !hostOnlyDraw});
  }

  void voteRestartMatch() {
    if (!isCloudMode) return;
    _sendNet({'type': 'vote_restart'});
    pushSystemChat('🔄 你已投票重开本局', '🔄 已投票重开');
  }

  void voteKickPlayer(int targetId) {
    if (!isCloudMode) return;
    _sendNet({'type': 'vote_kick', 'targetId': targetId});
  }

  void selectColor(Color color) {
    HapticFeedback.selectionClick();
    SoundFx.click(enabled: settings.soundEnabled);
    brushColor = color;
    notifyListeners();
  }

  void setBrushWidth(double width) {
    brushWidth = width.clamp(2.0, 32.0);
    settingsRepo.save(settings.copyWith(brushWidth: brushWidth));
    notifyListeners();
  }

  void setSmoothing(double value) {
    smoothing = value.clamp(0.0, 1.0);
    notifyListeners();
  }

  void toggleSmoothingExpanded() {
    HapticFeedback.selectionClick();
    smoothingExpanded = !smoothingExpanded;
    notifyListeners();
  }

  void togglePanMode() {
    HapticFeedback.selectionClick();
    panMode = !panMode;
    notifyListeners();
  }

  void panBy(Offset delta) {
    updateViewport(zoom, panOffset + delta);
  }

  void updateViewport(double nextZoom, Offset nextPan) {
    zoom = nextZoom.clamp(1.0, 4.0);
    panOffset = Offset(
      nextPan.dx.clamp(-600.0, 600.0),
      nextPan.dy.clamp(-450.0, 450.0),
    );
    notifyListeners();
  }

  void resetViewport() {
    if (zoom == 1.0 && panOffset == Offset.zero && !panMode) return;
    HapticFeedback.selectionClick();
    zoom = 1.0;
    panOffset = Offset.zero;
    panMode = false;
    notifyListeners();
  }

  void cancelActiveStroke() {
    if (_activePoints.isEmpty) return;
    _activePoints = [];
    _activePressures = [];
    activeStrokeRevision.value++;
  }

  void updateSettings(BrushSettingsData next) {
    settings = next;
    settingsRepo.save(next);
    notifyListeners();
  }

  void updateMatchConfig(MatchConfig next) {
    matchConfig = next;
    if (mode == StudioMode.multiplayer && isHost) {
      _broadcastRoster();
      pushSystemChat(
        '⚙️ 房主更新了对局设置：${next.rounds} 轮 · ${next.drawSeconds}s · 词库「${next.category}」',
        '⚙️ 对局设置已更新',
      );
    }
    notifyListeners();
  }

  void startStroke(Offset normalizedPoint, {double pressure = 1.0}) {
    if (!canDrawOnCanvas) return;
    final clamped = Offset(
      normalizedPoint.dx.clamp(0.0, 1.0),
      normalizedPoint.dy.clamp(0.0, 1.0),
    );
    if (brushStyle == BrushStyle.fill) {
      HapticFeedback.lightImpact();
      final fillMark = StrokeMark(
        style: BrushStyle.fill,
        colorValue: brushColor.toARGB32(),
        width: brushWidth,
        points: [clamped],
        smoothing: smoothing,
      );
      _marks.add(fillMark);
      _redoStack.clear();
      if (mode == StudioMode.multiplayer && matchService.isConnected) {
        _sendNet({'type': 'stroke', 'mark': fillMark.toJson()});
      }
      notifyListeners();
      return;
    }
    HapticFeedback.lightImpact();
    _activePoints = [clamped];
    _activePressures = [pressure.clamp(0.2, 1.4)];
    activeStrokeRevision.value++;
  }

  void appendStrokePoint(Offset normalizedPoint, {double pressure = 1.0}) {
    if (_activePoints.isEmpty) return;
    final clamped = Offset(
      normalizedPoint.dx.clamp(0.0, 1.0),
      normalizedPoint.dy.clamp(0.0, 1.0),
    );
    if ((clamped - _activePoints.last).distance < 0.0006) return;
    _activePoints.add(clamped);
    _activePressures.add(pressure.clamp(0.2, 1.4));
    activeStrokeRevision.value++;
  }

  void endStroke() {
    if (_activePoints.isEmpty) return;
    // Preserve exact captured points/pressures (already distance-filtered at 0.002)
    // so live preview and final cached stroke render 100% identically.
    final finalPoints = List<Offset>.from(_activePoints);
    final finalPressures = List<double>.from(_activePressures);
    final mark = StrokeMark(
      style: brushStyle,
      colorValue: brushStyle == BrushStyle.eraser
          ? AppTheme.background.toARGB32()
          : brushColor.toARGB32(),
      width: brushWidth,
      points: finalPoints,
      pressures: finalPressures,
      smoothing: smoothing,
    );
    _marks.add(mark);
    _activePoints = [];
    _activePressures = [];
    _redoStack.clear();
    if (mode == StudioMode.multiplayer && isNetworkConnected) {
      _sendNet({'type': 'stroke', 'mark': mark.toJson()});
    }
    notifyListeners();
  }

  void undo() {
    if (_marks.isEmpty) return;
    HapticFeedback.lightImpact();
    _redoStack.add(_marks.removeLast());
    notifyListeners();
  }

  void redo() {
    if (_redoStack.isEmpty) return;
    HapticFeedback.lightImpact();
    _marks.add(_redoStack.removeLast());
    notifyListeners();
  }

  void clearCanvas() {
    if (_marks.isEmpty) return;
    HapticFeedback.mediumImpact();
    _marks.clear();
    _redoStack.clear();
    if (mode == StudioMode.multiplayer) {
      _sendNet({'type': 'clear'});
    }
    notifyListeners();
  }

  void _initMultiplayer() {
    if (isCloudMode) {
      _msgSub = cloudService!.messages.listen(_handleNetworkMessage);
      if (isTeaMode) {
        matchState = matchState.copyWith(phase: MatchPhase.drawing);
        pushSystemChat(
          '🍵 茶绘自由共画已开启（房间 ${cloudRoomCode ?? ''}），大家可随时一起画画～',
          '🍵 茶绘共画已开启',
        );
      } else {
        pushSystemChat(
          isHost
              ? '☁️ 云端画室已创建（房间码 ${cloudRoomCode ?? ''}），等待好友加入…'
              : '☁️ 已加入云端画室（房间码 ${cloudRoomCode ?? ''}），等待房主开局…',
          '☁️ 云端画室已就绪',
        );
      }
      return;
    }

    if (isHost) {
      matchState = matchState.copyWith(
        phase: MatchPhase.lobby,
        players: [
          PlayerInfo(
            id: 1,
            name: settings.displayName.trim().isEmpty ? '房主' : settings.displayName,
            isHost: true,
          ),
        ],
      );
      matchService.localIpv4Addresses().then((addrs) {
        hostAddresses = addrs;
        notifyListeners();
      });
      pushSystemChat(
        '✨ 联机画室已创建，等待好友加入（至少 2 人可开局）',
        '✨ 等待好友加入',
      );
    } else {
      matchState = matchState.copyWith(phase: MatchPhase.lobby);
      _sendNet({
        'type': 'hello',
        'name': settings.displayName.trim().isEmpty ? '玩家' : settings.displayName,
      });
      pushSystemChat('🔗 已连接画室，等待房主开始对局…', '🔗 已连接画室');
    }

    _msgSub = matchService.messages.listen(_handleNetworkMessage);
    _disconnectSub = matchService.clientDisconnected.listen((clientId) {
      if (!isHost) return;
      final removed = matchState.players
          .where((p) => p.id == clientId)
          .map((p) => p.name)
          .firstOrNull;
      final updated =
          matchState.players.where((p) => p.id != clientId).toList();
      matchState = matchState.copyWith(players: updated);
      _broadcastRoster();
      if (removed != null) {
        pushSystemChat('👋 $removed 离开了画室', '👋 $removed 离开');
      }
      notifyListeners();
    });
  }

  void _broadcastRoster() {
    if (!isHost) return;
    _sendNet({
      'type': 'roster',
      'players': matchState.players.map((p) => p.toJson()).toList(),
      'maxPlayers': matchConfig.maxPlayers,
      'drawSeconds': matchConfig.drawSeconds,
      'category': matchConfig.category,
    });
  }

  void _handleNetworkMessage(Map<String, dynamic> msg) {
    final type = msg['type'] as String?;
    switch (type) {
      case 'hello':
        if (!isHost) return;
        final senderId = (msg['senderId'] as num?)?.toInt() ?? 0;
        final rawName = (msg['name'] as String?)?.trim() ?? '';
        final name = rawName.isEmpty ? '玩家$senderId' : rawName;
        if (matchState.players.length >= matchConfig.maxPlayers) return;
        if (matchState.players.any((p) => p.id == senderId)) return;
        final updated = [
          ...matchState.players,
          PlayerInfo(id: senderId, name: name),
        ];
        matchState = matchState.copyWith(players: updated);
        _broadcastRoster();
        pushSystemChat(
          '🎉 $name 加入了画室（当前 ${updated.length}/${matchConfig.maxPlayers} 人）',
          '🎉 $name 加入',
        );
        notifyListeners();
      case 'roster':
        final rawPlayers = (msg['players'] as List?) ?? const [];
        final players = rawPlayers
            .whereType<Map<String, dynamic>>()
            .map(PlayerInfo.fromJson)
            .toList();
        matchConfig = matchConfig.copyWith(
          maxPlayers: (msg['maxPlayers'] as num?)?.toInt(),
          drawSeconds: (msg['drawSeconds'] as num?)?.toInt(),
          category: msg['category'] as String?,
        );
        matchState = matchState.copyWith(players: players);
        notifyListeners();
      case 'choosing':
        final seconds = (msg['seconds'] as num?)?.toInt() ?? 10;
        final drawerId = (msg['drawerId'] as num?)?.toInt() ?? 1;
        matchState = matchState.copyWith(
          phase: MatchPhase.choosing,
          drawerId: drawerId,
          secondsLeft: seconds,
          currentWord: '',
        );
        pushSystemChat('🤔 画手正在选词…', '🤔 画手正在选词');
        notifyListeners();
      case 'start_match':
        final word = (msg['word'] as String?) ?? '';
        final category = (msg['category'] as String?) ?? matchConfig.category;
        final seconds =
            (msg['seconds'] as num?)?.toInt() ?? matchConfig.drawSeconds;
        matchState = matchState.copyWith(
          phase: MatchPhase.drawing,
          currentWord: word,
          hintCategory: category,
          secondsLeft: seconds,
        );
        _marks.clear();
        _redoStack.clear();
        pushSystemChat(
          '🎨 对局开始！提示：${word.runes.length} 个字 · $category',
          '🎨 对局开始（${word.runes.length}字）',
        );
        notifyListeners();
      case 'stroke':
        final rawMark = msg['mark'];
        if (rawMark is Map<String, dynamic>) {
          _marks.add(StrokeMark.fromJson(rawMark));
          notifyListeners();
        }
      case 'clear':
        _marks.clear();
        _redoStack.clear();
        notifyListeners();
      case 'reveal':
        final word = (msg['word'] as String?) ?? matchState.currentWord;
        matchState = matchState.copyWith(
          phase: MatchPhase.reveal,
          currentWord: word,
          secondsLeft: 0,
        );
        SoundFx.alert(enabled: settings.soundEnabled);
        pushSystemChat('⏰ 本轮答案：$word', '⏰ 答案：$word');
        notifyListeners();
      case 'sync_marks':
        final rawList = (msg['marks'] as List?) ?? const [];
        _marks
          ..clear()
          ..addAll(
            rawList
                .whereType<Map<String, dynamic>>()
                .map(StrokeMark.fromJson),
          );
        notifyListeners();
      case 'skip_approved':
        if (isHost && matchState.phase == MatchPhase.drawing) {
          pushSystemChat('🗳️ 多数玩家投票跳过本轮！', '🗳️ 投票跳过本轮');
          _enterRevealPhase(matchState.currentWord);
        }
      case 'restart_approved':
        if (isHost) {
          pushSystemChat('🔄 多数玩家同意重开本局！', '🔄 重新开局');
          rematchMultiplayer();
        }
      case 'host_only_draw':
        notifyListeners();
      case 'system_notice':
        final notice = (msg['text'] as String?) ?? '';
        if (notice.isNotEmpty) {
          SoundFx.alert(enabled: settings.soundEnabled);
          pushSystemChat(notice, notice);
        }
      case 'results':
        matchState = matchState.copyWith(
          phase: MatchPhase.results,
          secondsLeft: 0,
        );
        SoundFx.success(enabled: settings.soundEnabled);
        pushSystemChat('🏆 对局结束，查看最终排行榜！', '🏆 对局结束');
        notifyListeners();
      case 'chat':
        final sender = (msg['sender'] as String?) ?? '玩家';
        final text = (msg['text'] as String?) ?? '';
        final senderId = (msg['senderId'] as num?)?.toInt() ?? 0;
        if (text.isNotEmpty) {
          if (!mutedSenders.contains(sender)) {
            chatMessages.add(ChatMessageItem(sender: sender, text: text));
            islandToast = '$sender: $text';
          }
          if (isHost &&
              matchState.phase == MatchPhase.drawing &&
              senderId != matchState.drawerId &&
              matchState.isGuessCorrect(text)) {
            _awardGuessScore(senderId, sender);
          }
          notifyListeners();
        }
    }
  }

  void _awardGuessScore(int guesserId, String guesserName) {
    final target = matchState.players.where((p) => p.id == guesserId).firstOrNull;
    if (target == null || target.hasGuessed) return;
    final guesserDelta = 100 + matchState.secondsLeft * 2;
    const drawerDelta = 40;
    final updated = [
      for (final p in matchState.players)
        if (p.id == guesserId)
          p.copyWith(score: p.score + guesserDelta, hasGuessed: true)
        else if (p.id == matchState.drawerId)
          p.copyWith(score: p.score + drawerDelta)
        else
          p,
    ];
    matchState = matchState.copyWith(players: updated);
    _broadcastRoster();
    SoundFx.alert(enabled: settings.soundEnabled);
    pushSystemChat(
      '🎉 $guesserName 猜中了！+$guesserDelta 分（画手 +$drawerDelta 分）',
      '🎉 $guesserName 猜中 +$guesserDelta 分',
    );
    final allGuessed = updated
        .where((p) => p.id != matchState.drawerId)
        .every((p) => p.hasGuessed);
    if (allGuessed && updated.length >= 2) {
      _enterRevealPhase(matchState.currentWord);
    }
  }

  void _enterRevealPhase(String word) {
    _roundTimer?.cancel();
    matchState = matchState.copyWith(
      phase: MatchPhase.reveal,
      currentWord: word,
      secondsLeft: 0,
    );
    if (_marks.isNotEmpty) {
      final drawerName = matchState.players
              .where((p) => p.id == matchState.drawerId)
              .map((p) => p.name)
              .firstOrNull ??
          settings.displayName;
      _reviewRecords.add(ReviewRecord(
        turn: matchState.roundNumber,
        round: matchState.roundNumber,
        word: word,
        painter: drawerName,
        marks: List<StrokeMark>.from(_marks),
      ));
      cloudService?.uploadReview(
        mode: 'multiplayer',
        word: word,
        author: drawerName,
        roomCode: cloudRoomCode ?? '',
        marks: _marks.map((m) => m.toJson()).toList(),
      );
    }
    if (mode == StudioMode.multiplayer && isHost) {
      _sendNet({'type': 'reveal', 'word': word});
    }
    SoundFx.alert(enabled: settings.soundEnabled);
    pushSystemChat('⏰ 本轮答案：$word', '⏰ 答案：$word');
    notifyListeners();

    if (mode == StudioMode.multiplayer && isHost) {
      _roundTimer = Timer(const Duration(seconds: 4), _advanceMultiplayerTurn);
    }
  }

  void _advanceMultiplayerTurn() {
    if (!isHost || matchState.players.length < 2) return;
    final ids = matchState.players.map((p) => p.id).toList()..sort();
    final curIdx = ids.indexOf(matchState.drawerId);
    final nextIdx = curIdx + 1;
    final nextRound = nextIdx >= ids.length
        ? matchState.roundNumber + 1
        : matchState.roundNumber;
    if (nextRound > matchConfig.rounds) {
      matchState = matchState.copyWith(
        phase: MatchPhase.results,
        secondsLeft: 0,
      );
      _sendNet({'type': 'results'});
      pushSystemChat('🏆 全部轮次结束，查看最终排行榜！', '🏆 对局结束');
      notifyListeners();
      return;
    }
    final nextDrawerId = ids[nextIdx % ids.length];
    final resetPlayers = [
      for (final p in matchState.players) p.copyWith(hasGuessed: false),
    ];
    matchState = matchState.copyWith(
      roundNumber: nextRound,
      drawerId: nextDrawerId,
      players: resetPlayers,
    );
    _broadcastRoster();
    _startChoosingTurn(drawerId: nextDrawerId, roundNumber: nextRound);
  }

  void requestClueHint() {
    if (matchState.phase != MatchPhase.drawing || matchState.currentWord.isEmpty) {
      return;
    }
    final word = matchState.currentWord;
    final firstChar = String.fromCharCode(word.runes.first);
    final cat = matchState.hintCategory.isNotEmpty
        ? matchState.hintCategory
        : matchConfig.category;
    final hint = '🐾 小猫线索：${word.runes.length} 个字 · $cat · 首字「$firstChar」';
    pushSystemChat(hint, hint);
  }

  void voteSkipTurn() {
    if (mode != StudioMode.multiplayer ||
        matchState.phase != MatchPhase.drawing) {
      return;
    }
    _sendNet({'type': 'vote_skip'});
    pushSystemChat('🗳️ 你已投票跳过本轮', '🗳️ 已投票跳过');
  }

  void sendFlower() {
    if (!isCloudMode) return;
    _sendNet({'type': 'send_flower'});
    SoundFx.click(enabled: settings.soundEnabled);
  }

  void rematchMultiplayer() {
    if (!canStartMatch) return;
    final resetPlayers = [
      for (final p in matchState.players)
        p.copyWith(score: 0, hasGuessed: false),
    ];
    matchState = matchState.copyWith(
      roundNumber: 1,
      drawerId: resetPlayers.first.id,
      players: resetPlayers,
    );
    _broadcastRoster();
    _startChoosingTurn(drawerId: resetPlayers.first.id, roundNumber: 1);
  }

  /// 房主开始多人对局（严格校验至少 2 人），先进入选词环节。
  bool startMultiplayerMatch() {
    if (!canStartMatch) return false;
    final firstDrawer = matchState.players.first.id;
    return _startChoosingTurn(drawerId: firstDrawer, roundNumber: 1);
  }

  bool _startChoosingTurn({required int drawerId, required int roundNumber}) {
    if (!canStartMatch) return false;
    HapticFeedback.mediumImpact();
    SoundFx.click(enabled: settings.soundEnabled);
    final drawn = wordBank.drawChoices(
      matchConfig.category,
      count: 3,
      usedWords: _usedWords,
    );
    wordChoices = drawn.isNotEmpty
        ? drawn
        : [const WordEntry(word: '小猫咪', category: '动物', aliases: ['猫'])];
    matchState = matchState.copyWith(
      phase: MatchPhase.choosing,
      roundNumber: roundNumber,
      drawerId: drawerId,
      secondsLeft: 10,
      currentWord: '',
    );
    _sendNet({
      'type': 'choosing',
      'drawerId': drawerId,
      'seconds': 10,
    });
    _roundTimer?.cancel();
    _roundTimer = Timer.periodic(const Duration(seconds: 1), (t) {
      if (matchState.phase != MatchPhase.choosing) {
        t.cancel();
        return;
      }
      if (matchState.secondsLeft <= 1) {
        t.cancel();
        selectWord(wordChoices.first);
      } else {
        matchState = matchState.copyWith(
          secondsLeft: matchState.secondsLeft - 1,
        );
        notifyListeners();
      }
    });
    pushSystemChat('🤔 请画手在 10 秒内选择要画的词语～', '🤔 请画手选词');
    notifyListeners();
    return true;
  }

  /// 画手选词后正式进入作画与猜词阶段。
  void selectWord(WordEntry entry) {
    _roundTimer?.cancel();
    HapticFeedback.mediumImpact();
    SoundFx.click(enabled: settings.soundEnabled);
    _usedWords.add(entry.word);
    wordChoices = const [];
    matchState = matchState.copyWith(
      phase: MatchPhase.drawing,
      currentWord: entry.word,
      hintCategory: entry.category,
      secondsLeft: matchConfig.drawSeconds,
    );
    _marks.clear();
    _redoStack.clear();
    if (mode == StudioMode.multiplayer) {
      _sendNet({
        'type': 'start_match',
        'word': entry.word,
        'category': entry.category,
        'seconds': matchConfig.drawSeconds,
      });
    }
    _roundTimer = Timer.periodic(const Duration(seconds: 1), (t) {
      if (matchState.secondsLeft <= 1) {
        t.cancel();
        _enterRevealPhase(entry.word);
      } else {
        final nextSec = matchState.secondsLeft - 1;
        matchState = matchState.copyWith(secondsLeft: nextSec);
        if (nextSec == (matchConfig.drawSeconds / 2).round()) {
          final hint = '🐾 小猫提示：${entry.word.runes.length} 个字 · ${entry.category}';
          _sendNet({'type': 'system_notice', 'text': hint});
          pushSystemChat(hint, hint);
        } else if (nextSec == 15 && entry.word.isNotEmpty) {
          final firstChar = String.fromCharCode(entry.word.runes.first);
          final hint = '🐾 冲刺提示：首字是「$firstChar」';
          _sendNet({'type': 'system_notice', 'text': hint});
          pushSystemChat(hint, hint);
        }
        notifyListeners();
      }
    });
    pushSystemChat(
      '🎨 对局已开启！题目：${entry.word}（${entry.category}）',
      '🎨 开始作画：${entry.word}',
    );
    notifyListeners();
  }

  void nextPracticeWord() {
    if (mode != StudioMode.soloPractice) return;
    _captureCurrentPracticeRecord();
    if (practiceCount > 0 && _practiceIndex >= practiceCount) {
      practiceCompleted = true;
      _roundTimer?.cancel();
      _saveHistory('practice', '单人练习 · ${_reviewRecords.length} 题', true);
      pushSystemChat('🎉 单人练习完成啦！可以打开复盘回顾画作喵～', '🎉 练习完成！');
      notifyListeners();
      return;
    }
    _marks.clear();
    _redoStack.clear();
    _startNextPracticeWord();
  }

  void _startNextPracticeWord() {
    final choices = wordBank.drawChoices(
      practiceCategory,
      count: 1,
      usedWords: _usedWords,
    );
    final entry = choices.isNotEmpty
        ? choices.first
        : const WordEntry(word: '小猫', aliases: ['猫'], category: '动物');
    _usedWords.add(entry.word);
    _practiceIndex += 1;
    matchState = matchState.copyWith(
      phase: MatchPhase.drawing,
      roundNumber: _practiceIndex,
      currentWord: entry.word,
      acceptedAliases: entry.aliases,
      hintCategory: entry.category,
      secondsLeft: practiceSeconds,
    );
    pushSystemChat(
      '✨ 第 $_practiceIndex 题：「${entry.word}」（${entry.category}）开始作画～',
      '✨ 第$_practiceIndex题：${entry.word}',
    );
    _roundTimer?.cancel();
    if (practiceSeconds > 0) {
      _roundTimer = Timer.periodic(const Duration(seconds: 1), (_) {
        if (matchState.secondsLeft <= 1) {
          nextPracticeWord();
        } else {
          matchState = matchState.copyWith(secondsLeft: matchState.secondsLeft - 1);
          notifyListeners();
        }
      });
    }
    notifyListeners();
  }

  void _captureCurrentPracticeRecord() {
    if (matchState.currentWord.isEmpty) return;
    final copied = List<StrokeMark>.from(_marks);
    _reviewRecords.add(ReviewRecord(
      turn: _practiceIndex,
      round: _practiceIndex,
      word: matchState.currentWord,
      painter: settings.displayName,
      marks: copied,
    ));
    if (copied.isNotEmpty) {
      cloudService?.uploadReview(
        mode: 'solo',
        word: matchState.currentWord,
        author: settings.displayName,
        marks: copied.map((m) => m.toJson()).toList(),
      );
    }
  }

  Future<void> _saveHistory(
    String sessionMode,
    String title,
    bool fixedQuestions,
  ) async {
    if (_reviewRecords.isEmpty) return;
    final id = await historyRepo.saveSession(ReviewSession(
      id: _savedSessionId,
      createdAtMs: DateTime.now().millisecondsSinceEpoch,
      mode: sessionMode,
      title: title,
      fixedQuestions: fixedQuestions,
      records: _reviewRecords,
    ));
    if (id.isNotEmpty) _savedSessionId = id;
  }

  void toggleChat(bool open) {
    chatOpen = open;
    if (open) {
      islandToast = null;
      _islandTimer?.cancel();
    }
    notifyListeners();
  }

  void sendChat(String rawText) {
    final text = rawText.trim();
    if (text.isEmpty) return;
    final item = ChatMessageItem(sender: settings.displayName, text: text);
    chatMessages.add(item);
    if (!chatOpen) {
      _showIslandToast('💬 ${settings.displayName}：$text');
    }
    if (mode == StudioMode.multiplayer && matchService.isConnected) {
      _sendNet({
        'type': 'chat',
        'sender': settings.displayName,
        'text': text,
      });
    }
    if (matchState.phase == MatchPhase.drawing &&
        matchState.currentWord.isNotEmpty) {
      final fb = matchState.evaluateGuess(text);
      if (fb.isExact) {
        if (mode == StudioMode.multiplayer && isHost) {
          _awardGuessScore(1, settings.displayName);
        } else {
          SoundFx.alert(enabled: settings.soundEnabled);
          pushSystemChat(
            '🎉 ${settings.displayName} 猜中了答案！',
            '🎉 ${settings.displayName} 猜中啦！',
          );
        }
      } else if (fb.isClose) {
        final lenHint = fb.sameLength ? '，字数一致' : '';
        pushSystemChat(
          '💡 很接近了！对了 ${fb.matchedChars} 个字$lenHint',
          '💡 对了 ${fb.matchedChars} 个字',
        );
      } else if (mode == StudioMode.multiplayer) {
        pushSystemChat('❌ 还没猜中，再想想～', '❌ 还没猜中');
      }
    }
    notifyListeners();
  }

  void pushSystemChat(String fullText, String toastText) {
    chatMessages.add(ChatMessageItem(sender: '系统', text: fullText, isSystem: true));
    if (!chatOpen) {
      _showIslandToast(toastText);
    }
    notifyListeners();
  }

  void _showIslandToast(String text) {
    islandToast = text;
    _islandTimer?.cancel();
    _islandTimer = Timer(const Duration(milliseconds: 3500), () {
      islandToast = null;
      notifyListeners();
    });
  }

  void selectReviewIndex(int index) {
    if (_reviewRecords.isEmpty) return;
    reviewIndex = index.clamp(0, _reviewRecords.length - 1);
    notifyListeners();
  }

  void openReview() {
    if (mode == StudioMode.soloPractice && !practiceCompleted && _marks.isNotEmpty) {
      _captureCurrentPracticeRecord();
      _saveHistory('practice', '单人练习 · ${_reviewRecords.length} 题', true);
    }
    if (_reviewRecords.isEmpty) return;
    reviewIndex = 0;
    replayCount = -1;
    reviewOpen = true;
    notifyListeners();
  }

  void closeReview() {
    _replayTimer?.cancel();
    replayCount = -1;
    reviewOpen = false;
    notifyListeners();
  }

  void toggleReplay({int speedMultiplier = 1}) {
    if (_reviewRecords.isEmpty) return;
    if (_replayTimer != null && _replayTimer!.isActive) {
      _replayTimer?.cancel();
      replayCount = -1;
      notifyListeners();
      return;
    }
    final total = _reviewRecords[reviewIndex].marks.length;
    if (total == 0) return;
    replayCount = 0;
    notifyListeners();
    final stepMs = (240 / speedMultiplier).round();
    _replayTimer = Timer.periodic(Duration(milliseconds: stepMs), (timer) {
      if (replayCount >= total) {
        timer.cancel();
        replayCount = -1;
      } else {
        replayCount += 1;
      }
      notifyListeners();
    });
  }

  @override
  void dispose() {
    _msgSub?.cancel();
    _disconnectSub?.cancel();
    _roundTimer?.cancel();
    _islandTimer?.cancel();
    _replayTimer?.cancel();
    activeStrokeRevision.dispose();
    super.dispose();
  }
}
