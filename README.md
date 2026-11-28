# 《喵朵朵》（MoewDoodle）

浏览器多人你画我猜与茶绘共画游戏。网页和服务器均使用 TypeScript，一个 Node.js 进程在同一端口提供静态网页、HTTP 接口和 WebSocket。用同一地址开房、进入画室或分享邀请链接。

- **网页**使用 Vite 和 Canvas 2D。自己的笔迹在浏览器即时显示，其他玩家的笔迹随服务器广播更新。
- **服务端**统一裁定房间权限、回合、答案、计分和投票。画室支持你画我猜、茶绘共画、仅房主可画三种模式，可设置密码。断线重连可恢复画布和分数。
- **画板**提供七种笔刷、压感、填充、吸管、撤销重做、辅助线和 1600×1200 PNG 导出。茶绘可手动保存复盘，猜画结束后自动保存。
- **SQLite**保存账户、登录会话、复盘和管理配置。进行中的房间保存在进程内，进程重启后重新开房。单机部署只运行一个应用实例。SQLite 随应用运行，安装时只需启动这一个服务。

## 本地运行

使用 Node.js 24 LTS（24.14 或以上）或 Node.js 26。

```sh
npm ci
npm run build
npm start
```

打开 [本地游戏](http://127.0.0.1:8080)。用普通窗口和无痕窗口分别创建游客，即可测试双人联机。

```sh
npm run check
npm test
npm run build
```

## 单机部署

```sh
docker compose up -d --build
curl --fail http://127.0.0.1:8080/healthz
```

容器在 `8080` 端口提供服务，Compose 默认把端口发布在宿主机回环地址。公网部署时，让 HTTPS 反向代理把网页、`/api/` 和 `/ws` 请求转发给该端口，保留 WebSocket 升级所需的请求头。同时在 Compose 的环境或本地 `.env` 中设置 `PUBLIC_ORIGIN=https://draw.example.com`，值与浏览器访问的协议、域名和端口一致，包含 HTTPS 时服务端会使用安全 Cookie。如果只有一个同机反向代理且后端端口仅能通过该代理访问，可设 `TRUST_PROXY_HOPS=1`，并让代理覆盖或正确追加 `X-Forwarded-For`，以便按真实客户端 IP 限流。

| 配置 | 默认值或用途 |
| --- | --- |
| `PUBLIC_ORIGIN` | 公网访问源，例如 `https://draw.example.com` |
| `TRUST_PROXY_HOPS` | 默认 `0`，不信任转发请求头。仅在后端端口与可信代理隔离时按实际跳数设置 |
| `PUBLISH_HOST` | Compose 发布地址，默认 `127.0.0.1`。内网需要直接访问时可设为 `0.0.0.0` |
| `PUBLISH_PORT` | Compose 发布端口，默认 `8080` |
| `HOST` / `PORT` | 直接启动 Node 时默认 `127.0.0.1` / `8080` |
| `DB_PATH` | 本地默认 `data/moewdoodle-web.sqlite`，容器使用 `web_data` 卷 |

首次启动后，用以下命令创建管理员。将 `ADMIN_USERNAME` 与 `ADMIN_PASSWORD` 注入命令环境，密码长度至少 8 位。

```sh
docker compose exec -e ADMIN_USERNAME -e ADMIN_PASSWORD moewdoodle \
  node dist/host/main.js create-admin
```

直接使用 Node 运行时可执行 `node dist/host/main.js create-admin`。若设置了自定义 `DB_PATH`，创建管理员时用同一路径。容器重建时继续使用存储卷，备份时建议用 SQLite 在线备份或停服后备份整个卷。

## 旧版本

TypeScript 版使用独立的数据库与 Docker 存储卷。旧 Dart 源码可从 Git 提交 `7fb5aaf` 取回。旧 SQLite 文件（例如 `server/data/moewdoodle.db`）和旧卷 `moewdoodle_data` 可独立备份。可先生成独立的迁移副本来验证旧账号、复盘、词库和公告。

```sh
npm run build
node dist/host/main.js import-legacy server/data/moewdoodle.db data/from-flutter.sqlite
DB_PATH=data/from-flutter.sqlite PORT=8081 npm start
```

迁移命令读取旧库并创建新文件。它会拒绝覆盖已有数据库。旧登录会话及游客账号不会导入。正式账号可用旧密码重新登录，验证后会换成 scrypt。旧复盘的作者是可编辑的显示名，无法据此确认实际归属。原有精选继续公开，其余旧复盘可由管理员在后台查看。检查副本后，可通过 `DB_PATH` 选择部署用数据库。浏览器中同源保存的旧笔刷偏好与本机复盘由网页自动读取。浏览器联机使用同源 WebSocket，需要通过新版网页加入。

## 房间自定义

- 快速开房使用当前模式的默认设置。展开「高级设置」可改为仅邀请、设置密码和人数，或调整猜画回合、出画顺序和提示方式。房主可在开局前或整局结束后改设置。
- 私有词库每行一题，用竖线分隔答案与同义答案，例如 `小猫 | 猫咪`。猜画可独用私有词库，也可混合全站分类。注册房主可保存账号预设，服务器会复制预设到新房间。
- 管理员在后台维护全站词库。升级时 SQLite 会一次性导入原有默认题库，并保留已存在的自定义条目。
- 画板的色板和笔刷偏好保存在当前浏览器。笔刷面板可预览轻、重、轻的笔迹变化，也可恢复当前笔刷的默认参数。触控笔的实际压力会随笔迹同步，在复盘和导出时保留轻重变化。铅笔使用可重复的颗粒纹理，发光笔保留亮芯与光晕。

同一标签页在联机中刷新时，会尝试恢复原画室。通过邀请链接打开新标签页仍走常规加入流程，房间密码只保留在当前连接内存中。

## 从旧版恢复的使用方式

- 首页点击「加入好友」可输入画室号和密码。邀请链接会自动打开加入框，刷新已加入的标签页仍可自动恢复连接。
- 多人画室的顶部聊天胶囊可展开聊天与猜词。单人练习按选定词库抽题，完成的笔迹自动保存到本机复盘。自由试画可手动保存，也可导入、导出笔迹 JSON。
- 开房可启用画师选词。正式账号参与猜画的积分与小红花计入 SQLite 全站榜单。
- 可选的网页管理员初始化需要部署者设置至少 24 个字符的 `ADMIN_SETUP_TOKEN`。初始化完成后可移除此配置。也可继续使用上文的命令行创建方式。
- 正式账号可绑定邮箱。默认部署支持管理员手动验证。自定义 Node Host 可向 `createHost` 提供 `deliverVerification` 接入邮件发送服务。
