# AI 草图插件

管理员在「插件中心」选择 AI 类别，安装并启用草图插件。玩家在大厅输入主题，查看预览，再选择放入自由画板。草图由普通笔迹组成，可继续作画、撤销新笔迹、调整底色和导出。正式账号放入画板后，沿用现有云端草稿保存。

示例提供离线模板，适合猫、树、山、房子和花等主题。安装包的根目录包含 `manifest.json` 和 `assistant.json`，模板源码位于 [plugins/ai/local-sketch](../plugins/ai/local-sketch)。在仓库根目录执行 `python3 scripts/plugin_examples.py --kind ai` 可重建示例。

清单声明 `schemaVersion: 1`、`apiVersion: 1`、`kind: "ai"`、`entry: "assistant.json"` 和稳定的 ID、名称及版本。助手配置包含 `provider`（`local` 或 `openai`）和 `style`（`brief` 或 `coach`）。升级沿用同一 ID。修改提供方后需要管理员重新启用。

联网方式由服务器通过 `MOEW_AI_OPENAI_KEY` 和 `MOEW_AI_OPENAI_MODEL` 配置。玩家明确同意后才会发送输入的主题。服务器校验返回的笔迹坐标和数量，模型不可访问玩家账户、历史画作或宿主命令。联网调用异常时可用本机模板。普通自由绘画不依赖草图插件。

公开目录为 `GET /api/ai-plugins`。同源登录会话可向 `POST /api/ai-plugins/sketch` 提交 `{pluginId,prompt}`。联网请求还须提供 `allowHosted:true`。启停、安装、升级和移除沿用[插件中心接口](../plugins/README.md)。

生成期间停用、升级或移除插件时，本次结果作废。即使用同一版本重新启用，也需要发起新的生成请求。

前台草图窗口每 30 秒刷新可用插件，切回页面也会检查。刷新保留输入的主题和此前已成功生成的草图。当前选中的插件发生变化时，需要重新确认联网授权。
