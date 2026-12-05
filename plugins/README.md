# 插件目录

每个插件源码放在 `plugins/<类别>/<插件 ID>/`。示例打包脚本在 `scripts/`，生成的下载包放在 `assets/public/`。服务器在「管理后台 → 插件中心」验证并安装 ZIP，安装状态和数据随 SQLite 备份。

| 目录 | 用途 |
| --- | --- |
| `game/` | 声明式答题题包 |
| `audio/` | 背景音乐和事件提示音 |
| `tool/` | 在沙箱运行的画室工具 |
| `appearance/` | 浅色和深色界面配色 |
| `ai/` | 本机及联网草图插件 |

在仓库根目录运行 `python3 scripts/plugin_examples.py` 重建所有示例。加 `--kind ai` 可只生成指定类别，加 `--check` 可核对现有下载包的内容。

每个 ZIP 的根目录放本类 SDK 规定的 `manifest.json` 和资源。升级时沿用原 ID、更新版本号，在插件中心选择同一类别并勾选替换。升级工具时新增权限要在后台重新启用。内置小游戏源码位于 `src/host/plugins/games/bundled/`，随应用一同构建。

插件作者可将 ZIP 作为公开 GitHub Release 的附件发布。在「插件中心 → 从 GitHub Release 安装插件」输入仓库和附件名，可以安装新插件，或为已安装的同 ID 插件保存来源。之后点击插件卡片上的「从 GitHub 更新」，服务器会获取该仓库最新正式 Release 中的同名附件，核验 SHA-256 与插件清单，再沿用本地 ZIP 的安装及升级规则。插件 ZIP 的版本来自清单，仓库标签用于标明来源。管理员在插件中心主动执行更新。

宿主实现集中在 `src/host/plugins/`。`games/installed/` 包含已安装题包的加载、单人续局和画室联机逻辑。游戏操作 API 与 MCP 在 `games/`。音频、工具、外观和 AI 分别位于 `audio/`、`tool/`、`appearance/` 和 `ai/`。

[游戏插件 SDK](../docs/game-plugin-sdk.md) · [游戏操作 API 与 MCP](../docs/game-control.md) · [音频插件手册](../docs/audio-plugins.md) · [工具插件 SDK](../docs/plugin-sdk.md) · [外观插件手册](../docs/appearance-plugins.md)

[AI 草图插件手册](../docs/ai-plugins.md)

## 统一管理接口

服务端按类别集中注册目录投影、ZIP 加载器和启停、移除所用的存储接口。各类别维护自己的格式校验与数据规则，统一入口负责管理员身份校验和请求分发。

接口沿用管理后台会话。写入需要同源请求，可携带 `X-Moew-Plugin-Account` 核对当前管理员身份。插件路径由类别、来源和 ID 组成，同 ID 的其他类别和来源保持各自独立。

| 路径 | 操作 |
| --- | --- |
| `GET /api/admin/plugin-center` | 查看目录、可用推荐曲目和最近 30 条插件变更 |
| `POST /api/admin/plugin-center?kind=game` | 上传原始 `application/zip`，类别可选 `game`、`audio`、`tool`、`appearance`、`ai`，替换时加 `&replace=true` |
| `POST /api/admin/plugin-center/github` | 按 `kind`、`repository` 和 `assetName` 安装最新正式 Release 中的插件，传 `pluginId` 可关联并更新已安装插件 |
| `POST /api/admin/plugin-center/:kind/installed/:id/github` | 按已保存的 GitHub 来源更新 |
| `PATCH /api/admin/plugin-center/:kind/:origin/:id` | 用 `{"enabled":true}` 或 `false` 启停 |
| `DELETE /api/admin/plugin-center/:kind/:origin/:id` | 移除来源为 `installed` 的插件 |
| `PATCH /api/admin/plugin-center/audio-default` | 用 `{"trackId":"evening-example:evening"}` 保存全站推荐曲目 |
| `PATCH /api/admin/plugin-center/appearance-default` | 用 `{"pluginId":"twilight-theme"}` 保存全站推荐配色 |
