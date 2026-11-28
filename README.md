# 《喵朵朵》（MoewDoodle）

一款基于 **Flutter 3.47+ / Dart 3.13+** 构建的多端（Web / macOS / Android）多人你画我猜与茶绘共画派对应用，搭配 **Dart + SQLite** 自研轻量级云端联机服务。

- **Git 仓库**：`https://github.com/raincatlucida/moedoodle.git`
- **默认分支**：`main`

---

## 核心功能与技术细节

### 1. 界面与动效体系
- **全屏公版名画背景**：12 幅内置公版名画随机首帧轮播，切换前自动 `precacheImage` 预加载，未加载完成则停留当前背景，不强制闪烁切换。
- **雨猫蓝（Raincat Blue）工业极简配色**：`0–2px` 利落直角边框，支持明暗界面一键切换并持久化偏好。
- **独立物理动效（`MoewMotion`）**：基于 `SpringSimulation` 阻尼弹簧曲线与自定义 `PageRouteBuilder` 构建，不依赖 Miuix 或 MD3 默认预设，完整遵循「减少动画（`reduceMotion`）」配置。
- **Web Audio 实时提示音（`SoundFx`）**：Web 端基于浏览器原生 `AudioContext` 合成点击、提示、猜中三连和弦与倒计时滴答音。

### 2. 高跟手矢量画板（`SketchCanvas`）
- **4:3 归一化坐标**：基准逻辑画布 `800×600`，所有笔画归一化到 `[0.0, 1.0]`，保证跨分辨率、联机同步、回放与导出一致。
- **4 种锁定矢量笔刷**：圆笔（`0`）、铅笔（`1`）、发光笔（`6`）、针管笔（`7`），配合橡皮擦、扫描线区域填充、吸管取色与撤销/重做。
- **零重建跟手优化**：通过 `activeStrokeRevision` 与 `ValueNotifier` 悬停光标实现局部重绘，落笔采样阈值 `0.0006`，不触发全页重建。
- **桌面端操控**：支持抓手模式、空格+左键拖拽、键盘 `↑ ↓ ← →` 移动画板、触控板双指平移/捏合、画板微调按钮；支持 `B`（画笔）、`E`（橡皮）、`F`（填充）、`I`（吸管）、`Ctrl/⌘+Z`（撤销）、`Ctrl/⌘+Shift+Z` / `Ctrl+Y`（重做），严格仅在画板持有主焦点时生效，不干扰中文输入法。
- **构图辅助线 & 高清导出**：支持一点透视、中心对称、三分构图辅助线（不入图）；支持导出 `1600×1200` 高清白底或暗色底 PNG（暗色画板导出白底时自动将默认浅色墨水映射为深色，橡皮按白底擦除）。

### 3. 多人联机、茶绘与社区秩序
- **游客免注册直玩 + 正式账号**：支持「游客免注册玩」（`POST /api/auth/guest`）与账号密码注册/登录。
- **房间模式**：经典你画我猜、茶绘共画（自由合画）、仅房主可画（直播/教学模式），支持房间密码加密与 `?room=房号` 邀请链接复制。
- **断线重连 & 实时同步**：服务端按房间维护 `currentMarks` 与 `scoreSnapshots`，重连自动同步当前画布与积分。
- **阶梯提示 & 互动投票**：50% 时长与最后 15s 自动广播线索，支持「小猫线索提示」按钮、投票跳过、投票重开、投票踢出、本地屏蔽发言与给画师送小红花。
- **独立懒加载复盘历史（`ReviewHistoryPage`）**：全屏独立页面，支持本机/云端精选筛选、滚动触底分页懒加载（每页 12 条）与 `0.5x–4x` 一笔一画回放。

### 4. 管理后台与用户安全
- **管理控制台（`AdminPage`）**：活跃房间解散、Markdown 常驻公告与全服实时广播、用户封禁/角色/邮箱验证标记/注销、云端词库增删、复盘与首页精选管理、**数据管理**（数据库体积统计、非精选/日志/全部清理、JSON 快照导出）及服务配置。
- **预留安全接口**：`POST /api/user/bind-email`、`POST /api/user/request-email-verification`、`POST /api/user/verify-email`、`POST /api/user/change-password`；全链路 HTTP 显式使用 `UTF-8` 编解码，敏感字段（`salt`、`password_hash`、`verification_token`）严禁下发。

---

## 本地运行与部署

### 启动云端服务与 Web 客户端
```bash
# 编译 Web 前端产物到 build/web
flutter build web

# 启动 Dart 云端服务（默认监听 127.0.0.1:8080，SQLite 持久化在 server/data/moewdoodle.db）
dart run server/bin/server.dart
```

### Docker Compose 部署
```bash
docker compose up -d --build
```

### 自动化门禁（交付前必跑）
```bash
flutter analyze
flutter test
flutter build web
(cd server && dart analyze)
```

### Git 常用命令
```bash
git status -s
git add -A
git commit -m "feat: 描述你的改动"
git push origin main
```
