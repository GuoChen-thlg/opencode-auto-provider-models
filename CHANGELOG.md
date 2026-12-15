# Changelog

All notable changes to this project will be documented in this file.

## [0.5.2] - 2026-12-15

- fix: 输入模态识别新增图片能力布尔开关 `supports_images` / `supportsImages` / `supports_vision` / `supportsVision`，此前只给布尔开关、不返回 `modalities` 数组的上游（如 WorkBuddy/workbuddy2api）全部模型被误标为纯文本
- fix: `disabled_multimodal` 为 true 时强制纯文本，避免放行上游明确禁用的多模态能力
- fix: 上下文窗口识别新增 `context_length`（WorkBuddy/workbuddy2api 口径）与 `max_allowed_size` 兜底，此前这类上游的全部模型因字段名不匹配被压到 OpenCode 默认的 `context: 200000`
- fix: 只声明上下文窗口、未声明输出上限时补默认输出 32000，不再整体丢弃 `limit` 而退回默认上下文
- fix: 输出上限大于上下文窗口时收敛到上下文窗口以内，避免出现 `output > context` 的非法组合
- refactor: 上下文窗口与输出上限改为候选字段表 `CONTEXT_FIELDS` / `OUTPUT_FIELDS` 统一取值

## [0.5.1] - 2026-12-12

- fix: 远端返回 `max_input_tokens: null` 等不规范数据时不再生成缺 `context` 的 `limit`（此前会导致 OpenCode `/api/model` 序列化失败、整个模型列表 500）
- fix: v2 enrich 补齐 limit 时只在 `context` 与 `output` 都齐全后才写入，避免产生含 `undefined` 或键不完整的 limit
- chore: 移除仓库内 `opencode.jsonc` 的本地调试插件配置

## [0.5.0] - 2026-11-26

- feat: 支持自定义请求头，三层来源优先级为 插件全局 `headers` < provider 配置 headers（v1 的 `options.headers` / v2 的 `settings.headers`）< `provider` 条目上的 `headers`
- feat: header 值支持 `{env:VAR}` 整值展开，环境变量缺失时丢弃该 header 并告警，避免发出空鉴权头
- feat: header 名按大小写不敏感合并；显式提供的 `authorization` 不会被 `apiKey` 派生的 `Bearer` 覆盖
- fix: `cacheTTL` 与 inflight 去重的缓存键纳入 headers，不同 headers 的请求不再互相串用缓存

## [0.4.0] - 2026-11-04

- fix: v2 enrich 不再覆盖远端声明的非默认 modalities，修复 models.dev 过时数据导致 image input 能力丢失；远端为默认纯文本时仍由 enrich 兜底，与 v1 行为对齐
- feat: v2 新增 `refreshInterval` 选项，按固定间隔定时重新拉取模型列表（默认 `3600000` 即 1 小时，设为 `0` 关闭）
- feat: 定时刷新仅在模型列表有变化时触发 `provider.reload()`；刷新失败保留已有列表；上一轮未完成时跳过本轮，避免请求堆积
- feat: `setup()` 返回 cleanup 函数，插件卸载时清除定时刷新定时器
- refactor: 抽取 `syncProvidersV2()`，启动同步与定时刷新共用同一套同步逻辑

## [0.3.1] - 2026-10-10

- fix: v2 启动时 `ctx.provider.get()` 抛 `Provider not found`，原逻辑直接跳过导致模型列表同步中断
- fix: `provider.get()` 失败改为重试 5 次（间隔 500ms），仍失败则回退到空 settings，只要 provider 配置带 `baseURL` 仍可正常同步
- refactor: 使用 `Plugin.define()` 包装 v2 定义，对齐官方插件写法
- chore: `@opencode/plugin` 从 devDependencies 移入 dependencies（运行时依赖）

## [0.3.0] - 2026-10-10

- feat: 完整支持 OpenCode v2 plugin API，v2 入口为 `setup(ctx)` 函数
- feat: v2 通过 `ctx.provider.transform()` 注册模型补丁，`ctx.provider.reload()` 触发模型列表刷新
- feat: v2 从插件 `options` 中读取 provider 的 `baseURL`/`apiKey`（v2 的 `Provider.Info` 不返回 `settings.baseURL`）
- chore: 新增 `@opencode/cli` / `@opencode/plugin` devDependencies 用于本地 v2 调试
- chore: 新增 `npm run dev` 脚本启动本地 v2 服务

## [0.2.2] - 2026-09-20

- fix: v2 从 `ctx.config.providers[id].settings` 读取 `baseURL`（`ctx.provider.get()` 不返回 settings）
- fix: 增加 `base_url` 字段兼容性检查

## [0.2.1] - 2026-09-20

- fix: v2 支持 `modelID` 字段，正确映射远程模型 ID 到 OpenCode model ID
- fix: 保留现有 catalog 条目的 `modelID` 字段

## [0.2.0] - 2026-09-20

- breaking: 合并 v1 和 v2 到单一入口点，移除 `opencode-auto-provider-models-v2.js`
- feat: 插件同时支持 OpenCode v1 (`server()`) 和 v2 (`id` + `setup()`)
- feat: v2 使用新的 `ctx.provider.transform()` API（替代旧的 `ctx.catalog.transform()`）
- refactor: 共享公共逻辑（fetchRemoteModels、shouldKeepModel 等），减少代码重复
- test: 更新测试适配新的导出格式
- docs: 更新 README 文档说明新的使用方式

## [0.1.12] - 2026-08-14

- feat: add OpenCode v2 plugin support via `@guochen-thlg/opencode-auto-provider-models/v2` entrypoint (`opencode-auto-provider-models-v2.js`)
- feat: v2 entrypoint injects models through `ctx.catalog.transform` + reload using native v2 model shape (`capabilities`/`limit`/`family`)
- refactor: `provider` entries and options (`enrich`/`timeout`/`cacheTTL`/`startupTimeout`/`include`/`exclude`) behave identically in v1 and v2
- test: add `test/plugin-v2.test.js` covering entry shape, catalog settings, filters, caching, and enrich mapping
- docs: add OpenCode v2 setup guide to README (EN and ZH)

## [0.1.11] - 2026-07-16

- fix: include suffix keys in enrich cache for provider/org model ID matching
- fix: enrich name overrides modelId fallback when remote lacks name field
- fix: enrich modalities/limit overrides plugin defaults when remote lacks them
- test: add suffix matching test with xiaomi mimo models

## [0.1.10] - 2026-07-16

- fix: include `enrichment.js` in package files so ESM import resolves correctly

## [0.1.9] - 2026-07-16

- feat: add optional model enrichment from `https://models.dev/models.json` (configurable via `enrich` option, disabled by default)
- refactor: `enrichment.js` now exports `fetchAndBuildEnrichCache()` + `lookupEnrichment()` for batch processing
- test: add 4 test cases for enrich enable/disable/failure/override behavior
- docs: add enrichment configuration to README (EN and ZH)

## [0.1.8] - 2026-06-19

- fix: reduce `DEFAULT_TIMEOUT` from 5000ms to 1000ms to speed up startup when provider is unreachable
- fix: add overall startup timeout (`DEFAULT_STARTUP_TIMEOUT` 3000ms, configurable via `startupTimeout`) to prevent config hook from blocking UI
- feat: deduplicate concurrent `/models` requests for same `(baseURL, apiKey)` to avoid redundant network calls

## [0.1.7] - 2026-06-19

- refactor: inline `fetchWithTimeout` to reduce indirection and add structured logging with `[auto-provider-models]` prefix
- add: error logging for HTTP errors, timeouts, network errors, and invalid response bodies
- test: add test coverage for provider hook not returned in single/multi-provider mode

## [0.1.6] - 2026-05-27

- add configurable `timeout` (default 5000ms) to prevent slow provider from blocking startup
- add configurable `cacheTTL` to skip repeated `/models` fetches within TTL window
- fix: startup would hang indefinitely if provider `/models` endpoint is unreachable

## [0.1.4] - 2026-05-21

- update GitHub Actions workflows to use Node 24
- force JavaScript actions onto the Node 24 runtime to avoid Node 20 deprecation warnings
- harden the release publish workflow so an already-published version is treated as success

## [0.1.3] - 2026-05-21

- add duplicate publish guard to the GitHub Packages release workflow
- add a minimal smoke test workflow for push and pull request events
- add `CHANGELOG.md` to track released changes

## [0.1.2] - 2026-05-21

- add MIT `LICENSE`
- add minimal GitHub Release triggered workflow for GitHub Packages publishing
- document the automated release trigger in English and Simplified Chinese README files

## [0.1.1] - 2026-05-21

- add GitHub Packages installation and authentication instructions
- document the release process in English and Simplified Chinese README files

## [0.1.0] - 2026-05-21

- initial release of the OpenCode provider model sync plugin
- publish `@guochen-thlg/opencode-auto-provider-models` to GitHub Packages
- add English and Simplified Chinese README documentation
