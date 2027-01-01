# EdgeOne Makers（腾讯云面板）部署

本项目在 EdgeOne Makers 上是**一个完整网站**：React 仪表盘作为静态资源，原版 Express 后端（完整打包，840 个模块）作为 Node Functions 运行。不是单文件应用。

## 面板配置

构建配置已写在仓库根的 [edgeone.json](../edgeone.json) 里，**优先级高于控制台设置**（官方文档："takes precedence over console project settings"），推送即生效，不需要在面板里改。

如需在控制台手动核对，按下表：

在 EdgeOne 控制台 → Pages → 导入 Git 仓库，按下表填写：

| 字段 | 值 |
| --- | --- |
| 仓库 | `LegspCpd/freellmapi-edge`，分支 `main` |
| 根目录 | `/`（仓库根，留空即可） |
| 安装命令 | `npm ci` |
| 构建命令 | `cd cloud-functions && npm ci --omit=dev && cd .. && node edgeone-deploy/build/build.js` |
| 输出目录 | `edgeone-deploy/.deploy` |
| Node 版本 | `22.x` |

### 环境变量

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `EDGEONE_LOGIN_EMAIL` | 可选 | 仪表盘登录账号，默认 `operator@edgeone` |
| `EDGEONE_LOGIN_PASSWORD` | **建议** | 仪表盘登录密码。不填时退回用访问令牌当密码（见下文），保证新部署不会把自己锁在外面 |
| `EDGEONE_JWT_SECRET` | 可选 | 登录会话（JWT）的签名密钥。不填则沿用 `EDGEONE_TOKEN_SECRET` / 构建密钥，所以同一次部署内改密码不会踢掉已有会话 |
| `EDGEONE_TOKEN_SECRET` | 建议 | 访问令牌与 API 侧密钥的派生种子。不填则每次构建随机生成一个新令牌 |
| `DATABASE_URL` | 可选 | Neon / Postgres 连接串。不填则使用 EdgeOne Blob 存储 |

改完环境变量要**重新部署**才生效（构建时把变量注入函数）。

完整清单（面板变量 + 上游 FreeLLMAPI 的全部环境变量，按类别分组）：[env-reference.md](env-reference.md)。

## 登录与两种调用方

### 浏览器：账号密码 → 会话 JWT

打开站点 → 登录框填 `EDGEONE_LOGIN_EMAIL` / `EDGEONE_LOGIN_PASSWORD` 那一对 → 拿到一个签名过的会话（HS256 JWT，7 天有效）。之后所有 `/api/*` 都认这个会话（`Authorization: Bearer <jwt>`、`X-API-Token`、`?token=` 三种带法都行），过期就重新登录。

关键点：**访问令牌不能当请求凭证**。它是登录密码的兜底值（没配 `EDGEONE_LOGIN_PASSWORD` 时）和 JWT 的签名种子，但直接拿它当 Bearer 调 `/api/*` 会得到 401——这样即使构建产物泄漏，也换不到仪表盘。想立刻踢掉所有已发出的会话：`POST /api/token/rotate`（换掉会话签名密钥，不用重新部署）。

### 命令行（`cli/`）怎么连这个部署

仓库里的 CLI 用 `--token` / `FREELLMAPI_DASHBOARD_TOKEN` 传的是**会话令牌**，正好对应这里的 JWT；`--api-key` / `FREELLMAPI_API_KEY` 对应 `/v1` 的 `freellmapi-…`。先换一个会话：

```bash
SESSION=$(curl -s -X POST https://<域名>/api/auth/login   -H 'Content-Type: application/json'   -d '{"email":"<EDGEONE_LOGIN_EMAIL>","password":"<EDGEONE_LOGIN_PASSWORD>"}'   | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')

FREELLMAPI_DASHBOARD_TOKEN="$SESSION" FREELLMAPI_API_KEY=freellmapi-…   node cli/dist/index.js keys list --url https://<域名>
```

会话 7 天过期，换一次就行。

### API 客户端：网关自己的 key

`/v1/*`、`/v1beta`、`/mcp` 完全不走浏览器那套，也不认访问令牌。它们认的是原版后端自己的统一密钥 `freellmapi-…`（在仪表盘 Keys 页面可以看到/重新生成），带法是 `Authorization: Bearer <key>` 或 `x-api-key`；缺 key 或 key 不对返回原版后端的 `401 Invalid API key`。

访问令牌（构建日志末尾打印，`EDGEONE_TOKEN_SECRET` 固定它）：

```
================ ACCESS TOKEN ================
<32 位随机令牌>
==============================================
source: build secret (random per build, embedded in the bundle)
```

## 为什么 `cloud-functions/` 必须在仓库根

EdgeOne 的平台 CLI 在构建脚本执行完之后，用 `process.cwd()`（仓库根）解析 `cloud-functions/` 目录并自行打包每个路由文件（CLI 源码 `Dte()`）。只有在那里找到函数，构建日志里才会出现：

```
[cli] Node functions build start
[cli] ✨ Node functions build completed successfully
...
Deploying functions
Functions completed: …
```

如果函数放在子目录（例如 `edgeone-deploy/cloud-functions/`），CLI 扫不到，会把项目当成**纯静态站点**：构建照样成功，但后端一行代码都不会部署，所有 `/api/*`、`/v1/*` 请求只会命中 SPA 回退。

## 目录结构

```
cloud-functions/            Node Functions 源码（平台约定位置，必须在仓库根）
  [[default]].js            唯一的函数入口：catch-all，把整个站点交给 lib/handler.js
  package.json              函数自己的依赖声明（平台构建时在此装 --omit=dev）
  lib/handler.js            网关：令牌门禁、路由分发、CORS、SPA 回退
  lib/legacy-app.js         把原版 Express app 接到 EdgeOne 请求上下文
  lib/express-bridge.js     请求转发到 127.0.0.1 上的 Express，响应回成 ReadableStream
  lib/original-app.mjs      原版后端整体打包（构建时生成，勿手改；不作为静态 import）
  lib/sqlite.js             better-sqlite3 的同步接口，由 sql.js WASM 实现
  lib/sqljs-entry.js        sql.js 入口的 ESM 版（48 KB，生成文件，替代 21 MB 的 npm 包）
  lib/sql-wasm-b64.js       SQLite WASM 字节（base64，单行字面量）
  lib/store.js, pg-store.js Blob / Neon 存储后端
edgeone-deploy/
  build/build.js            构建脚本：打包后端 → 编译仪表盘 → 组装输出
  build/bundle-original.js  esbuild 打包原版 server/src（开 minify）
  test/                     网关与存储测试
  .deploy/                  构建输出（gitignore，面板的"输出目录"）
```

## 构建做了什么

`node edgeone-deploy/build/build.js`：

1. esbuild 把 `server/src` 整体打包成 `cloud-functions/lib/original-app.mjs`（**minify**，5.95 MB → 3.47 MB），并把所有 `import.meta.url` 替换成常量（平台把函数编成 iife，`import.meta` 为空会直接崩）。
2. `npm run build -w client` 编译官方仪表盘到 `client/dist`。
3. 把仪表盘组装到 `edgeone-deploy/.deploy/`，写入 `edgeone.json`（响应头 + `cloudFunctions.nodejs.includeFiles`）和一个带运行时依赖的 `package.json`。函数不复制——平台 CLI 直接从仓库根打包它们。
4. 在日志末尾打印访问令牌。

## 三个平台的硬性约束（都踩过）

1. **函数体必须小**。平台把函数的所有静态 import 打进同一个包；把 3.5 MB 的后端 bundle 静态导进函数，函数一被调用就 `502 CLOUD_FUNCTION_INVOCATION_FAILED`（连 `/healthz` 都不响应，函数日志里什么都没有）。所以 `lib/legacy-app.js` 用**运行期拼出来的 specifier** 懒加载 `original-app.mjs`，再由 `edgeone.json` 的 `includeFiles` 把它作为独立文件复制到函数目录（运行时落在 `<函数根>/included_files/cloud-functions/lib/original-app.mjs`）。构建成功 ≠ 能运行，这条只有真调用才会暴露。
2. **`onRequest` 导出 = 一个路由入口**。`lib/handler.js` 因此导出 `handleRequest`，入口文件用 `export { handleRequest as onRequest }`——否则每加一个导数都会把同一份后端再打包一遍（曾经 13 个入口 × 5.9 MB，直接把平台的 esbuild 打 OOM）。
3. **长字符串不能跨行拼接**。900 KB 的 base64 拆成 7300 行 `'…'+'…'` 会让函数构建失败，同样的内容写成单行字面量就正常（见 `embed-sql-wasm.js`）。依赖要写在**部署根** `package.json` 里，只写在 `cloud-functions/package.json` 平台不会装。

## 体积控制

- **sql.js npm 包（21 MB）不进部署**：它是 devDependency，构建命令用 `npm ci --omit=dev`。运行时用的是 vendored 的 `lib/sqljs-entry.js`（48 KB）+ `lib/sql-wasm-b64.js`（WASM 字节）。
- `cloud-functions/node_modules` 只剩 Neon 驱动 + pages-blob，共 0.46 MB。
- 原版后端 minify 后 3.47 MB，作为 `includeFiles` 独立下发，不进函数 bundle。
- 输出目录不含函数副本，函数在仓库里只有一份。

重新生成 vendored 文件（升级 sql.js 后）：

```bash
cd cloud-functions && npm ci && cd ..
node edgeone-deploy/build/embed-sqljs-entry.js
node edgeone-deploy/build/embed-sql-wasm.js
```

## 高级版：全部解锁，没有付费入口

上游的 Premium 是"付费换更快的模型目录档位"（live feed vs 每月快照），所有真正的功能本身不需要授权。这个部署把它做成：

- 没有 license 时 `/api/premium` 返回**合成的 lifetime 授权**（`hasKey: false`），功能全开、界面显示"已解锁"，不会有任何升级提示。
- **真密钥照样能激活**：`POST /api/premium/key` 原样转发给原版后端，由它去上游 license 服务校验、存库；`DELETE` 同理。激活成功后 `/api/premium` 返回的就是上游的真实授权（plan、到期时间、账单门户 URL、live 目录档位都跟着来），目录同步也会切成 live feed。
- 前端去掉了付费入口：账户菜单里的"升级"项、"前往定价"外链、upsell 卡片、账单门户按钮全部移除；保留"输入已有密钥激活 / 移除密钥"——那是连正版服务器的通道，不是购买入口。

## 排障：请求失败时先看这三件事

1. **有没有 provider key**。没有 key 时 `/v1/chat/completions` 一定是 `503 no_providers_configured`；`/api/keys` 是空数组就是这种情况。
2. **这个域名在你的运行环境里解析得到吗**。函数出网正常（实测 openrouter / groq / cerebras / gemini / mistral / together / hyperbolic / sambanova / nvidia / huggingface / cloudflare / siliconflow / 智谱 / 千帆 / pollinations / aihorde / requesty / opencode-zen / puter 都能连），但个别域名在境内出口解析不了——例如 `models.inference.ai.azure.com`（GitHub Models）会返回 `Could not reach … could not resolve`。要验任意域名，登录后用「自建端点 → 发现模型」这条接口：

   ```bash
   curl -s -X POST https://<域名>/api/keys/custom/discover-models      -H "Authorization: Bearer <会话JWT>" -H 'Content-Type: application/json'      -d '{"baseUrl":"https://api.groq.com/openai/v1","apiKey":"probe-invalid"}'
   ```
   200 / 401 / 403 / 429 都说明域名可达（401 只是 key 不对）；`Could not reach` 才是网络层问题。
3. **自动切换需要多个可用 provider**。`model: "auto"` 的候选来自目录里"当前有 key 的 platform"，失败会按 attempt trail 换下一个；只有一个 provider 时没有第二跳可换。一次失败还会把该 key 放进约 1 分钟的冷却，期间返回 `429 … comes back in about 1 minute`。想看/改切换顺序：`GET /api/fallback` 是整条链，`PUT /api/fallback` 传数组（每项 `{ modelDbId, priority, enabled }`）即可重排。

## 跟着上游更新（推荐流程）

这个端口刻意**不改官方逻辑**：`server/src` 原封不动打包进函数，仪表盘就是官方 `client` 的构建产物。所以"更新边缘"= 先更新官方源码，再重新打包：

```bash
# 只看落后多少（不会动工作区）
node scripts/sync-upstream.mjs --check

# 拉取 + 合并上游 main，然后重装依赖、重编译仪表盘、重新生成函数 bundle
node scripts/sync-upstream.mjs

# 只合并，不重新打包
node scripts/sync-upstream.mjs --no-build
```

脚本会核对工作区是否干净（不干净就拒绝合并）、合并冲突时停下让你处理、合并后自动 `npm ci` + 构建 `client` + 跑 `edgeone-deploy/build/build.js`，最后提示你提交哪些产物。配套的回归命令：

```bash
cd edgeone-deploy && node --experimental-test-module-mocks --test test/*.test.mjs   # 61 个边缘用例
cd server && npm test                                                               # 官方服务端完整套件
cd client && npm test                                                               # 官方前端 649 个用例
```

官方代码里**在 EdgeOne 上跑不起来的部分已经从这个 fork 删掉**：`desktop/`（Electron 应用）、`docker/`、`Dockerfile`、`docker-compose.yml`、`docker-entrypoint.sh`、`examples/`，以及只为它们服务的 `desktop-*` / `test:docker` 脚本和三个 GitHub workflow（desktop-release、docker、msstore-catchup）。

保留的是部署真正需要的：`server/src`（原样打包进函数）、`client/src`（官方仪表盘）、`shared/`、`cli/`（本地 CLI，可连这个部署）、`docs/` 与 README。

注意：以后 `node scripts/sync-upstream.mjs` 合并上游时，上游会把这些被删掉的路径**重新带回来**，需要按提示丢弃（`git checkout --ours` / `git rm -r`）。这是主动精简与"零冲突跟随上游"之间的取舍。

## 存储：边缘热路径 + Neon 冷备份

```
KV（绑定了 KV 命名空间）或 Blob  →  热路径：所有读写都走这里
另一份边缘存储               →  暖备：热路径故障时接管，写入镜像一份
Neon（DATABASE_URL）        →  冷备份：只由定时任务写，请求路径完全不碰
```

为什么这样：Neon 免费额度是按"计算时间 + 数据传输"算的，之前每个请求都读一次整库快照、写一次快照，几天就把额度打满并导致 402 → 整站不可用。现在**普通请求一次 Neon 都不碰**（实测 `fake.connections.length === 0` 的用例守着这条）。

Neon 只出现在三个地方，**都不在请求路径上**：

- **冷启动**：只要 KV / Blob 任意一份有镜像，启动就只用边缘副本，一次 Neon 查询都不发（只有两份边缘存储都空，也就是清空后第一次启动，才从 Neon 恢复）；
- **加密密钥找回**：只有当边缘候选密钥解不开全部已存 key（比如只从 Neon 恢复过数据库）时，才读 Neon 的一条配置文档；正常启动不读；
- **`snapshot-sync` 任务**（每 10 分钟到期，后台跑在 `waitUntil` 里）：稳态下只读一条几十字节的 meta 文档（`db/snapshot-meta`，只含 rev），确认备份没被动过就什么都不做；只有备份被外部换过（恢复了 Neon 备份、换了分支）才去读整库镜像并做并集合并；推送只在镜像 rev 变了时发生、**最多每小时一次**，并且 **gzip 压缩**后再写（镜像 1.7 MB → 压缩后约 200 KB），写失败（比如 402）退避 1 小时；
- 进度记在 `freellm-config` 的 `jobs/neon-sync` 文档里（`rev` / `lastMetaCheckMs` / `lastPushMs` / 各种 `*Error`），`GET /api/diagnostics/storage` 可以直接看。

因为"备份还是上次推上去的那份"时不做合并，**本地删除的行不会被冷备复活**；只有备份 rev 和我们上次推的 rev 不一致时才会合并。

### 恢复与合并（不会互相覆盖）

冷启动会把 **KV 和 Blob 两份快照都读出来**（Neon 只在两份都空时参与），取 rev 最新的那份当基底，其余按**主键并集合并**：

- 只在一侧存在的行（比如你恢复到 Neon 的 9 个 key，或之后在仪表盘新加的 key）→ **都保留**；
- 两侧都有同一主键 → 保留基底那份（不覆盖你后来的修改）；
- 没有主键的表 → 以基底为准（无法安全去重）；
- 合并发生后立刻把结果**写回三份**（KV / Blob 各一份明文，Neon 一份 gzip），并 bump rev。

实现见 `cloud-functions/lib/snapshot-merge.js`，`test/snapshot-merge.test.mjs` 覆盖了并集、冲突、无主键表、坏镜像四种情况。

### 加密密钥跟着数据走

上游用一把 AES-256-GCM 密钥（`ENCRYPTION_KEY`，64 位 hex）加密各平台的 API key。这里这把密钥除了存在 `freellm-config` 的 `auth/encryption-key` 文档里，还会写进数据库镜像自己的 `settings` 表（`edge_encryption_key`）：

- 启动时会把**边缘副本（KV / Blob）的配置文档**和**每份镜像里的 settings**都当成候选，拿已存的 `api_keys` 密文逐个试解，能解开的才用，并把配置文档修回这把密钥；只有这些候选都解不开全部 key 时，才会额外读一条 Neon 的配置文档当候选；
- 所以热存储换了一份（Neon → KV、换了新的 KV 绑定、只从 Neon 备份恢复）也不会让已存的 provider key 变成 `[decrypt failed]`；
- 面板环境变量里显式配了 `ENCRYPTION_KEY` 时以它为准（上游语义）。

### 旧镜像的迁移

每次冷启动都会走一遍上游自己的 `initDb`（`runMigrationsSync('up')`），而不只是新库：老版本写下的镜像因此会自动补上后来新增的表/列（例如 `routing_tiers`、`api_keys.daily_request_cap`），不会出现"镜像能读、但新代码查的表不存在"（`fusion`/`auto` 报 500）。迁移是幂等的，已应用的会跳过。

### 诊断接口（需要登录会话）

- `GET /api/diagnostics/encryption`：provider key 加密密钥这次启动用了哪个候选（来源 + 指纹）、每个候选能解开几条密文、`stored_secrets` / `opened_secrets`，以及启动时读了哪些副本、以哪份为基底、合并了多少行、哪个后端读失败（不返回任何密钥明文）；
- `GET /api/diagnostics/storage`：每个后端在 `freellm-config` / `freellm-keys` / `freellm-state` 里有哪些 key（只有名字，没有值）、KV 的 `cfg:` 缓存，以及 `jobs/neon-sync` 的同步进度。

`GET /healthz?deep=1` 可以看当前各角色：

```json
{"kv":"bound","storage":{"authoritative":"kv","mode":"primary",
 "chain":["kv","blob","neon"],"blob":"ok"}}
```

## 已知限制

- **备份是实例本地的**：`POST /api/backups` 把 dump 写到函数容器的临时目录（`os.tmpdir()`），同一个实例里能建、能列、能下载，但实例回收后就没了。真正的持久化是数据库快照那条路（Blob / Neon），不是备份文件。
- **Ollama 模拟 / MCP 服务 / 更新检查**按上游默认关闭，打开要在仪表盘里配。
- **登录与账号体系**：部署只有一套由环境变量配置的账号（`EDGEONE_LOGIN_EMAIL` / `EDGEONE_LOGIN_PASSWORD`），没有注册、OIDC、多用户；`/api/auth/oidc/*` 会明确拒绝。

## 验证

```bash
# 单元测试（70 个）
cd edgeone-deploy
node --experimental-test-module-mocks --test test/dashboard.test.mjs test/gateway.test.mjs test/legacy-app.test.mjs test/pg-store.test.mjs

# 线上健康检查
curl -i https://<你的域名>/healthz
```

`/healthz` 返回 200 + JSON 说明后端函数已正常加载；502 说明函数在模块加载阶段崩溃。

一条能一次验完的清单（`TOKEN` 是构建日志末尾打印的访问令牌）：

```bash
curl -s https://<域名>/healthz                 # {"ok":true,...}
curl -s https://<域名>/v1/models               # 401 Invalid API key（原版后端的 key 校验生效）
curl -s -H "Authorization: Bearer $TOKEN" https://<域名>/v1/models   # 完整模型目录
curl -s -H "Authorization: Bearer $TOKEN" https://<域名>/api/keys    # 200 []
curl -s https://<域名>/api/keys                # 401 Missing access token（浏览器那条门）
```

注意 `curl -L` 会把 POST 变成 GET（预览链接是 302），测 POST 时先 `-c cookie` 取到 cookie，再不带 `-L` 发请求，否则会看到"body 为空"的假故障。
