import 'package:web/web.dart' as web;

/// Web 端循环播放极低音量空白 WAV，防止浏览器切后台或休眠时被挂起清理。
class WebKeepAlive {
  const WebKeepAlive._();

  static bool _started = false;
  static web.HTMLAudioElement? _audio;

  // 1 秒 8kHz 单声道 8-bit 静音 WAV 的 Base64 Data URI。
  static const String _silentWavDataUri =
      'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=';

  static void ensureActive() {
    if (_started && _audio != null) return;
    try {
      final audio = web.HTMLAudioElement()
        ..src = _silentWavDataUri
        ..loop = true
        ..volume = 0.001;
      audio.play();
      _audio = audio;
      _started = true;
    } catch (_) {
      // 忽略浏览器首次自动播放策略限制，下次用户手势会再次尝试。
      _audio = null;
    }
  }
}
