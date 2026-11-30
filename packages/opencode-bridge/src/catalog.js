/**
 * LLM catalog adapter that surfaces OpenCode models to the DSH Web UI.
 *
 * DSH's model picker lists models from the live `llm` adapter registry:
 * `listProviders()` → `listModels()` → `resolveModel()`. The bridge does not
 * stream completions through DSH (the OpenCode engine owns provider calls),
 * so this adapter only implements the catalog surface.
 *
 * Only providers with real credentials are advertised, plus the built-in
 * OpenCode free pool (`opencode`, which needs no key): the adapter checks
 * each engine provider for a configured `settings.apiKey` and skips the
 * key-less ones. The OpenHarn "Add API provider" dialog registers additional
 * providers for the picker.
 */

/** How long a successful catalog fetch stays fresh. */
const CACHE_TTL_MS = 5 * 60_000

/** Registered provider ids this adapter covers by default. */
export const OPENCODE_PROVIDER = "opencode"

/** Placeholder marker for key-less "public" provider credentials. */
const PUBLIC_KEY = "public"

export class OpenCodeCatalogAdapter {
  #client
  #log
  /** @type {{ at: number, models: Array, providers: Array } | null} */
  #cache = null
  #inflight = null

  /**
   * @param client - OpenCodeClient used to fetch the catalog.
   * @param log - logger.
   */
  constructor(client, log) {
    this.#client = client
    this.#log = log
  }

  /** Provider display name from the engine, with picker-friendly fallback. */
  providerInfo(provider) {
    const known = this.#cache?.providers.find((entry) => entry.id === provider)
    const fallback = provider === OPENCODE_PROVIDER ? "OpenCode Free" : prettyProviderName(provider)
    return {
      id: provider,
      name: known?.name ?? fallback,
    }
  }

  /** No provider-owned retry policy; the LLM registry falls back to defaults. */
  providerRetryPolicy(_provider) {
    return undefined
  }

  /** No image pricing: the engine meters its own token usage. */
  imageRequestPricing(_provider, _model) {
    return undefined
  }

  /** Preserve normalized images verbatim (never called in practice). */
  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, maxBytes: image.bytes }
  }

  /** Models of one provider — key-less providers except the free pool are hidden. */
  async listModels(provider) {
    const { models } = await this.#catalog()
    const configured = this.#configuredProviders()
    if (!configured.has(provider) && provider !== OPENCODE_PROVIDER) return []
    return models
      .filter((model) => model.providerID === provider)
      .map((model) => ({ provider, id: model.modelID, name: model.name ?? model.modelID }))
  }

  /** Exact-model metadata for the picker and token meter. */
  async resolveModel(provider, model, _signal) {
    const { models } = await this.#catalog()
    const found = models.find(
      (entry) => entry.providerID === provider && entry.modelID === model,
    )
    if (found === undefined) {
      return { provider, id: model, name: model }
    }
    const limit = found.limit ?? {}
    return {
      provider,
      id: model,
      name: found.name ?? model,
      // Context 0 means "unknown" on the engine side; omit instead of
      // advertising a zero-window model.
      ...(Number.isFinite(limit.context) && limit.context > 0
        ? { context: { contextWindow: limit.context } }
        : {}),
      ...(Number.isFinite(limit.output) && limit.output > 0
        ? { defaultMaxTokens: limit.output }
        : {}),
    }
  }

  /** The engine owns all completion traffic; DSH's llm layer must not call this. */
  async prepareCall(_provider, _model) {
    throw new Error(
      "OpenCode models are executed by the OpenCode engine, not through the DSH llm layer",
    )
  }

  /** Providers considered configured: they carry a real API key. */
  #configuredProviders() {
    return new Set(
      (this.#cache?.providers ?? [])
        .filter((provider) => typeof provider.apiKey === "string" && provider.apiKey.length > 0)
        .map((provider) => provider.id),
    )
  }

  /** Cached catalog fetch with lazy-provider polling. */
  async #catalog() {
    if (this.#cache !== null && Date.now() - this.#cache.at < CACHE_TTL_MS) {
      return this.#cache
    }
    this.#inflight ??= this.#load().finally(() => {
      this.#inflight = null
    })
    return this.#inflight
  }

  async #load() {
    for (let attempt = 0; ; attempt++) {
      try {
        const [modelResponse, providerResponse] = await Promise.all([
          this.#client.api("GET", "/api/model"),
          this.#client.api("GET", "/api/provider"),
        ])
        const rows = Array.isArray(modelResponse?.data) ? modelResponse.data : []
        const providerRows = Array.isArray(providerResponse?.data)
          ? providerResponse.data
          : []
        const providers = providerRows
          .filter((provider) => provider && typeof provider.id === "string")
          .map((provider) => {
            // OpenCode <=1.18 exposes provider.settings.apiKey; 1.19+ moved it
            // under provider.api.settings.apiKey.
            const key =
              provider.settings?.apiKey ?? provider.api?.settings?.apiKey ?? null
            return {
              id: provider.id,
              name: typeof provider.name === "string" && provider.name.length > 0
                ? provider.name
                : prettyProviderName(provider.id),
              apiKey:
                typeof key === "string" && key !== PUBLIC_KEY && key.length > 0
                  ? key
                  : null,
            }
          })
        const models = pickModels(rows)
        const providerIDs = new Set(rows.map((model) => model?.providerID))
        // Built-in providers appear first; user-configured ones (which are the
        // ones with credentials) register a few seconds later. Wait until the
        // providers we will advertise are all present in the model list.
        const expected = providers
          .filter((provider) => provider.apiKey !== null)
          .map((provider) => provider.id)
        const complete = expected.every((id) => providerIDs.has(id))
        if (providers.length > 0 && complete) {
          this.#cache = { at: Date.now(), models, providers }
          return this.#cache
        }
        if (attempt >= 15) {
          if (models.length > 0) {
            this.#cache = { at: Date.now(), models, providers }
          }
          return this.#cache ?? { models, providers }
        }
        await new Promise((resolve) => setTimeout(resolve, 1250))
      } catch (error) {
        this.#log.warn(`OpenCode model catalog unavailable: ${error?.message ?? error}`)
        // Serve the stale catalog rather than an empty picker when possible.
        if (this.#cache !== null) return this.#cache
        if (attempt >= 15) return { models: [], providers: [] }
        await new Promise((resolve) => setTimeout(resolve, 1250))
      }
    }
  }
}

function pickModels(rows) {
  // NOTE: the `?types=chat` server-side filter silently drops custom-provider
  // models; fetch unfiltered and filter here. Custom providers may omit
  // `type`; only exclude explicitly non-chat kinds. OpenCode <=1.18 names the
  // model id `modelID`; 1.19+ names it `id`.
  const seen = new Set()
  const normalized = []
  for (const raw of rows) {
    if (!raw) continue
    let modelID = raw.modelID
    if (modelID === undefined) modelID = raw.id
    if (typeof modelID !== "string" || modelID.length === 0) continue
    if (typeof raw.type === "string" && raw.type !== "chat") continue
    if (raw.enabled === false) continue
    const key = `${raw.providerID ?? ""}/${modelID}`
    if (seen.has(key)) continue
    seen.add(key)
    normalized.push({ ...raw, modelID })
  }
  return normalized
}

function prettyProviderName(id) {
  if (typeof id !== "string" || id.length === 0) return "OpenCode"
  return id
    .split(/[-_.]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ")
}
