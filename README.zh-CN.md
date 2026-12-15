# opencode-auto-provider-models

> 该项目不是 OpenCode 团队官方开发，且不存在任何隶属关系。

[English](./README.md) | 简体中文

给现有 `opencode` 自定义 provider 自动同步模型列表的本地插件。

适用场景：

- 你已经在 `opencode.jsonc` 里配置了自定义 provider
- provider 是 OpenAI 兼容接口
- 该服务支持 `GET /models`
- 你不想每次新增模型都手工改 `provider.<name>.models`

## 行为

插件在 `opencode` 启动时执行一次：

1. 读取目标 provider 的 `baseURL`
2. 请求 `${baseURL}/models`
3. 把返回的模型注入到 `provider.<name>.models`
4. 保留你原有的手工配置项；如果已有同名模型，手工配置优先

如果远端拉取失败，插件只会打印警告，不会阻止 `opencode` 启动。

## 文件

- `index.js`: 同时支持 OpenCode v1 和 v2 的插件实现
- `enrichment.js`: 可选的模型增强逻辑（从 models.dev 补全缺失字段）

## 安装

在 opencode 项目中安装本包：

```bash
# 从 GitHub Packages（需要 ~/.npmrc 作用域 registry 配置）：
#   @guochen-thlg:registry=https://npm.pkg.github.com
npm install @guochen-thlg/opencode-auto-provider-models
bun install @guochen-thlg/opencode-auto-provider-models

# 或者从 GitHub 直接安装（无需 registry 配置）：
npm install guochen-thlg/opencode-auto-provider-models
bun install guochen-thlg/opencode-auto-provider-models
```

然后在 `opencode.jsonc` 中添加插件配置。

## OpenCode v2

OpenCode v2 使用不同的插件 API。插件通过 `plugins` 数组加载，入口就是包本身（同一个 `index.js` 同时支持 v1 和 v2）：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "@guochen-thlg/opencode-auto-provider-models",
      "options": {
        "provider": "custom-provider"
      }
    }
  ]
}
```

使用本地 checkout：

```jsonc
{
  "plugins": [
    {
      "package": "./index.js",
      "options": {
        "provider": "custom-provider"
      }
    }
  ]
}
```

v2 的 `Provider.Info` 不返回 `settings.baseURL`，因此 v2 下必须在插件 `options` 里显式提供 `baseURL`（`provider` 写成对象数组）：

```jsonc
{
  "plugins": [
    {
      "package": "@guochen-thlg/opencode-auto-provider-models",
      "options": {
        "provider": [
          { "id": "custom-provider", "baseURL": "http://127.0.0.1:8050/v1", "apiKey": "sk-xxx" }
        ]
      }
    }
  ]
}
```

v2 入口从运行时 catalog 读取 provider 的 `settings.baseURL`，因此已有 v1 风格
provider（其 `options.baseURL` 会被规范化为 v2 的 `settings`）无需额外配置即可
工作。下面的所有选项同样适用。模型通过 `ctx.catalog.transform` 注入，写入原生
v2 模型结构（`capabilities.tools`、`capabilities.input`、`capabilities.output`、
`limit`、`family`），且已有 catalog 条目始终优先于远端数据。

## 配置方式

### 单个供应商

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": [
    [
      "@guochen-thlg/opencode-auto-provider-models",
      {
        "provider": "custom-provider"
      }
    ]
  ]
}
```

### 多个供应商

`provider` 直接传数组即可：

```jsonc
{
  "plugin": [
    [
      "@guochen-thlg/opencode-auto-provider-models",
      {
        "provider": ["custom-provider1", "custom-provider2"]
      }
    ]
  ]
}
```

每个条目也支持对象形式，以覆盖单个供应商的专属配置（如不同的 `apiKeyEnv`）：

```jsonc
{
  "plugin": [
    [
      "@guochen-thlg/opencode-auto-provider-models",
      {
        "provider": [
          "custom-provider1",
          {
            "id": "custom-provider2",
            "apiKeyEnv": "CUSTOM_PROVIDER2_API_KEY"
          }
        ]
      }
    ]
  ]
}
```

### 过滤模型

如果你想只同步部分模型：

```jsonc
{
  "plugin": [
    [
      "@guochen-thlg/opencode-auto-provider-models",
      {
        "provider": "custom-provider1",
        "include": ["gpt-5.4", "gpt-5.4-mini", "glm-5"]
      }
    ]
  ]
}
```

`include` 和 `exclude` 对多供应商同样生效：

```jsonc
{
  "plugin": [
    [
      "@guochen-thlg/opencode-auto-provider-models",
      {
        "provider": ["custom-provider1", "custom-provider2"],
        "exclude": ["internal-test-model"]
      }
    ]
  ]
}
```

### API 密钥

如果 provider 的 `options.apiKey` 不是最终要用的 key，也可以显式指定环境变量名：

```jsonc
{
  "plugin": [
    [
      "@guochen-thlg/opencode-auto-provider-models",
      {
        "provider": "custom-provider1",
        "apiKeyEnv": "CUSTOM_PROVIDER1_API_KEY"
      }
    ]
  ]
}
```

### 自定义请求头

有些网关需要额外的鉴权头或路由头（如 `x-api-key`、`anthropic-version`）。插件支持三层 headers 配置，优先级从低到高：

1. 插件全局 `headers`
2. provider 配置里的 headers（v1 读 `provider.<name>.options.headers`，v2 读 `settings.headers`）
3. `provider` 条目对象上的 `headers`

```jsonc
{
  "plugin": [
    [
      "@guochen-thlg/opencode-auto-provider-models",
      {
        "provider": [
          {
            "id": "custom-provider",
            "headers": {
              "x-api-key": "{env:CUSTOM_PROVIDER_API_KEY}",
              "anthropic-version": "2023-06-01"
            }
          }
        ]
      }
    ]
  ]
}
```

规则：

- 值支持 `{env:VAR}` 整值展开；环境变量不存在时该 header 会被丢弃并打印告警，不会发出空鉴权头
- header 名大小写不敏感地合并，同名时高优先级来源覆盖低优先级来源
- 显式提供了 `authorization` 时，插件不会再用 `apiKey` 覆盖它；未提供时仍按 `Bearer ${apiKey}` 自动补齐
- headers 参与缓存键，不同 headers 的请求不会命中同一份 `cacheTTL` 缓存

## 启动性能

插件在每次启动时都会对每个 provider 的 `${baseURL}/models` 发起 HTTP 请求。以下选项可以控制这一行为：

```jsonc
{
  "plugin": [
    [
      "@guochen-thlg/opencode-auto-provider-models",
      {
        "provider": "custom-provider",
        "timeout": 5000,
        "cacheTTL": 300000
      }
    ]
  ]
}
```

| 选项 | 默认值 | 说明 |
|---|---|---|
| `timeout` | `5000` | 等待 `/models` 响应的最长时间（毫秒）。防止慢响应或不可用的 provider 阻塞启动。 |
| `cacheTTL` | `0` | 复用上次拉取的模型列表的时间（毫秒）。设为 `300000`（5 分钟）可在大部分重启时跳过请求。`0` 表示不缓存。 |
| `refreshInterval` | `3600000` | 定时重新拉取模型列表的间隔（毫秒），默认每小时刷新一次。仅在列表有变化时触发模型重载，刷新失败时保留已有列表；设为 `0` 关闭定时刷新。仅 OpenCode v2 插件生效（v1 只在启动时同步）。 |

## 模型增强（可选）

插件可以额外从 `https://models.dev/models.json` 获取模型的补充元数据（如描述、家族、能力等），并自动填充到模型条目中缺失的字段。

优先级：当远端 `/models` 已声明非默认的 modalities（如 image input）时，以远端声明为准，enrich 只在远端为默认纯文本时兜底填充，避免 models.dev 的过时数据覆盖远端真实能力。

这是一个可选功能，默认关闭。启用方式：

```jsonc
{
  "plugin": [
    [
      "@guochen-thlg/opencode-auto-provider-models",
      {
        "provider": "custom-provider",
        "enrich": true
      }
    ]
  ]
}
```

启用后，插件会：
1. 启动时请求 `https://models.dev/models.json`
2. 将返回的元数据与远程 provider 返回的模型 ID 进行匹配（精确匹配 -> 后缀匹配 -> 尾部匹配）
3. 对匹配到的模型，补充以下缺失字段：`name`, `description`, `family`, `reasoning`, `attachment`, `tool_call`, `structured_output`, `temperature`, `knowledge`, `open_weights`, `release_date`, `last_updated`, `modalities`, `limit`

如果 models.dev 请求失败，插件只会打印警告，不影响正常模型同步。

## 远端返回格式

插件按 OpenAI 兼容格式读取：

```json
{
  "object": "list",
  "data": [
    {
      "id": "gpt-5.4",
      "object": "model"
    }
  ]
}
```

如果远端额外返回下面这些字段，插件会尽量映射：

- `name`
- `input_modalities`
- `output_modalities`
- `modalities.input`
- `modalities.output`
- 图片能力布尔开关：`supports_images` / `supportsImages` / `supports_vision` / `supportsVision`（远端未给 `modalities` 数组时使用，`disabled_multimodal` 为 true 时强制纯文本）
- `context_window` / `contextWindow` / `context_length` / `max_input_tokens` / `maxInputTokens` / `input_token_limit` / `inputTokenLimit` / `max_allowed_size`（按此顺序取第一个有效值）
- `max_output_tokens` / `maxOutputTokens` / `output_token_limit` / `outputTokenLimit` / `max_tokens`

上下文窗口与输出上限的推导规则：

- 只声明上下文窗口、未声明输出上限时，输出上限补 32000，不丢弃整个 `limit`
- 输出上限大于上下文窗口时收敛到上下文窗口以内
- 完全没有上下文窗口信息时不写 `limit`，由 OpenCode 使用默认值

## 注意

- 这是启动时同步，不是运行中的热更新
- 修改 `opencode` 配置或升级插件包后，需要退出并重启 `opencode`
- 该插件只负责把模型列表注入到运行时配置，不会回写你的 `opencode.jsonc`

## 发布

`main` 分支禁止直接提交，发布一律走 `dev -> PR -> main`。

### 发布新版本

在 `dev` 分支上执行：

```bash
# patch: 0.3.1 -> 0.3.2 | minor: 0.3.1 -> 0.4.0 | major: 0.3.1 -> 1.0.0
npm run release patch
```

脚本会依次完成：确认在 `dev` 且工作区干净 -> 跑全部测试 -> 同步远程 `dev` -> 递增版本号并提交 -> 创建 `dev -> main` 的 PR，并打印 PR 链接。

### 合并后自动发布

PR 合并到 `main` 时，CI（`publish-github-packages.yml`）会自动：

1. 读取 `package.json` 的 `version`，若该版本已发布则直接跳过
2. 运行 `npm test` 作为发布门禁
3. 打 tag `v<version>` 并创建 GitHub Release（自动汇总提交说明）
4. 发布包到 GitHub Packages

因此合并 PR 后无需任何手动操作，到 Releases 页面确认即可。

### 发布前请更新 CHANGELOG

版本号递增脚本不负责写变更记录，发布前请在 `CHANGELOG.md` 顶部补充新版本条目。
