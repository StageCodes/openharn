/**
 * Durable inbox projection for the OpenCode bridge.
 *
 * Mirrors the `inboxProjectionDefinition` / `ReactLoopInbox` pair from
 * `@deepseek-ai/dsh-agent-loop`: pending input is stored as
 * `agent/inbox/spliced` events in the session log and folded by the `inbox`
 * projection, so the queue survives a process restart and the Web UI can
 * observe the same `inbox` projection the default loop would expose.
 */
import { z } from "zod"

/** Wire validation for pending agent input reconstructed from durable inbox splices. */
const inboxProjectionSchema = z
  .object({
    "next-turn": z.array(z.custom()).readonly(),
    "next-step": z.array(z.custom()).readonly(),
  })
  .readonly()

/**
 * Standard fold that reconstructs pending input and rejects invalid durable
 * splice history.
 */
export const inboxProjectionDefinition = {
  key: "inbox",
  stateSchema: inboxProjectionSchema,
  init: () => ({
    "next-turn": [],
    "next-step": [],
  }),
  apply(state, event) {
    if (event.type !== "agent/inbox/spliced") return state
    const splice = event.data
    try {
      const inbox = state[splice.target]
      const removedCount = splice.removedCount ?? 0
      if (
        !Number.isSafeInteger(splice.start) ||
        splice.start < 0 ||
        splice.start > inbox.length ||
        !Number.isSafeInteger(removedCount) ||
        removedCount < 0 ||
        splice.start + removedCount > inbox.length
      ) {
        throw new Error("invalid inbox splice")
      }
      const next = inbox.toSpliced(splice.start, removedCount, ...splice.inserted)
      const ids = new Set()
      for (const message of splice.target === "next-turn"
        ? [...next, ...state["next-step"]]
        : [...state["next-turn"], ...next]) {
        if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`)
        ids.add(message.id)
      }
      return splice.target === "next-turn"
        ? { "next-turn": next, "next-step": state["next-step"] }
        : { "next-turn": state["next-turn"], "next-step": next }
    } catch (error) {
      throw new Error(`invalid persisted inbox splice at session seq ${event.seq}`, { cause: error })
    }
  },
  wire: {
    viewSchema: inboxProjectionSchema,
    view: (state) => state,
  },
  stateVersion: 1,
}

/**
 * Driver-owned durable Inbox used by OpenCodeAgent.
 *
 * The live projection state (via `readState`) is the source of truth; every
 * mutation is durably recorded as one `agent/inbox/spliced` session event.
 *
 * @param readState - reader for the live `inbox` projection state.
 * @param session - session whose durable events store pending input.
 * @param dispatch - agent-scoped notifications for inbox lifecycle events.
 */
export class DurableInbox {
  #readState
  #session
  #dispatch

  constructor(readState, session, dispatch) {
    this.#readState = readState
    this.#session = session
    this.#dispatch = dispatch
  }

  /** Prompts awaiting individual turns. */
  get nextTurn() {
    return this.#readState()["next-turn"]
  }

  /** Input awaiting the next step boundary. */
  get nextStep() {
    return this.#readState()["next-step"]
  }

  /** Whether either pending-message list contains work. */
  get hasPending() {
    const state = this.#readState()
    return state["next-turn"].length > 0 || state["next-step"].length > 0
  }

  /** Durably cancel all pending input, clearing next-step before next-turn. */
  clear() {
    this.splice("next-step", 0, this.nextStep.length, [])
    this.splice("next-turn", 0, this.nextTurn.length, [])
  }

  /**
   * Remove and return the batch that opens one turn: all next-step input
   * followed by the first queued turn.
   * @param turn - turn that will own the claimed batch.
   */
  claim(turn) {
    const claimed = [
      ...this.mutate("next-step", 0, this.nextStep.length, [], false),
      ...this.mutate("next-turn", 0, 1, [], false),
    ]
    for (const message of claimed) {
      this.#dispatch.emit("agent/inbox/claimed", { message, turn })
    }
    return claimed
  }

  /** Append one message to a pending list. */
  append(target, message) {
    this.splice(target, this.#readState()[target].length, 0, [message])
  }

  /** Prepend one message to a pending list. */
  prepend(target, message) {
    this.splice(target, 0, 0, [message])
  }

  /**
   * Replace one pending message in place.
   * @returns whether the message was still pending.
   */
  replace(messageId, newMessage) {
    const found = this.#locate(messageId)
    if (found === undefined) return false
    this.splice(found.target, found.index, 1, [newMessage])
    return true
  }

  /**
   * Remove one pending message.
   * @returns whether the message was still pending.
   */
  remove(messageId) {
    const found = this.#locate(messageId)
    if (found === undefined) return false
    this.splice(found.target, found.index, 1, [])
    return true
  }

  /** Apply standard splice semantics and durably record the normalized result. */
  splice(target, start, deleteCount, inserted) {
    return this.mutate(target, start, deleteCount, inserted, true)
  }

  /** Locate one pending identity across both owned lists. */
  locate(messageId) {
    const state = this.#readState()
    for (const target of ["next-turn", "next-step"]) {
      const index = state[target].findIndex((message) => message.id === messageId)
      if (index >= 0) return { target, index }
    }
    return undefined
  }

  /** Commit one normalized mutation and publish its live events. */
  mutate(target, start, deleteCount, inserted, discardRemoved) {
    const state = this.#readState()
    const inbox = state[target]
    const offset = Number.isFinite(start) ? Math.trunc(start) : 0
    const actualStart = offset < 0 ? Math.max(inbox.length + offset, 0) : Math.min(offset, inbox.length)
    const wanted = Number.isFinite(deleteCount) ? Math.trunc(deleteCount) : 0
    const actualDeleteCount = Math.min(Math.max(wanted, 0), inbox.length - actualStart)
    if (actualDeleteCount === 0 && inserted.length === 0) return []

    const candidate = inbox.toSpliced(actualStart, actualDeleteCount, ...inserted)
    const ids = new Set()
    for (const message of target === "next-turn"
      ? [...candidate, ...state["next-step"]]
      : [...state["next-turn"], ...candidate]) {
      if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`)
      ids.add(message.id)
    }

    const removed = inbox.slice(actualStart, actualStart + actualDeleteCount)
    const event = this.#session.append("agent/inbox/spliced", {
      target,
      start: actualStart,
      ...(actualDeleteCount === 0 ? {} : { removedCount: actualDeleteCount }),
      inserted,
      ...(discardRemoved && actualDeleteCount > 0 ? { outcome: "canceled" } : {}),
    })
    if (discardRemoved) {
      for (const message of removed) this.#dispatch.emit("agent/inbox/discarded", { message })
    }
    for (const message of event.data.inserted) {
      this.#dispatch.emit("agent/inbox/inserted", { message })
    }
    return removed
  }

  #locate(messageId) {
    return this.locate(messageId)
  }
}
