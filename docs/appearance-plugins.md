# 外观插件

在「管理后台 → 插件中心」选择外观类别，上传 ZIP 并启用。启用的配色可在设置预览、应用或恢复。选择「跟随全站推荐」的用户会使用管理员设定的推荐配色，已保存的个人选择优先。停用或移除当前推荐后，全站推荐恢复为经典紫。

预览期间，若管理员更换正在预览的主题或更新其版本，设置会退出预览并恢复已保存的选择。个人主题停用后暂时跟随全站推荐，重新启用时恢复个人选择。

ZIP 根目录包含 `manifest.json` 与 `appearance.json`。清单声明 `schemaVersion: 1`、`apiVersion: 1`、`kind: "appearance"`、稳定的 `id`、`name`、`version` 与 `entry: "appearance.json"`，可附 `description`。配色文件提供 `light` 和 `dark`，各自包含 `accent`、`surface`、`panel`、`ink` 四种六位十六进制颜色。正文字色与两种背景的对比度须达到 4.5:1。[WCAG 对比度规范](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html)

[暮光示例 ZIP](../assets/public/plugins/twilight-theme.zip)提供可编辑的[清单与配色](../plugins/appearance/twilight-theme/)。在仓库根目录运行 `python3 scripts/plugin_examples.py --kind appearance` 可重建安装包。升级沿用 ID 并变更版本号。服务端发布已启用的配色数据，应用从受控颜色字段生成样式。

公开目录为 `GET /api/appearance-plugins`。启停、安装和升级使用[统一插件管理接口](../plugins/README.md)，类别为 `appearance`。管理员可向 `PATCH /api/admin/plugin-center/appearance-default` 提交 `{"pluginId":"twilight-theme"}` 或 `{"pluginId":null}` 修改全站推荐。插件状态与推荐设置都在 SQLite 中，随完整备份恢复。
