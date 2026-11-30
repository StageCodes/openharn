/**
 * OpenCode Bridge for OpenHarn.
 *
 * Replaces the built-in agent-loop row with an OpenCode-backed AgentFactory:
 * the shell keeps the UI, workspaces, plugin system, and session log; OpenCode
 * owns the agent loop, providers, and tools. Every OpenCode event is projected
 * into the session log so the Web UI renders a normal conversation.
 *
 * Note: like the built-in agent loop (`@deepseek-ai/dsh-agent-loop`), this
 * service deliberately avoids class-private fields — Cordis wraps services in
 * shadow proxies, and a `this.#field` access through such a receiver throws
 * "Receiver must be an instance of class ...".
 */
import { Service } from "@deepseek-ai/cordis"
import { SessionLogOffset, SessionPreparation, interruptedTurnClosers } from "@deepseek-ai/dsh-session"
import { modelSelectionProjectionDefinition } from "@deepseek-ai/dsh-agent"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { OpenCodeClient } from "../src/client.js"
import { OpenCodeAgent } from "../src/agent.js"
import { SessionLinks } from "../src/sessions.js"
import { inboxProjectionDefinition } from "../src/inbox.js"
import { OpenCodeCatalogAdapter, OPENCODE_PROVIDER } from "../src/catalog.js"

const DEFAULTS = {
  baseUrl: "http://127.0.0.1:4097",
  password: "",
  command: "opencode",
  directory: process.cwd(),
  provider: "opencode",
  model: "big-pickle",
  autoApprove: true,
  streaming: true,
  cancelTimeoutMs: 10_000,
  startTimeoutMs: 45_000,
}

/**
 * Provider ids the catalog adapter should cover: the built-in OpenCode free
 * pool (no API key required) plus every provider the user added through the
 * OpenHarn "Add API provider" dialog. The dialog records ids in
 * ~/.openharn/providers.json; providers configured directly in OpenCode (but
 * not added via OpenHarn) stay out of the picker.
 */
function catalogProviderIds() {
  const ids = new Set([OPENCODE_PROVIDER])
  try {
    const file = path.join(os.homedir(), ".openharn", "providers.json")
    const registered = JSON.parse(fs.readFileSync(file, "utf8"))
    if (Array.isArray(registered)) {
      for (const id of registered) {
        if (typeof id === "string" && id.length > 0) ids.add(id)
      }
    }
  } catch {
    // No registered providers yet: the free pool alone is advertised.
  }
  return [...ids]
}

class OpenCodeBridge extends Service {
  static inject = ["agents", "sessions", "sessionProjections", "llm"]

  /** Validated configuration owned by the bridge service. */
  config
  /** Plain holder prevents Cordis from re-tracing the dependency context through a caller shadow. */
  runtime
  client
  links
  modelProjectionHandle
  inboxProjectionHandle
  byOpenCode = new Map()
  readyPromise = null
  log

  constructor(ctx, config = {}) {
    super(ctx, "opencodeBridge")
    this.config = { ...DEFAULTS, ...config }
    this.runtime = { ctx }
    this.log = ctx.logger ?? {
      info: (...args) => console.log("[opencode-bridge]", ...args),
      warn: (...args) => console.warn("[opencode-bridge]", ...args),
      debug: () => {},
    }
    this.links = new SessionLinks(this.config.linksFile)
    this.client = new OpenCodeClient({
      baseUrl: this.config.baseUrl,
      password: this.config.password || process.env.OPENCODE_PASSWORD || "",
      command: this.config.command,
      startTimeoutMs: this.config.startTimeoutMs,
      spawn: this.config.spawn !== false,
      onStreamError: (error) => this.log.warn(`OpenCode event stream: ${error?.message ?? error}`),
    })
  }

  async [Service.init]() {
    const ctx = this.runtime.ctx
    this.modelProjectionHandle = await ctx.sessionProjections.register(
      modelSelectionProjectionDefinition,
    )
    this.inboxProjectionHandle = await ctx.sessionProjections.register(
      inboxProjectionDefinition,
    )
    ctx.effect(
      () => () => this.client.close(),
      "opencodeBridge.client()",
    )
    // Advertise the user's OpenCode providers to the Web UI model picker:
    // one adapter covers every provider configured in the user's opencode
    // config (only credential-carrying ones are actually advertised).
    ctx.effect(
      () => ctx.llm.registerAdapter(catalogProviderIds(), new OpenCodeCatalogAdapter(this.client, this.log)),
      "opencodeBridge.catalog()",
    )
    ctx.effect(
      () => ctx.agents.setFactory(this),
      "opencodeBridge.setFactory()",
    )
    // Warm up the engine right away: the Web UI model picker reads the
    // catalog on load, before the first prompt would spawn the server.
    this.ready().catch((error) =>
      this.log.warn(`OpenCode engine warm-up failed: ${error?.message ?? error}`),
    )
    this.client.subscribe((event) => {
      const opencodeID = event?.data?.sessionID
      if (typeof opencodeID !== "string") return
      this.byOpenCode.get(opencodeID)?.handleEvent(event)
    })
    this.log.info(
      `OpenCode bridge ready (server ${this.config.baseUrl}, model ${this.config.provider}/${this.config.model})`,
    )
  }

  /** Start (or attach to) the OpenCode server on first use. */
  ready() {
    if (this.readyPromise !== null) return this.readyPromise
    this.readyPromise = this.client
      .ensureStarted({ cwd: this.config.directory })
      .then(() => undefined)
      .catch((error) => {
        this.readyPromise = null
        throw error
      })
    return this.readyPromise
  }

  /**
   * Create a new Agent on a caller-supplied session id.
   * @param {import("@deepseek-ai/cordis").Context} ownerCtx
   * @param {object} options
   */
  async createAgent(ownerCtx, options) {
    await this.ready()
    const preparation = SessionPreparation.create(
      this.runtime.ctx.sessions.prepare(options.sessionId, {
        ...(options.seed === undefined ? {} : { seed: options.seed }),
        ...(options.meta === undefined ? {} : { meta: options.meta }),
        ...(options.inheritedEventCount === undefined
          ? {}
          : { inheritedEventCount: options.inheritedEventCount }),
      }),
    )
    let stored
    try {
      stored = await this.storeNew(preparation.session)
    } catch (error) {
      preparation[Symbol.dispose]()
      throw error
    }
    return this.initialize(ownerCtx, {
      preparation,
      session: preparation.session,
      stored,
      agentOptions: options.agentOptions ?? {},
      setup: options.setup,
      signal: options.signal,
      source: "startup",
    })
  }

  /** Resume an Agent from the persisted session log. */
  async resume(ownerCtx, options) {
    await this.ready()
    const persistence = this.runtime.ctx.get("sessionPersistence")
    if (persistence === undefined) {
      return this.createAgent(ownerCtx, {
        ...options,
        sessionId: options.resumeSessionId,
        meta: {},
      })
    }

    const handle = await persistence.open(options.resumeSessionId, "write")
    try {
      const cold = await handle.read(0, undefined)
      const closers = interruptedTurnClosers(cold.events)
      if (closers.length > 0) await handle.append(closers)
      const preparation = SessionPreparation.create(
        this.runtime.ctx.sessions.prepare(options.resumeSessionId, {
          seed: [...cold.events, ...closers],
          meta: structuredClone(handle.header),
          inheritedEventCount: handle.inheritedEventCount,
          eventState: cold.eventState,
        }),
      )
      const stored = {
        handle,
        storedCount: cold.events.length + closers.length,
      }
      return await this.initialize(ownerCtx, {
        preparation,
        session: preparation.session,
        stored,
        agentOptions: options.agentOptions ?? {},
        setup: options.setup,
        signal: options.signal,
        source: "resume",
      })
    } catch (error) {
      await handle.close().catch(() => {})
      throw error
    }
  }

  async storeNew(session) {
    const persistence = this.runtime.ctx.get("sessionPersistence")
    if (persistence === undefined) return undefined
    return {
      handle: await persistence.create(session.header, {
        inheritedEventCount: session.inheritedEventCount,
      }),
      storedCount: 0,
    }
  }

  async initialize(ownerCtx, input) {
    const { preparation, session, stored, agentOptions, setup, signal, source } = input
    const ctx = this.runtime.ctx
    let agent
    let detachSession
    let detachAgent

    try {
      agent = new OpenCodeAgent({
        baseCtx: ctx,
        session,
        options: agentOptions,
        modelReader: this.modelProjectionHandle.readerFor(session),
        inboxReader: this.inboxProjectionHandle.readerFor(session),
        config: this.config,
        client: this.client,
        log: this.log,
        links: this.links,
        onBound: (opencodeID) => this.byOpenCode.set(opencodeID, agent),
      })

      const link = await this.links.get(session.id)
      if (link !== undefined) {
        agent.adoptOpenCodeSession(link.opencodeSessionID)
        this.byOpenCode.set(link.opencodeSessionID, agent)
      }

      // Store events appended between the persistence-handle creation and the
      // publication below (same `appendUnstoredSuffix` step as agent-loop).
      if (stored !== undefined) {
        const suffix = session.snapshotEvents(SessionLogOffset(stored.storedCount))
        if (suffix.length > 0) await stored.handle.append(suffix)
        stored.storedCount += suffix.length
      }

      detachSession = agent.ctx.sessions.enter(session)
      agent.ctx.sessions.announce(session)

      const commit = await setup?.(agent.ctx, agent)
      commit?.commit?.()

      detachAgent = ctx.agents.enter(agent)
      await ctx.agents.announce(agent, source, signal)
    } catch (error) {
      try {
        await agent?.dispose()
      } catch {}
      detachAgent?.()
      detachSession?.()
      await stored?.handle.close().catch(() => {})
      preparation[Symbol.dispose]()
      throw error
    }

    let disposed = false
    const dispose = async () => {
      if (disposed) return
      disposed = true
      const opencodeID = agent.opencodeSessionID
      if (opencodeID !== null && this.byOpenCode.get(opencodeID) === agent) {
        this.byOpenCode.delete(opencodeID)
      }
      try {
        await agent.dispose()
      } finally {
        try {
          detachAgent?.()
          detachSession?.()
        } finally {
          await stored?.handle.close().catch((error) => {
            this.log.warn(`closing stored session ${session.id} failed: ${error}`)
          })
          preparation[Symbol.dispose]()
        }
      }
    }

    // Tie the agent lifecycle to its owner: when the owner context is
    // disposed, the agent is disposed too (AgentFactory contract).
    ownerCtx.effect(
      () => () => {
        void dispose()
      },
      `opencodeBridge.agent(${session.id})`,
    )

    return { agent, dispose }
  }
}

export default OpenCodeBridge
