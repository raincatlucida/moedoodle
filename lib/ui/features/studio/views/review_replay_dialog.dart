import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';

import '../../../../domain/models/stroke.dart';
import '../../../core/app_theme.dart';
import '../../../core/image_exporter.dart';
import 'sketch_canvas.dart';

/// 逐笔逐点可调速矢量复盘回放弹窗（支持 0.5x / 1x / 2x / 4x 播放与进度拖动）。
class ReviewReplayDialog extends StatefulWidget {
  const ReviewReplayDialog({
    super.key,
    required this.title,
    required this.marks,
    this.subtitle = '',
  });

  final String title;
  final String subtitle;
  final List<StrokeMark> marks;

  static List<StrokeMark> decodeMarks(String strokesJson) {
    try {
      final raw = jsonDecode(strokesJson);
      if (raw is! List) return const [];
      return raw
          .whereType<Map<String, dynamic>>()
          .map(StrokeMark.fromJson)
          .toList();
    } catch (_) {
      return const [];
    }
  }

  @override
  State<ReviewReplayDialog> createState() => _ReviewReplayDialogState();
}

class _ReviewReplayDialogState extends State<ReviewReplayDialog> {
  late final int _totalSteps;
  int _currentStep = 0;
  double _speed = 1.0;
  bool _playing = true;
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    _totalSteps = widget.marks.fold<int>(
      0,
      (sum, m) => sum + (m.points.isEmpty ? 1 : m.points.length),
    );
    _currentStep = _totalSteps == 0 ? 0 : 1;
    _restartTimer();
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  void _restartTimer() {
    _timer?.cancel();
    if (!_playing || _totalSteps == 0) return;
    final intervalMs = (36 / _speed).round().clamp(8, 120);
    _timer = Timer.periodic(Duration(milliseconds: intervalMs), (_) {
      if (!mounted) return;
      if (_currentStep >= _totalSteps) {
        _timer?.cancel();
        setState(() => _playing = false);
      } else {
        setState(() => _currentStep++);
      }
    });
  }

  ({
    List<StrokeMark> completed,
    List<Offset> activePoints,
    List<double> activePressures,
    BrushStyle activeStyle,
    Color activeColor,
    double activeWidth,
    double smoothing,
  }) _sliceAtStep(int step) {
    final completed = <StrokeMark>[];
    var remaining = step;
    for (final m in widget.marks) {
      final len = m.points.isEmpty ? 1 : m.points.length;
      if (remaining >= len) {
        completed.add(m);
        remaining -= len;
      } else if (remaining > 0) {
        return (
          completed: completed,
          activePoints: m.points.take(remaining).toList(),
          activePressures: m.pressures.take(remaining).toList(),
          activeStyle: m.style,
          activeColor: m.color,
          activeWidth: m.width,
          smoothing: m.smoothing,
        );
      } else {
        break;
      }
    }
    return (
      completed: completed,
      activePoints: const [],
      activePressures: const [],
      activeStyle: BrushStyle.round,
      activeColor: AppTheme.textPrimary,
      activeWidth: 7,
      smoothing: 0.65,
    );
  }

  @override
  Widget build(BuildContext context) {
    final frame = _sliceAtStep(_currentStep);
    return Dialog(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 580),
        child: Padding(
          padding: const EdgeInsets.all(18),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          widget.title,
                          style: const TextStyle(
                            fontSize: 16,
                            fontWeight: FontWeight.bold,
                          ),
                        ),
                        if (widget.subtitle.isNotEmpty)
                          Text(
                            widget.subtitle,
                            style: const TextStyle(
                              fontSize: 12,
                              color: AppTheme.textSecondary,
                            ),
                          ),
                      ],
                    ),
                  ),
                  IconButton(
                    onPressed: () => Navigator.of(context).pop(),
                    icon: const Icon(Icons.close_rounded),
                  ),
                ],
              ),
              const SizedBox(height: 10),
              SketchCanvas(
                marks: frame.completed,
                activePoints: frame.activePoints,
                activePressures: frame.activePressures,
                activeStyle: frame.activeStyle,
                activeColor: frame.activeColor,
                activeWidth: frame.activeWidth,
                smoothing: frame.smoothing,
                interactive: false,
              ),
              const SizedBox(height: 8),
              if (_totalSteps > 0)
                Slider(
                  value: _currentStep.toDouble().clamp(0, _totalSteps.toDouble()),
                  min: 0,
                  max: _totalSteps.toDouble(),
                  onChanged: (v) {
                    setState(() => _currentStep = v.round());
                  },
                ),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  FilledButton.tonalIcon(
                    onPressed: () {
                      setState(() {
                        if (!_playing && _currentStep >= _totalSteps) {
                          _currentStep = 1;
                        }
                        _playing = !_playing;
                      });
                      _restartTimer();
                    },
                    icon: Icon(
                      _playing ? Icons.pause_rounded : Icons.play_arrow_rounded,
                    ),
                    label: Text(_playing ? '暂停' : '播放'),
                  ),
                  OutlinedButton.icon(
                    onPressed: () {
                      setState(() {
                        _currentStep = _totalSteps == 0 ? 0 : 1;
                        _playing = true;
                      });
                      _restartTimer();
                    },
                    icon: const Icon(Icons.replay_rounded, size: 16),
                    label: const Text('重播'),
                  ),
                  for (final spd in const [0.5, 1.0, 2.0, 4.0])
                    ChoiceChip(
                      label: Text('${spd == spd.roundToDouble() ? spd.toInt() : spd}x'),
                      selected: _speed == spd,
                      onSelected: (_) {
                        setState(() => _speed = spd);
                        _restartTimer();
                      },
                    ),
                  PopupMenuButton<bool>(
                    enabled: widget.marks.isNotEmpty,
                    tooltip: '导出高清 PNG',
                    onSelected: (whiteBg) async {
                      final msg = await ImageExporter.exportPng(
                        widget.marks,
                        whiteBackground: whiteBg,
                        filenamePrefix: 'moewdoodle_${widget.title}',
                      );
                      if (!context.mounted) return;
                      ScaffoldMessenger.of(context).showSnackBar(
                        SnackBar(content: Text(msg)),
                      );
                    },
                    itemBuilder: (_) => const [
                      PopupMenuItem(
                        value: true,
                        child: Text('导出白底 PNG (1600×1200)'),
                      ),
                      PopupMenuItem(
                        value: false,
                        child: Text('导出暗色底 PNG (1600×1200)'),
                      ),
                    ],
                    child: IgnorePointer(
                      child: OutlinedButton.icon(
                        onPressed: widget.marks.isEmpty ? null : () {},
                        icon: const Icon(Icons.download_rounded, size: 16),
                        label: const Text('导出 PNG'),
                      ),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}
