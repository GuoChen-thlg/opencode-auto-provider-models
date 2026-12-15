/**
 * OpenCode plugin: auto-sync models for existing OpenAI-compatible providers.
 *
 * 同时支持 OpenCode v1 和 v2：
 * - v1 使用 `server()` 函数，通过 config hook 修改配置
 * - v2 使用 `id` + `setup()` 函数，通过 provider.transform 修改模型
 *
 * 它在启动时为每个配置的 provider 获取 `${baseURL}/models`，
 * 并将发现的模型列表注入到 provider 的 models 中。
 * 现有的本地模型定义会被保留和合并，手动维护的元数据优先级更高。
 *
 * `provider` 接受单个 ID 字符串或 ID 字符串/配置对象数组
 * `{ id, baseURL?, apiKey?, apiKeyEnv? }`。
 *
 * 当启用 `enrich`（默认：false）时，插件会获取
 * https://models.dev/models.json 并从匹配的条目填充缺失字段。
 *
 * v2 模式下还会按 `refreshInterval`（默认 1 小时）定时重新拉取模型列表，
 * 列表有变化时触发 `provider.reload()`；v1 只在启动时同步一次。
 */

import { fetchAndBuildEnrichCache, lookupEnrichment, resetCache as resetEnrichCache } from "./enrichment.js"
import { Effect } from "effect"
import { Plugin } from "@opencode/plugin"

const DEFAULT_INPUT_MODALITIES = ["text"]
const DEFAULT_OUTPUT_MODALITIES = ["text"]
const DEFAULT_TIMEOUT = 1000
const DEFAULT_STARTUP_TIMEOUT = 3000
// 上游只声明上下文窗口、不声明输出上限时使用的兜底值（与 OpenCode Model.Info 默认 output 一致）
const DEFAULT_OUTPUT_TOKENS = 32000
// 默认每小时（3600000ms）定时刷新一次模型列表；显式配置为 0 或非法值时关闭
const DEFAULT_REFRESH_INTERVAL = 3600000

const modelCache = new Map()
const inflightRequests = new Map()

// v2 专用：记录每个 provider 已同步的模型列表
const syncedModels = new Map()

/**
 * 把 headers 序列化成稳定字符串（键名小写并按字典序排序），
 * 用于缓存键：header 不同的请求必须命中不同的缓存条目。
 */
function serializeHeaders(headers) {
  if (!headers || typeof headers !== "object") return ""
  return Object.entries(headers)
    .map(([key, value]) => [key.toLowerCase(), String(value)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}:${value}`)
    .join("&")
}

function getCacheKey(baseURL, apiKey, headers) {
  const base = `${baseURL}|${apiKey || ""}`
  const headerPart = serializeHeaders(headers)
  return headerPart ? `${base}|${headerPart}` : base
}

function normalizeBaseUrl(baseURL) {
  if (typeof baseURL !== "string" || !baseURL.trim()) return null
  return baseURL.replace(/\/+$/, "")
}

function normalizeModelId(value) {
  if (typeof value !== "string") return null
  const id = value.trim()
  return id ? id : null
}

function looksLikeReasoningModel(modelId) {
  return /(reason|thinking|o1|o3|o4|r1|r\d|deepseek|glm-5|minimax-m2\.5)/i.test(modelId)
}

// 上下文窗口字段候选，按优先级从高到低排列。
// 不同上游口径不同：OpenAI 兼容系用 context_window，Trae/astudio 用 max_input_tokens，
// WorkBuddy（workbuddy2api）用 context_length，部分网关用 input_token_limit。
// max_allowed_size 语义是"单次请求允许的最大体积"，通常大于真实上下文窗口，只作为最后兜底。
const CONTEXT_FIELDS = [
  "context_length",
  "context_window",
  "contextWindow",
  "max_input_tokens",
  "maxInputTokens",
  "input_token_limit",
  "inputTokenLimit",
  "max_allowed_size",
]

// 输出上限字段候选，按优先级从高到低排列
const OUTPUT_FIELDS = [
  "max_output_tokens",
  "maxOutputTokens",
  "output_token_limit",
  "outputTokenLimit",
  "max_tokens",
]

/**
 * 按候选字段顺序取第一个有效正数。
 * Number(null) 和 Number("") 都是 0，Number(undefined) 是 NaN，因此只接受 > 0 的有限值。
 */
function pickPositiveNumber(source, fields) {
  for (const field of fields) {
    const value = Number(source?.[field])
    if (Number.isFinite(value) && value > 0) return value
  }
  return null
}

function deriveLimit(model) {
  const context = pickPositiveNumber(model, CONTEXT_FIELDS)
  const output = pickPositiveNumber(model, OUTPUT_FIELDS)

  // 没有任何上下文信息时不写 limit，交给 OpenCode 使用默认值
  if (!context) return undefined

  // 上游只给上下文窗口、不给输出上限时补默认值。
  // 不能因为缺 output 就整体丢弃 limit，否则上下文会被压到 OpenCode 默认的 200000。
  // 同时把 output 收敛到 context 以内，避免出现 output 大于 context 的非法组合。
  const effectiveOutput = Math.min(output || DEFAULT_OUTPUT_TOKENS, context)

  return { context, output: effectiveOutput }
}

function deriveModalities(model) {
  const rawInput = Array.isArray(model?.input_modalities)
    ? model.input_modalities
    : Array.isArray(model?.modalities?.input)
      ? model.modalities.input
      : null

  const rawOutput = Array.isArray(model?.output_modalities)
    ? model.output_modalities
    : Array.isArray(model?.modalities?.output)
      ? model.modalities.output
      : null

  const inputList = rawInput?.filter((item) => typeof item === "string" && item.trim()) || []
  const outputList = rawOutput?.filter((item) => typeof item === "string" && item.trim()) || []

  const input = inputList.length ? inputList : deriveInputFromImageFlags(model)
  const output = outputList.length ? outputList : DEFAULT_OUTPUT_MODALITIES

  return { input, output }
}

/**
 * 部分上游（如 WorkBuddy/workbuddy2api）不返回 modalities 数组，只给布尔开关。
 * 这类布尔开关无法表达更细的语义，因此只做保守推断：
 * 任一图片开关明确为 true、且没有被 disabled_multimodal 明确关闭时，才追加 image。
 */
function deriveInputFromImageFlags(model) {
  if (!model || typeof model !== "object") return DEFAULT_INPUT_MODALITIES

  // 上游显式声明多模态被禁用时，即使 supports_images 为 true 也不能放行
  if (model.disabled_multimodal === true || model.disabledMultimodal === true) {
    return DEFAULT_INPUT_MODALITIES
  }

  const flags = [model.supports_images, model.supportsImages, model.supports_vision, model.supportsVision]
  const hasImage = flags.some((flag) => flag === true)

  return hasImage ? ["text", "image"] : DEFAULT_INPUT_MODALITIES
}

function toDisplayName(modelId, remoteModel) {
  if (typeof remoteModel?.name === "string" && remoteModel.name.trim()) return remoteModel.name.trim()
  return modelId
}

function resolveEnvTemplate(value) {
  if (typeof value === "string") {
    const match = value.match(/^\{env:([^}]+)\}$/)
    if (match) return process.env[match[1]] || undefined
  }
  return value
}

const ENV_TEMPLATE_RE = /^\{env:([^}]+)\}$/

/**
 * 规范化一组 headers：去掉空名/空值，并对字符串值做 {env:VAR} 展开。
 * {env:VAR} 指向的环境变量不存在时丢弃该 header 并打印告警，避免发出空鉴权头。
 */
function normalizeHeaders(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}

  const result = {}
  for (const [rawKey, rawValue] of Object.entries(raw)) {
    const key = typeof rawKey === "string" ? rawKey.trim() : ""
    if (!key) continue
    if (rawValue === undefined || rawValue === null) continue

    const value = resolveEnvTemplate(rawValue)
    if (value === undefined || value === null) {
      if (typeof rawValue === "string" && ENV_TEMPLATE_RE.test(rawValue)) {
        console.warn(`[auto-provider-models] missing env var for header ${key}: ${rawValue}`)
      }
      continue
    }

    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") continue
    result[key] = String(value)
  }

  return result
}

/**
 * 按 header 名（大小写不敏感）合并多个来源，后面的来源覆盖前面的，且保留最终来源的原始大小写。
 */
function mergeHeaders(...sources) {
  const merged = new Map()
  for (const source of sources) {
    if (!source || typeof source !== "object") continue
    for (const [key, value] of Object.entries(source)) {
      merged.set(key.toLowerCase(), [key, value])
    }
  }

  const result = {}
  for (const [key, value] of merged.values()) {
    result[key] = value
  }
  return result
}

/**
 * 汇总某个 provider 请求 /models 时使用的 headers：
 * 插件全局 headers < provider 配置 headers < provider 条目 headers。
 */
function resolveRequestHeaders(providerEntry, globalOpts, providerConfigHeaders) {
  return mergeHeaders(
    normalizeHeaders(globalOpts?.headers),
    normalizeHeaders(providerConfigHeaders),
    normalizeHeaders(providerEntry?.headers),
  )
}

/**
 * 生成最终发往 /models 的请求头：
 * 默认 content-type 可被自定义 headers 覆盖；由 apiKey 派生的 authorization
 * 只在用户没有显式提供 authorization 时生效。
 * 入参 customHeaders 应已经过 resolveRequestHeaders 规范化，此处不再重复展开 {env:VAR}。
 */
function buildRequestHeaders(apiKey, customHeaders) {
  const headers = mergeHeaders({ "content-type": "application/json" }, customHeaders)
  const hasAuthorization = Object.keys(headers).some((key) => key.toLowerCase() === "authorization")
  if (apiKey && !hasAuthorization) headers.authorization = `Bearer ${apiKey}`
  return headers
}

// ---- v1 enrichment ----

function buildModelEntry(modelId, remoteModel, existingEntry, enrichCache) {
  const generated = {
    name: toDisplayName(modelId, remoteModel),
    modalities: deriveModalities(remoteModel),
    ...(looksLikeReasoningModel(modelId) ? { reasoning: true } : {}),
    ...(deriveLimit(remoteModel) ? { limit: deriveLimit(remoteModel) } : {}),
  }

  if (!existingEntry || typeof existingEntry !== "object") {
    if (enrichCache) {
      return applyEnrichmentV1(modelId, generated, enrichCache)
    }
    return generated
  }

  const merged = {
    ...generated,
    ...existingEntry,
    modalities: existingEntry.modalities || generated.modalities,
    limit: existingEntry.limit || generated.limit,
  }

  if (enrichCache) {
    return applyEnrichmentV1(modelId, merged, enrichCache)
  }

  return merged
}

function applyEnrichmentV1(modelId, entry, enrichCache) {
  if (!enrichCache) return entry

  const matched = lookupEnrichment(modelId)
  if (!matched) return entry

  const result = { ...entry }
  for (const [key, value] of Object.entries(matched)) {
    if (result[key] === undefined || result[key] === null) {
      result[key] = JSON.parse(JSON.stringify(value))
    } else if (key === "name" && result.name === modelId) {
      result.name = JSON.parse(JSON.stringify(value))
    } else if (key === "modalities" && isDefaultModalities(result.modalities)) {
      result.modalities = JSON.parse(JSON.stringify(value))
    } else if (key === "limit" && isDefaultLimit(result.limit)) {
      result.limit = JSON.parse(JSON.stringify(value))
    }
  }

  return result
}

// ---- v2 enrichment ----

function applyEnrichmentV2(modelId, patch, enrichCache) {
  if (!enrichCache) return patch
  const matched = lookupEnrichment(modelId)
  if (!matched) return patch

  const result = { ...patch }
  if ((result.name === undefined || result.name === modelId) && typeof matched.name === "string") {
    result.name = matched.name
  }
  if (typeof matched.family === "string" && !result.family) result.family = matched.family

  result.capabilities = { ...(result.capabilities || { tools: true, input: DEFAULT_INPUT_MODALITIES, output: DEFAULT_OUTPUT_MODALITIES }) }
  // 与 v1 对齐：远端声明的非默认能力优先，enrich 只在远端为默认值（纯文本）时兜底，
  // 避免 models.dev 的过时数据覆盖远端真实能力（如 image input）
  if (
    Array.isArray(matched.modalities?.input) &&
    matched.modalities.input.length &&
    isDefaultModalities({ input: result.capabilities.input })
  ) {
    result.capabilities.input = [...matched.modalities.input]
  }
  if (
    Array.isArray(matched.modalities?.output) &&
    matched.modalities.output.length &&
    isDefaultModalities({ output: result.capabilities.output })
  ) {
    result.capabilities.output = [...matched.modalities.output]
  }
  if (typeof matched.tool_call === "boolean") result.capabilities.tools = matched.tool_call
  if (matched.limit && typeof matched.limit === "object") {
    const merged = {
      ...(result.limit || {}),
      ...(result.limit?.context === undefined && matched.limit.context !== undefined
        ? { context: matched.limit.context }
        : {}),
      ...(result.limit?.output === undefined && matched.limit.output !== undefined
        ? { output: matched.limit.output }
        : {}),
    }
    // 只有补齐 context 与 output 后才写入，避免产生缺键或含 undefined 的 limit
    if (merged.context && merged.output) result.limit = merged
  }
  return result
}

function buildV2ModelPatch(modelId, remoteModel, existingInfo, enrichCache) {
  const modalities = deriveModalities(remoteModel)
  const patch = {
    name: toDisplayName(modelId, remoteModel),
    capabilities: {
      tools: true,
      input: modalities.input,
      output: modalities.output,
    },
  }

  // 如果远程 model ID 与 OpenCode model ID 不同，设置 modelID
  if (remoteModel?.id && remoteModel.id !== modelId) {
    patch.modelID = remoteModel.id
  }

  const limit = deriveLimit(remoteModel)
  if (limit) patch.limit = limit

  const result = applyEnrichmentV2(modelId, patch, enrichCache)

  if (existingInfo && typeof existingInfo === "object") {
    if (existingInfo.name) result.name = existingInfo.name
    if (existingInfo.modelID) result.modelID = existingInfo.modelID
    if (existingInfo.capabilities) result.capabilities = existingInfo.capabilities
    if (existingInfo.limit) result.limit = existingInfo.limit
    if (existingInfo.family) result.family = existingInfo.family
  }

  return result
}

// ---- helpers ----

function isDefaultModalities(mod) {
  if (!mod || typeof mod !== "object") return true
  const { input, output } = mod
  return (
    (!input || (input.length === 1 && input[0] === "text")) &&
    (!output || (output.length === 1 && output[0] === "text"))
  )
}

function isDefaultLimit(limit) {
  return !limit || typeof limit !== "object" || Object.keys(limit).length === 0
}

function getApiKey(options, perProviderOpts, globalOpts) {
  const envName = typeof perProviderOpts?.apiKeyEnv === "string"
    ? perProviderOpts.apiKeyEnv
    : typeof globalOpts?.apiKeyEnv === "string"
      ? globalOpts.apiKeyEnv
      : null
  if (envName && process.env[envName]) return process.env[envName]
  if (typeof perProviderOpts?.apiKey === "string" && perProviderOpts.apiKey.trim()) return perProviderOpts.apiKey.trim()
  if (typeof globalOpts?.apiKey === "string" && globalOpts.apiKey.trim()) return globalOpts.apiKey.trim()
  if (typeof options?.apiKey === "string" && options.apiKey.trim()) return options.apiKey.trim()
  return null
}

async function fetchRemoteModels(baseURL, apiKey, timeoutMs, customHeaders) {
  const headers = buildRequestHeaders(apiKey, customHeaders)
  const cacheKey = getCacheKey(baseURL, apiKey, headers)

  const inflight = inflightRequests.get(cacheKey)
  if (inflight) return inflight

  const promise = (async () => {
    const reqUrl = `${baseURL}/models`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)

    try {
      const response = await fetch(reqUrl, { headers, signal: controller.signal })
      clearTimeout(timer)

      if (!response.ok) {
        console.error(`request failed: HTTP ${response.status} ${response.statusText} for ${reqUrl}`)
        throw new Error(`request failed with status ${response.status}`)
      }

      const payload = await response.json()
      if (!Array.isArray(payload?.data)) {
        console.error(`invalid response body for ${reqUrl}`, payload)
        throw new Error("response is not an OpenAI-compatible models payload")
      }

      return payload.data
    } catch (error) {
      clearTimeout(timer)
      if (error.name === "AbortError") {
        console.error(`timeout after ${timeoutMs}ms for ${reqUrl}`)
        throw new Error(`timeout after ${timeoutMs}ms`)
      }
      if (error instanceof TypeError) {
        console.error(`network error for ${reqUrl}: ${error.message}`)
      }
      throw error
    }
  })()

  const result = promise.finally(() => {
    if (inflightRequests.get(cacheKey) === result) {
      inflightRequests.delete(cacheKey)
    }
  })

  inflightRequests.set(cacheKey, result)
  return result
}

function shouldKeepModel(modelId, pluginOptions) {
  const include = Array.isArray(pluginOptions.include)
    ? new Set(pluginOptions.include.filter((item) => typeof item === "string"))
    : null
  const exclude = Array.isArray(pluginOptions.exclude)
    ? new Set(pluginOptions.exclude.filter((item) => typeof item === "string"))
    : null

  if (include && !include.has(modelId)) return false
  if (exclude && exclude.has(modelId)) return false
  return true
}

function resolveProviderEntries(pluginOptions) {
  if (!pluginOptions || typeof pluginOptions !== "object") return []
  if (Array.isArray(pluginOptions.provider)) return pluginOptions.provider
  if (typeof pluginOptions.provider === "string") return [pluginOptions.provider]
  return []
}

function normalizeProviderEntry(entry) {
  if (typeof entry === "string") return { id: entry }
  if (entry && typeof entry === "object") {
    const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : null
    if (!id) return null
    return {
      id,
      ...(entry.baseURL ? { baseURL: normalizeBaseUrl(entry.baseURL) } : {}),
      ...(entry.apiKey ? { apiKey: entry.apiKey.trim() } : {}),
      ...(entry.apiKeyEnv ? { apiKeyEnv: entry.apiKeyEnv } : {}),
      ...(entry.headers && typeof entry.headers === "object" ? { headers: entry.headers } : {}),
    }
  }
  return null
}

// ---- v1 syncProvider ----

async function syncProviderV1(config, providerEntry, globalOpts) {
  const providerId = providerEntry.id

  const providerConfig = config?.provider?.[providerId] || config?.providers?.[providerId]
  if (!providerConfig || typeof providerConfig !== "object") {
    console.warn(`[auto-provider-models] provider not found in config: ${providerId}`)
    return
  }

  const baseURL = providerEntry.baseURL || normalizeBaseUrl(providerConfig?.options?.baseURL || providerConfig?.settings?.baseURL || globalOpts.baseURL)
  if (!baseURL) {
    console.warn(`[auto-provider-models] missing baseURL for provider: ${providerId}`)
    return
  }

  const timeoutMs = Number.isFinite(globalOpts.timeout) ? globalOpts.timeout : DEFAULT_TIMEOUT
  const cacheTTL = Number.isFinite(globalOpts.cacheTTL) ? globalOpts.cacheTTL : 0

  const existingModels =
    providerConfig.models && typeof providerConfig.models === "object" ? providerConfig.models : {}

  try {
    const providerSettings = providerConfig.options || providerConfig.settings
    const apiKey = getApiKey(providerSettings, providerEntry, globalOpts)
    const headers = resolveRequestHeaders(providerEntry, globalOpts, providerSettings?.headers)

    const requestHeaders = buildRequestHeaders(apiKey, headers)
    const cacheKey = getCacheKey(baseURL, apiKey, requestHeaders)
    const cached = cacheTTL > 0 ? modelCache.get(cacheKey) : null
    if (cached && Date.now() - cached.timestamp < cacheTTL) {
      providerConfig.models = cached.models
      return
    }

    let enrichCache = null
    if (globalOpts.enrich) {
      enrichCache = await fetchAndBuildEnrichCache({
        onError: (msg) => console.warn(`enrich fetch failed: ${msg}`),
      })
    }

    const remoteModels = await fetchRemoteModels(baseURL, apiKey, timeoutMs, headers)
    const nextModels = { ...existingModels }

    for (const remoteModel of remoteModels) {
      const modelId = normalizeModelId(remoteModel?.id)
      if (!modelId || !shouldKeepModel(modelId, globalOpts)) continue
      nextModels[modelId] = buildModelEntry(modelId, remoteModel, existingModels[modelId], enrichCache)
    }

    providerConfig.models = nextModels

    if (cacheTTL > 0) {
      modelCache.set(cacheKey, { timestamp: Date.now(), models: nextModels })
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.warn(`failed to sync models for ${providerId}: ${message}`)
  }
}

// ---- v2 syncProvider ----

async function syncProviderV2(ctx, providerEntry, globalOpts) {
  const providerID = providerEntry.id

  let providerInfo
  try {
    providerInfo = await ctx.provider.get({ providerID })
  } catch (error) {
    return
  }

  const providerSettings = providerInfo?.settings || ctx.config?.providers?.[providerID]?.settings || {}
  const baseURL = providerEntry.baseURL
    || normalizeBaseUrl(providerSettings.baseURL || providerSettings.base_url || globalOpts.baseURL)
  if (!baseURL) {
    return
  }

  const timeoutMs = Number.isFinite(globalOpts.timeout) ? globalOpts.timeout : DEFAULT_TIMEOUT
  const cacheTTL = Number.isFinite(globalOpts.cacheTTL) ? globalOpts.cacheTTL : 0

  try {
    const apiKey = getApiKey(providerSettings, providerEntry, globalOpts)
    const headers = resolveRequestHeaders(providerEntry, globalOpts, providerSettings?.headers)

    const requestHeaders = buildRequestHeaders(apiKey, headers)
    const cacheKey = getCacheKey(baseURL, apiKey, requestHeaders)
    const cached = cacheTTL > 0 ? modelCache.get(cacheKey) : null
    if (cached && Date.now() - cached.timestamp < cacheTTL) {
      syncedModels.set(providerID, cached.items)
      return
    }

    let enrichCache = null
    if (globalOpts.enrich) {
      enrichCache = await fetchAndBuildEnrichCache({
        onError: (msg) => console.warn(`enrich fetch failed: ${msg}`),
      })
    }

    const remoteModels = await fetchRemoteModels(baseURL, apiKey, timeoutMs, headers)
    const items = []

    let existingModels = new Map()
    try {
      const modelsResult = await ctx.model.list({ providerID })
      if (modelsResult?.data) {
        for (const model of modelsResult.data) {
          existingModels.set(model.id, model)
        }
      }
    } catch {
      // 忽略错误
    }

    for (const remoteModel of remoteModels) {
      const modelID = normalizeModelId(remoteModel?.id)
      if (!modelID || !shouldKeepModel(modelID, globalOpts)) continue

      const existing = existingModels.get(modelID)
      items.push({ modelID, patch: buildV2ModelPatch(modelID, remoteModel, existing, enrichCache) })
    }

    syncedModels.set(providerID, items)

    if (cacheTTL > 0) {
      modelCache.set(cacheKey, { timestamp: Date.now(), items })
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.warn(`failed to sync models for ${providerID}: ${message}`)
  }
}

// ---- v2 定时刷新辅助 ----

/**
 * 解析定时刷新间隔（毫秒）。
 * 未配置时使用默认值（1 小时）；显式配置为 0、负数或非法值时返回 0，表示关闭定时刷新。
 */
function resolveRefreshInterval(options) {
  const raw = options?.refreshInterval
  if (raw === undefined || raw === null) return DEFAULT_REFRESH_INTERVAL
  return Number.isFinite(raw) && raw > 0 ? raw : 0
}

/**
 * 将 syncedModels 序列化为稳定字符串，用于比较刷新前后模型列表是否有变化。
 */
function snapshotSyncedModels() {
  const entries = [...syncedModels.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return JSON.stringify(entries)
}

/**
 * 逐个同步 provider 的模型列表到 syncedModels（v2）。
 * 启动同步和定时刷新共用；失败的 provider 保留 syncedModels 中的旧列表。
 */
async function syncProvidersV2(ctx, entries) {
  for (const entry of entries) {
    const providerID = entry.id

    let providerInfo = null
    // setup 可能早于 provider 注册完成，重试几次
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        providerInfo = await ctx.provider.get({ providerID })
        break
      } catch (error) {
        if (attempt === 4) break
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
    }

    // providerInfo 拿不到时回退到空 settings，只要 entry 带了 baseURL 仍可同步
    const settings = providerInfo?.settings || {}
    const baseURL = entry.baseURL || normalizeBaseUrl(settings.baseURL || ctx.options.baseURL)
    if (!baseURL) {
      continue
    }

    const timeoutMs = Number.isFinite(ctx.options.timeout) ? ctx.options.timeout : DEFAULT_TIMEOUT
    const apiKey = getApiKey(settings, entry, ctx.options)
    const headers = resolveRequestHeaders(entry, ctx.options, settings?.headers)

    try {
      let enrichCache = null
      if (ctx.options.enrich) {
        enrichCache = await fetchAndBuildEnrichCache({
          onError: (msg) => console.warn(`enrich fetch failed: ${msg}`),
        })
      }

      const remoteModels = await fetchRemoteModels(baseURL, apiKey, timeoutMs, headers)
      const items = []

      for (const remoteModel of remoteModels) {
        const modelID = normalizeModelId(remoteModel?.id)
        if (!modelID || !shouldKeepModel(modelID, ctx.options)) continue
        items.push({ modelID, patch: buildV2ModelPatch(modelID, remoteModel, null, enrichCache) })
      }

      syncedModels.set(providerID, items)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`failed to sync models for ${providerID}: ${message}`)
    }
  }
}

/**
 * v1 server 函数：供 OpenCode v1 调用
 */
async function server(_input, pluginOptions = {}) {
  return {
    config: async (config) => {
      const rawEntries = resolveProviderEntries(pluginOptions)
      if (rawEntries.length === 0) {
        console.warn("[auto-provider-models] missing required option: provider")
        return
      }

      const entries = rawEntries
        .map(normalizeProviderEntry)
        .filter((e) => e !== null)

      const startupTimeout = Number.isFinite(pluginOptions.startupTimeout)
        ? pluginOptions.startupTimeout
        : DEFAULT_STARTUP_TIMEOUT

      const syncPromise = Promise.all(
        entries.map((entry) => syncProviderV1(config, entry, pluginOptions))
      )

      const overallTimer = new Promise((resolve) => {
        setTimeout(() => {
          resolve()
        }, startupTimeout)
      })

      await Promise.race([syncPromise, overallTimer])
    },
  }
}

/**
 * v2 setup 函数：供 OpenCode v2 调用
 */
async function setup(ctx) {
  const rawEntries = resolveProviderEntries(ctx.options)
  if (rawEntries.length === 0) {
    return
  }

  const entries = rawEntries.map(normalizeProviderEntry).filter((entry) => entry !== null)

  // 注册 provider transform：从 syncedModels 读取并应用模型补丁
  await ctx.provider.transform((editor) => {
    for (const [providerID, items] of syncedModels) {
      for (const { modelID, patch } of items) {
        editor.models.update(providerID, modelID, (draft) => {
          for (const [key, value] of Object.entries(patch)) {
            if (value !== undefined) draft[key] = value
          }
        })
      }
    }
  })

  // 定时刷新配置：默认每小时重新拉取一次模型列表，列表有变化时才 reload
  const refreshInterval = resolveRefreshInterval(ctx.options)
  let refreshTimer = null
  let refreshStopped = false
  let refreshInFlight = false

  // 启动同步完成后再启动定时刷新，避免首轮刷新与启动同步并发、把启动结果误判为刷新带来的变化
  const startRefreshTimer = () => {
    if (refreshStopped || refreshInterval <= 0 || refreshTimer !== null) return

    refreshTimer = setInterval(() => {
      // 上一轮刷新还没结束时跳过本轮，避免请求堆积
      if (refreshInFlight || refreshStopped) return
      refreshInFlight = true

      ;(async () => {
        const before = snapshotSyncedModels()
        await syncProvidersV2(ctx, entries)
        const after = snapshotSyncedModels()

        if (!refreshStopped && syncedModels.size > 0 && before !== after) {
          await ctx.provider.reload()
        }
      })()
        .catch((error) => {
          const message = error instanceof Error ? error.message : String(error)
          console.warn(`refresh models failed: ${message}`)
        })
        .finally(() => {
          refreshInFlight = false
        })
    }, refreshInterval)
  }

  // 后台异步同步模型，完成后触发 reload 让 transform 重新执行，再启动定时刷新
  ;(async () => {
    await syncProvidersV2(ctx, entries)

    // 触发 reload，让 transform 重新执行
    if (syncedModels.size > 0) {
      await ctx.provider.reload()
    }

    startRefreshTimer()
  })().catch((error) => {
    console.error(`background sync failed: ${error.message}`)
    // 启动同步失败也要启动定时刷新，后续轮次可自行恢复
    startRefreshTimer()
  })

  // 返回 cleanup，插件卸载时清除定时器
  return () => {
    refreshStopped = true
    if (refreshTimer !== null) {
      clearInterval(refreshTimer)
      refreshTimer = null
    }
  }
}

/**
 * v2 effect 函数：供 OpenCode v2 调用（Effect-ts）
 */
function effect(ctx) {
  return Effect.gen(function* () {
    // effect 模式不使用，setup 是主要入口
  })
}

// 同时支持 v1 和 v2
// - v1: 调用 server() 函数
// - v2: 通过 Plugin.define() 返回的定义触发 setup(ctx)
const v2Definition = Plugin.define({
  id: "opencode-auto-provider-models",
  setup,
})

export default {
  ...v2Definition,
  server,
}
