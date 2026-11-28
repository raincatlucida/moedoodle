import 'package:flutter_test/flutter_test.dart';
import 'package:moewdoodle/domain/models/match_state.dart';

List<WordChoice> _sampleChoices(String category, Set<String> usedWords) {
  const pool = [
    WordChoice(word: '猕猴桃', aliases: ['奇异果'], category: '水果'),
    WordChoice(word: '向日葵', aliases: ['太阳花'], category: '植物'),
    WordChoice(word: '小猫咪', aliases: ['猫咪', '小猫'], category: '动物'),
    WordChoice(word: '热气球', aliases: ['气球'], category: '物品'),
    WordChoice(word: '长颈鹿', aliases: [], category: '动物'),
  ];
  return pool.where((c) => !usedWords.contains(c.word)).take(3).toList();
}

void main() {
  group('Defaults & backward compatibility', () {
    test('const constructors, config helpers, and lobby isGuessCorrect work', () {
      const state = MatchState(
        currentWord: '猕猴桃',
        acceptedAliases: ['奇异果'],
      );
      expect(state.phase, MatchPhase.lobby);
      expect(state.turnIndex, -1);
      expect(state.config, const MatchConfig());
      expect(state.isGuessCorrect(' 猕猴桃 '), isTrue);
      expect(state.isGuessCorrect('奇异果'), isTrue);
      expect(state.isGuessCorrect('苹果'), isFalse);

      const player = PlayerInfo(id: 1, name: '房主', isHost: true);
      expect(player.score, 0);
      expect(player.hasGuessed, isFalse);
      expect(player.isSpectator, isFalse);

      const cfg = MatchConfig();
      expect(cfg.isFixedQuestions, isFalse);
      expect(cfg.totalTurnsFor(3), 6);
      expect(cfg.copyWith(questions: 4).isFixedQuestions, isTrue);
      expect(cfg.copyWith(questions: 4).totalTurnsFor(3), 4);
      expect(
        MatchConfig.isValidRule(rounds: 2, drawSeconds: 75, questions: 0),
        isTrue,
      );
      expect(
        MatchConfig.isValidRule(rounds: 9, drawSeconds: 75, questions: 0),
        isFalse,
      );
    });
  });

  group('JSON serialization & spoiler-safe projection', () {
    test('full toJson and fromJson round-trip preserves all fields', () {
      const state = MatchState(
        phase: MatchPhase.drawing,
        roundNumber: 2,
        turnNumber: 4,
        drawerId: 1,
        secondsLeft: 42,
        currentWord: '小猫咪',
        acceptedAliases: ['猫咪'],
        hintCategory: '动物',
        players: [
          PlayerInfo(id: 1, name: '甲', score: 60, isHost: true),
          PlayerInfo(id: 2, name: '乙', score: 85, hasGuessed: true),
          PlayerInfo(id: 3, name: '丙', isSpectator: true),
        ],
        config: MatchConfig(
          rounds: 3,
          questions: 10,
          drawSeconds: 45,
          category: '动物',
          maxPlayers: 6,
        ),
        turnOrder: [1, 2, 1, 2],
        turnIndex: 3,
        totalTurns: 4,
        playersPerRound: 2,
        wordChoices: [
          WordChoice(word: '苹果', aliases: ['红苹果'], category: '水果'),
        ],
        hintLength: 3,
        revealedWord: '',
        eligibleGuesserIds: [2],
        solvedPlayerIds: [2],
        lastTurnDelta: {1: 60, 2: 85},
        lastWinnerName: '乙',
        lastPointsAwarded: 85,
        usedWords: ['猕猴桃', '小猫咪'],
        notice: '猜中后可继续看画',
        revealReason: '',
      );

      final decoded = MatchState.fromJson(state.toJson());
      expect(decoded.phase, MatchPhase.drawing);
      expect(decoded.roundNumber, 2);
      expect(decoded.turnNumber, 4);
      expect(decoded.currentWord, '小猫咪');
      expect(decoded.acceptedAliases, equals(['猫咪']));
      expect(decoded.config, equals(state.config));
      expect(decoded.turnOrder, equals([1, 2, 1, 2]));
      expect(decoded.wordChoices, equals(state.wordChoices));
      expect(decoded.lastTurnDelta, equals({1: 60, 2: 85}));
      expect(decoded.usedWords, equals(['猕猴桃', '小猫咪']));
      expect(decoded.players.last.isSpectator, isTrue);
    });

    test('toPublicJson strips secret fields during choosing and drawing', () {
      final choosingState = const MatchState(
        players: [
          PlayerInfo(id: 1, name: '甲', isHost: true),
          PlayerInfo(id: 2, name: '乙'),
        ],
      ).startMatch(choicesProvider: _sampleChoices);

      final choosingJson = choosingState.toPublicJson();
      expect(choosingJson.containsKey('currentWord'), isFalse);
      expect(choosingJson.containsKey('wordChoices'), isFalse);
      expect(choosingJson.containsKey('acceptedAliases'), isFalse);
      expect(choosingJson.containsKey('usedWords'), isFalse);
      expect(choosingJson.containsKey('revealedWord'), isFalse);
      expect(choosingJson['hintLength'], 0);
      expect(choosingJson['hintCategory'], '');

      final drawingState = choosingState.selectWord(1, 0);
      final drawingJson = drawingState.toPublicJson();
      expect(drawingJson.containsKey('currentWord'), isFalse);
      expect(drawingJson.containsKey('wordChoices'), isFalse);
      expect(drawingJson.containsKey('acceptedAliases'), isFalse);
      expect(drawingJson.containsKey('usedWords'), isFalse);
      expect(drawingJson.containsKey('revealedWord'), isFalse);
      expect(drawingJson['hintLength'], 3);
      expect(drawingJson['hintCategory'], '水果');

      final publicClient = MatchState.fromPublicJson(drawingJson);
      expect(publicClient.currentWord, isEmpty);
      expect(publicClient.wordChoices, isEmpty);
      expect(publicClient.acceptedAliases, isEmpty);
      expect(publicClient.usedWords, isEmpty);
      expect(publicClient.revealedWord, isEmpty);
      expect(publicClient.hintLength, 3);
      expect(publicClient.hintCategory, '水果');
    });

    test('toPublicJson exposes revealedWord only during reveal phase', () {
      final drawing = const MatchState(
        players: [
          PlayerInfo(id: 1, name: '甲', isHost: true),
          PlayerInfo(id: 2, name: '乙'),
        ],
      ).startMatch(choicesProvider: _sampleChoices).selectWord(1, 0);

      final revealed = drawing.revealTurn(reason: '时间到');
      final revealJson = revealed.toPublicJson();
      expect(revealJson.containsKey('currentWord'), isFalse);
      expect(revealJson.containsKey('acceptedAliases'), isFalse);
      expect(revealJson['revealedWord'], '猕猴桃');
      expect(revealJson['hintLength'], 0);
      expect(revealJson['hintCategory'], '');

      final clientReveal = MatchState.fromPublicJson(revealJson);
      expect(clientReveal.revealedWord, '猕猴桃');
      expect(clientReveal.currentWord, isEmpty);
    });
  });

  group('Match setup & turn/round rotation', () {
    test('stays in lobby when fewer than 2 players', () {
      const lobby = MatchState(
        players: [PlayerInfo(id: 1, name: '甲', isHost: true)],
      );
      final started = lobby.startMatch(choicesProvider: _sampleChoices);
      expect(started.phase, MatchPhase.lobby);
      expect(started.notice, contains('2'));
    });

    test('sorts unsorted player IDs and rotates rounds correctly', () {
      const lobby = MatchState(
        players: [
          PlayerInfo(id: 9, name: '乙'),
          PlayerInfo(id: 1, name: '甲', isHost: true),
          PlayerInfo(id: 5, name: '丙'),
        ],
      );
      final started = lobby.startMatch(
        config: const MatchConfig(rounds: 2, drawSeconds: 45),
        choicesProvider: _sampleChoices,
      );
      expect(started.phase, MatchPhase.choosing);
      expect(started.totalTurns, 6);
      expect(started.turnOrder, equals([1, 5, 9, 1, 5, 9]));
      expect(started.drawerId, 1);
      expect(started.roundNumber, 1);
      expect(started.turnNumber, 1);

      var state = started;
      for (var t = 0; t < 3; t++) {
        state = state.selectWord(state.drawerId, 0);
        state = state.revealTurn();
        state = state.startNextTurn(choicesProvider: _sampleChoices);
      }
      expect(state.phase, MatchPhase.choosing);
      expect(state.turnIndex, 3);
      expect(state.roundNumber, 2);
      expect(state.drawerId, 1);
    });

    test('fixed questions mode sets exact totalTurns and cyclic turnOrder', () {
      const lobby = MatchState(
        players: [
          PlayerInfo(id: 1, name: '甲', isHost: true),
          PlayerInfo(id: 2, name: '乙'),
          PlayerInfo(id: 3, name: '丙'),
        ],
      );
      final started = lobby.startMatch(
        config: const MatchConfig(questions: 4),
        choicesProvider: _sampleChoices,
      );
      expect(started.totalTurns, 4);
      expect(started.turnOrder, equals([1, 2, 3, 1]));
    });
  });

  group('Choosing & drawing transitions', () {
    test('rejects invalid selectWord calls and ticks down to auto-select', () {
      final choosing = const MatchState(
        players: [
          PlayerInfo(id: 1, name: '甲', isHost: true),
          PlayerInfo(id: 2, name: '乙'),
        ],
      ).startMatch(choicesProvider: _sampleChoices);

      // Guesser cannot select word.
      final guesserAttempt = choosing.selectWord(2, 0);
      expect(guesserAttempt.phase, MatchPhase.choosing);

      // Drawer cannot select when timer is already 0.
      final expired = choosing.copyWith(secondsLeft: 0).selectWord(1, 0);
      expect(expired.phase, MatchPhase.choosing);

      // Tick 12s down to 1s, then final advanceSecond auto-selects index 0.
      var state = choosing;
      for (var i = 0; i < 11; i++) {
        state = state.advanceSecond();
        expect(state.phase, MatchPhase.choosing);
      }
      expect(state.secondsLeft, 1);
      state = state.advanceSecond();
      expect(state.phase, MatchPhase.drawing);
      expect(state.currentWord, '猕猴桃');
      expect(state.hintLength, 3);
      expect(state.hintCategory, '水果');
      expect(state.secondsLeft, 75);
      expect(state.notice.contains('猕猴桃'), isFalse);
    });

    test('auto-select with empty wordChoices reveals cleanly', () {
      final choosingEmpty = const MatchState(
        players: [
          PlayerInfo(id: 1, name: '甲', isHost: true),
          PlayerInfo(id: 2, name: '乙'),
        ],
      ).startMatch(initialChoices: const []);

      var state = choosingEmpty;
      for (var i = 0; i < 12; i++) {
        state = state.advanceSecond();
      }
      expect(state.phase, MatchPhase.reveal);
      expect(state.revealReason, contains('题库为空'));
    });
  });

  group('Guessing, scoring, close guess & early reveal', () {
    test('normalizes whitespace/case/aliases and blocks drawer, duplicate, and expired guesses', () {
      final drawing = const MatchState(
        players: [
          PlayerInfo(id: 1, name: '甲', isHost: true),
          PlayerInfo(id: 2, name: '乙'),
          PlayerInfo(id: 3, name: '丙'),
        ],
      )
          .startMatch(
            config: const MatchConfig(drawSeconds: 100),
            choicesProvider: _sampleChoices,
          )
          .selectWord(1, 0); // 猕猴桃 / 奇异果

      // Drawer ignored
      final drawerRes = drawing.submitGuessWithFeedback(1, '猕猴桃');
      expect(drawerRes.feedback, GuessFeedback.ignored);

      // Guesser 2 solves via alias with whitespace at full time -> 100 points
      final solve2 = drawing.submitGuessWithFeedback(2, '  奇 异 果 ');
      expect(solve2.feedback, GuessFeedback.correct);
      expect(solve2.pointsAwarded, 100);
      expect(solve2.state.phase, MatchPhase.drawing);
      expect(solve2.state.lastWinnerName, '乙');

      // Duplicate solve ignored
      final dup2 = solve2.state.submitGuessWithFeedback(2, '猕猴桃');
      expect(dup2.feedback, GuessFeedback.ignored);

      // Expired timer ignored
      final expired =
          solve2.state.copyWith(secondsLeft: 0).submitGuessWithFeedback(3, '猕猴桃');
      expect(expired.feedback, GuessFeedback.ignored);

      // Half time gives 60 points, triggers early reveal & drawer bonus
      final halfTimeState = solve2.state.copyWith(secondsLeft: 50);
      final solve3 = halfTimeState.submitGuessWithFeedback(3, '猕猴桃');
      expect(solve3.feedback, GuessFeedback.correct);
      expect(solve3.pointsAwarded, 60);
      expect(solve3.state.phase, MatchPhase.reveal);
      expect(solve3.state.revealedWord, '猕猴桃');
      expect(solve3.state.revealReason, '所有猜词者都猜中了');

      // Drawer bonus = round(60 * 2 / 2) = 60
      final drawer = solve3.state.players.firstWhere((p) => p.id == 1);
      expect(drawer.score, 60);
      expect(solve3.state.lastTurnDelta[1], 60);
    });

    test('calculateGuessPoints bounds and isCloseGuess behavior', () {
      expect(MatchState.calculateGuessPoints(75, 75), 100);
      expect(MatchState.calculateGuessPoints(0, 75), 20);
      expect(MatchState.calculateGuessPoints(38, 75), inInclusiveRange(55, 65));

      const state = MatchState(
        phase: MatchPhase.drawing,
        currentWord: '小猫咪',
        acceptedAliases: ['奇异果'],
      );
      expect(state.isCloseGuess('小猫'), isTrue);
      expect(state.isCloseGuess('大猫咪'), isTrue);
      expect(state.isCloseGuess('猫'), isFalse); // blocks 1-char fishing
      expect(state.isCloseGuess('小猫咪'), isFalse); // exact match not close
      expect(state.isCloseGuess('宇宙飞船'), isFalse);
    });
  });

  group('Departure edge cases', () {
    test('2-player departure triggers reveal then results after 5s', () {
      final drawing = const MatchState(
        players: [
          PlayerInfo(id: 1, name: '甲', isHost: true),
          PlayerInfo(id: 2, name: '乙'),
        ],
      ).startMatch(choicesProvider: _sampleChoices).selectWord(1, 0);

      var state = drawing.handlePlayerLeave(2);
      expect(state.phase, MatchPhase.reveal);
      expect(state.revealReason, contains('剩余玩家不足'));

      for (var i = 0; i < 5; i++) {
        state = state.advanceSecond();
      }
      expect(state.phase, MatchPhase.results);
      expect(state.notice, contains('玩家不足'));
    });

    test('drawer departure during drawing gives 0 bonus and continues match with 2 remaining', () {
      final drawing = const MatchState(
        players: [
          PlayerInfo(id: 1, name: '甲', isHost: true),
          PlayerInfo(id: 2, name: '乙'),
          PlayerInfo(id: 3, name: '丙'),
        ],
      ).startMatch(choicesProvider: _sampleChoices).selectWord(1, 0);

      final solvedBy2 = drawing.submitGuess(2, '猕猴桃');
      final afterDrawerLeft = solvedBy2.handlePlayerLeave(1);

      expect(afterDrawerLeft.phase, MatchPhase.reveal);
      expect(afterDrawerLeft.revealReason, contains('画手已离开'));
      expect(afterDrawerLeft.revealedWord, '猕猴桃');
      expect(afterDrawerLeft.players.any((p) => p.id == 1), isFalse);
      expect(afterDrawerLeft.lastTurnDelta.containsKey(1), isFalse);

      var next = afterDrawerLeft;
      for (var i = 0; i < 5; i++) {
        next = next.advanceSecond(choicesProvider: _sampleChoices);
      }
      expect(next.phase, MatchPhase.choosing);
      expect(next.drawerId, 2);
    });

    test('choosing drawer leave in fixed questions=4 rebuilds order and restarts turn', () {
      final choosing = const MatchState(
        players: [
          PlayerInfo(id: 1, name: '甲', isHost: true),
          PlayerInfo(id: 2, name: '乙'),
          PlayerInfo(id: 3, name: '丙'),
        ],
      ).startMatch(
        config: const MatchConfig(questions: 4),
        choicesProvider: _sampleChoices,
      );

      expect(choosing.turnOrder, equals([1, 2, 3, 1]));
      expect(choosing.turnIndex, 0);
      expect(choosing.turnNumber, 1);

      final handedOff = choosing
          .copyWith(secondsLeft: 3)
          .handlePlayerLeave(1, choicesProvider: _sampleChoices);
      expect(handedOff.phase, MatchPhase.choosing);
      expect(handedOff.turnIndex, 0);
      expect(handedOff.turnOrder, equals([2, 3, 2, 3]));
      expect(handedOff.drawerId, 2);
      expect(handedOff.turnNumber, 2);
      expect(handedOff.secondsLeft, 12);
      expect(handedOff.notice, contains('原画手已离开'));
    });

    test('guesser leave when remaining eligible guessers all solved triggers reveal and preserves drawer credit', () {
      final drawing = const MatchState(
        players: [
          PlayerInfo(id: 1, name: '甲', isHost: true),
          PlayerInfo(id: 2, name: '乙'),
          PlayerInfo(id: 3, name: '丙'),
        ],
      ).startMatch(choicesProvider: _sampleChoices).selectWord(1, 0);

      // Player 2 solves, then leaves; Player 3 hasn't solved yet -> stays drawing.
      final solvedBy2 = drawing.submitGuess(2, '猕猴桃');
      final after2Left = solvedBy2.handlePlayerLeave(2);
      expect(after2Left.phase, MatchPhase.drawing);
      expect(after2Left.solvedPlayerIds, equals([2]));

      // Now if Player 3 also leaves, remaining < 2 -> reveal.
      // Instead test: Player 2 solves, Player 3 (unsolved) leaves -> remaining active eligible [2] all solved -> early reveal!
      final after3Left = solvedBy2.handlePlayerLeave(3);
      expect(after3Left.phase, MatchPhase.reveal);
      expect(after3Left.revealReason, '本轮猜词结束');
      // Drawer bonus counts solved(2) out of original eligible(2,3): round(60 * 1 / 2) = 30
      final drawer = after3Left.players.firstWhere((p) => p.id == 1);
      expect(drawer.score, 30);
    });
  });

  group('Rematch', () {
    test('resets scores, promotes spectators, preserves monotonic turnNumber, and applies newConfig', () {
      var state = const MatchState(
        players: [
          PlayerInfo(id: 1, name: '甲', isHost: true),
          PlayerInfo(id: 2, name: '乙'),
        ],
      ).startMatch(
        config: const MatchConfig(questions: 2),
        choicesProvider: _sampleChoices,
      );

      // Complete 2 turns to reach results.
      for (var t = 0; t < 2; t++) {
        state = state.selectWord(state.drawerId, 0);
        final guesserId = state.drawerId == 1 ? 2 : 1;
        state = state.submitGuess(guesserId, state.currentWord);
        for (var i = 0; i < 5; i++) {
          state = state.advanceSecond(choicesProvider: _sampleChoices);
        }
      }
      expect(state.phase, MatchPhase.results);
      expect(state.turnNumber, 2);

      // Add a spectator before rematch.
      final withSpectator = state.copyWith(
        players: [
          ...state.players,
          const PlayerInfo(id: 3, name: '丙', isSpectator: true),
        ],
      );

      final rematched = withSpectator.rematch(
        newConfig: const MatchConfig(questions: 4, drawSeconds: 45),
        choicesProvider: _sampleChoices,
      );
      expect(rematched.phase, MatchPhase.choosing);
      expect(rematched.turnNumber, 3);
      expect(rematched.config.drawSeconds, 45);
      expect(rematched.totalTurns, 4);
      expect(rematched.turnOrder, equals([1, 2, 3, 1]));
      for (final p in rematched.players) {
        expect(p.score, 0);
        expect(p.hasGuessed, isFalse);
        expect(p.isSpectator, isFalse);
      }
    });
  });
}
