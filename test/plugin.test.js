import { describe, it, mock, before, after } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import pluginModule from "../index.js"

// v1 使用 server() 函数
const plugin = pluginModule.server

// ---- helpers ----

const MODELS_PAYLOAD = {
  data: [
    { id: "gpt-4o", name: "GPT-4o", context_window: 128000 },
    { id: "o1-preview", name: "O1 Preview", context_window: 200000, max_output_tokens: 32768 },
    { id: "deepseek-chat", name: "DeepSeek Chat" },
    { id: "internal-test", name: "Internal Test" },
  ],
}

const PROVIDER_A_MODELS = {
  data: [
    { id: "claude-3-opus", name: "Claude 3 Opus", context_window: 200000, max_output_tokens: 4096 },
    { id: "claude-3-sonnet", name: "Claude 3 Sonnet", context_window: 200000 },
    { id: "claude-3-haiku", name: "Claude 3 Haiku", context_window: 200000 },
  ],
}

const PROVIDER_B_MODELS = {
  data: [
    { id: "gpt-4o", name: "GPT-4o", context_window: 128000, max_output_tokens: 16384 },
    { id: "o1-preview", name: "O1 Preview", context_window: 200000, max_output_tokens: 32768 },
    { id: "o3-mini", name: "O3 Mini", context_window: 200000, max_output_tokens: 65536 },
    { id: "deepseek-r1", name: "DeepSeek R1", context_window: 131072 },
    { id: "glm-5", name: "GLM-5", context_window: 131072 },
  ],
}

function mockFetch(status = 200, payload = MODELS_PAYLOAD) {
  return mock.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  }))
}

function makeConfig(providerId, overrides = {}) {
  return {
    provider: {
      [providerId]: {
        options: {
          baseURL: "https://api.example.com/v1",
          apiKey: "sk-default",
          ...overrides.options,
        },
        ...(overrides.models ? { models: overrides.models } : {}),
      },
    },
  }
}

function createMockServer(modelsPayload, authToken) {
  return http.createServer((req, res) => {
    if (authToken) {
      const provided = req.headers.authorization
      if (!provided || provided !== `Bearer ${authToken}`) {
        res.writeHead(401)
        res.end(JSON.stringify({ error: "unauthorized" }))
        return
      }
    }
    if (req.url === "/v1/models" || req.url === "/models") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify(modelsPayload))
    } else {
      res.writeHead(404)
      res.end(JSON.stringify({ error: "not found" }))
    }
  })
}

async function withServer(server, port) {
  return new Promise((resolve) => server.listen(port, resolve))
}

async function stopServer(server) {
  return new Promise((resolve) => server.close(resolve))
}

function getPort() {
  return 18900 + Math.floor(Math.random() * 1000)
}

// ---- unit tests (mocked fetch) ----

describe("plugin entry", () => {
  before(() => mock.method(globalThis, "fetch"))
  after(() => mock.restoreAll())

  it("returns config hook", async () => {
    const result = await plugin(null, { provider: "test" })
    assert.equal(typeof result, "object")
    assert.equal(typeof result.config, "function")
  })

  it("warns when provider option is missing", async () => {
    const warnings = []
    mock.method(console, "warn", (msg) => warnings.push(msg))

    const result = await plugin(null, {})
    await result.config(makeConfig("test"))

    assert.ok(warnings.some((w) => w.includes("missing required option")))
  })

  it("warns when provider not found in config", async () => {
    const warnings = []
    mock.method(console, "warn", (msg) => warnings.push(msg))

    const result = await plugin(null, { provider: "nonexistent" })
    await result.config(makeConfig("test"))

    assert.ok(warnings.some((w) => w.includes("provider not found")))
  })

  it("warns when baseURL is missing", async () => {
    const warnings = []
    mock.method(console, "warn", (msg) => warnings.push(msg))

    const result = await plugin(null, { provider: "test" })
    await result.config({ provider: { test: { options: {} } } })

    assert.ok(warnings.some((w) => w.includes("missing baseURL")))
  })

  it("syncs models for a single provider (string)", async () => {
    const fetchMock = mockFetch()
    globalThis.fetch.mock.mockImplementation(() => fetchMock())

    const result = await plugin(null, { provider: "test" })
    const config = makeConfig("test")
    await result.config(config)

    assert.equal(config.provider.test.models["gpt-4o"].name, "GPT-4o")
    assert.equal(config.provider.test.models["o1-preview"].reasoning, true)
    assert.equal(config.provider.test.models["internal-test"].name, "Internal Test")
  })

  it("syncs models for multiple providers (array)", async () => {
    const fetchMock = mockFetch()
    globalThis.fetch.mock.mockImplementation(() => fetchMock())

    const result = await plugin(null, {
      provider: ["provider-a", "provider-b"],
    })
    const config = {
      provider: {
        "provider-a": { options: { baseURL: "https://a.example.com/v1", apiKey: "sk-a" } },
        "provider-b": { options: { baseURL: "https://b.example.com/v1", apiKey: "sk-b" } },
      },
    }
    await result.config(config)

    assert.ok(config.provider["provider-a"].models["gpt-4o"])
    assert.ok(config.provider["provider-b"].models["gpt-4o"])
  })

  it("supports mixed array of string and object entries", async () => {
    const fetchMock = mockFetch()
    globalThis.fetch.mock.mockImplementation(() => fetchMock())

    const envBak = process.env.CUSTOM_API_KEY
    process.env.CUSTOM_API_KEY = "sk-override"

    const result = await plugin(null, {
      provider: [
        "provider-a",
        { id: "provider-b", apiKeyEnv: "CUSTOM_API_KEY" },
      ],
    })
    const config = {
      provider: {
        "provider-a": { options: { baseURL: "https://a.example.com/v1", apiKey: "sk-a" } },
        "provider-b": { options: { baseURL: "https://b.example.com/v1", apiKey: "sk-b" } },
      },
    }
    await result.config(config)

    assert.ok(config.provider["provider-a"].models["gpt-4o"])
    assert.ok(config.provider["provider-b"].models["gpt-4o"])

    if (envBak === undefined) delete process.env.CUSTOM_API_KEY
    else process.env.CUSTOM_API_KEY = envBak
  })

  it("applies include filter", async () => {
    const fetchMock = mockFetch()
    globalThis.fetch.mock.mockImplementation(() => fetchMock())

    const result = await plugin(null, {
      provider: "test",
      include: ["gpt-4o", "o1-preview"],
    })
    const config = makeConfig("test")
    await result.config(config)

    assert.ok(config.provider.test.models["gpt-4o"])
    assert.ok(config.provider.test.models["o1-preview"])
    assert.equal(config.provider.test.models["deepseek-chat"], undefined)
  })

  it("applies exclude filter", async () => {
    const fetchMock = mockFetch()
    globalThis.fetch.mock.mockImplementation(() => fetchMock())

    const result = await plugin(null, {
      provider: "test",
      exclude: ["internal-test"],
    })
    const config = makeConfig("test")
    await result.config(config)

    assert.ok(config.provider.test.models["gpt-4o"])
    assert.equal(config.provider.test.models["internal-test"], undefined)
  })

  it("preserves existing local model entries", async () => {
    const fetchMock = mockFetch()
    globalThis.fetch.mock.mockImplementation(() => fetchMock())

    const result = await plugin(null, { provider: "test" })
    const config = makeConfig("test", {
      models: { "local-model": { name: "Local Model" } },
    })
    await result.config(config)

    assert.ok(config.provider.test.models["local-model"])
    assert.equal(config.provider.test.models["local-model"].name, "Local Model")
  })

  it("handles fetch failure gracefully", async () => {
    const fetchMock = mockFetch(500)
    const warnings = []
    mock.method(console, "warn", (msg) => warnings.push(msg))
    globalThis.fetch.mock.mockImplementation(() => fetchMock())

    const result = await plugin(null, { provider: "test" })
    const config = makeConfig("test")
    await result.config(config)

    assert.ok(warnings.some((w) => w.includes("failed to sync")))
  })

  it("handles non-array response gracefully", async () => {
    const fetchMock = mockFetch(200, { data: "not-an-array" })
    const warnings = []
    mock.method(console, "warn", (msg) => warnings.push(msg))
    globalThis.fetch.mock.mockImplementation(() => fetchMock())

    const result = await plugin(null, { provider: "test" })
    const config = makeConfig("test")
    await result.config(config)

    assert.ok(warnings.some((w) => w.includes("failed to sync")))
  })

  it("one provider failure does not affect others", async () => {
    const failFetch = mock.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => ({}),
    }))
    const okFetch = mock.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => MODELS_PAYLOAD,
    }))
    const warnings = []
    mock.method(console, "warn", (msg) => warnings.push(msg))

    let callCount = 0
    globalThis.fetch.mock.mockImplementation(() => {
      callCount++
      return callCount === 1 ? failFetch() : okFetch()
    })

    const result = await plugin(null, {
      provider: ["broken", "working"],
    })
    const config = {
      provider: {
        broken: { options: { baseURL: "https://broken.example.com/v1" } },
        working: { options: { baseURL: "https://working.example.com/v1" } },
      },
    }
    await result.config(config)

    assert.ok(warnings.some((w) => w.includes("broken")))
    assert.ok(config.provider.working.models["gpt-4o"])
  })

  it("uses timeout option and warns on slow request", async () => {
    globalThis.fetch.mock.mockImplementation(async (_url, opts) => {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new DOMException("signal timed out", "TimeoutError"))
        }, 20_000)
        opts?.signal?.addEventListener("abort", () => {
          clearTimeout(timer)
          reject(new DOMException("The operation was aborted", "AbortError"))
        })
      })
    })

    const warnings = []
    mock.method(console, "warn", (msg) => warnings.push(msg))

    const result = await plugin(null, { provider: "test", timeout: 50 })
    const config = makeConfig("test")
    await result.config(config)

    assert.ok(warnings.some((w) => w.includes("failed to sync")))
  })

  function makeCacheConfig(providerId, overrides = {}) {
    return {
      provider: {
        [providerId]: {
          options: {
            baseURL: `https://${providerId}.example.com/v1`,
            apiKey: "sk-default",
            ...overrides.options,
          },
        },
      },
    }
  }

  it("caches models when cacheTTL is set", async () => {
    let fetchCount = 0
    const fetchMock = mockFetch()
    globalThis.fetch.mock.mockImplementation(() => {
      fetchCount++
      return fetchMock()
    })

    const result = await plugin(null, { provider: "cache-test", cacheTTL: 60000 })
    const config = makeCacheConfig("cache-test")
    await result.config(config)
    assert.equal(fetchCount, 1)
    assert.ok(config.provider["cache-test"].models["gpt-4o"])

    const config2 = makeCacheConfig("cache-test")
    await result.config(config2)
    assert.equal(fetchCount, 1)
    assert.ok(config2.provider["cache-test"].models["gpt-4o"])
  })

  it("cache miss when cacheTTL expires", async () => {
    let fetchCount = 0
    const fetchMock = mockFetch()
    globalThis.fetch.mock.mockImplementation(() => {
      fetchCount++
      return fetchMock()
    })

    const result = await plugin(null, { provider: "cache-expire", cacheTTL: 5 })
    const config = makeCacheConfig("cache-expire")
    await result.config(config)
    assert.equal(fetchCount, 1)

    await new Promise((r) => setTimeout(r, 10))

    const config2 = makeCacheConfig("cache-expire")
    await result.config(config2)
    assert.equal(fetchCount, 2)
  })

  it("does not cache when cacheTTL is 0", async () => {
    let fetchCount = 0
    const fetchMock = mockFetch()
    globalThis.fetch.mock.mockImplementation(() => {
      fetchCount++
      return fetchMock()
    })

    const result = await plugin(null, { provider: "no-cache" })
    const config = makeCacheConfig("no-cache")
    await result.config(config)
    assert.equal(fetchCount, 1)

    const config2 = makeCacheConfig("no-cache")
    await result.config(config2)
    assert.equal(fetchCount, 2)
  })

  it("derives reasoning flag for known reasoning models", async () => {
    const fetchMock = mockFetch(200, {
      data: [
        { id: "o1-preview" },
        { id: "o3-mini" },
        { id: "deepseek-r1" },
        { id: "glm-5" },
        { id: "gpt-4o" },
      ],
    })
    globalThis.fetch.mock.mockImplementation(() => fetchMock())

    const result = await plugin(null, { provider: "test" })
    const config = makeConfig("test")
    await result.config(config)

    assert.equal(config.provider.test.models["o1-preview"].reasoning, true)
    assert.equal(config.provider.test.models["o3-mini"].reasoning, true)
    assert.equal(config.provider.test.models["deepseek-r1"].reasoning, true)
    assert.equal(config.provider.test.models["glm-5"].reasoning, true)
    assert.equal(config.provider.test.models["gpt-4o"].reasoning, undefined)
  })

  it("enrich fills missing fields from models.dev when enabled", async () => {
    const ENRICH_PAYLOAD = {
      "gpt-4o": {
        id: "gpt-4o",
        description: "Most capable GPT-4 model",
        family: "gpt-4",
        reasoning: false,
        tool_call: true,
        structured_output: true,
        knowledge: "2024-01",
        open_weights: false,
      },
      "deepseek-chat": {
        id: "deepseek-chat",
        description: "DeepSeek chat model",
        family: "deepseek",
        reasoning: false,
        tool_call: true,
      },
    }

    let fetchCount = 0
    globalThis.fetch.mock.mockImplementation(async (url) => {
      fetchCount++
      if (url === "https://models.dev/models.json") {
        return { ok: true, status: 200, json: async () => ENRICH_PAYLOAD }
      }
      return mockFetch()()
    })

    const result = await plugin(null, { provider: "test", enrich: true })
    const config = makeConfig("test")
    await result.config(config)

    assert.equal(fetchCount, 2)
    // fields from remote
    assert.equal(config.provider.test.models["gpt-4o"].name, "GPT-4o")
    assert.equal(config.provider.test.models["gpt-4o"].modalities.input.length, 1)
    // fields filled by enrich
    assert.equal(config.provider.test.models["gpt-4o"].description, "Most capable GPT-4 model")
    assert.equal(config.provider.test.models["gpt-4o"].family, "gpt-4")
    assert.equal(config.provider.test.models["gpt-4o"].tool_call, true)
    assert.equal(config.provider.test.models["gpt-4o"].structured_output, true)
    // deepseek-chat also enriched
    assert.equal(config.provider.test.models["deepseek-chat"].description, "DeepSeek chat model")
    assert.equal(config.provider.test.models["deepseek-chat"].family, "deepseek")
  })

  it("enrich does not override existing fields", async () => {
    const ENRICH_PAYLOAD = {
      "gpt-4o": {
        id: "gpt-4o",
        name: "enrich-name-should-not-appear",
        description: "enrich description",
      },
    }

    globalThis.fetch.mock.mockImplementation(async (url) => {
      if (url === "https://models.dev/models.json") {
        return { ok: true, status: 200, json: async () => ENRICH_PAYLOAD }
      }
      return mockFetch()()
    })

    const result = await plugin(null, { provider: "test", enrich: true })
    const config = makeConfig("test", {
      models: {
        "gpt-4o": { name: "local-name" },
      },
    })
    await result.config(config)

    // local name should win over enrich
    assert.equal(config.provider.test.models["gpt-4o"].name, "local-name")
    // enrich should fill missing fields
    assert.equal(config.provider.test.models["gpt-4o"].description, "enrich description")
  })

  it("enrich failure does not block model sync", async () => {
    let fetchCall = 0
    globalThis.fetch.mock.mockImplementation(async (url) => {
      fetchCall++
      if (url === "https://models.dev/models.json") {
        return { ok: false, status: 500, json: async () => ({}) }
      }
      return mockFetch()()
    })

    const warnings = []
    mock.method(console, "warn", (msg) => warnings.push(msg))

    const result = await plugin(null, { provider: "test", enrich: true })
    const config = makeConfig("test")
    await result.config(config)

    assert.ok(config.provider.test.models["gpt-4o"])
    assert.equal(config.provider.test.models["gpt-4o"].name, "GPT-4o")
    assert.ok(warnings.some((w) => w.includes("enrich fetch failed")))
  })

  it("enrich is disabled by default", async () => {
    const fetchMock = mockFetch()
    globalThis.fetch.mock.mockImplementation(() => fetchMock())

    const result = await plugin(null, { provider: "test" })
    const config = makeConfig("test")
    await result.config(config)

    // should have basic fields but no enrich fields
    assert.equal(config.provider.test.models["gpt-4o"].name, "GPT-4o")
    assert.equal(config.provider.test.models["gpt-4o"].description, undefined)
  })

  it("enrich matches mimo models via suffix lookup", async () => {
    const ENRICH_PAYLOAD = {
      "xiaomi/mimo-v2.5": {
        id: "xiaomi/mimo-v2.5",
        name: "MiMo-V2.5",
        description: "Open MiMo model for multimodal coding agents and long-context automation",
        family: "mimo",
        reasoning: true,
        tool_call: true,
        attachment: true,
        modalities: { input: ["text", "image", "audio", "video"], output: ["text"] },
        limit: { context: 1048576, output: 131072 },
      },
      "xiaomi/mimo-v2.5-pro": {
        id: "xiaomi/mimo-v2.5-pro",
        name: "MiMo-V2.5-Pro",
        description: "Stronger MiMo Pro tier for multimodal reasoning and coding-agent execution",
        family: "mimo",
        reasoning: true,
        tool_call: true,
        limit: { context: 1048576, output: 131072 },
      },
      "xiaomi/mimo-v2.5-pro-ultraspeed": {
        id: "xiaomi/mimo-v2.5-pro-ultraspeed",
        name: "MiMo-V2.5-Pro-UltraSpeed",
        description: "MiMo pro model for strong multimodal reasoning and agent execution",
        family: "mimo",
        reasoning: true,
        tool_call: true,
        limit: { context: 1048576, output: 131072 },
      },
    }

    const MIMO_PAYLOAD = {
      data: [
        { id: "mimo-v2.5", object: "model", owned_by: "xiaomi" },
        { id: "mimo-v2.5-asr", object: "model", owned_by: "xiaomi" },
        { id: "mimo-v2.5-pro", object: "model", owned_by: "xiaomi" },
        { id: "mimo-v2.5-pro-ultraspeed", object: "model", owned_by: "xiaomi" },
        { id: "mimo-v2.5-tts", object: "model", owned_by: "xiaomi" },
        { id: "mimo-v2.5-tts-voiceclone", object: "model", owned_by: "xiaomi" },
        { id: "mimo-v2.5-tts-voicedesign", object: "model", owned_by: "xiaomi" },
      ],
    }

    let fetchCount = 0
    globalThis.fetch.mock.mockImplementation(async (url) => {
      fetchCount++
      if (url === "https://models.dev/models.json") {
        return { ok: true, status: 200, json: async () => ENRICH_PAYLOAD }
      }
      return mockFetch(200, MIMO_PAYLOAD)()
    })

    const result = await plugin(null, { provider: "test", enrich: true })
    const config = makeConfig("test")
    await result.config(config)

    const models = config.provider.test.models

    // mimo-v2.5: suffix match "mimo-v2.5" against "xiaomi/mimo-v2.5"
    assert.equal(models["mimo-v2.5"].name, "MiMo-V2.5")
    assert.equal(models["mimo-v2.5"].description, "Open MiMo model for multimodal coding agents and long-context automation")
    assert.equal(models["mimo-v2.5"].family, "mimo")
    assert.equal(models["mimo-v2.5"].reasoning, true)
    assert.equal(models["mimo-v2.5"].tool_call, true)
    assert.equal(models["mimo-v2.5"].attachment, true)
    assert.deepEqual(models["mimo-v2.5"].modalities, { input: ["text", "image", "audio", "video"], output: ["text"] })
    assert.deepEqual(models["mimo-v2.5"].limit, { context: 1048576, output: 131072 })

    // mimo-v2.5-pro: suffix match
    assert.equal(models["mimo-v2.5-pro"].name, "MiMo-V2.5-Pro")
    assert.equal(models["mimo-v2.5-pro"].description, "Stronger MiMo Pro tier for multimodal reasoning and coding-agent execution")
    assert.equal(models["mimo-v2.5-pro"].family, "mimo")
    assert.deepEqual(models["mimo-v2.5-pro"].limit, { context: 1048576, output: 131072 })

    // mimo-v2.5-pro-ultraspeed: suffix match
    assert.equal(models["mimo-v2.5-pro-ultraspeed"].name, "MiMo-V2.5-Pro-UltraSpeed")
    assert.equal(models["mimo-v2.5-pro-ultraspeed"].description, "MiMo pro model for strong multimodal reasoning and agent execution")

    // mimo-v2.5-asr: no match in enrich data, only remote fields
    assert.equal(models["mimo-v2.5-asr"].name, "mimo-v2.5-asr")
    assert.equal(models["mimo-v2.5-asr"].description, undefined)
    assert.equal(models["mimo-v2.5-asr"].family, undefined)

    // mimo-v2.5-tts: no match
    assert.equal(models["mimo-v2.5-tts"].name, "mimo-v2.5-tts")
    assert.equal(models["mimo-v2.5-tts"].description, undefined)
  })
})

// ---- 自定义请求 headers ----

describe("custom headers", () => {
  before(() => mock.method(globalThis, "fetch"))
  after(() => mock.restoreAll())

  // 设置一个只返回成功响应的 fetch mock，并记录每次请求的 headers
  function captureFetch(captured) {
    globalThis.fetch.mock.mockImplementation(async (_url, opts) => {
      captured.push(opts?.headers || {})
      return { ok: true, status: 200, json: async () => MODELS_PAYLOAD }
    })
  }

  // 从请求 headers 中按大小写不敏感方式取值
  function readHeader(headers, name) {
    const key = Object.keys(headers).find((item) => item.toLowerCase() === name.toLowerCase())
    return key === undefined ? undefined : headers[key]
  }

  it("发送插件级全局 headers", async () => {
    const captured = []
    captureFetch(captured)

    const result = await plugin(null, {
      provider: "hdr-global",
      headers: { "x-tenant": "acme" },
    })
    await result.config(makeConfig("hdr-global"))

    assert.equal(captured.length, 1)
    assert.equal(readHeader(captured[0], "x-tenant"), "acme")
    // 内置 content-type 仍然存在
    assert.equal(readHeader(captured[0], "content-type"), "application/json")
  })

  it("provider 配置中的 headers 覆盖全局 headers", async () => {
    const captured = []
    captureFetch(captured)

    const result = await plugin(null, {
      provider: "hdr-provider",
      headers: { "x-tenant": "global", "x-scope": "global" },
    })
    await result.config(
      makeConfig("hdr-provider", {
        options: { headers: { "x-tenant": "provider" } },
      })
    )

    assert.equal(readHeader(captured[0], "x-tenant"), "provider")
    // 未被覆盖的全局 header 保留
    assert.equal(readHeader(captured[0], "x-scope"), "global")
  })

  it("provider 条目中的 headers 优先级最高", async () => {
    const captured = []
    captureFetch(captured)

    const result = await plugin(null, {
      provider: "hdr-entry",
      headers: { "x-tenant": "global" },
    })
    await result.config(
      makeConfig("hdr-entry", {
        options: { headers: { "x-tenant": "provider" } },
      })
    )
    // 上一个用例已经证明 provider 配置覆盖全局，这里再叠加条目级覆盖
    const captured2 = []
    captureFetch(captured2)
    const result2 = await plugin(null, {
      provider: [{ id: "hdr-entry2", headers: { "x-tenant": "entry" } }],
      headers: { "x-tenant": "global" },
    })
    await result2.config(
      makeConfig("hdr-entry2", {
        options: { headers: { "x-tenant": "provider" } },
      })
    )

    assert.equal(readHeader(captured2[0], "x-tenant"), "entry")
  })

  it("展开 {env:VAR} 形式的 header 值", async () => {
    const envBak = process.env.HEADER_TENANT_TOKEN
    process.env.HEADER_TENANT_TOKEN = "tenant-from-env"

    try {
      const captured = []
      captureFetch(captured)

      const result = await plugin(null, {
        provider: "hdr-env",
        headers: { "x-tenant-token": "{env:HEADER_TENANT_TOKEN}" },
      })
      await result.config(makeConfig("hdr-env"))

      assert.equal(readHeader(captured[0], "x-tenant-token"), "tenant-from-env")
    } finally {
      if (envBak === undefined) delete process.env.HEADER_TENANT_TOKEN
      else process.env.HEADER_TENANT_TOKEN = envBak
    }
  })

  it("环境变量缺失时丢弃该 header 并告警", async () => {
    const captured = []
    captureFetch(captured)
    const warnings = []
    mock.method(console, "warn", (msg) => warnings.push(msg))

    delete process.env.HEADER_MISSING_VAR
    const result = await plugin(null, {
      provider: "hdr-missing-env",
      headers: {
        "x-tenant-token": "{env:HEADER_MISSING_VAR}",
        "x-keep": "kept",
      },
    })
    await result.config(makeConfig("hdr-missing-env"))

    assert.equal(readHeader(captured[0], "x-tenant-token"), undefined)
    assert.equal(readHeader(captured[0], "x-keep"), "kept")
    assert.ok(warnings.some((w) => w.includes("missing env var") && w.includes("x-tenant-token")))
  })

  it("显式 authorization 不被 apiKey 覆盖", async () => {
    const captured = []
    captureFetch(captured)

    const result = await plugin(null, {
      provider: "hdr-auth",
      headers: { authorization: "Token explicit-token" },
    })
    await result.config(makeConfig("hdr-auth", { options: { apiKey: "sk-should-not-win" } }))

    assert.equal(readHeader(captured[0], "authorization"), "Token explicit-token")
  })

  it("未提供 authorization 时仍由 apiKey 生成 Bearer", async () => {
    const captured = []
    captureFetch(captured)

    const result = await plugin(null, {
      provider: "hdr-auto-auth",
      headers: { "x-tenant": "acme" },
    })
    await result.config(makeConfig("hdr-auto-auth", { options: { apiKey: "sk-auto" } }))

    assert.equal(readHeader(captured[0], "authorization"), "Bearer sk-auto")
  })

  it("同名 header 大小写不敏感去重，只保留一份", async () => {
    const captured = []
    captureFetch(captured)

    const result = await plugin(null, {
      provider: "hdr-case",
      headers: { "X-Tenant": "global" },
    })
    await result.config(makeConfig("hdr-case"))
    assert.equal(readHeader(captured[0], "x-tenant"), "global")

    const captured2 = []
    captureFetch(captured2)
    const result2 = await plugin(null, {
      provider: [{ id: "hdr-case2", headers: { "x-tenant": "entry" } }],
      headers: { "X-Tenant": "global" },
    })
    await result2.config(makeConfig("hdr-case2"))

    const tenantKeys = Object.keys(captured2[0]).filter((key) => key.toLowerCase() === "x-tenant")
    assert.equal(tenantKeys.length, 1)
    assert.equal(captured2[0][tenantKeys[0]], "entry")
  })

  it("headers 参与缓存键，不同 headers 不会共用缓存", async () => {
    let fetchCount = 0
    globalThis.fetch.mock.mockImplementation(async () => {
      fetchCount++
      return { ok: true, status: 200, json: async () => MODELS_PAYLOAD }
    })

    const baseURL = "https://hdr-cache.example.com/v1"
    const result = await plugin(null, {
      provider: [
        { id: "hdr-cache-a", baseURL, apiKey: "sk-same", headers: { "x-tenant": "a" } },
        { id: "hdr-cache-b", baseURL, apiKey: "sk-same", headers: { "x-tenant": "b" } },
      ],
      cacheTTL: 60000,
    })
    const config = {
      provider: {
        "hdr-cache-a": { options: { baseURL, apiKey: "sk-same" } },
        "hdr-cache-b": { options: { baseURL, apiKey: "sk-same" } },
      },
    }
    await result.config(config)
    assert.equal(fetchCount, 2)

    // 相同 headers 再次执行应命中缓存
    const config2 = {
      provider: {
        "hdr-cache-a": { options: { baseURL, apiKey: "sk-same" } },
        "hdr-cache-b": { options: { baseURL, apiKey: "sk-same" } },
      },
    }
    await result.config(config2)
    assert.equal(fetchCount, 2)
  })
})

// ---- integration tests (real HTTP servers) ----

describe("integration with real HTTP servers", () => {
  let serverA
  let serverB
  let portA
  let portB

  before(async () => {
    portA = getPort()
    portB = getPort()
    serverA = createMockServer(PROVIDER_A_MODELS)
    serverB = createMockServer(PROVIDER_B_MODELS, "sk-secret")
    await Promise.all([withServer(serverA, portA), withServer(serverB, portB)])
  })

  after(async () => {
    await Promise.all([stopServer(serverA), stopServer(serverB)])
  })

  it("syncs models for a single provider pointing to a real server", async () => {
    const result = await plugin(null, { provider: "provider-a" })
    const config = {
      provider: {
        "provider-a": { options: { baseURL: `http://127.0.0.1:${portA}/v1` } },
      },
    }
    await result.config(config)

    assert.ok(config.provider["provider-a"].models["claude-3-opus"])
    assert.equal(config.provider["provider-a"].models["claude-3-opus"].name, "Claude 3 Opus")
    assert.equal(config.provider["provider-a"].models["claude-3-opus"].limit.context, 200000)
    assert.equal(config.provider["provider-a"].models["claude-3-opus"].limit.output, 4096)
  })

  it("syncs models for multiple providers from different real servers", async () => {
    const result = await plugin(null, {
      provider: ["provider-a", "provider-b"],
    })
    const config = {
      provider: {
        "provider-a": { options: { baseURL: `http://127.0.0.1:${portA}/v1` } },
        "provider-b": { options: { baseURL: `http://127.0.0.1:${portB}/v1`, apiKey: "sk-secret" } },
      },
    }
    await result.config(config)

    assert.equal(config.provider["provider-a"].models["claude-3-opus"].name, "Claude 3 Opus")
    assert.equal(config.provider["provider-b"].models["gpt-4o"].name, "GPT-4o")
    assert.equal(config.provider["provider-b"].models["o1-preview"].reasoning, true)
    assert.equal(config.provider["provider-b"].models["deepseek-r1"].reasoning, true)
  })

  it("uses per-provider apiKeyEnv override with real server", async () => {
    const envBak = process.env.MY_CUSTOM_KEY
    process.env.MY_CUSTOM_KEY = "sk-secret"

    const result = await plugin(null, {
      provider: [
        { id: "provider-b", apiKeyEnv: "MY_CUSTOM_KEY" },
      ],
    })
    const config = {
      provider: {
        "provider-b": { options: { baseURL: `http://127.0.0.1:${portB}/v1`, apiKey: "wrong-key" } },
      },
    }
    await result.config(config)

    assert.ok(config.provider["provider-b"].models["gpt-4o"])

    if (envBak === undefined) delete process.env.MY_CUSTOM_KEY
    else process.env.MY_CUSTOM_KEY = envBak
  })

  it("handles non-array server response gracefully", async () => {
    const server = createMockServer({ data: "not-an-array" })
    const port = getPort()
    await withServer(server, port)

    const warnings = []
    const origWarn = console.warn
    console.warn = (msg) => warnings.push(msg)

    const result = await plugin(null, { provider: "broken" })
    const config = {
      provider: {
        broken: { options: { baseURL: `http://127.0.0.1:${port}/v1` } },
      },
    }
    await result.config(config)

    assert.ok(warnings.some((w) => w.includes("failed to sync")))

    console.warn = origWarn
    await stopServer(server)
  })

  it("one server failure does not affect the other", async () => {
    const deadPort = getPort()
    const result = await plugin(null, {
      provider: ["provider-a", "provider-b"],
    })
    const config = {
      provider: {
        "provider-a": { options: { baseURL: `http://127.0.0.1:${deadPort}/v1` } },
        "provider-b": { options: { baseURL: `http://127.0.0.1:${portB}/v1`, apiKey: "sk-secret" } },
      },
    }

    const warnings = []
    const origWarn = console.warn
    console.warn = (msg) => warnings.push(msg)

    await result.config(config)

    assert.ok(warnings.some((w) => w.includes("provider-a")))
    assert.ok(config.provider["provider-b"].models["gpt-4o"])

    console.warn = origWarn
  })

  it("preserves existing local models when syncing from real server", async () => {
    const result = await plugin(null, { provider: "provider-a" })
    const config = {
      provider: {
        "provider-a": {
          options: { baseURL: `http://127.0.0.1:${portA}/v1` },
          models: {
            "local-model": { name: "Local Kept" },
          },
        },
      },
    }
    await result.config(config)

    assert.ok(config.provider["provider-a"].models["local-model"])
    assert.equal(config.provider["provider-a"].models["local-model"].name, "Local Kept")
    assert.ok(config.provider["provider-a"].models["claude-3-opus"])
  })
})

// ---- limit 字段推导：适配不同上游的字段口径 ----

describe("limit 字段推导", () => {
  // 用自定义 payload 跑一遍 v1 同步，返回注入后的模型表
  async function syncModels(payload) {
    const fetchMock = mockFetch(200, payload)
    globalThis.fetch.mock.mockImplementation(() => fetchMock())

    const result = await plugin(null, { provider: "test" })
    const config = makeConfig("test")
    await result.config(config)
    return config.provider.test.models
  }

  before(() => mock.method(globalThis, "fetch"))
  after(() => mock.restoreAll())

  it("识别 WorkBuddy 口径的 context_length", async () => {
    // codebuddy-wm 上游只返回 context_length / max_output_tokens，
    // 曾因字段名不在识别列表内，21 个模型全部被压到 OpenCode 默认的 200000
    const models = await syncModels({
      data: [{ id: "cn:deepseek-v4.1-flash", context_length: 1000000, max_output_tokens: 393216 }],
    })

    assert.deepEqual(models["cn:deepseek-v4.1-flash"].limit, { context: 1000000, output: 393216 })
  })

  it("context_length 优先于 max_allowed_size", async () => {
    const models = await syncModels({
      data: [{ id: "cn:hy4flash", context_length: 960000, max_allowed_size: 1000000, max_output_tokens: 64000 }],
    })

    // max_allowed_size 是单次请求体积上限，通常大于真实窗口，不能覆盖 context_length
    assert.equal(models["cn:hy4flash"].limit.context, 960000)
  })

  it("缺少 context_length 时回退到 max_allowed_size", async () => {
    const models = await syncModels({
      data: [{ id: "gateway-model", max_allowed_size: 512000, max_output_tokens: 16384 }],
    })

    assert.deepEqual(models["gateway-model"].limit, { context: 512000, output: 16384 })
  })

  it("只声明上下文窗口时补默认输出上限，不丢弃 limit", async () => {
    // 上游 max_output_tokens 为 null 时，旧实现整体丢弃 limit，
    // 导致 1000000 的窗口被压成 OpenCode 默认的 200000
    const models = await syncModels({
      data: [{ id: "cn:wb-lite", context_length: 1000000, max_output_tokens: null }],
    })

    assert.deepEqual(models["cn:wb-lite"].limit, { context: 1000000, output: 32000 })
  })

  it("output 大于 context 时收敛到 context 以内", async () => {
    // 上游出现过 max_output_tokens(1048576) 大于 context_length(1000000) 的脏数据
    const models = await syncModels({
      data: [{ id: "cn:kimi-k3-1", context_length: 1000000, max_output_tokens: 1048576 }],
    })

    assert.deepEqual(models["cn:kimi-k3-1"].limit, { context: 1000000, output: 1000000 })
  })

  it("完全没有上下文信息时不写 limit", async () => {
    const models = await syncModels({
      data: [{ id: "no-limit-info", max_output_tokens: 128000 }],
    })

    assert.equal(models["no-limit-info"].limit, undefined)
  })

  it("保留既有 OpenAI 兼容口径 context_window", async () => {
    const models = await syncModels({
      data: [{ id: "gpt-4o-mini", context_window: 128000, max_output_tokens: 16384 }],
    })

    assert.deepEqual(models["gpt-4o-mini"].limit, { context: 128000, output: 16384 })
  })
})

// ---- 输入模态推导：适配只给布尔开关的上游 ----

describe("输入模态推导", () => {
  async function syncModels(payload) {
    const fetchMock = mockFetch(200, payload)
    globalThis.fetch.mock.mockImplementation(() => fetchMock())

    const result = await plugin(null, { provider: "test" })
    const config = makeConfig("test")
    await result.config(config)
    return config.provider.test.models
  }

  before(() => mock.method(globalThis, "fetch"))
  after(() => mock.restoreAll())

  it("识别 WorkBuddy 口径的 supports_images", async () => {
    // codebuddy-wm 只返回 supports_images 布尔值，不返回 modalities 数组，
    // 曾因此 19 个支持图片的模型被统一标成纯文本
    const models = await syncModels({
      data: [{ id: "cn:deepseek-v4.1-flash", supports_images: true }],
    })

    assert.deepEqual(models["cn:deepseek-v4.1-flash"].modalities.input, ["text", "image"])
  })

  it("supports_images 为 false 时维持纯文本", async () => {
    const models = await syncModels({
      data: [{ id: "text-only", supports_images: false }],
    })

    assert.deepEqual(models["text-only"].modalities.input, ["text"])
  })

  it("识别 supports_vision 别名", async () => {
    const models = await syncModels({
      data: [{ id: "vision-model", supports_vision: true }],
    })

    assert.deepEqual(models["vision-model"].modalities.input, ["text", "image"])
  })

  it("disabled_multimodal 为 true 时即使 supports_images 也不放行", async () => {
    const models = await syncModels({
      data: [{ id: "disabled-vision", supports_images: true, disabled_multimodal: true }],
    })

    assert.deepEqual(models["disabled-vision"].modalities.input, ["text"])
  })

  it("远端给了 modalities 数组时以数组为准，忽略布尔开关", async () => {
    const models = await syncModels({
      data: [{ id: "explicit-modal", supports_images: true, input_modalities: ["text"] }],
    })

    assert.deepEqual(models["explicit-modal"].modalities.input, ["text"])
  })
})

// ---- provider hook not returned ----

describe("provider hook", () => {
  it("is not returned for single provider", async () => {
    const result = await plugin(null, { provider: "test" })
    assert.equal(result.provider, undefined)
  })

  it("is not returned for multiple providers", async () => {
    const result = await plugin(null, { provider: ["a", "b"] })
    assert.equal(result.provider, undefined)
  })
})

// ---- v2 定时刷新模型列表 ----

describe("v2 定时刷新模型列表", () => {
  // 构造 v2 setup 所需的最小 ctx，记录 reload 次数与注册的 transform
  function makeV2Ctx(providerId, baseURL, options = {}) {
    let reloadCount = 0
    const transforms = []
    return {
      transforms,
      get reloadCount() {
        return reloadCount
      },
      ctx: {
        options: {
          provider: [{ id: providerId, baseURL, apiKey: "sk-test" }],
          timeout: 2000,
          refreshInterval: 100,
          ...options,
        },
        provider: {
          transform: async (cb) => {
            transforms.push(cb)
          },
          get: async () => ({ settings: { baseURL, apiKey: "sk-test" } }),
          reload: async () => {
            reloadCount += 1
          },
        },
        model: { list: async () => ({ data: [] }) },
      },
    }
  }

  // 轮询等待条件成立，超时则断言失败
  async function waitFor(cond, timeoutMs = 4000, stepMs = 20) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (cond()) return
      await new Promise((resolve) => setTimeout(resolve, stepMs))
    }
    assert.ok(cond(), "等待条件超时")
  }

  // 创建返回内容可动态修改、可切换为失败状态的本地模型服务
  function createMutableServer(initialPayload) {
    const state = { payload: initialPayload, fail: false }
    const server = http.createServer((req, res) => {
      if (state.fail) {
        res.writeHead(500)
        res.end(JSON.stringify({ error: "boom" }))
        return
      }
      if (req.url === "/v1/models" || req.url === "/models") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify(state.payload))
        return
      }
      res.writeHead(404)
      res.end(JSON.stringify({ error: "not found" }))
    })
    return { server, state }
  }

  // 执行所有 transform，返回应用后的模型补丁集合（modelID -> draft）
  function applyTransforms(transforms) {
    const models = new Map()
    const editor = {
      models: {
        update(providerID, modelID, updateFn) {
          const draft = models.get(modelID) || {}
          updateFn(draft)
          models.set(modelID, draft)
        },
      },
    }
    for (const cb of transforms) cb(editor)
    return models
  }

  it("远端缺 max_input_tokens 时不生成缺 context 的 limit（回归：/api/model 500）", async () => {
    const port = getPort()
    const baseURL = `http://127.0.0.1:${port}/v1`
    // 适配上游坏数据：远端只声明输出上限、输入上限为 null 时，曾生成 {output: N} 这种缺 context 的 limit，
    // 导致 OpenCode /api/model 序列化 500、整个模型列表不可用
    const { server } = createMutableServer({
      data: [
        { id: "only-output", max_input_tokens: null, max_output_tokens: 128000 },
        { id: "full-limit", max_input_tokens: 200000, max_output_tokens: 64000 },
      ],
    })
    await withServer(server, port)

    const handle = makeV2Ctx(`limit-guard-${port}`, baseURL)
    const cleanup = await pluginModule.setup(handle.ctx)

    try {
      await waitFor(() => applyTransforms(handle.transforms).has("full-limit"))
      const models = applyTransforms(handle.transforms)

      // 缺 context 时不得写入部分 limit，交给 OpenCode 使用默认值
      assert.equal(models.get("only-output").limit, undefined)

      // 远端完整声明 context 与 output 时正常写入
      assert.deepEqual(models.get("full-limit").limit, { context: 200000, output: 64000 })
    } finally {
      if (typeof cleanup === "function") cleanup()
      await stopServer(server)
    }
  })

  it("刷新间隔到期后重新拉取，列表有变化时触发 reload", async () => {
    const port = getPort()
    const baseURL = `http://127.0.0.1:${port}/v1`
    const { server, state } = createMutableServer({ data: [{ id: "model-a" }] })
    await withServer(server, port)

    const handle = makeV2Ctx(`refresh-changed-${port}`, baseURL)
    const cleanup = await pluginModule.setup(handle.ctx)

    try {
      // 启动同步完成后触发第一次 reload
      await waitFor(() => handle.reloadCount >= 1)

      // 远端列表变化后，定时刷新应触发第二次 reload
      state.payload = { data: [{ id: "model-a" }, { id: "model-b" }] }
      await waitFor(() => handle.reloadCount >= 2)
      // 兜底：等待新模型真正注入 syncedModels 后再断言
      await waitFor(() => applyTransforms(handle.transforms).has("model-b"))

      const models = applyTransforms(handle.transforms)
      assert.ok(models.has("model-a"), "刷新后应保留 model-a")
      assert.ok(models.has("model-b"), "刷新后应注入新模型 model-b")
    } finally {
      if (typeof cleanup === "function") cleanup()
      await stopServer(server)
    }
  })

  it("模型列表无变化时定时刷新不触发 reload", async () => {
    const port = getPort()
    const baseURL = `http://127.0.0.1:${port}/v1`
    const { server } = createMutableServer({ data: [{ id: "model-a" }] })
    await withServer(server, port)

    const handle = makeV2Ctx(`refresh-unchanged-${port}`, baseURL)
    const cleanup = await pluginModule.setup(handle.ctx)

    try {
      await waitFor(() => handle.reloadCount >= 1)

      // 远端列表不变，等待约 3 个刷新周期，reload 次数不应增加
      await new Promise((resolve) => setTimeout(resolve, 350))
      assert.equal(handle.reloadCount, 1, "无变化时不应重复 reload")
    } finally {
      if (typeof cleanup === "function") cleanup()
      await stopServer(server)
    }
  })

  it("刷新失败时保留已有模型列表，恢复后可继续刷新", async () => {
    const port = getPort()
    const baseURL = `http://127.0.0.1:${port}/v1`
    const { server, state } = createMutableServer({ data: [{ id: "model-a" }] })
    await withServer(server, port)

    const handle = makeV2Ctx(`refresh-failure-${port}`, baseURL)
    const cleanup = await pluginModule.setup(handle.ctx)

    try {
      await waitFor(() => handle.reloadCount >= 1)

      // 远端开始返回 500：多轮刷新失败，不应触发 reload，旧列表保留
      state.fail = true
      await new Promise((resolve) => setTimeout(resolve, 300))
      assert.equal(handle.reloadCount, 1, "刷新失败时不应触发 reload")
      const modelsDuringFailure = applyTransforms(handle.transforms)
      assert.ok(modelsDuringFailure.has("model-a"), "失败期间旧模型列表应保留")

      // 远端恢复且列表有变化：应触发新的 reload 并注入新模型
      state.fail = false
      state.payload = { data: [{ id: "model-a" }, { id: "model-c" }] }
      await waitFor(() => handle.reloadCount >= 2)

      const models = applyTransforms(handle.transforms)
      assert.ok(models.has("model-c"), "恢复后应注入新模型 model-c")
    } finally {
      if (typeof cleanup === "function") cleanup()
      await stopServer(server)
    }
  })

  it("cleanup 后停止定时刷新", async () => {
    const port = getPort()
    const baseURL = `http://127.0.0.1:${port}/v1`
    const { server, state } = createMutableServer({ data: [{ id: "model-a" }] })
    await withServer(server, port)

    const handle = makeV2Ctx(`refresh-cleanup-${port}`, baseURL)
    const cleanup = await pluginModule.setup(handle.ctx)

    try {
      await waitFor(() => handle.reloadCount >= 1)

      // 调用 cleanup 清除定时器后，即使列表变化也不再刷新
      if (typeof cleanup === "function") cleanup()
      state.payload = { data: [{ id: "model-a" }, { id: "model-d" }] }
      await new Promise((resolve) => setTimeout(resolve, 350))
      assert.equal(handle.reloadCount, 1, "cleanup 后不应再触发 reload")
    } finally {
      if (typeof cleanup === "function") cleanup()
      await stopServer(server)
    }
  })

  it("refreshInterval 为 0 时关闭定时刷新", async () => {
    const port = getPort()
    const baseURL = `http://127.0.0.1:${port}/v1`
    const { server, state } = createMutableServer({ data: [{ id: "model-a" }] })
    await withServer(server, port)

    const handle = makeV2Ctx(`refresh-disabled-${port}`, baseURL, { refreshInterval: 0 })
    const cleanup = await pluginModule.setup(handle.ctx)

    try {
      await waitFor(() => handle.reloadCount >= 1)

      // 定时刷新已关闭：列表变化后 reload 次数不应增加
      state.payload = { data: [{ id: "model-a" }, { id: "model-e" }] }
      await new Promise((resolve) => setTimeout(resolve, 350))
      assert.equal(handle.reloadCount, 1, "refreshInterval 为 0 时不应触发定时刷新")
    } finally {
      if (typeof cleanup === "function") cleanup()
      await stopServer(server)
    }
  })

  it("enrich 不覆盖远端声明的非默认 modalities，远端为默认值时兜底", async () => {
    const port = getPort()
    const baseURL = `http://127.0.0.1:${port}/v1`
    // model-a：远端明确声明 image input；model-b：远端未声明 input（默认纯文本）
    const { server } = createMutableServer({
      data: [
        { id: "model-a", input_modalities: ["text", "image"], output_modalities: ["text"] },
        { id: "model-b", output_modalities: ["text"] },
      ],
    })
    await withServer(server, port)

    // 模拟 models.dev 过时数据：model-a 标为纯文本（应被忽略），model-b 可用 enrich 补充 image
    const realFetch = globalThis.fetch
    mock.method(globalThis, "fetch")
    globalThis.fetch.mock.mockImplementation(async (url, opts) => {
      if (url === "https://models.dev/models.json") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            "someprovider/model-a": { id: "someprovider/model-a", modalities: { input: ["text"], output: ["text"] } },
            "someprovider/model-b": { id: "someprovider/model-b", modalities: { input: ["text", "image"], output: ["text"] } },
          }),
        }
      }
      return realFetch(url, opts)
    })

    const handle = makeV2Ctx(`enrich-priority-${port}`, baseURL, { enrich: true })
    const cleanup = await pluginModule.setup(handle.ctx)

    try {
      await waitFor(() => handle.reloadCount >= 1)

      const models = applyTransforms(handle.transforms)
      const patchA = models.get("model-a")
      const patchB = models.get("model-b")
      assert.ok(patchA, "model-a 应被同步")
      assert.ok(patchB, "model-b 应被同步")

      // 远端非默认声明优先：models.dev 的纯文本过时数据不得覆盖 image input
      assert.deepEqual(
        patchA.capabilities.input,
        ["text", "image"],
        "远端声明的 image input 不应被 enrich 覆盖"
      )
      // 远端为默认纯文本时 enrich 正常兜底
      assert.deepEqual(
        patchB.capabilities.input,
        ["text", "image"],
        "远端未声明时 enrich 应兜底填充 input modalities"
      )
    } finally {
      if (typeof cleanup === "function") cleanup()
      mock.restoreAll()
      await stopServer(server)
    }
  })
})
