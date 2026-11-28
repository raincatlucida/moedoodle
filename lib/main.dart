import 'package:flutter/material.dart';

import 'data/repositories/brush_settings_repository.dart';
import 'data/repositories/review_history_repository.dart';
import 'data/repositories/word_bank_repository.dart';
import 'data/services/cloud_match_service.dart';
import 'data/services/ipv4_match_service.dart';
import 'ui/core/app_theme.dart';
import 'ui/features/home/views/home_page.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(MoewDoodleApp());
}

class MoewDoodleApp extends StatelessWidget {
  MoewDoodleApp({
    super.key,
    WordBankRepository? wordBank,
    BrushSettingsRepository? settingsRepo,
    ReviewHistoryRepository? historyRepo,
    Ipv4MatchService? matchService,
    CloudMatchService? cloudService,
  })  : wordBank = wordBank ?? WordBankRepository(),
        settingsRepo = settingsRepo ?? BrushSettingsRepository(),
        historyRepo = historyRepo ?? ReviewHistoryRepository(),
        matchService = matchService ?? Ipv4MatchService(),
        cloudService = cloudService ?? CloudMatchService();

  final WordBankRepository wordBank;
  final BrushSettingsRepository settingsRepo;
  final ReviewHistoryRepository historyRepo;
  final Ipv4MatchService matchService;
  final CloudMatchService cloudService;

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: '喵朵朵 MoewDoodle',
      debugShowCheckedModeBanner: false,
      theme: AppTheme.buildTheme(),
      home: HomePage(
        wordBank: wordBank,
        settingsRepo: settingsRepo,
        historyRepo: historyRepo,
        matchService: matchService,
        cloudService: cloudService,
      ),
    );
  }
}
