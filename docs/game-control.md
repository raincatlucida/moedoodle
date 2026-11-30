# 游戏操作 API 与 MCP

正式账号加入画室答题并开局后，可在答题窗口展开「插件控制」。默认生成只读令牌。勾选「允许提交我的答案」后，持有令牌的客户端可以代表当前参赛者提交答案。令牌有效期为 10 分钟，仅绑定本次连接和当前对局。重新生成会替换上一个令牌，也可手动撤销。退出、断线、身份失效或关闭对局后，需重新加入并授权。

> 将令牌放在客户端的私密请求头配置中。开发时使用本地实例，远程连接经 HTTPS。

| 方法和路径 | 请求及结果 |
| --- | --- |
| `POST /api/game-control/grant` | 同源登录会话提交 `{roomId,gameId,canAnswer}`，响应 `{token,expiresAt,mcpPath}` |
| `DELETE /api/game-control/grant` | 同源登录会话撤销当前账号的授权 |
| `GET /api/game-control/status` | 带 `Authorization: Bearer <token>`，返回 `{game}` |
| `POST /api/game-control/answer` | 带授权和 JSON `{gameId,step,option}`，返回更新后的 `{game}` |
| `POST /api/game-control/mcp` | 相同令牌，使用 MCP Streamable HTTP 和 JSON 响应 |

MCP 客户端以 `2025-11-25` 初始化，发送 `notifications/initialized`，再用 `tools/list` 发现工具。请求包含 `Accept: application/json, text/event-stream` 和 `Authorization`。初始化后的请求可携带 `MCP-Protocol-Version: 2025-11-25`。此接口使用手动配置的短期令牌。

| MCP 工具 | 能力 |
| --- | --- |
| `game_status` | 读取被授权的答题视图 |
| `game_quiz_answer` | 提交指定局号、题号与选项，题号和选项从 0 开始 |

成绩、重复提交、计时和揭晓沿用画室规则。挂接新的游戏能力时，在入口声明输入和授权范围，调用对应玩法的宿主接口。画板由独立模块管理，玩法通过只读快照和每个座位的板号接入。浏览器画布只接收画板事件。访问令牌只授权上表中的答题能力。

[MCP Streamable HTTP 规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
