import 'package:flutter/material.dart';

import '../../../../data/services/cloud_match_service.dart';
import '../../../core/app_theme.dart';
import '../../studio/views/review_replay_dialog.dart';

class AdminPage extends StatefulWidget {
  const AdminPage({super.key, required this.cloudService});

  final CloudMatchService cloudService;

  @override
  State<AdminPage> createState() => _AdminPageState();
}

class _AdminPageState extends State<AdminPage>
    with SingleTickerProviderStateMixin {
  late final TabController _tabCtrl;
  Map<String, dynamic> _overview = const {};
  List<Map<String, dynamic>> _users = const [];
  List<Map<String, dynamic>> _words = const [];
  List<CloudReviewItem> _reviews = const [];

  int _maxSoloReviews = 20;
  int _maxMultiReviews = 50;
  int _maxRooms = 20;
  bool _showPublicRooms = true;
  bool _showFeaturedArt = true;
  final TextEditingController _noticeCtrl = TextEditingController();

  bool _loading = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _tabCtrl = TabController(length: 6, vsync: this);
    _refresh();
  }

  @override
  void dispose() {
    _tabCtrl.dispose();
    _noticeCtrl.dispose();
    super.dispose();
  }

  Future<void> _refresh() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final overview = await widget.cloudService.fetchAdminOverview();
      final users = await widget.cloudService.fetchAdminUsers();
      final words = await widget.cloudService.fetchCloudWords();
      final reviews = await widget.cloudService.fetchAdminReviews();
      final settings = await widget.cloudService.fetchAdminSettings();
      if (!mounted) return;
      setState(() {
        _overview = overview;
        _users = users;
        _words = words;
        _reviews = reviews;
        _maxSoloReviews = (settings['maxSoloReviews'] as num?)?.toInt() ?? 20;
        _maxMultiReviews = (settings['maxMultiReviews'] as num?)?.toInt() ?? 50;
        _maxRooms = (settings['maxRooms'] as num?)?.toInt() ?? 20;
        _showPublicRooms = (settings['showPublicRooms'] as bool?) ?? true;
        _showFeaturedArt = (settings['showFeaturedArt'] as bool?) ?? true;
        _noticeCtrl.text = (settings['notice'] as String?) ?? '';
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = '$e'.replaceFirst('Exception: ', '');
        _loading = false;
      });
    }
  }

  Future<void> _showBroadcastDialog() async {
    final ctrl = TextEditingController();
    await showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('发送全服即时公告'),
        content: TextField(
          controller: ctrl,
          decoration: const InputDecoration(
            labelText: '公告内容',
            hintText: '将实时推送到所有在线画室灵动岛',
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () async {
              final text = ctrl.text.trim();
              if (text.isEmpty) return;
              await widget.cloudService.broadcastAnnouncement(text);
              if (ctx.mounted) Navigator.of(ctx).pop();
              if (mounted) {
                ScaffoldMessenger.of(context).showSnackBar(
                  const SnackBar(content: Text('全服公告已推送')),
                );
              }
            },
            child: const Text('发送'),
          ),
        ],
      ),
    );
    ctrl.dispose();
  }

  Future<void> _showAddWordDialog() async {
    final wordCtrl = TextEditingController();
    final catCtrl = TextEditingController(text: '自定义');
    await showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('新增云端词条'),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            TextField(
              controller: wordCtrl,
              decoration: const InputDecoration(labelText: '词语'),
            ),
            const SizedBox(height: 10),
            TextField(
              controller: catCtrl,
              decoration: const InputDecoration(labelText: '分类'),
            ),
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () async {
              final w = wordCtrl.text.trim();
              if (w.isEmpty) return;
              await widget.cloudService.addCloudWord(w, catCtrl.text.trim());
              if (ctx.mounted) Navigator.of(ctx).pop();
              _refresh();
            },
            child: const Text('添加'),
          ),
        ],
      ),
    );
    wordCtrl.dispose();
    catCtrl.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final rooms = ((_overview['rooms'] as List?) ?? const [])
        .whereType<Map<String, dynamic>>()
        .toList();

    return Scaffold(
      appBar: AppBar(
        title: const Text('喵朵朵 · 云端管理控制台'),
        actions: [
          IconButton(
            tooltip: '全服公告',
            icon: const Icon(Icons.campaign_rounded),
            onPressed: _showBroadcastDialog,
          ),
          IconButton(
            tooltip: '刷新数据',
            icon: const Icon(Icons.refresh_rounded),
            onPressed: _refresh,
          ),
        ],
        bottom: TabBar(
          controller: _tabCtrl,
          isScrollable: true,
          tabs: const [
            Tab(icon: Icon(Icons.meeting_room_rounded), text: '房间与公告'),
            Tab(icon: Icon(Icons.people_rounded), text: '用户管理'),
            Tab(icon: Icon(Icons.library_books_rounded), text: '云端词库'),
            Tab(icon: Icon(Icons.play_circle_outline_rounded), text: '复盘与精选'),
            Tab(icon: Icon(Icons.storage_rounded), text: '数据管理'),
            Tab(icon: Icon(Icons.tune_rounded), text: '服务配置'),
          ],
        ),
      ),
      body: _loading
          ? const Center(child: CircularProgressIndicator())
          : _error != null
              ? Center(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Text('加载失败：$_error'),
                      const SizedBox(height: 12),
                      FilledButton(
                        onPressed: _refresh,
                        child: const Text('重试'),
                      ),
                    ],
                  ),
                )
              : Column(
                  children: [
                    Padding(
                      padding: const EdgeInsets.all(14),
                      child: Wrap(
                        spacing: 10,
                        runSpacing: 10,
                        children: [
                          _MetricCard(
                            label: '在线玩家',
                            value: '${_overview['onlinePlayers'] ?? 0}',
                            icon: Icons.wifi_tethering_rounded,
                          ),
                          _MetricCard(
                            label: '活跃房间',
                            value: '${_overview['activeRooms'] ?? 0}',
                            icon: Icons.meeting_room_rounded,
                          ),
                          _MetricCard(
                            label: '注册用户',
                            value: '${_overview['totalUsers'] ?? 0}',
                            icon: Icons.person_rounded,
                          ),
                          _MetricCard(
                            label: '云端复盘',
                            value: '${_overview['totalReviews'] ?? 0}',
                            icon: Icons.history_rounded,
                          ),
                          _MetricCard(
                            label: '累计对局',
                            value: '${_overview['totalMatches'] ?? 0}',
                            icon: Icons.emoji_events_rounded,
                          ),
                        ],
                      ),
                    ),
                    Expanded(
                      child: TabBarView(
                        controller: _tabCtrl,
                        children: [
                          _buildRoomsTab(rooms),
                          _buildUsersTab(),
                          _buildWordsTab(),
                          _buildReviewsTab(),
                          _buildDataTab(),
                          _buildSettingsTab(),
                        ],
                      ),
                    ),
                  ],
                ),
    );
  }

  Widget _buildRoomsTab(List<Map<String, dynamic>> rooms) {
    if (rooms.isEmpty) {
      return const Center(
        child: Text('当前暂无活跃云端房间', style: TextStyle(color: AppTheme.textSecondary)),
      );
    }
    return ListView.builder(
      padding: const EdgeInsets.all(16),
      itemCount: rooms.length,
      itemBuilder: (_, i) {
        final r = rooms[i];
        final locked = r['hasPassword'] == true;
        return Card(
          margin: const EdgeInsets.only(bottom: 10),
          child: ListTile(
            leading: Icon(locked ? Icons.lock_rounded : Icons.public_rounded),
            title: Text('${r['title']}（编号 ${r['code']}）'),
            subtitle: Text(
              '房主：${r['host']} · ${r['playerCount']}/${r['maxPlayers']} 人 · ${r['category']}',
            ),
            trailing: FilledButton.tonalIcon(
              onPressed: () async {
                await widget.cloudService.closeRoom(r['code'] as String);
                _refresh();
              },
              icon: const Icon(Icons.close_rounded, size: 16),
              label: const Text('解散'),
            ),
          ),
        );
      },
    );
  }

  Widget _buildUsersTab() {
    return ListView.builder(
      padding: const EdgeInsets.all(16),
      itemCount: _users.length,
      itemBuilder: (_, i) {
        final u = _users[i];
        final username = u['username'] as String;
        final isAdmin = u['role'] == 'admin';
        final banned = u['banned'] == true;
        final email = (u['email'] as String?) ?? '';
        final emailVerified = u['emailVerified'] == true;
        return Card(
          margin: const EdgeInsets.only(bottom: 10),
          child: ListTile(
            leading: CircleAvatar(
              child: Text(username.isNotEmpty ? username[0].toUpperCase() : '?'),
            ),
            title: Text('${u['nickname']} (@$username)'),
            subtitle: Text(
              '${isAdmin ? '管理员' : '普通用户'} · ${banned ? '已封禁' : '正常'}'
              '${email.isNotEmpty ? ' · $email(${emailVerified ? '已验证' : '未验证'})' : ' · 未绑定邮箱'}',
            ),
            trailing: Wrap(
              spacing: 8,
              children: [
                OutlinedButton(
                  onPressed: () async {
                    await widget.cloudService
                        .adminSetEmailVerified(username, !emailVerified);
                    _refresh();
                  },
                  child: Text(emailVerified ? '取消邮箱验证' : '标记已验证'),
                ),
                OutlinedButton(
                  onPressed: () async {
                    await widget.cloudService
                        .setUserRole(username, isAdmin ? 'user' : 'admin');
                    _refresh();
                  },
                  child: Text(isAdmin ? '取消管理' : '设为管理'),
                ),
                FilledButton.tonal(
                  onPressed: () async {
                    await widget.cloudService.toggleUserBan(username, !banned);
                    _refresh();
                  },
                  child: Text(banned ? '解封' : '封禁'),
                ),
                if (!isAdmin)
                  IconButton(
                    tooltip: '注销用户',
                    icon: const Icon(Icons.delete_outline_rounded),
                    onPressed: () async {
                      await widget.cloudService.adminDeleteUser(username);
                      _refresh();
                    },
                  ),
              ],
            ),
          ),
        );
      },
    );
  }

  Widget _buildWordsTab() {
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              Text('共 ${_words.length} 个云端自定义词条'),
              FilledButton.icon(
                onPressed: _showAddWordDialog,
                icon: const Icon(Icons.add_rounded),
                label: const Text('新增词条'),
              ),
            ],
          ),
        ),
        Expanded(
          child: ListView.builder(
            padding: const EdgeInsets.symmetric(horizontal: 16),
            itemCount: _words.length,
            itemBuilder: (_, i) {
              final w = _words[i];
              return Card(
                margin: const EdgeInsets.only(bottom: 8),
                child: ListTile(
                  title: Text(w['word'] as String),
                  subtitle: Text(w['category'] as String),
                  trailing: IconButton(
                    icon: const Icon(Icons.delete_outline_rounded),
                    onPressed: () async {
                      await widget.cloudService.deleteCloudWord(w['id'] as int);
                      _refresh();
                    },
                  ),
                ),
              );
            },
          ),
        ),
      ],
    );
  }

  Widget _buildReviewsTab() {
    if (_reviews.isEmpty) {
      return const Center(
        child: Text(
          '暂无云端复盘记录，完成单人练习或多人对局后会自动上传',
          style: TextStyle(color: AppTheme.textSecondary),
        ),
      );
    }
    return ListView.builder(
      padding: const EdgeInsets.all(16),
      itemCount: _reviews.length,
      itemBuilder: (_, i) {
        final item = _reviews[i];
        return Card(
          margin: const EdgeInsets.only(bottom: 10),
          child: ListTile(
            leading: Icon(
              item.featured ? Icons.star_rounded : Icons.brush_rounded,
              color: item.featured ? Colors.amber : AppTheme.accent,
            ),
            title: Text('${item.word}（${item.mode == 'multiplayer' ? '多人' : '单人'}）'),
            subtitle: Text('作者：${item.author}'),
            trailing: Wrap(
              spacing: 8,
              children: [
                OutlinedButton.icon(
                  onPressed: () {
                    final marks = ReviewReplayDialog.decodeMarks(item.strokesJson);
                    showDialog<void>(
                      context: context,
                      builder: (_) => ReviewReplayDialog(
                        title: '复盘回放 · ${item.word}',
                        subtitle: '作者：${item.author}',
                        marks: marks,
                      ),
                    );
                  },
                  icon: const Icon(Icons.play_arrow_rounded, size: 16),
                  label: const Text('回放'),
                ),
                FilledButton.tonal(
                  onPressed: () async {
                    await widget.cloudService
                        .toggleReviewFeatured(item.id, !item.featured);
                    _refresh();
                  },
                  child: Text(item.featured ? '取消精选' : '设为首页精选'),
                ),
                IconButton(
                  icon: const Icon(Icons.delete_outline_rounded),
                  onPressed: () async {
                    await widget.cloudService.deleteCloudReview(item.id);
                    _refresh();
                  },
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  Widget _buildSettingsTab() {
    return ListView(
      padding: const EdgeInsets.all(16),
      children: [
        Card(
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                const Text(
                  '服务端存储与容量上限',
                  style: TextStyle(fontSize: 16, fontWeight: FontWeight.bold),
                ),
                const SizedBox(height: 12),
                Text('保存单人练习复盘上限：$_maxSoloReviews 条'),
                Slider(
                  value: _maxSoloReviews.toDouble(),
                  min: 5,
                  max: 200,
                  divisions: 39,
                  onChanged: (v) =>
                      setState(() => _maxSoloReviews = v.round()),
                ),
                Text('保存多人对局复盘上限：$_maxMultiReviews 条'),
                Slider(
                  value: _maxMultiReviews.toDouble(),
                  min: 5,
                  max: 300,
                  divisions: 59,
                  onChanged: (v) =>
                      setState(() => _maxMultiReviews = v.round()),
                ),
                Text('服务器最大同时在线房间数：$_maxRooms 间'),
                Slider(
                  value: _maxRooms.toDouble(),
                  min: 2,
                  max: 100,
                  divisions: 49,
                  onChanged: (v) => setState(() => _maxRooms = v.round()),
                ),
                SwitchListTile(
                  title: const Text('主页显示当前开着的公开房间'),
                  value: _showPublicRooms,
                  onChanged: (v) => setState(() => _showPublicRooms = v),
                ),
                SwitchListTile(
                  title: const Text('主页展示优秀画作（精选回放）'),
                  value: _showFeaturedArt,
                  onChanged: (v) => setState(() => _showFeaturedArt = v),
                ),
                const SizedBox(height: 8),
                TextField(
                  controller: _noticeCtrl,
                  minLines: 3,
                  maxLines: 6,
                  decoration: const InputDecoration(
                    labelText: '主页常驻公告（支持 Markdown，留空不显示）',
                    hintText: '支持 # 标题、**粗体**、*斜体*、- 列表、`代码`',
                  ),
                ),
                const SizedBox(height: 16),
                FilledButton.icon(
                  onPressed: () async {
                    await widget.cloudService.saveAdminSettings(
                      maxSoloReviews: _maxSoloReviews,
                      maxMultiReviews: _maxMultiReviews,
                      maxRooms: _maxRooms,
                      showPublicRooms: _showPublicRooms,
                      showFeaturedArt: _showFeaturedArt,
                      notice: _noticeCtrl.text.trim(),
                    );
                    if (!mounted) return;
                    ScaffoldMessenger.of(context).showSnackBar(
                      const SnackBar(content: Text('服务端配置已保存生效')),
                    );
                  },
                  icon: const Icon(Icons.save_rounded),
                  label: const Text('保存服务端配置'),
                ),
              ],
            ),
          ),
        ),
      ],
    );
  }

  Widget _buildDataTab() {
    final dbBytes = (_overview['dbSizeBytes'] as num?)?.toInt() ?? 0;
    final dbKb = (dbBytes / 1024).toStringAsFixed(1);
    return ListView(
      padding: const EdgeInsets.all(14),
      children: [
        Card(
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text(
                  '数据库与存储概览',
                  style: TextStyle(fontSize: 16, fontWeight: FontWeight.bold),
                ),
                const SizedBox(height: 10),
                Text('SQLite 数据库体积：$dbKb KB'),
                Text('单人练习复盘：${_overview['soloReviews'] ?? 0} 条'),
                Text('多人对局复盘：${_overview['multiReviews'] ?? 0} 条'),
                Text('精选画作：${_overview['featuredReviews'] ?? 0} 条'),
                Text('云端词库：${_overview['totalWords'] ?? 0} 条'),
                Text('对局日志：${_overview['totalMatches'] ?? 0} 条'),
                const SizedBox(height: 16),
                Wrap(
                  spacing: 10,
                  runSpacing: 10,
                  children: [
                    OutlinedButton.icon(
                      onPressed: () => _confirmCleanup(
                        'non_featured_reviews',
                        '确认清理所有非精选复盘记录？精选画作将保留。',
                      ),
                      icon: const Icon(Icons.cleaning_services_rounded),
                      label: const Text('清理非精选复盘'),
                    ),
                    OutlinedButton.icon(
                      onPressed: () => _confirmCleanup(
                        'match_logs',
                        '确认清空所有历史对局日志？',
                      ),
                      icon: const Icon(Icons.delete_outline_rounded),
                      label: const Text('清空对局日志'),
                    ),
                    OutlinedButton.icon(
                      onPressed: () => _confirmCleanup(
                        'all_reviews',
                        '确认清空全部云端复盘记录（含精选）？此操作不可恢复。',
                      ),
                      icon: const Icon(Icons.delete_forever_rounded),
                      label: const Text('清空全部复盘'),
                    ),
                    FilledButton.icon(
                      onPressed: _showExportSnapshotDialog,
                      icon: const Icon(Icons.download_rounded),
                      label: const Text('导出数据快照 (JSON)'),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
      ],
    );
  }

  Future<void> _confirmCleanup(String mode, String prompt) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('数据清理确认'),
        content: Text(prompt),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(ctx).pop(true),
            child: const Text('确认清理'),
          ),
        ],
      ),
    );
    if (ok != true) return;
    final deleted = await widget.cloudService.cleanupAdminData(mode);
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text('已清理 $deleted 条记录')),
    );
    _refresh();
  }

  Future<void> _showExportSnapshotDialog() async {
    final jsonText = await widget.cloudService.exportAdminData();
    if (!mounted) return;
    await showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('服务端数据快照 (JSON)'),
        content: SizedBox(
          width: 560,
          height: 360,
          child: SingleChildScrollView(
            child: SelectableText(
              jsonText,
              style: const TextStyle(fontFamily: 'monospace', fontSize: 12),
            ),
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: const Text('关闭'),
          ),
        ],
      ),
    );
  }
}

class _MetricCard extends StatelessWidget {
  const _MetricCard({
    required this.label,
    required this.value,
    required this.icon,
  });

  final String label;
  final String value;
  final IconData icon;

  @override
  Widget build(BuildContext context) {
    final colorScheme = Theme.of(context).colorScheme;
    return Container(
      width: 140,
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: colorScheme.surfaceContainerHigh,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: Colors.white.withValues(alpha: 0.08)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(icon, size: 20, color: colorScheme.primary),
          const SizedBox(height: 8),
          Text(
            value,
            style: const TextStyle(fontSize: 22, fontWeight: FontWeight.bold),
          ),
          Text(
            label,
            style: const TextStyle(fontSize: 12, color: AppTheme.textSecondary),
          ),
        ],
      ),
    );
  }
}
