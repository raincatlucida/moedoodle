# 工具插件 SDK v1

## 安装和使用

在「管理后台 → 插件中心」选择工具插件，上传 ZIP 并启用。玩家在大厅或画室点「工具插件」，查看权限并打开所选工具。一次运行一个工具。离开当前画面、切换账号、进入后台或关闭面板时停止运行。启动失败和操作超时会关闭该次运行，玩家可以重开。

工具运行期间每 15 秒复查全站状态，也会在执行面板操作前复查。停用、升级或移除会使旧面板失效。再次启用后须从目录重新运行工具。

前台选择器打开且没有运行工具时，每 30 秒刷新可用工具列表。

下载[色板示例包](../assets/public/plugins/palette-example.zip)体验。它能用当前画室的绘画权限设置颜色和笔刷，并记住上次选择。[示例源码](../plugins/tool/palette-example/plugin.js) · [TypeScript 声明](../assets/public/plugins/sdk.d.ts)

## ZIP 和清单

ZIP 根目录放置 `manifest.json` 与 `plugin.js`，两个文件均为 UTF-8。ZIP 最大 256 KiB，清单最大 8 KiB，入口最大 128 KiB。每个实例最多安装 24 个工具包。示例打包命令为 `python3 scripts/make-tool-plugin-example.py`。自制插件使用相同的文件结构。升级时勾选「替换同 ID 的旧版本」，上传同 ID、不同版本的包。新增权限会停用工具，管理员可审阅后重新启用。

```json
{
  "schemaVersion": 1,
  "apiVersion": 1,
  "kind": "tool",
  "id": "palette-example",
  "name": "画室示例色板",
  "version": "1.0.0",
  "description": "选择配色和笔刷",
  "entry": "plugin.js",
  "capabilities": ["studio.pen", "storage"]
}
```

`description` 可省略。插件 ID 以小写字母或数字开头，可用小写字母、数字与连字符，最长 40 字符。`capabilities` 可为空数组，基础面板始终可用。

## 浏览器 API

入口是单个经典 Worker 脚本，调用一次 `MoewPlugin.register({ onStart, onContextChange, onAction })`。三个回调均可返回 Promise。通过 `api.render` 渲染文本和操作，主应用负责实际界面。一个面板最多容纳 8 个按钮，`text` 最长 400 字符，按钮 `label` 最长 60 字符，按钮 `id` 由 1–40 个英文字母、数字、下划线或连字符组成。

| 接口 | 行为与权限 |
| --- | --- |
| `onStart(api)` | 每次打开时调用 |
| `onContextChange(context, api)` | 当前工具可访问的绘画状态改变时调用 |
| `onAction(actionId, api)` | 玩家点插件面板按钮时调用 |
| `api.context()` | 返回 `{ scene, canUsePen }`，场景为 `lobby` 或 `studio` |
| `api.render({ text, actions })` | 更新面板，操作可用 `disabled` 标记 |
| `api.storage.get()` | 使用 `storage` 权限读取此工具的本机偏好 |
| `api.storage.set(record)` | 使用 `storage` 权限，在一次玩家操作中写入一个最大 2 KiB 的 JSON 对象 |
| `api.studio.setPen({ color, brush })` | 使用 `studio.pen` 权限，在玩家操作且当前画室允许作画时设置本机工具，两项至少提供一项 |

颜色使用 `#RRGGBB`，笔刷键使用画室支持的值，例如 `round`、`pencil`、`fountain`。可在操作回调中返回或等待 API 请求，这样面板会在请求完成后恢复操作。偏好按实例来源、当前账号或匿名身份、插件 ID 分开保存。它适合保存界面偏好。

插件通过隔离 Worker 运行，由主应用验证每条消息、权限和限额。工具可访问上表列出的画室接口，面板只接受文本和按钮。Worker 的网络访问被内容安全策略限制。 [HTML sandbox 规范](https://html.spec.whatwg.org/multipage/iframe-embed-object.html) · [CSP 对 Blob Worker 的约束](https://www.w3.org/TR/CSP2/#processing-model)

## HTTP 接口

| 方法与路径 | 行为 |
| --- | --- |
| `GET /api/plugins` | 返回 `{ plugins }`，包含启用的工具 |
| `GET /api/plugins/:id` | 返回 `{ plugin, source }`，其中入口是 JSON 字符串 |
| `GET /api/admin/plugins` | 列出已安装的工具及启用状态 |
| `POST /api/admin/plugins` | 以 `application/zip` 上传，成功时返回目录。安装默认停用，升级时传 `?replace=true` |
| `PATCH /api/admin/plugins/:id` | 用 `{"enabled":true}` 或 `false` 修改启用状态 |
| `DELETE /api/admin/plugins/:id` | 移除工具 |

管理员的改动进入审计。工具包和启用状态由 SQLite 保存，随完整备份恢复。玩家的本机偏好保存在相应浏览器。音频包继续使用[音频插件接口](audio-plugins.md)。
