# 音频与插件

## 玩家

在「设置 → 声音与音乐」选择音效包、曲目和各自的音量。背景音乐首次使用时关闭。开启后，音乐在前台大厅和画室循环播放，切到后台、其他页面或复盘时暂停。浏览器要求手动启动时，点击「播放背景音乐」。语音通话在原有入口控制。

选择「跟随推荐曲目」可使用管理员推荐。声音设置页和正在使用音乐或插件音效的前台画室、主页每 30 秒刷新曲库。曲目停用后，播放器切回可用的推荐曲目。音效包停用后，提示恢复内置音效。

## 管理员

打开「管理后台 → 插件中心」，选择音频插件并上传 ZIP，安装成功后点击「启用」。后台可设置全站推荐曲目。停用会将该包的内容从公开曲库撤下。移除也会释放该包占用的配额，操作记入管理审计。升级时勾选「升级同 ID 插件」，上传同 ID、不同版本的包。启用状态和仍存在的推荐曲目会随升级保留。

用[晚风示例包](../assets/public/audio/audio-plugin-example.zip)体验上传，也可在管理页下载。示例包含一首曲目和一个猜中提示音。内置音乐与示例为本项目创作，使用项目的 MIT 许可证。运行 `python3 scripts/make-audio-example.py` 可重建这两份产物。

## 打包格式 v1

ZIP 顶层放置 `manifest.json`，音频放在 `audio/` 下。清单文件名与音频相对路径区分大小写，音频文件名使用小写英文字母、数字、下划线或连字符。插件和曲目 ID 使用小写字母、数字和连字符，`builtin` 保留给内置内容。打包时选中清单和音频目录，使清单直接位于 ZIP 根目录。

```json
{
  "schemaVersion": 1,
  "id": "evening-example",
  "name": "晚风示例",
  "version": "1.0.0",
  "tracks": [{ "id": "evening", "title": "晚风练习", "file": "audio/evening.wav" }],
  "effects": { "correct": "audio/correct.wav" }
}
```

- `tracks` 和 `effects` 可任选一项或同时使用。每包最多 12 首曲目，曲目支持 MP3 或 PCM WAV，单首最多 8 MiB。
- 可替换的音效为 `round-start`、`reveal`、`countdown`、`correct` 和 `hint`。使用最长 5 秒、最多 1 MiB 的单声道或双声道 PCM WAV。
- 压缩前后的每包大小上限均为 20 MiB。一个实例最多安装 24 包，合计媒体文件最多 100 MiB。所有媒体必须在清单中声明。请使用有权分发的素材。

## HTTP 接口与备份

| 方法和路径 | 用途 |
| --- | --- |
| `GET /api/audio/catalog` | 查询公开曲库、推荐曲目和已启用的音效包 |
| `GET` 或 `HEAD` `/api/audio/media/:pluginId/:assetId` | 读取曲库返回的媒体地址，支持单段 Range |
| `GET /api/admin/audio/plugins` | 查询安装和启用状态 |
| `POST /api/admin/audio/plugins` | 以 `application/zip` 上传 ZIP 二进制，升级时传 `?replace=true` |
| `PATCH /api/admin/audio/plugins/:id` | 用 `{"enabled":true}` 或 `false` 切换启用状态 |
| `DELETE /api/admin/audio/plugins/:id` | 移除已安装的包 |
| `PATCH /api/admin/audio/default-track` | 用 `{"trackId":"evening-example:evening"}` 设置推荐曲目 |

管理员完整 SQLite 备份包含插件清单、媒体和启用状态，恢复方式与账户及草稿相同。JSON 数据摘要用于查阅，不包含音频文件。播放器使用曲库返回的媒体地址，曲目 ID 采用 `插件 ID:曲目 ID`。
