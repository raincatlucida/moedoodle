import 'package:flutter/material.dart';

class ArtworkItem {
  const ArtworkItem(this.assetPath, this.credit);

  final String assetPath;
  final String credit;
}

class AppTheme {
  static const Color background = Color(0xFF0C111C);
  static const Color surface = Color(0xFF141B29);
  static const Color surfaceElevated = Color(0xFF1C2638);
  static const Color border = Color(0xFF2B3952);
  static const Color accent = Color(0xFF59D6C1);
  static const Color textPrimary = Color(0xFFE9EFFC);
  static const Color textSecondary = Color(0xFF9FB0CC);

  static const List<Color> palette = [
    Color(0xFFE9EFFC),
    Color(0xFFFF827E),
    Color(0xFF67DFBD),
    Color(0xFF8EB6FF),
    Color(0xFFFFD486),
    Color(0xFFC9A7FF),
    Color(0xFF70D8EC),
    Color(0xFFF49AC0),
  ];

  static const List<ArtworkItem> artworks = [
    ArtworkItem('assets/monet-water-lilies-1906.jpg', '克劳德·莫奈 / 《睡莲》 / 1906'),
    ArtworkItem('assets/van-gogh-starry-night.jpg', '文森特·梵高 / 《星夜》 / 1889'),
    ArtworkItem('assets/hokusai-great-wave.jpg', '葛饰北斋 / 《神奈川冲浪里》 / 约 1830–32'),
    ArtworkItem('assets/cezanne-mont-sainte-victoire.jpg', '保罗·塞尚 / 《圣维克多山》 / 1882–85'),
    ArtworkItem('assets/hiroshige-sudden-shower.jpg', '歌川广重 / 《庄野·白雨》 / 约 1833–34'),
    ArtworkItem('assets/van-gogh-wheat-field.jpg', '文森特·梵高 / 《麦田与柏树》 / 1889'),
    ArtworkItem('assets/hiroshige-ohashi.jpg', '歌川广重 / 《大桥安宅骤雨》 / 1857'),
    ArtworkItem('assets/homer-gulf-stream.jpg', '温斯洛·霍默 / 《墨西哥湾流》 / 1899'),
    ArtworkItem('assets/turner-venice.jpg', '威廉·特纳 / 《眺望威尼斯》 / 约 1835'),
    ArtworkItem('assets/degas-woman-flowers.jpg', '埃德加·德加 / 《坐在花瓶旁的女子》 / 1865'),
    ArtworkItem('assets/renoir-charpentier.jpg', '雷诺阿 / 《夏庞蒂埃夫人》 / 1878'),
    ArtworkItem('assets/cezanne-apples-primroses.jpg', '保罗·塞尚 / 《苹果与报春花静物》 / 约 1890'),
  ];

  static ThemeData buildTheme() {
    final colorScheme = ColorScheme.fromSeed(
      seedColor: const Color(0xFF3482FF), // HyperOS Blue
      brightness: Brightness.dark,
      surface: const Color(0xFF12151C),
    );
    return ThemeData(
      useMaterial3: true,
      brightness: Brightness.dark,
      colorScheme: colorScheme,
      scaffoldBackgroundColor: const Color(0xFF0A0C10),
      cardTheme: CardThemeData(
        color: const Color(0xCC1B1F2A),
        elevation: 0,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(28),
          side: BorderSide(color: Colors.white.withValues(alpha: 0.10)),
        ),
      ),
      dialogTheme: DialogThemeData(
        backgroundColor: const Color(0xFF1C202B),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(28)),
      ),
      inputDecorationTheme: InputDecorationTheme(
        filled: true,
        fillColor: Colors.white.withValues(alpha: 0.08),
        border: OutlineInputBorder(
          borderRadius: BorderRadius.circular(18),
          borderSide: BorderSide.none,
        ),
      ),
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(
          minimumSize: const Size(0, 50),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(18)),
        ),
      ),
      outlinedButtonTheme: OutlinedButtonThemeData(
        style: OutlinedButton.styleFrom(
          minimumSize: const Size(0, 48),
          side: BorderSide(color: Colors.white.withValues(alpha: 0.14)),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(18)),
        ),
      ),
      elevatedButtonTheme: ElevatedButtonThemeData(
        style: ElevatedButton.styleFrom(
          minimumSize: const Size(0, 48),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(18)),
        ),
      ),
    );
  }
}
