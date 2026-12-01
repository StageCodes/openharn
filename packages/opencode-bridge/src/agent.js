/**
 * One DSH Agent backed by an OpenCode session.
 *
 * OpenCode owns the agent loop; this class projects its event stream into the
 * DSH session log (`turn/*`, `step/*`, `user/message`, `assistant/message`,
 * `tool/result`) and exposes the DSH `Agent` surface the Web UI drives
 * (`followup`, `steer`, `cancel`, `whenIdle`, ...).
 */
import { createScope } from "@deepseek-ai/dsh-scope"
import { agentEvents, AgentModel } from "@deepseek-ai/dsh-agent"
import { createAssistantMessage, createToolResultMessage } from "@deepseek-ai/dsh-llm"
import { DurableInbox } from "./inbox.js"

const MAX_TITLE = 80

export class OpenCodeAgent {
  #baseCtx
  #config
  #client
  #log
  #links
  #onBound
  #dispatch
  #scope

  #turn
  #step = 0
  #ocSessionId = null
  #appliedModel = null
  #activeTurn = null
  #stepState = null
  #chain = Promise.resolve()
  #activity = Promise.resolve()
  #running = false
  #maintenance = false
  #maintenanceAbort = null
  #idleWaiters = []
  #cancelTimer = null
  #streamRevision = 0
  #status = "idle"
  #disposed = false

  constructor({ baseCtx, session, options, modelReader, inboxReader, config, client, log, links, onBound }) {
    this.#baseCtx = baseCtx
    this.#config = config
    this.#client = client
    this.#log = log
    this.#links = links
    this.#onBound = onBound

    this.session = session
    this.options = options
    this.dispatch = agentEvents(baseCtx, this)
    this.#dispatch = this.dispatch
    this.#scope = createScope(baseCtx, this)
    this.ctx = this.#scope.ctx
    this.model = new AgentModel(modelReader, session, options)
    this.inbox = new DurableInbox(inboxReader, session, this.dispatch)
    this.#turn = baseCtx.agents.turnBoundaryOf(session).lastTurn
  }

  get id() {
    return this.session.id
  }

  get status() {
    return this.#status
  }

  /** The OpenCode session currently mirrored by this agent, when known. */
  get opencodeSessionID() {
    return this.#ocSessionId
  }

  /** Bind an already-known OpenCode session (resume path). */
  adoptOpenCodeSession(opencodeSessionID) {
    this.#ocSessionId = opencodeSessionID
    this.#onBound?.(opencodeSessionID)
  }

  // ── DSH Agent surface ────────────────────────────────────────────────────

  followup(message) {
    this.send(message, "next-turn", true)
  }

  steer(message) {
    // OpenCode can steer mid-turn, but DSH's transcript model expects input at
    // a step boundary; Phase 1 treats steering as the next turn.
    this.send(message, "next-step", true)
  }

  send(message, target, wakeup) {
    this.inbox.append(target, message)
    if (wakeup) this.#wake()
  }

  inject(message) {
    this.inbox.append("next-step", message)
  }

  cancel(cause, options = {}) {
    if (!options.keepInbox) this.inbox.clear()
    this.#maintenanceAbort?.abort(cause)

    const active = this.#activeTurn
    if (active === null) return
    active.cancelled = true
    const opencodeID = this.#ocSessionId
    if (opencodeID !== null) {
      this.#client.interrupt(opencodeID).catch((error) => {
        this.#log.warn(`interrupt failed for ${opencodeID}: ${error}`)
      })
    }
    if (this.#cancelTimer === null) {
      this.#cancelTimer = setTimeout(() => {
        this.#cancelTimer = null
        if (this.#activeTurn === active) {
          this.#closeTurn({ kind: "aborted", reason: cancelCause(cause) })
        }
      }, this.#config.cancelTimeoutMs ?? 10_000)
      this.#cancelTimer.unref?.()
    }
  }

  whenIdle() {
    if (!this.#running && !this.#maintenance) return Promise.resolve()
    return new Promise((resolve) => this.#idleWaiters.push(resolve))
  }

  runMaintenance(task) {
    if (this.#running || this.#maintenance) {
      throw new Error(`agent "${this.id}" already has active work`)
    }
    this.#maintenance = true
    const abort = new AbortController()
    this.#maintenanceAbort = abort
    return (async () => {
      try {
        return await task(abort.signal)
      } finally {
        this.#maintenance = false
        this.#maintenanceAbort = null
        this.#maybeIdle()
        if (!this.#disposed && this.inbox.nextTurn.length > 0) this.#wake()
      }
    })()
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  /** Dispose the agent: stop the turn, drop the scope, and release queues. */
  async dispose() {
    if (this.#disposed) return
    this.#disposed = true
    this.cancel({ kind: "disposed" })
    try {
      await this.whenIdle()
    } finally {
      if (this.#cancelTimer !== null) {
        clearTimeout(this.#cancelTimer)
        this.#cancelTimer = null
      }
      await this.#scope.dispose().catch((error) => {
        this.#log.warn(`agent scope dispose failed for ${this.id}: ${error}`)
      })
      this.#resolveIdle()
    }
  }

  // ── OpenCode event ingestion ─────────────────────────────────────────────

  /** Serialize one OpenCode event into this agent's session log. */
  handleEvent(event) {
    this.#chain = this.#chain
      .then(() => this.#ingest(event))
      .catch((error) => {
        this.#log.warn(`event projection failed for ${this.id}: ${error?.stack ?? error}`)
      })
    return this.#chain
  }

  async #ingest(event) {
    if (this.#disposed) return
    if (this.#ocSessionId === null) return
    if (typeof event?.data?.sessionID === "string" && event.data.sessionID !== this.#ocSessionId) {
      return
    }

    // OpenCode 1.19+ renamed its transitions (session.next.*) and replaced
    // the execution lifecycle with session.idle / session.error; normalize
    // both generations onto the shape the projection expects.
    const type = normalizeEventType(event?.type)
    const data = this.#adaptEventData(type, event?.data ?? {})

    if (type === "permission.asked" || type === "permission.v2.asked") {
      await this.#onPermissionAsked(data)
      return
    }

    if (this.#activeTurn === null) return

    switch (type) {
      case "session.step.started":
        this.#startStep(data)
        return
      case "session.text.delta":
        this.#appendDelta("text", data)
        return
      case "session.reasoning.delta":
        this.#appendDelta("reasoning", data)
        return
      case "session.text.ended":
        if (this.#stepState !== null && typeof data.text === "string") {
          this.#stepState.texts.set(data.ordinal ?? 0, data.text)
        }
        return
      case "session.reasoning.ended":
        if (this.#stepState !== null && typeof data.text === "string") {
          this.#stepState.reasoning.set(data.ordinal ?? 0, data.text)
        }
        return
      case "session.tool.input.started":
        // OpenCode 2.x carries the tool NAME only on this event; the later
        // `session.tool.called` payload has no name field at all.
        if (this.#stepState !== null && typeof data.id === "string") {
          const name = typeof data.name === "string" && data.name.length > 0 ? data.name : "tool"
          this.#stepState.toolNames.set(data.id, name)
          const call = this.#stepState.toolCalls.get(data.id)
          if (call !== undefined && call.name === "tool") call.name = name
        }
        return
      case "session.tool.input.ended":
        if (this.#stepState !== null && typeof data.id === "string") {
          this.#stepState.rawArguments.set(data.id, data.text ?? "")
        }
        return
      case "session.tool.called":
        if (this.#stepState !== null && typeof data.id === "string") {
          this.#stepState.toolCalls.set(data.id, {
            id: data.id,
            name:
              this.#stepState.toolNames.get(data.id) ??
              data.name ??
              "tool",
            arguments:
              this.#stepState.rawArguments.get(data.id) ??
              (data.input === undefined ? "{}" : JSON.stringify(data.input)),
          })
        }
        return
      case "session.step.streamed":
        this.#settleAssistant()
        return
      case "session.tool.success":
        this.#settleAssistant()
        this.#appendToolResult(data, false)
        return
      case "session.tool.failed":
        this.#settleAssistant()
        this.#appendToolResult(data, true)
        return
      case "session.step.ended":
        this.#settleAssistant()
        this.#endStep()
        return
      case "session.step.failed":
        this.#settleAssistant()
        this.#endStep()
        this.#closeTurn({
          kind: "error",
          error: { message: failureMessage(data), code: "OPENCODE_STEP_FAILED" },
        })
        return
      case "session.idle":
        // OpenCode 1.19+: the execution finished (interrupts close the turn
        // through cancel(), so only treat an active cancelled turn as aborted).
        this.#settleAssistant()
        this.#endStep()
        if (this.#activeTurn?.cancelled) {
          this.#closeTurn({ kind: "aborted", reason: { kind: "user" } })
        } else {
          this.#closeTurn({ kind: "completed" })
        }
        return
      case "session.error":
        this.#settleAssistant()
        this.#endStep()
        this.#closeTurn({
          kind: "error",
          error: { message: failureMessage(data), code: "OPENCODE_EXECUTION_FAILED" },
        })
        return
      case "session.execution.succeeded":
        this.#closeTurn({ kind: "completed" })
        return
      case "session.execution.failed":
        this.#closeTurn({
          kind: "error",
          error: { message: failureMessage(data), code: "OPENCODE_EXECUTION_FAILED" },
        })
        return
      case "session.execution.interrupted":
        this.#closeTurn({
          kind: "aborted",
          reason: { kind: data.reason === "user" ? "user" : "disposed" },
        })
        return
      default:
        return
    }
  }

  /**
   * Adapt one event's payload onto the pre-1.19 field names the projection
   * logic reads (callID/tool -> id/name, string content -> text parts).
   */
  #adaptEventData(type, data) {
    switch (type) {
      case "session.tool.called": {
        const adapted = { ...data }
        if (adapted.callID !== undefined) {
          adapted.id = adapted.callID
          delete adapted.callID
        }
        if (adapted.tool !== undefined) {
          adapted.name = adapted.tool
          delete adapted.tool
        }
        return adapted
      }
      case "session.tool.input.started": {
        // Old dialect names the id field callID.
        if (data.callID !== undefined) return { ...data, id: data.callID }
        return data
      }
      case "session.tool.input.ended":
        if (data.callID !== undefined) return { ...data, id: data.callID }
        return data
      case "session.tool.success":
      case "session.tool.failed": {
        const adapted = { ...data }
        if (adapted.callID !== undefined) {
          adapted.id = adapted.callID
          delete adapted.callID
        }
        if (typeof adapted.content === "string") {
          adapted.content = [{ type: "text", text: adapted.content }]
        }
        return adapted
      }
      default:
        return data
    }
  }

  async #onPermissionAsked(data) {
    const action = data.action ?? data.permission ?? "unknown"
    if (!this.#config.autoApprove) {
      this.#log.warn(
        `OpenCode asked for permission "${action}" in ${data.sessionID}; autoApprove is off`,
      )
      // Reject instead of leaving the request pending: OpenCode blocks the
      // turn until every permission is answered, so silence would stall the
      // session forever. The tool call fails with a denial the UI can show.
      try {
        await this.#client.replyPermission(data.sessionID, data.id, "reject")
        this.#log.info(`rejected OpenCode permission "${action}" in ${data.sessionID}`)
      } catch (error) {
        this.#log.warn(`failed to reject permission ${data.id}: ${error}`)
      }
      return
    }
    try {
      await this.#client.replyPermission(data.sessionID, data.id, "once")
      this.#log.info(`auto-approved OpenCode permission "${action}" in ${data.sessionID}`)
    } catch (error) {
      this.#log.warn(`failed to auto-approve permission ${data.id}: ${error}`)
    }
  }

  // ── turn driving ─────────────────────────────────────────────────────────

  #wake() {
    if (this.#disposed || this.#running || this.#maintenance) return
    if (this.inbox.nextTurn.length === 0) return
    this.#running = true
    this.#setStatus("running")
    this.#activity = this.#drive()
      .catch((error) => {
        this.#log.warn(`driver failed for ${this.id}: ${error?.stack ?? error}`)
      })
      .finally(() => {
        this.#running = false
        this.#setStatus("idle")
        this.#maybeIdle()
        if (!this.#disposed && this.inbox.nextTurn.length > 0) this.#wake()
      })
  }

  async #drive() {
    while (!this.#disposed && this.inbox.nextTurn.length > 0) {
      const messages = this.inbox.claim(this.#turn + 1)
      if (messages.length === 0) return
      await this.#runTurn(messages)
    }
  }

  async #runTurn(messages) {
    const turn = this.#turn + 1
    this.#turn = turn
    this.#step = 0
    this.session.append("turn/start", { turn })
    for (const message of messages) {
      this.session.append("user/message", message, { surfaceOp: "append" })
    }

    const done = Promise.withResolvers()
    const active = { turn, resolve: done.resolve, cancelled: false }
    this.#activeTurn = active

    try {
      const text = messages.map(textOf).join("\n\n").trim()
      const selection = this.model.current()
      const opencodeID = await this.#ensureOpenCodeSession(text, selection)
      if (this.#activeTurn !== active) return
      await this.#syncModel(opencodeID, selection)
      await this.#client.prompt(opencodeID, text)
    } catch (error) {
      if (this.#activeTurn === active) {
        this.#closeTurn({
          kind: "error",
          error: {
            message: String(error?.message ?? error),
            code: "OPENCODE_UNAVAILABLE",
          },
        })
      }
    }

    await done.promise
  }

  #closeTurn(reason) {
    const active = this.#activeTurn
    if (active === null) return
    this.#activeTurn = null
    if (this.#cancelTimer !== null) {
      clearTimeout(this.#cancelTimer)
      this.#cancelTimer = null
    }
    if (this.#stepState !== null) this.#endStep()
    try {
      this.session.append("turn/end", { turn: active.turn, reason })
    } catch (error) {
      this.#log.warn(`failed to close turn ${active.turn} for ${this.id}: ${error}`)
    }
    active.resolve()
  }

  #startStep(data) {
    const active = this.#activeTurn
    if (active === null) return
    if (this.#stepState !== null) this.#endStep()
    this.#step += 1
    const step = this.#step
    this.session.append("step/start", { turn: active.turn, step })
    this.#stepState = {
      turn: active.turn,
      step,
      assistantMessageID: data.assistantMessageID,
      texts: new Map(),
      reasoning: new Map(),
      rawArguments: new Map(),
      toolNames: new Map(),
      toolCalls: new Map(),
      results: new Set(),
      settled: false,
      attemptId: `${this.id}:${active.turn}:${step}`,
      streamIndex: 0,
    }
    this.#emitStream({
      type: "start",
      attemptId: this.#stepState.attemptId,
      revision: ++this.#streamRevision,
      turn: active.turn,
      step,
    })
  }

  #appendDelta(kind, data) {
    const state = this.#stepState
    if (state === null || typeof data.delta !== "string") return
    const ordinal = data.ordinal ?? 0
    const map = kind === "text" ? state.texts : state.reasoning
    map.set(ordinal, (map.get(ordinal) ?? "") + data.delta)
    this.#emitStream({
      type: "chunk",
      attemptId: state.attemptId,
      revision: ++this.#streamRevision,
      index: state.streamIndex++,
      time: Date.now(),
      chunk:
        kind === "text"
          ? { type: "text-delta", index: ordinal, text: data.delta }
          : { type: "reasoning-delta", index: ordinal, text: data.delta },
    })
  }

  #settleAssistant() {
    const state = this.#stepState
    if (state === null || state.settled) return
    const content = []
    for (const [, text] of [...state.texts].sort((a, b) => a[0] - b[0])) {
      if (text) content.push({ type: "text", text })
    }
    for (const [, reasoning] of [...state.reasoning].sort((a, b) => a[0] - b[0])) {
      if (reasoning) content.push({ type: "reasoning", text: reasoning })
    }
    for (const call of state.toolCalls.values()) {
      content.push({
        type: "tool-call",
        id: call.id,
        name: call.name,
        arguments: call.arguments,
      })
    }
    if (content.length === 0) {
      state.settled = true
      this.#emitStream({
        type: "end",
        attemptId: state.attemptId,
        revision: ++this.#streamRevision,
        index: state.streamIndex,
        outcome: { kind: "abandoned" },
      })
      return
    }
    try {
      const message = createAssistantMessage({
        content,
        source: { provider: this.#config.provider, model: this.#config.model },
      })
      const event = this.session.append(
        "assistant/message",
        { turn: state.turn, step: state.step, message, stream: [] },
        { surfaceOp: "append" },
      )
      state.settled = true
      this.#emitStream({
        type: "end",
        attemptId: state.attemptId,
        revision: ++this.#streamRevision,
        index: state.streamIndex,
        outcome: { kind: "committed", eventType: "assistant/message", seq: event.seq },
      })
    } catch (error) {
      this.#log.warn(`failed to append assistant message for ${this.id}: ${error}`)
      state.settled = true
      this.#emitStream({
        type: "end",
        attemptId: state.attemptId,
        revision: ++this.#streamRevision,
        index: state.streamIndex,
        outcome: { kind: "abandoned" },
      })
    }
  }

  #appendToolResult(data, failed) {
    const state = this.#stepState
    if (state === null || typeof data.id !== "string") return
    // The assistant message carrying the call must exist first.
    if (!state.settled) return
    if (state.results.has(data.id)) return
    state.results.add(data.id)

    const content = Array.isArray(data.content)
      ? data.content.map((part) =>
          part && part.type === "text"
            ? { type: "text", text: String(part.text ?? "") }
            : { type: "text", text: JSON.stringify(part) },
        )
      : [
          {
            type: "text",
            text:
              data.error !== undefined
                ? failureMessage(data)
                : data.metadata === undefined
                  ? ""
                  : JSON.stringify(data.metadata),
          },
        ]

    try {
      const message = createToolResultMessage({
        callId: data.id,
        content: content.length === 0 ? [{ type: "text", text: "" }] : content,
        isError: failed,
      })
      this.session.append(
        "tool/result",
        { turn: state.turn, step: state.step, message },
        { surfaceOp: "append" },
      )
    } catch (error) {
      this.#log.warn(`failed to append tool result for ${this.id}: ${error}`)
    }
  }

  #endStep() {
    const state = this.#stepState
    if (state === null) return
    this.#stepState = null
    try {
      this.session.append("step/end", { turn: state.turn, step: state.step })
    } catch (error) {
      this.#log.warn(`failed to close step ${state.step} for ${this.id}: ${error}`)
    }
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  async #ensureOpenCodeSession(text, selection) {
    if (this.#ocSessionId !== null) return this.#ocSessionId
    const directory = this.session.header?.cwd ?? this.#config.directory
    const providerID = selection?.provider ?? this.#config.provider
    const modelID = selection?.model ?? this.#config.model
    const opencodeID = await this.#client.createSession({
      title: (text || "OpenHarn session").slice(0, MAX_TITLE),
      providerID,
      modelID,
      directory,
    })
    if (typeof opencodeID !== "string" || opencodeID.length === 0) {
      throw new Error("OpenCode did not return a session id")
    }
    this.#ocSessionId = opencodeID
    this.#appliedModel = `${providerID}/${modelID}`
    this.#onBound?.(opencodeID)
    await this.#links.set(this.id, opencodeID, directory)
    this.#log.info(`session ${this.id} -> OpenCode ${opencodeID} (${providerID}/${modelID})`)
    return opencodeID
  }

  /** Apply the DSH-selected model to the OpenCode session before a prompt. */
  async #syncModel(opencodeID, selection) {
    const providerID = selection?.provider ?? this.#config.provider
    const modelID = selection?.model ?? this.#config.model
    const route = `${providerID}/${modelID}`
    if (route === this.#appliedModel) return
    await this.#client.setSessionModel(opencodeID, providerID, modelID)
    this.#appliedModel = route
  }

  #emitStream(frame) {
    if (!this.#config.streaming) return
    try {
      this.#dispatch.emit("agent/assistant-stream", { frame })
    } catch (error) {
      this.#log.warn(`assistant stream frame failed for ${this.id}: ${error}`)
    }
  }

  #setStatus(status) {
    if (this.#status === status) return
    this.#status = status
    try {
      this.#dispatch.emit("agent/status", { status })
    } catch (error) {
      this.#log.warn(`status dispatch failed for ${this.id}: ${error}`)
    }
  }

  #maybeIdle() {
    if (this.#running || this.#maintenance) return
    this.#resolveIdle()
  }

  #resolveIdle() {
    const waiters = this.#idleWaiters
    this.#idleWaiters = []
    for (const resolve of waiters) resolve()
  }
}

/** Flatten one DSH user message into the text OpenCode receives. */
export function textOf(message) {
  const parts = []
  for (const block of message?.content ?? []) {
    if (block?.type === "text") parts.push(block.text)
    else if (block?.type === "image") parts.push("[image attachment]")
    else if (block?.type === "file") parts.push("[file attachment]")
  }
  return parts.join("\n").trim()
}

function cancelCause(cause) {
  if (cause?.kind === "hook") return { kind: "hook", reason: String(cause.reason ?? "") }
  if (cause?.kind === "user" || cause?.kind === "parent" || cause?.kind === "disposed") {
    return { kind: cause.kind }
  }
  return { kind: "user" }
}

/** Map OpenCode 1.19+ transition names back onto the pre-1.19 shapes. */
function normalizeEventType(type) {
  if (typeof type !== "string") return type
  if (type.startsWith("session.next.")) return `session.${type.slice("session.next.".length)}`
  return type
}

function failureMessage(data) {
  const error = data?.error
  if (typeof error === "string") return error
  if (typeof error?.message === "string") return error.message
  if (typeof data?.message === "string") return data.message
  if (error !== undefined) return JSON.stringify(error).slice(0, 400)
  return "OpenCode execution failed"
}
