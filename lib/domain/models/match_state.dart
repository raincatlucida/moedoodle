import 'dart:math' as math;

enum MatchPhase { lobby, choosing, drawing, reveal, results }

class GuessEvaluation {
  const GuessEvaluation({
    required this.isExact,
    required this.matchedChars,
    required this.sameLength,
  });

  final bool isExact;
  final int matchedChars;
  final bool sameLength;

  bool get isClose => !isExact && matchedChars > 0;
}

typedef WordChoicesProvider = List<WordChoice> Function(
  String category,
  Set<String> usedWords,
);

enum GuessFeedback { ignored, correct, close, wrong }

class GuessResult {
  const GuessResult({
    required this.state,
    required this.feedback,
    this.pointsAwarded = 0,
  });

  final MatchState state;
  final GuessFeedback feedback;
  final int pointsAwarded;
}

class WordChoice {
  const WordChoice({
    required this.word,
    this.aliases = const [],
    this.category = '',
  });

  final String word;
  final List<String> aliases;
  final String category;

  Map<String, dynamic> toJson() => {
        'word': word,
        'aliases': aliases,
        'category': category,
      };

  factory WordChoice.fromJson(dynamic raw) {
    if (raw is String) {
      return WordChoice(word: raw);
    }
    if (raw is Map<String, dynamic>) {
      return WordChoice(
        word: (raw['word'] as String?) ?? '',
        aliases:
            (raw['aliases'] as List?)?.whereType<String>().toList() ?? const [],
        category: (raw['category'] as String?) ?? '',
      );
    }
    if (raw is Map) {
      return WordChoice(
        word: (raw['word'] as String?) ?? '',
        aliases:
            (raw['aliases'] as List?)?.whereType<String>().toList() ?? const [],
        category: (raw['category'] as String?) ?? '',
      );
    }
    return const WordChoice(word: '');
  }

  @override
  bool operator ==(Object other) {
    if (identical(this, other)) return true;
    return other is WordChoice &&
        other.runtimeType == runtimeType &&
        other.word == word &&
        other.category == category &&
        _listEquals(other.aliases, aliases);
  }

  @override
  int get hashCode => Object.hash(word, category, Object.hashAll(aliases));
}

class PlayerInfo {
  const PlayerInfo({
    required this.id,
    required this.name,
    this.score = 0,
    this.isHost = false,
    this.hasGuessed = false,
    this.isSpectator = false,
  });

  final int id;
  final String name;
  final int score;
  final bool isHost;
  final bool hasGuessed;
  final bool isSpectator;

  PlayerInfo copyWith({
    int? id,
    String? name,
    int? score,
    bool? isHost,
    bool? hasGuessed,
    bool? isSpectator,
  }) {
    return PlayerInfo(
      id: id ?? this.id,
      name: name ?? this.name,
      score: score ?? this.score,
      isHost: isHost ?? this.isHost,
      hasGuessed: hasGuessed ?? this.hasGuessed,
      isSpectator: isSpectator ?? this.isSpectator,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'name': name,
      'score': score,
      'isHost': isHost,
      'hasGuessed': hasGuessed,
      'isSpectator': isSpectator,
    };
  }

  factory PlayerInfo.fromJson(Map<String, dynamic> json) {
    return PlayerInfo(
      id: (json['id'] as num?)?.toInt() ?? 0,
      name: (json['name'] as String?) ?? '玩家',
      score: (json['score'] as num?)?.toInt() ?? 0,
      isHost: (json['isHost'] as bool?) ?? false,
      hasGuessed: (json['hasGuessed'] as bool?) ?? false,
      isSpectator: (json['isSpectator'] as bool?) ?? false,
    );
  }

  @override
  bool operator ==(Object other) {
    if (identical(this, other)) return true;
    return other is PlayerInfo &&
        other.runtimeType == runtimeType &&
        other.id == id &&
        other.name == name &&
        other.score == score &&
        other.isHost == isHost &&
        other.hasGuessed == hasGuessed &&
        other.isSpectator == isSpectator;
  }

  @override
  int get hashCode => Object.hash(id, name, score, isHost, hasGuessed, isSpectator);
}

class MatchConfig {
  const MatchConfig({
    this.rounds = 2,
    this.questions = 0,
    this.drawSeconds = 75,
    this.category = '全部',
    this.maxPlayers = 8,
  });

  static const int defaultPickSeconds = 12;
  static const int defaultRevealSeconds = 5;
  static const int maxQuestions = 24;
  static const List<int> roundOptions = [1, 2, 3];
  static const List<int> drawSecondsOptions = [30, 45, 75, 120];
  static const List<int> questionOptions = [
    0,
    1,
    2,
    4,
    5,
    8,
    10,
    12,
    20,
    maxQuestions,
  ];

  final int rounds;
  final int questions;
  final int drawSeconds;
  final String category;
  final int maxPlayers;

  bool get isFixedQuestions => questions > 0;

  int totalTurnsFor(int playerCount) {
    if (playerCount <= 0) return 0;
    return questions > 0 ? questions : rounds * playerCount;
  }

  static bool isValidRule({
    required int rounds,
    required int drawSeconds,
    required int questions,
  }) {
    return roundOptions.contains(rounds) &&
        drawSecondsOptions.contains(drawSeconds) &&
        questionOptions.contains(questions);
  }

  MatchConfig copyWith({
    int? rounds,
    int? questions,
    int? drawSeconds,
    String? category,
    int? maxPlayers,
  }) {
    return MatchConfig(
      rounds: rounds ?? this.rounds,
      questions: questions ?? this.questions,
      drawSeconds: drawSeconds ?? this.drawSeconds,
      category: category ?? this.category,
      maxPlayers: maxPlayers ?? this.maxPlayers,
    );
  }

  Map<String, dynamic> toJson() => {
        'rounds': rounds,
        'questions': questions,
        'drawSeconds': drawSeconds,
        'category': category,
        'maxPlayers': maxPlayers,
      };

  factory MatchConfig.fromJson(Map<String, dynamic> json) {
    return MatchConfig(
      rounds: (json['rounds'] as num?)?.toInt() ?? 2,
      questions: (json['questions'] as num?)?.toInt() ?? 0,
      drawSeconds: (json['drawSeconds'] as num?)?.toInt() ?? 75,
      category: (json['category'] as String?) ?? '全部',
      maxPlayers: (json['maxPlayers'] as num?)?.toInt() ?? 8,
    );
  }

  @override
  bool operator ==(Object other) {
    if (identical(this, other)) return true;
    return other is MatchConfig &&
        other.runtimeType == runtimeType &&
        other.rounds == rounds &&
        other.questions == questions &&
        other.drawSeconds == drawSeconds &&
        other.category == category &&
        other.maxPlayers == maxPlayers;
  }

  @override
  int get hashCode =>
      Object.hash(rounds, questions, drawSeconds, category, maxPlayers);
}

class MatchState {
  const MatchState({
    this.phase = MatchPhase.lobby,
    this.roundNumber = 0,
    this.turnNumber = 0,
    this.drawerId = 0,
    this.secondsLeft = 0,
    this.currentWord = '',
    this.acceptedAliases = const [],
    this.hintCategory = '',
    this.players = const [],
    this.config = const MatchConfig(),
    this.turnOrder = const [],
    this.turnIndex = -1,
    this.totalTurns = 0,
    this.playersPerRound = 1,
    this.wordChoices = const [],
    this.hintLength = 0,
    this.revealedWord = '',
    this.eligibleGuesserIds = const [],
    this.solvedPlayerIds = const [],
    this.lastTurnDelta = const {},
    this.lastWinnerName = '',
    this.lastPointsAwarded = 0,
    this.usedWords = const [],
    this.notice = '',
    this.revealReason = '',
  });

  final MatchPhase phase;
  final int roundNumber;
  final int turnNumber;
  final int drawerId;
  final int secondsLeft;
  final String currentWord;
  final List<String> acceptedAliases;
  final String hintCategory;
  final List<PlayerInfo> players;
  final MatchConfig config;
  final List<int> turnOrder;
  final int turnIndex;
  final int totalTurns;
  final int playersPerRound;
  final List<WordChoice> wordChoices;
  final int hintLength;
  final String revealedWord;
  final List<int> eligibleGuesserIds;
  final List<int> solvedPlayerIds;
  final Map<int, int> lastTurnDelta;
  final String lastWinnerName;
  final int lastPointsAwarded;
  final List<String> usedWords;
  final String notice;
  final String revealReason;

  MatchState copyWith({
    MatchPhase? phase,
    int? roundNumber,
    int? turnNumber,
    int? drawerId,
    int? secondsLeft,
    String? currentWord,
    List<String>? acceptedAliases,
    String? hintCategory,
    List<PlayerInfo>? players,
    MatchConfig? config,
    List<int>? turnOrder,
    int? turnIndex,
    int? totalTurns,
    int? playersPerRound,
    List<WordChoice>? wordChoices,
    int? hintLength,
    String? revealedWord,
    List<int>? eligibleGuesserIds,
    List<int>? solvedPlayerIds,
    Map<int, int>? lastTurnDelta,
    String? lastWinnerName,
    int? lastPointsAwarded,
    List<String>? usedWords,
    String? notice,
    String? revealReason,
  }) {
    return MatchState(
      phase: phase ?? this.phase,
      roundNumber: roundNumber ?? this.roundNumber,
      turnNumber: turnNumber ?? this.turnNumber,
      drawerId: drawerId ?? this.drawerId,
      secondsLeft: secondsLeft ?? this.secondsLeft,
      currentWord: currentWord ?? this.currentWord,
      acceptedAliases: acceptedAliases ?? this.acceptedAliases,
      hintCategory: hintCategory ?? this.hintCategory,
      players: players ?? this.players,
      config: config ?? this.config,
      turnOrder: turnOrder ?? this.turnOrder,
      turnIndex: turnIndex ?? this.turnIndex,
      totalTurns: totalTurns ?? this.totalTurns,
      playersPerRound: playersPerRound ?? this.playersPerRound,
      wordChoices: wordChoices ?? this.wordChoices,
      hintLength: hintLength ?? this.hintLength,
      revealedWord: revealedWord ?? this.revealedWord,
      eligibleGuesserIds: eligibleGuesserIds ?? this.eligibleGuesserIds,
      solvedPlayerIds: solvedPlayerIds ?? this.solvedPlayerIds,
      lastTurnDelta: lastTurnDelta ?? this.lastTurnDelta,
      lastWinnerName: lastWinnerName ?? this.lastWinnerName,
      lastPointsAwarded: lastPointsAwarded ?? this.lastPointsAwarded,
      usedWords: usedWords ?? this.usedWords,
      notice: notice ?? this.notice,
      revealReason: revealReason ?? this.revealReason,
    );
  }

  /// 房主权威全量序列化（包含题目、别名与候选题）。
  Map<String, dynamic> toJson() {
    return {
      'phase': phase.name,
      'roundNumber': roundNumber,
      'turnNumber': turnNumber,
      'drawerId': drawerId,
      'secondsLeft': secondsLeft,
      'currentWord': currentWord,
      'acceptedAliases': acceptedAliases,
      'hintCategory': hintCategory,
      'players': players.map((p) => p.toJson()).toList(),
      'config': config.toJson(),
      'turnOrder': turnOrder,
      'turnIndex': turnIndex,
      'totalTurns': totalTurns,
      'playersPerRound': playersPerRound,
      'wordChoices': wordChoices.map((c) => c.toJson()).toList(),
      'hintLength': hintLength,
      'revealedWord': revealedWord,
      'eligibleGuesserIds': eligibleGuesserIds,
      'solvedPlayerIds': solvedPlayerIds,
      'lastTurnDelta': {
        for (final entry in lastTurnDelta.entries)
          entry.key.toString(): entry.value,
      },
      'lastWinnerName': lastWinnerName,
      'lastPointsAwarded': lastPointsAwarded,
      'usedWords': usedWords,
      'notice': notice,
      'revealReason': revealReason,
    };
  }

  factory MatchState.fromJson(Map<String, dynamic> json) {
    return _parseJson(json, publicOnly: false);
  }

  /// 防剧透广播投影：
  /// 绝不输出 `currentWord`、`wordChoices`、`acceptedAliases`、`usedWords`；
  /// 仅在 `phase == MatchPhase.reveal` 时输出 `revealedWord`。
  Map<String, dynamic> toPublicJson() {
    final publicHintLength = phase == MatchPhase.drawing ? hintLength : 0;
    final publicHintCategory = phase == MatchPhase.drawing ? hintCategory : '';
    final map = <String, dynamic>{
      'phase': phase.name,
      'roundNumber': roundNumber,
      'turnNumber': turnNumber,
      'drawerId': drawerId,
      'secondsLeft': secondsLeft,
      'hintCategory': publicHintCategory,
      'players': players.map((p) => p.toJson()).toList(),
      'config': config.toJson(),
      'turnOrder': turnOrder,
      'turnIndex': turnIndex,
      'totalTurns': totalTurns,
      'playersPerRound': playersPerRound,
      'hintLength': publicHintLength,
      'eligibleGuesserIds': eligibleGuesserIds,
      'solvedPlayerIds': solvedPlayerIds,
      'lastTurnDelta': {
        for (final entry in lastTurnDelta.entries)
          entry.key.toString(): entry.value,
      },
      'lastWinnerName': lastWinnerName,
      'lastPointsAwarded': lastPointsAwarded,
      'notice': notice,
      'revealReason': revealReason,
    };
    if (phase == MatchPhase.reveal) {
      map['revealedWord'] =
          revealedWord.isNotEmpty ? revealedWord : currentWord;
    }
    return map;
  }

  factory MatchState.fromPublicJson(Map<String, dynamic> json) {
    return _parseJson(json, publicOnly: true);
  }

  static MatchState _parseJson(
    Map<String, dynamic> json, {
    required bool publicOnly,
  }) {
    final parsedPhase = _parsePhase(json['phase']);
    final rawPlayers = json['players'] as List? ?? const [];
    final parsedPlayers = rawPlayers
        .whereType<Map>()
        .map((m) => PlayerInfo.fromJson(Map<String, dynamic>.from(m)))
        .toList();

    final rawConfig = json['config'];
    final parsedConfig = rawConfig is Map
        ? MatchConfig.fromJson(Map<String, dynamic>.from(rawConfig))
        : const MatchConfig();

    final parsedDelta = <int, int>{};
    final rawDelta = json['lastTurnDelta'];
    if (rawDelta is Map) {
      for (final entry in rawDelta.entries) {
        final key = int.tryParse(entry.key.toString());
        final val = entry.value;
        if (key != null && val is num) {
          parsedDelta[key] = val.toInt();
        }
      }
    }

    final rawTurnOrder = json['turnOrder'] as List? ?? const [];
    final parsedTurnOrder = rawTurnOrder.whereType<num>().map((e) => e.toInt()).toList();

    final rawEligible = json['eligibleGuesserIds'] as List? ?? const [];
    final parsedEligible = rawEligible.whereType<num>().map((e) => e.toInt()).toList();

    final rawSolved = json['solvedPlayerIds'] as List? ?? const [];
    final parsedSolved = rawSolved.whereType<num>().map((e) => e.toInt()).toList();

    if (publicOnly) {
      return MatchState(
        phase: parsedPhase,
        roundNumber: (json['roundNumber'] as num?)?.toInt() ?? 0,
        turnNumber: (json['turnNumber'] as num?)?.toInt() ?? 0,
        drawerId: (json['drawerId'] as num?)?.toInt() ?? 0,
        secondsLeft: (json['secondsLeft'] as num?)?.toInt() ?? 0,
        currentWord: '',
        acceptedAliases: const [],
        hintCategory: parsedPhase == MatchPhase.drawing
            ? ((json['hintCategory'] as String?) ?? '')
            : '',
        players: parsedPlayers,
        config: parsedConfig,
        turnOrder: parsedTurnOrder,
        turnIndex: (json['turnIndex'] as num?)?.toInt() ?? -1,
        totalTurns: (json['totalTurns'] as num?)?.toInt() ?? 0,
        playersPerRound: (json['playersPerRound'] as num?)?.toInt() ?? 1,
        wordChoices: const [],
        hintLength: parsedPhase == MatchPhase.drawing
            ? ((json['hintLength'] as num?)?.toInt() ?? 0)
            : 0,
        revealedWord: parsedPhase == MatchPhase.reveal
            ? ((json['revealedWord'] as String?) ?? '')
            : '',
        eligibleGuesserIds: parsedEligible,
        solvedPlayerIds: parsedSolved,
        lastTurnDelta: parsedDelta,
        lastWinnerName: (json['lastWinnerName'] as String?) ?? '',
        lastPointsAwarded: (json['lastPointsAwarded'] as num?)?.toInt() ?? 0,
        usedWords: const [],
        notice: (json['notice'] as String?) ?? '',
        revealReason: (json['revealReason'] as String?) ?? '',
      );
    }

    final rawAliases = json['acceptedAliases'] as List? ?? const [];
    final rawChoices = json['wordChoices'] as List? ?? const [];
    final rawUsed = json['usedWords'] as List? ?? const [];

    return MatchState(
      phase: parsedPhase,
      roundNumber: (json['roundNumber'] as num?)?.toInt() ?? 0,
      turnNumber: (json['turnNumber'] as num?)?.toInt() ?? 0,
      drawerId: (json['drawerId'] as num?)?.toInt() ?? 0,
      secondsLeft: (json['secondsLeft'] as num?)?.toInt() ?? 0,
      currentWord: (json['currentWord'] as String?) ?? '',
      acceptedAliases: rawAliases.whereType<String>().toList(),
      hintCategory: (json['hintCategory'] as String?) ?? '',
      players: parsedPlayers,
      config: parsedConfig,
      turnOrder: parsedTurnOrder,
      turnIndex: (json['turnIndex'] as num?)?.toInt() ?? -1,
      totalTurns: (json['totalTurns'] as num?)?.toInt() ?? 0,
      playersPerRound: (json['playersPerRound'] as num?)?.toInt() ?? 1,
      wordChoices: rawChoices.map(WordChoice.fromJson).toList(),
      hintLength: (json['hintLength'] as num?)?.toInt() ?? 0,
      revealedWord: (json['revealedWord'] as String?) ?? '',
      eligibleGuesserIds: parsedEligible,
      solvedPlayerIds: parsedSolved,
      lastTurnDelta: parsedDelta,
      lastWinnerName: (json['lastWinnerName'] as String?) ?? '',
      lastPointsAwarded: (json['lastPointsAwarded'] as num?)?.toInt() ?? 0,
      usedWords: rawUsed.whereType<String>().toList(),
      notice: (json['notice'] as String?) ?? '',
      revealReason: (json['revealReason'] as String?) ?? '',
    );
  }

  static MatchPhase _parsePhase(dynamic raw) {
    if (raw is String) {
      for (final value in MatchPhase.values) {
        if (value.name == raw) return value;
      }
    }
    return MatchPhase.lobby;
  }

  /// 开始对局：至少 2 名玩家，按 ID 升序排列并生成轮次队列，随后进入第 1 回合选题。
  MatchState startMatch({
    MatchConfig? config,
    WordChoicesProvider? choicesProvider,
    List<WordChoice>? initialChoices,
  }) {
    final effectiveConfig = config ?? this.config;
    final sorted = players
        .map((p) => p.copyWith(score: 0, hasGuessed: false, isSpectator: false))
        .toList()
      ..sort((a, b) => a.id.compareTo(b.id));

    if (sorted.length < 2) {
      return copyWith(
        config: effectiveConfig,
        phase: MatchPhase.lobby,
        players: sorted,
        notice: '至少需要 2 名玩家才能开始对局',
      );
    }

    final total = effectiveConfig.totalTurnsFor(sorted.length);
    final order = [
      for (var i = 0; i < total; i++) sorted[i % sorted.length].id,
    ];

    return copyWith(
      config: effectiveConfig,
      players: sorted,
      turnOrder: order,
      turnIndex: -1,
      totalTurns: order.length,
      playersPerRound: math.max(1, sorted.length),
      usedWords: const [],
      lastTurnDelta: const {},
      lastWinnerName: '',
      lastPointsAwarded: 0,
      revealedWord: '',
      revealReason: '',
      currentWord: '',
      acceptedAliases: const [],
      hintCategory: '',
      hintLength: 0,
    ).startNextTurn(
      choicesProvider: choicesProvider,
      overrideChoices: initialChoices,
    );
  }

  /// 推进到下一回合选题阶段，或当轮次耗尽/人数不足时进入结算阶段。
  MatchState startNextTurn({
    WordChoicesProvider? choicesProvider,
    List<WordChoice>? overrideChoices,
  }) {
    final activePlayers = players.where((p) => !p.isSpectator).toList();
    final activeIds = activePlayers.map((p) => p.id).toSet();

    var nextIndex = turnIndex + 1;
    while (nextIndex < turnOrder.length &&
        !activeIds.contains(turnOrder[nextIndex])) {
      nextIndex += 1;
    }

    if (nextIndex >= turnOrder.length || activePlayers.length < 2) {
      return copyWith(
        phase: MatchPhase.results,
        drawerId: 0,
        secondsLeft: 0,
        turnIndex: nextIndex,
        currentWord: '',
        acceptedAliases: const [],
        wordChoices: const [],
        hintCategory: '',
        hintLength: 0,
        revealedWord: '',
        eligibleGuesserIds: const [],
        solvedPlayerIds: const [],
        notice: activePlayers.length >= 2 ? '对局结束' : '玩家不足，对局结束',
      );
    }

    final nextDrawerId = turnOrder[nextIndex];
    final nextTurnNumber = turnNumber + 1;
    final nextRoundNumber = 1 + (nextIndex ~/ math.max(1, playersPerRound));
    final resetPlayers = players
        .map((p) => p.hasGuessed ? p.copyWith(hasGuessed: false) : p)
        .toList();
    final eligible = [
      for (final p in activePlayers)
        if (p.id != nextDrawerId) p.id,
    ];
    final rawChoices = overrideChoices ??
        choicesProvider?.call(config.category, usedWords.toSet()) ??
        const <WordChoice>[];
    final cappedChoices = rawChoices.take(3).toList();

    return copyWith(
      phase: MatchPhase.choosing,
      turnIndex: nextIndex,
      turnNumber: nextTurnNumber,
      roundNumber: nextRoundNumber,
      drawerId: nextDrawerId,
      secondsLeft: MatchConfig.defaultPickSeconds,
      players: resetPlayers,
      eligibleGuesserIds: eligible,
      solvedPlayerIds: const [],
      lastTurnDelta: const {},
      lastWinnerName: '',
      lastPointsAwarded: 0,
      revealedWord: '',
      revealReason: '',
      currentWord: '',
      acceptedAliases: const [],
      hintCategory: '',
      hintLength: 0,
      wordChoices: cappedChoices,
      notice: '选题时间结束后会自动选第一题。',
    );
  }

  /// 画手选词（或选题倒计时结束自动选第一题），进入作画阶段。
  MatchState selectWord(
    int playerId,
    int choiceIndex, {
    bool autoSelected = false,
  }) {
    if (phase != MatchPhase.choosing) return this;
    if (!autoSelected) {
      if (playerId != drawerId ||
          secondsLeft <= 0 ||
          choiceIndex < 0 ||
          choiceIndex >= wordChoices.length) {
        return this;
      }
    } else if (wordChoices.isEmpty) {
      return revealTurn(reason: '题库为空，本题结束');
    }

    final safeIndex = choiceIndex.clamp(0, wordChoices.length - 1);
    final choice = wordChoices[safeIndex];
    final nextUsed = usedWords.contains(choice.word)
        ? usedWords
        : [...usedWords, choice.word];

    return copyWith(
      phase: MatchPhase.drawing,
      secondsLeft: config.drawSeconds,
      currentWord: choice.word,
      acceptedAliases: List<String>.from(choice.aliases),
      hintCategory: choice.category,
      hintLength: choice.word.runes.length,
      wordChoices: const [],
      usedWords: nextUsed,
      notice: autoSelected
          ? '选题时间到，已自动选题。'
          : '猜中后可继续看画。剩余时间越长，得分越高。',
    );
  }

  /// 统一猜词归一化：去除首尾与内部空白并转小写。
  static String normalizeGuess(String raw) {
    return raw.replaceAll(RegExp(r'\s+'), '').toLowerCase();
  }

  bool isGuessCorrect(String guess) {
    final normalized = normalizeGuess(guess);
    if (normalized.isEmpty || currentWord.isEmpty) return false;
    if (normalized == normalizeGuess(currentWord)) return true;
    for (final alias in acceptedAliases) {
      if (normalized == normalizeGuess(alias)) return true;
    }
    return false;
  }

  /// 绘谜风格猜词评估：判断是否猜中、对了几个字、字数是否一致。
  GuessEvaluation evaluateGuess(String guess) {
    final normalized = normalizeGuess(guess);
    final target = normalizeGuess(currentWord);
    if (normalized.isEmpty || target.isEmpty) {
      return const GuessEvaluation(
        isExact: false,
        matchedChars: 0,
        sameLength: false,
      );
    }
    if (isGuessCorrect(guess)) {
      return GuessEvaluation(
        isExact: true,
        matchedChars: target.runes.length,
        sameLength: true,
      );
    }
    final targetChars = target.runes.toSet();
    final guessChars = normalized.runes.toSet();
    final matched = targetChars.intersection(guessChars).length;
    return GuessEvaluation(
      isExact: false,
      matchedChars: matched,
      sameLength: normalized.runes.length == target.runes.length,
    );
  }

  /// 判断是否为「接近答案」的提示（排除 1 字试探和完全命中）。
  bool isCloseGuess(String guess) {
    final normGuess = normalizeGuess(guess);
    if (normGuess.isEmpty || currentWord.isEmpty || isGuessCorrect(guess)) {
      return false;
    }
    final guessRunes = normGuess.runes.toList();
    if (guessRunes.length < 2) return false;

    final targets = <String>[
      normalizeGuess(currentWord),
      ...acceptedAliases.map(normalizeGuess),
    ].where((t) => t.isNotEmpty);

    for (final normTarget in targets) {
      final targetRunes = normTarget.runes.toList();
      if (targetRunes.length >= 2 &&
          _levenshtein(guessRunes, targetRunes) == 1) {
        return true;
      }
      if (targetRunes.length >= 3 &&
          (normTarget.contains(normGuess) || normGuess.contains(normTarget))) {
        return true;
      }
    }
    return false;
  }

  /// 提交猜词并返回包含反馈与得分的结果。
  GuessResult submitGuessWithFeedback(int playerId, String rawGuess) {
    if (phase != MatchPhase.drawing ||
        secondsLeft <= 0 ||
        playerId == drawerId ||
        !eligibleGuesserIds.contains(playerId) ||
        solvedPlayerIds.contains(playerId)) {
      return GuessResult(state: this, feedback: GuessFeedback.ignored);
    }

    final playerIndex = players.indexWhere(
      (p) => p.id == playerId && !p.isSpectator && !p.hasGuessed,
    );
    if (playerIndex < 0) {
      return GuessResult(state: this, feedback: GuessFeedback.ignored);
    }

    if (normalizeGuess(rawGuess).isEmpty) {
      return GuessResult(state: this, feedback: GuessFeedback.ignored);
    }

    if (isGuessCorrect(rawGuess)) {
      final points = calculateGuessPoints(secondsLeft, config.drawSeconds);
      final player = players[playerIndex];
      final updatedPlayers = List<PlayerInfo>.from(players);
      updatedPlayers[playerIndex] = player.copyWith(
        score: player.score + points,
        hasGuessed: true,
      );
      final updatedSolved = [...solvedPlayerIds, playerId];
      final updatedDelta = Map<int, int>.from(lastTurnDelta);
      updatedDelta[playerId] = (updatedDelta[playerId] ?? 0) + points;

      var nextState = copyWith(
        players: updatedPlayers,
        solvedPlayerIds: updatedSolved,
        lastTurnDelta: updatedDelta,
        lastWinnerName: player.name,
        lastPointsAwarded: points,
      );

      final activeIds =
          updatedPlayers.where((p) => !p.isSpectator).map((p) => p.id).toSet();
      final allActiveEligibleSolved = eligibleGuesserIds
          .where(activeIds.contains)
          .every(updatedSolved.contains);
      if (allActiveEligibleSolved) {
        final reason = updatedSolved.length >= eligibleGuesserIds.length
            ? '所有猜词者都猜中了'
            : '本轮猜词结束';
        nextState = nextState.revealTurn(reason: reason);
      }

      return GuessResult(
        state: nextState,
        feedback: GuessFeedback.correct,
        pointsAwarded: points,
      );
    }

    if (isCloseGuess(rawGuess)) {
      return GuessResult(state: this, feedback: GuessFeedback.close);
    }

    return GuessResult(state: this, feedback: GuessFeedback.wrong);
  }

  /// 提交猜词的便捷入口，仅返回更新后的 [MatchState]。
  MatchState submitGuess(int playerId, String rawGuess) {
    return submitGuessWithFeedback(playerId, rawGuess).state;
  }

  /// 结算本回合、计算画手奖励分并进入揭晓阶段。
  MatchState revealTurn({String reason = '时间到'}) {
    if (phase != MatchPhase.choosing && phase != MatchPhase.drawing) {
      return this;
    }

    final updatedPlayers = List<PlayerInfo>.from(players);
    final updatedDelta = Map<int, int>.from(lastTurnDelta);
    final drawerIndex = updatedPlayers.indexWhere(
      (p) => p.id == drawerId && !p.isSpectator,
    );
    if (drawerIndex >= 0 && eligibleGuesserIds.isNotEmpty) {
      final bonus =
          (60.0 * solvedPlayerIds.length / eligibleGuesserIds.length).round();
      if (bonus > 0) {
        final drawer = updatedPlayers[drawerIndex];
        updatedPlayers[drawerIndex] =
            drawer.copyWith(score: drawer.score + bonus);
        updatedDelta[drawerId] = (updatedDelta[drawerId] ?? 0) + bonus;
      }
    }

    final answerText = currentWord;
    final revealNotice =
        answerText.isNotEmpty ? '$reason。题目是「$answerText」。' : reason;

    return copyWith(
      phase: MatchPhase.reveal,
      secondsLeft: MatchConfig.defaultRevealSeconds,
      players: updatedPlayers,
      lastTurnDelta: updatedDelta,
      revealedWord: answerText,
      wordChoices: const [],
      hintLength: 0,
      hintCategory: '',
      revealReason: reason,
      notice: revealNotice,
    );
  }

  /// 每秒推进一次计时并在倒计时归零时自动切换阶段。
  MatchState advanceSecond({
    WordChoicesProvider? choicesProvider,
    List<WordChoice>? nextTurnChoices,
  }) {
    if (phase == MatchPhase.lobby || phase == MatchPhase.results) {
      return this;
    }
    if (secondsLeft > 1) {
      return copyWith(secondsLeft: secondsLeft - 1);
    }

    return switch (phase) {
      MatchPhase.choosing => selectWord(drawerId, 0, autoSelected: true),
      MatchPhase.drawing => revealTurn(reason: '时间到'),
      MatchPhase.reveal => startNextTurn(
          choicesProvider: choicesProvider,
          overrideChoices: nextTurnChoices,
        ),
      MatchPhase.lobby || MatchPhase.results => this,
    };
  }

  /// 处理玩家离开：支持固定题数模式画手接力、画手掉线揭晓、人数不足与全员猜中提前结算。
  MatchState handlePlayerLeave(
    int playerId, {
    WordChoicesProvider? choicesProvider,
    List<WordChoice>? replacementChoices,
  }) {
    final targetIndex = players.indexWhere((p) => p.id == playerId);
    if (targetIndex < 0) return this;

    final wasParticipant = !players[targetIndex].isSpectator;
    final updatedPlayers = List<PlayerInfo>.from(players)
      ..removeAt(targetIndex);

    if (phase == MatchPhase.lobby || phase == MatchPhase.results) {
      return copyWith(players: updatedPlayers);
    }

    final remainingActive = updatedPlayers
        .where((p) => !p.isSpectator)
        .toList()
      ..sort((a, b) => a.id.compareTo(b.id));

    var nextState = copyWith(players: updatedPlayers);

    if (wasParticipant &&
        config.isFixedQuestions &&
        remainingActive.length >= 2 &&
        (phase == MatchPhase.choosing ||
            phase == MatchPhase.drawing ||
            phase == MatchPhase.reveal)) {
      var nextPainter =
          remainingActive.indexWhere((p) => p.id > drawerId);
      if (nextPainter < 0) nextPainter = 0;

      final replaceCurrent =
          phase == MatchPhase.choosing && playerId == drawerId;
      final firstSlot = replaceCurrent ? turnIndex : turnIndex + 1;
      final rebuiltOrder = List<int>.from(turnOrder);
      for (var slot = math.max(0, firstSlot);
          slot < rebuiltOrder.length;
          slot++) {
        rebuiltOrder[slot] =
            remainingActive[nextPainter % remainingActive.length].id;
        nextPainter += 1;
      }

      nextState = nextState.copyWith(turnOrder: rebuiltOrder);

      if (replaceCurrent) {
        return nextState
            .copyWith(turnIndex: turnIndex - 1)
            .startNextTurn(
              choicesProvider: choicesProvider,
              overrideChoices: replacementChoices,
            )
            .copyWith(notice: '原画手已离开，下一位画手接手本题。');
      }
    }

    if (phase == MatchPhase.choosing || phase == MatchPhase.drawing) {
      if (playerId == drawerId) {
        return nextState.revealTurn(reason: '画手已离开，本题结束');
      }
      if (remainingActive.length < 2) {
        return nextState.revealTurn(reason: '剩余玩家不足，本题结束');
      }
      if (phase == MatchPhase.drawing) {
        final activeIds = remainingActive.map((p) => p.id).toSet();
        final allActiveEligibleSolved = nextState.eligibleGuesserIds
            .where(activeIds.contains)
            .every(nextState.solvedPlayerIds.contains);
        if (allActiveEligibleSolved) {
          return nextState.revealTurn(reason: '本轮猜词结束');
        }
      }
    }

    return nextState;
  }

  /// 再来一局：清零分数、将观战玩家转正，并保持 [turnNumber] 单调递增。
  MatchState rematch({
    MatchConfig? newConfig,
    WordChoicesProvider? choicesProvider,
    List<WordChoice>? initialChoices,
  }) {
    if ((phase != MatchPhase.results && phase != MatchPhase.lobby) ||
        players.length < 2) {
      return this;
    }
    return startMatch(
      config: newConfig ?? config,
      choicesProvider: choicesProvider,
      initialChoices: initialChoices,
    );
  }

  /// 按剩余时间比例计算猜词得分（最低 20 分，最高 100 分）。
  static int calculateGuessPoints(int secondsLeft, int totalSeconds) {
    if (totalSeconds <= 0) return 50;
    final ratio = (secondsLeft / totalSeconds).clamp(0.0, 1.0);
    return (20 + (80 * ratio).round()).clamp(20, 100);
  }

  static int _levenshtein(List<int> a, List<int> b) {
    if (a.isEmpty) return b.length;
    if (b.isEmpty) return a.length;
    var prev = List<int>.generate(b.length + 1, (j) => j);
    var curr = List<int>.filled(b.length + 1, 0);
    for (var i = 1; i <= a.length; i++) {
      curr[0] = i;
      for (var j = 1; j <= b.length; j++) {
        final cost = a[i - 1] == b[j - 1] ? 0 : 1;
        final deletion = prev[j] + 1;
        final insertion = curr[j - 1] + 1;
        final substitution = prev[j - 1] + cost;
        curr[j] = math.min(math.min(deletion, insertion), substitution);
      }
      final tmp = prev;
      prev = curr;
      curr = tmp;
    }
    return prev[b.length];
  }
}

bool _listEquals<T>(List<T> a, List<T> b) {
  if (identical(a, b)) return true;
  if (a.length != b.length) return false;
  for (var i = 0; i < a.length; i++) {
    if (a[i] != b[i]) return false;
  }
  return true;
}
