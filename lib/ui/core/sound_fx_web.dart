import 'package:web/web.dart' as web;

/// Web Audio API 实时合成提示音，解决浏览器端无声音问题，零外部音频加载延迟。
class SoundFx {
  const SoundFx._();

  static web.AudioContext? _ctx;

  static web.AudioContext? _ensureContext() {
    try {
      _ctx ??= web.AudioContext();
      if (_ctx!.state == 'suspended') {
        _ctx!.resume();
      }
      return _ctx;
    } catch (_) {
      return null;
    }
  }

  static void _playTone(
    double freq,
    double durationSec, {
    double delaySec = 0.0,
    double gainValue = 0.08,
    String wave = 'sine',
  }) {
    final ctx = _ensureContext();
    if (ctx == null) return;
    try {
      final now = ctx.currentTime + delaySec;
      final osc = ctx.createOscillator();
      final gain = ctx.createGain();
      osc.type = wave;
      osc.frequency.setValueAtTime(freq, now);
      gain.gain.setValueAtTime(gainValue, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + durationSec + 0.02);
    } catch (_) {
      // 忽略自动播放策略限制
    }
  }

  static void click({required bool enabled}) {
    if (!enabled) return;
    _playTone(920, 0.045, gainValue: 0.05, wave: 'triangle');
  }

  static void alert({required bool enabled}) {
    if (!enabled) return;
    _playTone(587.33, 0.09, gainValue: 0.07);
    _playTone(783.99, 0.14, delaySec: 0.08, gainValue: 0.07);
  }

  static void success({required bool enabled}) {
    if (!enabled) return;
    _playTone(523.25, 0.09, gainValue: 0.08);
    _playTone(659.25, 0.09, delaySec: 0.07, gainValue: 0.08);
    _playTone(783.99, 0.18, delaySec: 0.14, gainValue: 0.09);
  }

  static void tick({required bool enabled}) {
    if (!enabled) return;
    _playTone(1180, 0.03, gainValue: 0.035, wave: 'square');
  }
}
