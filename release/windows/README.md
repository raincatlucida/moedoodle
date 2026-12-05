# 喵朵朵 Windows 便携版

1. 在 Windows x64 上完整解压 ZIP 到可写目录。
2. 双击 `Start.cmd`，等待浏览器打开 [本地画室](http://127.0.0.1:8080/)。
3. 首次使用时，在网页按提示设置管理员。运行期间保留命令窗口。按 Ctrl+C 可关闭画室。

运行所需的 Node.js 和应用依赖已放在压缩包中。账号和云端作品保存在解压目录下的 `data` 文件夹。备份前先停止画室。

如果默认端口 8080 被占用，可在命令提示符设置 `MOEWDOODLE_PORT` 后运行 `Start.cmd`。启动窗口会打印实际访问地址。

从后台下载完整 SQLite 备份后，可拖到 `Restore.cmd` 上生成新的 `data/restored.sqlite`。工具会校验完整性并撤销旧登录会话。恢复后可在命令提示符设置 `MOEWDOODLE_DB_PATH` 指向恢复文件，再运行 `Start.cmd`。

关闭画室后双击 `Update.cmd`，脚本会从 GitHub 下载并校验最新的 Windows x64 便携版，在同级目录准备新版。默认 SQLite 数据和 AI 密钥会复制到新版。准备完成后运行新版的 `Start.cmd`，旧目录可用于回退。

使用自定义数据库路径时，在启动新版前先下载完整备份，在新版目录执行 `Restore.cmd "备份文件路径" "新版目录\data\moewdoodle-web.sqlite"`，并移除指向旧库的 `MOEWDOODLE_DB_PATH` 配置。

已配置 AI 插件时，备份和恢复也要保留原数据库旁的 `.ai-key` 文件。首次启动恢复库前，将密钥复制到恢复库旁，文件名为恢复库文件名加 `.ai-key`。如果用 `MOEW_AI_PERSONAL_MASTER_KEY` 配置密钥，恢复后沿用原值。

如需发送邮箱验证和密码重置邮件，在 `Start.cmd` 旁的 `.env` 设置 `MOEW_RESEND_API_KEY` 和 `MOEW_MAIL_FROM`，重启画室。发件地址须属于 Resend 已验证的域名。

应用许可证见 `LICENSE`。随包分发的 Node.js 许可证见 `runtime/LICENSE`，其余依赖的许可证在各依赖目录内。
