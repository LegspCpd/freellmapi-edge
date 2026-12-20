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
| `EDGEONE_TOKEN_SECRET` | 建议 | 仪表盘访问令牌的派生种子。不填则每次构建随机生成一个新令牌 |
| `DATABASE_URL` | 可选 | Neon / Postgres 连接串。不填则使用 EdgeOne Blob 存储 |

## 访问令牌

构建完成后，令牌打印在**构建日志的最末尾**：

```
================ ACCESS TOKEN ================
<32 位随机令牌>
==============================================
source: build secret (random per build, embedded in the bundle)
```

登录仪表盘时把它当作密码输入。设置 `EDGEONE_TOKEN_SECRET` 后令牌固定，不再随构建变化。

### 两种调用方，两把门

| 调用方 | 怎么过门 | 说明 |
| --- | --- | --- |
| 浏览器（仪表盘 `/api/*`） | 登录框里把访问令牌当密码 | 除 `/api/auth/*` 外所有 `/api/*` 都需要。`Authorization: Bearer`、`X-API-Token`、`?token=` 三种带法都认 |
| API 客户端（`/v1/*`、`/v1beta`、`/mcp`） | `Authorization: Bearer <同一个令牌>` 或 `x-api-key` | **不经过浏览器那一套**：没有会话、没有登录页。缺 key 或 key 不对时返回原版后端的 401（`Invalid API key`） |

也就是说，API 直连只需要 header 里带 key；只有用浏览器打开仪表盘才需要输入访问密钥。`/v1/models` 之类同样是 key 鉴权，不会匿名开放。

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

## 验证

```bash
# 单元测试（54 个）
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
