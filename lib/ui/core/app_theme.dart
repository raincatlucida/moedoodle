import 'package:flutter/material.dart';

enum CanvasGuideMode {
  none('无辅助线'),
  perspective('一点透视'),
  symmetry('中心对称'),
  thirds('三分构图');

  const CanvasGuideMode(this.label);
  final String label;
}

class ArtworkItem {
  const ArtworkItem(this.assetPath, this.credit);

  final String assetPath;
  final String credit;
}

class AppTheme {
  static final ValueNotifier<bool> darkModeNotifier = ValueNotifier<bool>(true);

  static const List<String> fontFallback = [
    'PingFang SC',
    'Hiragino Sans GB',
    'Microsoft YaHei',
    'Noto Sans CJK SC',
    'sans-serif',
  ];

  // 雨猫蓝（Raincat Blue）+ 英伟达工业风（NVIDIA Bento）配色
  static const Color background = Color(0xFF090B0E);
  static const Color lightBackground = Color(0xFFEDF1F7);
  static const Color lightCanvasBackground = Color(0xFFFFFFFF);
  static const Color lightInkDefault = Color(0xFF101826);
  static const Color surface = Color(0xFF10141B);
  static const Color surfaceElevated = Color(0xFF171D28);
  static const Color border = Color(0xFF252E3D);
  static const Color accent = Color(0xFF1A8CFF); // 雨猫蓝 Raincat Blue
  static const Color accentCyan = Color(0xFF00C2FF);
  static const Color lightAccent = Color(0xFF0066CC);
  static const Color textPrimary = Color(0xFFEAF2FF);
  static const Color textSecondary = Color(0xFF8C9BB2);

  static bool isDark(BuildContext context) =>
      Theme.of(context).brightness == Brightness.dark;

  static Color backgroundOf(BuildContext context) =>
      isDark(context) ? background : lightBackground;

  static Color canvasBgOf(BuildContext context) =>
      isDark(context) ? background : lightCanvasBackground;

  static Color surfaceOf(BuildContext context) =>
      isDark(context) ? surface : const Color(0xFFFFFFFF);

  static Color surfaceElevatedOf(BuildContext context) =>
      isDark(context) ? surfaceElevated : const Color(0xFFEEF2F8);

  static Color borderOf(BuildContext context) =>
      isDark(context) ? border : const Color(0xFFD5DFEC);

  static Color accentOf(BuildContext context) =>
      isDark(context) ? accent : lightAccent;

  static Color textPrimaryOf(BuildContext context) =>
      isDark(context) ? textPrimary : lightInkDefault;

  static Color textSecondaryOf(BuildContext context) =>
      isDark(context) ? textSecondary : const Color(0xFF5A6B84);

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

  static List<Color> paletteFor(Brightness brightness) =>
      brightness == Brightness.dark
          ? palette
          : [
              lightInkDefault,
              ...palette.skip(1),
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

  static ThemeData buildTheme() => buildDarkTheme();

  static ThemeData buildDarkTheme() {
    final colorScheme = ColorScheme.fromSeed(
      seedColor: accent,
      brightness: Brightness.dark,
      primary: accent,
      secondary: accentCyan,
      surface: surface,
    );
    return ThemeData(
      useMaterial3: true,
      brightness: Brightness.dark,
      colorScheme: colorScheme,
      scaffoldBackgroundColor: background,
      textTheme: ThemeData.dark().textTheme.apply(
            fontFamilyFallback: fontFallback,
          ),
      cardTheme: CardThemeData(
        color: surface,
        elevation: 0,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(2),
          side: const BorderSide(color: border),
        ),
      ),
      dialogTheme: DialogThemeData(
        backgroundColor: surface,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(2),
          side: const BorderSide(color: border),
        ),
      ),
      chipTheme: ChipThemeData(
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(2),
          side: const BorderSide(color: border),
        ),
      ),
      inputDecorationTheme: InputDecorationTheme(
        filled: true,
        fillColor: surfaceElevated,
        border: OutlineInputBorder(
          borderRadius: BorderRadius.circular(2),
          borderSide: const BorderSide(color: border),
        ),
        enabledBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(2),
          borderSide: const BorderSide(color: border),
        ),
        focusedBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(2),
          borderSide: const BorderSide(color: accent, width: 1.5),
        ),
      ),
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(
          minimumSize: const Size(0, 46),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(2)),
        ),
      ),
      outlinedButtonTheme: OutlinedButtonThemeData(
        style: OutlinedButton.styleFrom(
          minimumSize: const Size(0, 44),
          side: const BorderSide(color: border),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(2)),
        ),
      ),
      elevatedButtonTheme: ElevatedButtonThemeData(
        style: ElevatedButton.styleFrom(
          minimumSize: const Size(0, 44),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(2)),
        ),
      ),
    );
  }

  static ThemeData buildLightTheme() {
    final colorScheme = ColorScheme.fromSeed(
      seedColor: lightAccent,
      brightness: Brightness.light,
      primary: lightAccent,
      secondary: accent,
      surface: const Color(0xFFFFFFFF),
    );
    return ThemeData(
      useMaterial3: true,
      brightness: Brightness.light,
      colorScheme: colorScheme,
      scaffoldBackgroundColor: lightBackground,
      textTheme: ThemeData.light().textTheme.apply(
            fontFamilyFallback: fontFallback,
          ),
      cardTheme: CardThemeData(
        color: const Color(0xFFFFFFFF),
        elevation: 0,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(2),
          side: const BorderSide(color: Color(0xFFCBD5E1)),
        ),
      ),
      dialogTheme: DialogThemeData(
        backgroundColor: const Color(0xFFFFFFFF),
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(2),
          side: const BorderSide(color: Color(0xFFCBD5E1)),
        ),
      ),
      chipTheme: ChipThemeData(
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(2),
          side: const BorderSide(color: Color(0xFFCBD5E1)),
        ),
      ),
      inputDecorationTheme: InputDecorationTheme(
        filled: true,
        fillColor: const Color(0xFFF8FAFC),
        border: OutlineInputBorder(
          borderRadius: BorderRadius.circular(2),
          borderSide: const BorderSide(color: Color(0xFFCBD5E1)),
        ),
        enabledBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(2),
          borderSide: const BorderSide(color: Color(0xFFCBD5E1)),
        ),
        focusedBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(2),
          borderSide: const BorderSide(color: lightAccent, width: 1.5),
        ),
      ),
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(
          minimumSize: const Size(0, 46),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(2)),
        ),
      ),
      outlinedButtonTheme: OutlinedButtonThemeData(
        style: OutlinedButton.styleFrom(
          minimumSize: const Size(0, 44),
          side: const BorderSide(color: Color(0xFFCBD5E1)),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(2)),
        ),
      ),
      elevatedButtonTheme: ElevatedButtonThemeData(
        style: ElevatedButton.styleFrom(
          minimumSize: const Size(0, 44),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(2)),
        ),
      ),
    );
  }
}
