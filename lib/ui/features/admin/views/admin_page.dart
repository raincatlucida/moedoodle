import 'package:flutter/material.dart';

import '../../../../data/services/cloud_match_service.dart';
import '../../../core/app_theme.dart';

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
  bool _loading = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _tabCtrl = TabController(length: 3, vsync: this);
    _refresh();
  }

  @override
  void dispose() {
    _tabCtrl.dispose();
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
      if (!mounted) return;
      setState(() {
        _overview = overview;
        _users = users;
        _words = words;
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
        title: const Text('发送全服公告'),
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
          tabs: const [
            Tab(icon: Icon(Icons.meeting_room_rounded), text: '房间与公告'),
            Tab(icon: Icon(Icons.people_rounded), text: '用户管理'),
            Tab(icon: Icon(Icons.library_books_rounded), text: '云端词库'),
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
                      padding: const EdgeInsets.all(16),
                      child: Wrap(
                        spacing: 12,
                        runSpacing: 12,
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
        return Card(
          margin: const EdgeInsets.only(bottom: 10),
          child: ListTile(
            title: Text('${r['title']}（房间码 ${r['code']}）'),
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
        return Card(
          margin: const EdgeInsets.only(bottom: 10),
          child: ListTile(
            leading: CircleAvatar(
              child: Text(username.isNotEmpty ? username[0].toUpperCase() : '?'),
            ),
            title: Text('${u['nickname']} (@$username)'),
            subtitle: Text(
              '${isAdmin ? '管理员' : '普通用户'} · ${banned ? '已封禁' : '正常'}',
            ),
            trailing: Wrap(
              spacing: 8,
              children: [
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
      width: 150,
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
