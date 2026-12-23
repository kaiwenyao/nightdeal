# NightDeal · 阿瓦隆面对面助手

一桌人坐在一起玩阿瓦隆，不用实体牌：5 到 10 人各自用手机打开网页，它负责发身份、投票和计分，讨论全部当面进行。

**在线使用：<https://nightdeal.kaiwen.dev>**（免注册，起个昵称就能玩）

<p>
  <img src="screenshots/game1-lobby.png" alt="大厅：房间号、座位顺序和可选角色" width="270" valign="top">
  <img src="screenshots/game2-result.png" alt="结算：任务记录和全员身份公开" width="270" valign="top">
</p>

## 怎么玩

1. 一个人创建房间，把 4 位房间号念给大家，也可以发邀请链接。密码可选。
2. 房主按现场座位排好顺序，选择可选角色，点开始。
3. 每个人按住身份卡看自己的身份，松手就盖住。
4. 队长选人组队，全员投票，任务成员秘密出牌，直到分出胜负。

刷新页面或掉线后会自动回到原来的座位。

## 功能

- **完整规则**：各人数的任务表、第 4 轮双失败票（7 人以上）、连续 5 次否决、刺杀梅林。
- **可选角色**：莫德雷德、奥伯伦、湖中仙女。开局时检查人数和角色是否匹配，不匹配会说明原因。
- **防偷看**：身份和仙女查验结果都要按住才显示；出牌界面好人和坏人看到的一样；只公布失败票数量，不公布是谁出的。
- **防泄露**：服务器只给每个人发他自己能看到的内容，抓包也看不到别人的身份。
- **掉线处理**：座位和身份保留；房主离线超过 30 秒，自动转给下一位在线玩家；实在等不到人，房主可以作废本局。
- **移出玩家**：大厅里房主可通过两步确认移除玩家，被移除者回到首页。
- **离线不能开局**：有玩家离线时不能开始游戏并给出提示，可等其重连或由房主移除后再开局。
- **结算后可离开**：结算后非房主可直接离开或另建/加入其他房间，剩余玩家仍能查看结果，房主可回大厅再来一局。
- **重启不丢局**：牌局全部存在数据库里，服务重启后接着玩。

## 本地运行

只需要 Docker：

```bash
docker compose up -d --build
```

打开 <http://localhost:8080>。手机连同一个 Wi-Fi，访问 `http://<电脑的局域网 IP>:8080`。

停止用 `docker compose down`，数据会保留。

一个人试玩时，同一浏览器的普通标签页算同一个玩家，需要用无痕窗口、其他浏览器或手机凑够 5 人。

## 开发

需要 Go 1.25.8+、Node.js 24 和 Docker。

```bash
./start-local.sh    # 启动数据库、构建前端、编译并运行后端
```

只改前端时，后端保持运行，另开终端执行 `cd web && npm run dev`。

### 目录

| 路径 | 内容 |
| --- | --- |
| `cmd/server` | 程序入口 |
| `internal/rules` | 纯 Go 规则引擎，以及按玩家裁剪状态的 `BuildGameView` |
| `internal/server` | HTTP 接口、WebSocket、房间和房主转移 |
| `internal/store` | PostgreSQL 建表和存取 |
| `web` | React + TypeScript + Vite 前端 |
| `e2e` | 多浏览器模拟对局 |

### 技术要点

- 一个 Go 进程（Gin + coder/websocket）同时提供网页、接口和 WebSocket，数据库用 PostgreSQL（pgx）。
- 投票和出牌在事务里用 `SELECT … FOR UPDATE` 锁住整局，同时点击也不会算错。
- 每次都推送完整状态，不推增量，刷新、重连和正常更新走同一条路。
- 匿名身份靠 `HttpOnly` Cookie 里的随机密钥，数据库只存哈希。
- 在线状态保存在进程内存里，所以只能运行**一个副本**。

### 测试

```bash
docker compose up -d postgres
go test ./...                       # 规则、数据库和 WebSocket 测试

docker compose up -d --build        # E2E 需要服务运行在 8080
npm install && npm run e2e          # 需要本机装有 Chrome
npm run e2e:regression              # 7 个修复回归场景并发跑，同样支持 BASE_URL=...
```

E2E 会启动最多 10 个独立的 Chrome，真实点击页面打完 4 局（5、6、7、10 人），覆盖四种结局、掉线重连、房主转移和身份泄露检查，截图保存到 `screenshots/`。测别的地址用 `BASE_URL=...`。回归测试共用一个 Chrome、每人一个独立上下文，并发验证误触锁定、踢人/离线拦截、结算离开/换房、断网提示恢复、好人失败提示、连切设置与投票记录展开状态。

## 部署

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DATABASE_URL` | 本地开发库 | PostgreSQL 连接串，启动时自动建表 |
| `PORT` | `8080` | 监听端口 |
| `TRUSTED_PROXIES` | 空 | 放在 HTTPS 反向代理后面时填代理网段，多个用逗号分隔，用于识别真实 IP 和给 Cookie 加 `Secure` |
| `HOST_TRANSFER_TIMEOUT` | `30s` | 房主离线多久后转移 |

健康检查是 `GET /api/health`，数据库不可用时返回 503。

### 发布流程

1. 推送代码后，Jenkins 运行检查和测试，把镜像推送到 `ghcr.io/kaiwenyao/nightdeal:<commit 短 SHA>`。
   只有 `cmd/`、`internal/`、`web/`、Go 依赖、`Dockerfile`、`.dockerignore` 或 `Jenkinsfile` 有改动时才构建；只改文档、截图、E2E 等会自动跳过，需要时可以在 Jenkins 手动构建。
2. `main` 分支的构建会更新 k3s-home 仓库里的镜像版本。
3. 在 Argo CD 里对 nightdeal 点 **Sync**，新版才会上线。

## 历史

本仓库原名 `nightdeal-backend`，是微信小程序的 NestJS 后端，现已停用。旧代码在提交 [`214f5d6`](https://github.com/kaiwenyao/nightdeal/tree/214f5d6) 及更早的历史里。

## 许可证

[MIT](LICENSE)
