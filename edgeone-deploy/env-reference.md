# 环境变量清单（EdgeOne Makers 部署）

> 面板里配的变量在**构建时注入函数**，改完要重新部署才生效。
> 上游 FreeLLMAPI 的变量由 `cloud-functions/lib/legacy-app.js` 原样镜像到 `process.env`：**全部可选**，不配就用上游默认值；每个变量的完整说明在仓库根的 [`.env.example`](../.env.example)。

## 1. 面板里要配的（EdgeOne 部署层）

| 变量 | 必填 | 默认 | 作用 |
| --- | --- | --- | --- |
| `EDGEONE_LOGIN_EMAIL` | 可选 | operator@edgeone | 仪表盘登录邮箱（现在是 `me@legspcpd.top`） |
| `EDGEONE_LOGIN_PASSWORD` | 建议 | 回退为访问令牌 | 仪表盘登录密码；同时是 key 导出/再验证对话框要输的密码 |
| `EDGEONE_JWT_SECRET` | 可选 | EDGEONE_TOKEN_SECRET → 构建密钥 | 登录会话（HS256 JWT，7 天有效）的签名密钥；不填则沿用令牌种子，同一次部署内改密码不会踢掉已有会话 |
| `EDGEONE_TOKEN_SECRET` | 建议 | 每次构建随机生成 | 访问令牌的派生种子（SHA-256 → 32 位）；填了以后跨重建保持同一个令牌，`node edgeone-deploy/build/build.js --print-token` 可打印 |
| `EDGEONE_ACCESS_TOKEN` | 可选 | — | 直接指定访问令牌（优先级最高；≥10 位，含字母+数字+符号，无空格引号） |
| `ENCRYPTION_KEY` | 可选 | 存在配置文档/镜像里的那把 | 64 位 hex 的 AES-256-GCM 密钥，加密各平台 provider key。不填沿用存储里的那把（现在的指纹 `sha256:10a31801…`）；填了以它为准 |
| `DATABASE_URL` | 可选 | 不填就不用 Neon | Neon / Postgres 连接串。填了把 Neon 当**冷备份**：请求路径不碰它，后台任务每小时最多读一条 meta、推一次 gzip 镜像 |
| `UPSTREAM_BASE_URL` | 可选 | — | 把 `/api/models`、`/v1` 代理到外部 OpenAI 兼容上游时用；一般不用填 |
| `UPSTREAM_API_KEY` | 可选 | — | 上面那条配套的上游 key |

还有一个**不是环境变量**的绑定：面板「存储」里绑定的 KV 命名空间（变量名 `KV` 或 `my_kv`）。绑定后 KV 是热存储、Blob 当暖备；没绑就只用 Blob。

## 2. 上游 FreeLLMAPI 的全部变量（按类别，全部可选）

### 基础 / 安全 / 限流 / 流式

- `PORT`（默认 `3001`）
- `HOST`（默认 `::`）
- `HOST_BIND`（默认 `0.0.0.0`）
- `ALLOWED_HOSTS`（默认 `localhost`）
- `TRUST_PROXY`（示例 `100.64.0.0/10,192.168.1.10`）
- `DASHBOARD_ORIGINS`（示例 `http://my-server.local,http://192.168.1.50`）
- `CSP_UPGRADE_INSECURE_REQUESTS`（默认 `false`）
- `PROXY_RATE_LIMIT_RPM`（默认 `120`）
- `ADMIN_RATE_LIMIT_RPM`（默认 `600`）
- `REQUEST_BODY_LIMIT_MB`（默认 `25`）
- `REQUEST_MAX_TOKENS_BUDGET`（默认 `0`）
- `STREAM_KEEPALIVE_MS`（默认 `10000`）
- `SLOW_ENDPOINT_BUFFER_MS`（默认 `10000`）
- `VALIDATE_TOOL_ARGUMENTS`（默认 `1`）
- `FREELLMAPI_COMPRESSION`（默认 `off`）
- `CLIENT_DIST`（示例 `/path/to/client/dist`）
- `DEV_MODE`
- `FREELLMAPI_GRACEFUL_MIDSTREAM_CLOSE`

### 数据库 / 备份 / 配置

- `FREEAPI_DB_PATH`（示例 `/app/server/data/freellmapi.db`）
- `FREEAPI_DB_DIR_HARDENING`（默认 `1`）
- `FREEAPI_ENV_PATH`（示例 `/path/to/.env`）
- `FREEAPI_CONFIG_PATH`（示例 `/app/server/data/freellmapi.config.json`）
- `FREEAPI_CONFIG_JSON`（示例 `{"admin":{"email":"ops@example.com","password":"change-me"},"license":"...","keys":[{"platform":"groq","key":"gsk_...","label":"main"}],"routing":{"strategy":"balanced"}}`）
- `FREEAPI_DB_BACKUP_URL`（示例 `https://example.com/freellmapi.db.backup`）
- `FREEAPI_DB_BACKUP_PATH`（示例 `/app/server/data/freellmapi.db.backup`）
- `FREEAPI_DB_BACKUP_TOKEN`
- `FREEAPI_DB_BACKUP_KEY`（示例 `use-a-separate-64-char-hex-key-or-omit-to-use-ENCRYPTION_KEY`）
- `FREEAPI_DB_BACKUP_INTERVAL_MS`（默认 `300000`）
- `AUTO_BACKUP_DUMP_RETENTION`（默认 `10`）
- `FREEAPI_DESKTOP`

### 出站代理 / Fetch Relay

- `PROXY_URL`（默认 `socks5h://127.0.0.1:1080`）
- `PROXY_MODE`（默认 `fetch-relay`）
- `FETCH_RELAY_TOKEN`（示例 `generate-a-long-random-token`）
- `ALL_PROXY`（默认 `socks5h://127.0.0.1:1080`）
- `HTTPS_PROXY`（默认 `http://proxy.corp.com:8080`）
- `HTTP_PROXY`（默认 `http://proxy.corp.com:8080`）
- `NO_PROXY`（默认 `localhost,127.0.0.1,.internal.corp`）
- `PROXY_REQUIRED_PLATFORMS`（默认 `google`）
- `FREEAPI_PROXY_LOCAL_DESTINATIONS`（默认 `true`）
- `FREEAPI_BLOCK_PRIVATE_PROVIDER_URLS`（默认 `true`）
- `PROXY_TEST_URL`

### 上游超时 / 回退 / 降级

- `FALLBACK_MAX_ATTEMPTS`（默认 `20`）
- `FALLBACK_TIME_BUDGET_MS`（默认 `45000`）
- `FALLBACK_ATTEMPT_SILENT_MS`（默认 `60000`）
- `FALLBACK_DETAIL_HEADER`（默认 `1`）
- `MAX_CONSECUTIVE_UPSTREAM_FAILS`（默认 `0`）
- `TTFB_BUDGET_DISABLED`（默认 `1`）
- `TTFB_BUDGET_HALF_LIFE_MS`（默认 `172800000`）
- `TTFB_BUDGET_MIN_SAMPLES`（默认 `5`）
- `TTFB_BUDGET_WINDOW_MS`（默认 `604800000`）
- `PROVIDER_TIMEOUT_NVIDIA`（默认 `300000`）
- `PROVIDER_STREAM_STALL_TIMEOUT_MS`（默认 `90000`）
- `PROVIDER_STREAM_STALL_TIMEOUT_OLLAMA`（默认 `240000`）
- `PROVIDER_DAILY_REQUEST_CAP_OPENROUTER`（默认 `50`）
- `DEGRADED_ENTRY_GRACE_MS`
- `DEGRADED_EXIT_GRACE_MS`
- `DEGRADED_HEALTHY_RATIO`
- `DEGRADED_MIN_PROVIDERS`
- `HEALTH_TRANSPORT_PARK_AFTER`

### 路由 / 模型 / 目录

- `MODEL_ROUTING_OVERRIDES`（默认 `{"gpt-4o": 0.2, "gpt-oss-120b": 1.5}`）
- `MODELSCOPE_VALIDATE_CACHE_MS`（默认 `86400000`）
- `MCP_INFERENCE_DEFAULT_MODEL`（默认 `auto`）
- `MCP_INFERENCE_TIMEOUT_MS`（默认 `120000`）
- `BUILTIN_MODEL_DISCOVERY`
- `CATALOG_BASE_URL`
- `CATALOG_PUBKEY`
- `CATALOG_SYNC_DISABLED`
- `CUSTOM_MODEL_CATALOG_MAX_MB`
- `CUSTOM_MODEL_SYNC_FREE_PATTERNS`
- `CUSTOM_MODEL_SYNC_INTERVAL_MS`
- `NOUS_USER_TAG`
- `PREMIUM_SITE_URL`
- `ROUTER_PROVIDER_MOMENT_ATTRIBUTION`

### 健康检查 / 探活 / 配额

- `HEALTH_CHECK_INTERVAL_MS`（默认 `300000`）
- `MODEL_PROBE_ENABLED`（默认 `1`）
- `MODEL_PROBE_MAX_PER_PASS`（默认 `3`）
- `CLOUDFLARE_DAILY_NEURON_CAP`（默认 `9000`）
- `CLOUDFLARE_NEURON_ANALYTICS`（默认 `1`）
- `COOLDOWN_PROBE_DISABLED`
- `COOLDOWN_PROBE_MAX_PER_PASS`
- `HEALTH_CHECK_CONCURRENCY`
- `HEALTH_CHECK_MIN_SPACING_MS`
- `HEALTH_CHECK_RATE_LIMIT_SKIP_MS`

### 图片 / 媒体

- `IMAGE_NORMALIZE`（默认 `on`）
- `IMAGE_NORMALIZE_MAX_DIMENSION`（默认 `2048`）
- `IMAGE_NORMALIZE_THRESHOLD_KB`（默认 `1024`）
- `IMAGE_NORMALIZE_QUALITY`（默认 `90`）
- `IMAGE_NORMALIZE_MAX_PIXELS`（默认 `67108864`）

### 响应缓存

- `RESPONSE_CACHE`（默认 `false`）
- `RESPONSE_CACHE_TTL_SECONDS`（默认 `3600`）
- `RESPONSE_CACHE_MAX_ENTRIES`（默认 `5000`）
- `RESPONSE_CACHE_MAX_TEMPERATURE`（默认 `1.0`）
- `RESPONSE_CACHE_PERSIST`（默认 `true`）

### 日志 / 分析 / 保留策略

- `REQUEST_ANALYTICS_RETENTION_DAYS`（默认 `90`）
- `REQUEST_ANALYTICS_MAX_ROWS`（默认 `100000`）
- `REQUEST_ANALYTICS_LOG_CLIENT`（默认 `true`）
- `SERVER_LOGS_RETENTION_DAYS`（默认 `7`）
- `SERVER_LOGS_MAX_ROWS`（默认 `50000`）
- `SEARCH_LOGS_RETENTION_DAYS`（默认 `90`）
- `SEARCH_LOGS_MAX_ROWS`（默认 `100000`）
- `DECISION_LOGS_RETENTION_DAYS`（默认 `90`）
- `DECISION_LOGS_MAX_ROWS`（默认 `100000`）
- `QUOTA_OBSERVATIONS_RETENTION_DAYS`（默认 `7`）
- `QUOTA_OBSERVATIONS_MAX_ROWS`（默认 `50000`）

### 计费告警 / Wrapped

- `BUDGET_ALERT_WEBHOOK_URL`（默认 `https://hooks.example.test/abc`）
- `WRAPPED_ENABLED`（默认 `true`）
- `WRAPPED_START`（默认 `2026-12-01`）
- `WRAPPED_END`（默认 `2026-12-31`）
- `WRAPPED_SERVICE_URL`（默认 `https://wrapped.freellmapi.co`）

### OIDC 单点登录（本部署不支持）

- `OIDC_ISSUER_URL`（默认 `https://auth.example.com/application/o/freellmapi/`）
- `OIDC_CLIENT_ID`（默认 `freellmapi`）
- `OIDC_CLIENT_SECRET`
- `OIDC_REDIRECT_URI`（默认 `https://llm.example.com/api/auth/oidc/callback`）
- `OIDC_SCOPES`（默认 `openid email profile`）
- `OIDC_PROVIDER_NAME`（默认 `SSO`）
- `OIDC_ALLOWED_EMAILS`（默认 `you@example.com`）
- `OIDC_ALLOWED_GROUPS`（默认 `freellmapi-admins`）
- `OIDC_ALLOW_ANY_USER`（默认 `false`）
- `OIDC_AUTO_PROVISION`（默认 `true`）
- `OIDC_AUTO_REDIRECT`（默认 `false`）
- `OIDC_DISABLE_PASSWORD_LOGIN`（默认 `false`）
- `OIDC_GROUPS_CLAIM`（默认 `groups`）
- `OIDC_POST_LOGOUT_REDIRECT_URI`（默认 `https://llm.example.com/`）
- `OIDC_REQUIRE_VERIFIED_EMAIL`（默认 `true`）
- `OIDC_ALLOW_INSECURE_HTTP`（默认 `false`）

### CLI / 桌面 / 嵌入宿主（本部署无关）

- `FREELLMAPI_UPDATE_CHECK`（默认 `off`）
- `FREELLMAPI_UPDATE_GITHUB_TOKEN`
- `FREELLMAPI_CONTEXT_HANDOFF`（默认 `on_model_switch`）
- `FREELLMAPI_INJECT_SYSTEM_DATE`（默认 `off`）
- `WATCHTOWER_TOKEN`
- `FREELLMAPI_COMMIT_SHA`
- `FREELLMAPI_HOST_BIND`
- `FREELLMAPI_INSTALL_METHOD`
- `FREELLMAPI_SELF_UPDATE_TOKEN`
- `FREELLMAPI_SELF_UPDATE_URL`
- `KUBERNETES_SERVICE_HOST`

