# EdgeOne Makers（腾讯云面板）部署

本项目在 EdgeOne Makers 上是**一个完整网站**：React 仪表盘作为静态资源，原版 Express 后端（完整打包，840 个模块）作为 Node Functions 运行。不是单文件应用。

## 面板配置

在 EdgeOne 控制台 → Pages → 导入 Git 仓库，按下表填写：

| 字段 | 值 |
| --- | --- |
| 仓库 | `LegspCpd/freellmapi-edge`，分支 `main` |
| 根目录 | `/`（仓库根，留空即可） |
| 安装命令 | `npm ci` |
| 构建命令 | `cd cloud-functions && npm ci && cd .. && node edgeone-deploy/build/build.js` |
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

EdgeOne 的平台 CLI 在构建脚本执行完之后扫描**工作目录（仓库根）**下的 `cloud-functions/`。只有在那里找到函数，构建日志里才会出现：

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
3. 把函数树（含 `node_modules`）和仪表盘一起组装到 `edgeone-deploy/.deploy/`，写入 `edgeone.json` 响应头。
4. 在日志末尾打印访问令牌。

## 验证

```bash
# 单元测试（54 个）
cd edgeone-deploy
node --experimental-test-module-mocks --test test/dashboard.test.mjs test/gateway.test.mjs test/legacy-app.test.mjs test/pg-store.test.mjs

# 线上健康检查
curl -i https://<你的域名>/healthz
```

`/healthz` 返回 200 + JSON 说明后端函数已正常加载；返回 502 说明函数在模块加载阶段崩溃，看构建日志里的 `Node functions build` 段。
