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
  index.js, healthz.js, …   路由入口，re-export onRequest
  api/ v1/ v1beta/ mcp/     各 API 前缀的 catch-all 入口
  lib/handler.js            网关：鉴权、限流、分发
  lib/legacy-app.js         把原版 Express app 接到 EdgeOne 请求上下文
  lib/original-app.mjs      原版后端整体打包（构建时生成，勿手改）
  lib/sqlite.js             better-sqlite3 的同步接口，由 sql.js WASM 实现
  lib/sqljs-entry.js        sql.js 入口的 ESM 版（48 KB，生成文件，替代 21 MB 的 npm 包）
  lib/sql-wasm-b64.js       SQLite WASM 字节（base64 内嵌）
  lib/store.js, pg-store.js Blob / Neon 存储后端
edgeone-deploy/
  build/build.js            构建脚本：打包后端 → 编译仪表盘 → 组装输出
  build/bundle-original.js  esbuild 打包原版 server/src
  test/                     网关与存储测试
  .deploy/                  构建输出（gitignore，面板的"输出目录"）
```

## 构建做了什么

`node edgeone-deploy/build/build.js`：

1. esbuild 把 `server/src` 整体打包成 `cloud-functions/lib/original-app.mjs`，并把所有 `import.meta.url` 替换成常量（平台把函数编成 iife，`import.meta` 为空会直接崩）。
2. `npm run build -w client` 编译官方仪表盘到 `client/dist`。
3. 把仪表盘组装到 `edgeone-deploy/.deploy/`（纯静态），写入 `edgeone.json` 响应头。函数不复制——平台 CLI 直接从仓库根打包它们。
4. 在日志末尾打印访问令牌。

## 体积控制

平台函数构建器曾因体积过大失败（`Build failed in production mode: The service is no longer running`）。现在的做法：

- **sql.js npm 包（21 MB）不进部署**：它是 devDependency，构建命令用 `npm ci --omit=dev`。运行时用的是 vendored 的 `lib/sqljs-entry.js`（48 KB）+ `lib/sql-wasm-b64.js`（WASM 字节）。
- `cloud-functions/node_modules` 只剩 Neon 驱动 + pages-blob，共 0.46 MB。
- 输出目录不含函数副本，函数在仓库里只有一份（约 7 MB，其中 5.7 MB 是后端 bundle）。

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

`/healthz` 返回 200 + JSON 说明后端函数已正常加载；返回 502 说明函数在模块加载阶段崩溃，看构建日志里的 `Node functions build` 段。
