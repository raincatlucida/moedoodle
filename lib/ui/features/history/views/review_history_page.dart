import 'dart:convert';

import 'package:flutter/material.dart';

import '../../../../data/repositories/review_history_repository.dart';
import '../../../../data/services/cloud_match_service.dart';
import '../../../../domain/models/review_session.dart';
import '../../../../domain/models/stroke.dart';
import '../../../core/app_theme.dart';
import '../../../core/sound_fx.dart';
import '../../studio/views/review_replay_dialog.dart';

/// 独立复盘历史页面（支持本地 + 云端精选分页懒加载）。
class ReviewHistoryPage extends StatefulWidget {
  const ReviewHistoryPage({
    super.key,
    required this.historyRepo,
    required this.cloudService,
    required this.onOpenSavedReview,
    this.soundEnabled = true,
  });

  final ReviewHistoryRepository historyRepo;
  final CloudMatchService cloudService;
  final Future<void> Function(ReviewSession session) onOpenSavedReview;
  final bool soundEnabled;

  @override
  State<ReviewHistoryPage> createState() => _ReviewHistoryPageState();
}

class _ReviewHistoryPageState extends State<ReviewHistoryPage> {
  static const int _pageSize = 12;

  final ScrollController _scrollCtrl = ScrollController();
  List<ReviewSession> _allLocal = const [];
  List<CloudReviewItem> _cloudFeatured = const [];
  int _visibleCount = _pageSize;
  String _filter = 'all'; // all | local | featured
  bool _loading = true;

  @override
  void initState() {
    super.initState();
    _scrollCtrl.addListener(_onScroll);
    _loadInitial();
  }

  @override
  void dispose() {
    _scrollCtrl.dispose();
    super.dispose();
  }

  void _onScroll() {
    if (_scrollCtrl.position.pixels >=
        _scrollCtrl.position.maxScrollExtent - 160) {
      if (_visibleCount < _filteredCount) {
        setState(() {
          _visibleCount = (_visibleCount + _pageSize).clamp(0, _filteredCount);
        });
      }
    }
  }

  int get _filteredCount {
    if (_filter == 'local') return _allLocal.length;
    if (_filter == 'featured') return _cloudFeatured.length;
    return _allLocal.length + _cloudFeatured.length;
  }

  Future<void> _loadInitial() async {
    setState(() => _loading = true);
    final local = await widget.historyRepo.listSessions();
    List<CloudReviewItem> featured = const [];
    try {
      final feed = await widget.cloudService.fetchHomeFeed();
      featured = feed.featuredArtworks;
    } catch (_) {}
    if (!mounted) return;
    setState(() {
      _allLocal = local;
      _cloudFeatured = featured;
      _visibleCount = _pageSize.clamp(0, _filteredCount);
      _loading = false;
    });
  }

  Future<void> _openLocal(ReviewSession session) async {
    SoundFx.click(enabled: widget.soundEnabled);
    await widget.onOpenSavedReview(session);
    _loadInitial();
  }

  Future<void> _openCloudReplay(CloudReviewItem item) async {
    SoundFx.click(enabled: widget.soundEnabled);
    final rawList = (jsonDecode(item.strokesJson) as List?) ?? const [];
    final marks = rawList
        .whereType<Map<String, dynamic>>()
        .map(StrokeMark.fromJson)
        .toList();
    if (!mounted) return;
    await showDialog<void>(
      context: context,
      builder: (_) => ReviewReplayDialog(
        title: item.word,
        subtitle: '画师：${item.author} · 云端精选回放',
        marks: marks,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final bg = AppTheme.backgroundOf(context);
    final surface = AppTheme.surfaceOf(context);
    final border = AppTheme.borderOf(context);
    final accent = AppTheme.accentOf(context);
    final textPrimary = AppTheme.textPrimaryOf(context);
    final textSecondary = AppTheme.textSecondaryOf(context);

    final combined = <_HistoryEntry>[
      if (_filter != 'featured')
        for (final s in _allLocal) _HistoryEntry.local(s),
      if (_filter != 'local')
        for (final c in _cloudFeatured) _HistoryEntry.cloud(c),
    ];
    final shown = combined.take(_visibleCount).toList();

    return Scaffold(
      backgroundColor: bg,
      appBar: AppBar(
        backgroundColor: surface,
        elevation: 0,
        shape: Border(bottom: BorderSide(color: border)),
        title: Row(
          children: [
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
              decoration: BoxDecoration(
                color: accent.withValues(alpha: 0.16),
                border: Border.all(color: accent),
              ),
              child: Text(
                'ARCHIVE',
                style: TextStyle(
                  fontFamily: 'monospace',
                  fontSize: 10,
                  fontWeight: FontWeight.w700,
                  color: accent,
                ),
              ),
            ),
            const SizedBox(width: 10),
            const Text('复盘历史档案'),
          ],
        ),
        actions: [
          IconButton(
            tooltip: '刷新',
            icon: const Icon(Icons.refresh_rounded),
            onPressed: _loadInitial,
          ),
        ],
      ),
      body: Column(
        children: [
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
            decoration: BoxDecoration(
              color: surface,
              border: Border(bottom: BorderSide(color: border)),
            ),
            child: Row(
              children: [
                for (final item in const [
                  ('all', '全部记录'),
                  ('local', '本机复盘'),
                  ('featured', '云端精选'),
                ])
                  Padding(
                    padding: const EdgeInsets.only(right: 8),
                    child: ChoiceChip(
                      shape: const RoundedRectangleBorder(),
                      label: Text(item.$2),
                      selected: _filter == item.$1,
                      onSelected: (_) {
                        SoundFx.click(enabled: widget.soundEnabled);
                        setState(() {
                          _filter = item.$1;
                          _visibleCount = _pageSize.clamp(0, _filteredCount);
                        });
                      },
                    ),
                  ),
                const Spacer(),
                Text(
                  '已加载 ${shown.length} / ${combined.length}',
                  style: TextStyle(
                    fontFamily: 'monospace',
                    fontSize: 12,
                    color: textSecondary,
                  ),
                ),
              ],
            ),
          ),
          Expanded(
            child: _loading
                ? const Center(child: CircularProgressIndicator())
                : shown.isEmpty
                    ? Center(
                        child: Text(
                          '暂无复盘记录，完成练习或对局后将自动归档',
                          style: TextStyle(color: textSecondary),
                        ),
                      )
                    : ListView.builder(
                        controller: _scrollCtrl,
                        padding: const EdgeInsets.all(16),
                        itemCount: shown.length +
                            (shown.length < combined.length ? 1 : 0),
                        itemBuilder: (context, index) {
                          if (index >= shown.length) {
                            return Padding(
                              padding: const EdgeInsets.symmetric(vertical: 16),
                              child: Center(
                                child: OutlinedButton(
                                  onPressed: () => setState(() {
                                    _visibleCount = (_visibleCount + _pageSize)
                                        .clamp(0, combined.length);
                                  }),
                                  child: const Text('加载更多记录'),
                                ),
                              ),
                            );
                          }
                          final entry = shown[index];
                          if (entry.local != null) {
                            final s = entry.local!;
                            return Container(
                              margin: const EdgeInsets.only(bottom: 10),
                              decoration: BoxDecoration(
                                color: surface,
                                border: Border.all(color: border),
                              ),
                              child: ListTile(
                                leading: Icon(Icons.brush_rounded, color: accent),
                                title: Text(
                                  s.title,
                                  style: TextStyle(
                                    color: textPrimary,
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                                subtitle: Text(
                                  '本机复盘 · ${s.records.length} 幅画作 · ${s.mode}',
                                  style: TextStyle(
                                    fontSize: 12,
                                    color: textSecondary,
                                  ),
                                ),
                                trailing: Row(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    IconButton(
                                      tooltip: '删除',
                                      icon: const Icon(
                                          Icons.delete_outline_rounded),
                                      onPressed: () async {
                                        await widget.historyRepo
                                            .deleteSession(s.id);
                                        _loadInitial();
                                      },
                                    ),
                                    FilledButton(
                                      onPressed: () => _openLocal(s),
                                      child: const Text('查看回放'),
                                    ),
                                  ],
                                ),
                              ),
                            );
                          }
                          final c = entry.cloud!;
                          return Container(
                            margin: const EdgeInsets.only(bottom: 10),
                            decoration: BoxDecoration(
                              color: surface,
                              border: Border.all(color: border),
                            ),
                            child: ListTile(
                              leading: const Icon(
                                Icons.star_rounded,
                                color: Colors.amber,
                              ),
                              title: Text(
                                c.word,
                                style: TextStyle(
                                  color: textPrimary,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                              subtitle: Text(
                                '云端精选 · 画师：${c.author}',
                                style: TextStyle(
                                  fontSize: 12,
                                  color: textSecondary,
                                ),
                              ),
                              trailing: FilledButton.tonal(
                                onPressed: () => _openCloudReplay(c),
                                child: const Text('一笔一画回放'),
                              ),
                            ),
                          );
                        },
                      ),
          ),
        ],
      ),
    );
  }
}

class _HistoryEntry {
  const _HistoryEntry.local(this.local) : cloud = null;
  const _HistoryEntry.cloud(this.cloud) : local = null;

  final ReviewSession? local;
  final CloudReviewItem? cloud;
}
