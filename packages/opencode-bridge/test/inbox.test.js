/** Tests for the durable inbox projection, the model catalog, and SessionLinks. */
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { inboxProjectionDefinition, DurableInbox } from "../src/inbox.js"
import { SessionLinks } from "../src/sessions.js"
import { OpenCodeCatalogAdapter, OPENCODE_PROVIDER } from "../src/catalog.js"

/** Minimal session double: records appended events and folds them immediately. */
function fakeSession() {
  const events = []
  return {
    events,
    seq: 0,
    append(type, data) {
      const event = { seq: ++this.seq, type, data }
      events.push(event)
      return event
    },
  }
}

function fold(events) {
  let state = inboxProjectionDefinition.init()
  for (const event of events) {
    state = inboxProjectionDefinition.apply(state, event)
  }
  return state
}

test("inbox projection folds splices into pending lists", () => {
  const session = fakeSession()
  const readState = () => fold(session.events)
  const inbox = new DurableInbox(readState, session, { emit() {} })

  assert.equal(inbox.hasPending, false)
  inbox.append("next-turn", { id: "a", content: [] })
  inbox.append("next-step", { id: "b", content: [] })
  assert.equal(inbox.hasPending, true)
  assert.deepEqual(inbox.nextTurn.map((m) => m.id), ["a"])
  assert.deepEqual(inbox.nextStep.map((m) => m.id), ["b"])

  const claimed = inbox.claim(1)
  assert.deepEqual(claimed.map((m) => m.id), ["b", "a"])
  assert.equal(inbox.hasPending, false)
})

test("inbox projection survives a restart from the event log", () => {
  const session = fakeSession()
  const inbox = new DurableInbox(() => fold(session.events), session, { emit() {} })
  inbox.append("next-turn", { id: "a", content: [] })
  inbox.append("next-turn", { id: "b", content: [] })

  // Simulate a process restart: rebuild the state from the persisted events.
  const restored = fold(session.events)
  assert.deepEqual(restored["next-turn"].map((m) => m.id), ["a", "b"])
})

test("inbox clear discards pending input durably", () => {
  const session = fakeSession()
  const discarded = []
  const inbox = new DurableInbox(() => fold(session.events), session, {
    emit(type, payload) {
      if (type === "agent/inbox/discarded") discarded.push(payload.message.id)
    },
  })
  inbox.append("next-turn", { id: "a", content: [] })
  inbox.append("next-step", { id: "b", content: [] })
  inbox.clear()
  assert.equal(inbox.hasPending, false)
  assert.deepEqual(discarded.sort(), ["a", "b"])
  // The discard is recorded as a durable splice, not an in-memory mutation.
  assert.equal(session.events.filter((e) => e.type === "agent/inbox/spliced").length, 4)
})

test("inbox projection rejects invalid splice history", () => {
  const state = inboxProjectionDefinition.init()
  assert.throws(
    () =>
      inboxProjectionDefinition.apply(state, {
        seq: 1,
        type: "agent/inbox/spliced",
        data: { target: "next-turn", start: 5, inserted: [] },
      }),
    (error) => /invalid persisted inbox splice/.test(error.message) && /invalid inbox splice/.test(error.cause?.message ?? ""),
  )
})

test("session links persist and reload atomically", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "openharn-test-"))
  const links = new SessionLinks(path.join(dir, "links.json"))
  assert.equal(await links.get("s1"), undefined)
  await links.set("s1", "ses_1", "C:/work")
  const entry = await links.get("s1")
  assert.equal(entry.opencodeSessionID, "ses_1")
  assert.equal(entry.directory, "C:/work")

  const reloaded = new SessionLinks(path.join(dir, "links.json"))
  assert.equal((await reloaded.get("s1")).opencodeSessionID, "ses_1")
})

/**
 * Fake engine client: answers GET /api/model with `models` and
 * GET /api/provider with `providers` (default: one configured provider).
 */
function fakeCatalogClient({
  models = [],
  providers = [{ id: OPENCODE_PROVIDER, name: "OpenCode", settings: { apiKey: "sk-test" } }],
} = {}) {
  return {
    calls: [],
    async api(_method, route) {
      this.calls.push(route)
      if (route === "/api/model") return { data: models }
      if (route === "/api/provider") return { data: providers }
      return { data: [] }
    },
  }
}

test("model catalog adapter advertises configured-provider chat models", async () => {
  const client = fakeCatalogClient({
    models: [
      {
        modelID: "seaglass-alpha-free",
        providerID: OPENCODE_PROVIDER,
        type: "chat",
        name: "Seaglass Alpha Free",
        enabled: true,
        limit: { context: 1048576, output: 131072 },
      },
      { modelID: "not-chat", providerID: OPENCODE_PROVIDER, type: "embed", name: "Embed", enabled: true },
      { modelID: "disabled", providerID: OPENCODE_PROVIDER, type: "chat", name: "Off", enabled: false },
    ],
  })
  const adapter = new OpenCodeCatalogAdapter(client, console)

  const models = await adapter.listModels(OPENCODE_PROVIDER)
  assert.deepEqual(models, [
    { provider: OPENCODE_PROVIDER, id: "seaglass-alpha-free", name: "Seaglass Alpha Free" },
  ])

  assert.deepEqual(adapter.providerInfo(OPENCODE_PROVIDER), {
    id: OPENCODE_PROVIDER,
    name: "OpenCode",
  })

  const resolved = await adapter.resolveModel(OPENCODE_PROVIDER, "seaglass-alpha-free")
  assert.equal(resolved.provider, OPENCODE_PROVIDER)
  assert.equal(resolved.id, "seaglass-alpha-free")
  assert.equal(resolved.name, "Seaglass Alpha Free")
  assert.equal(resolved.context.contextWindow, 1048576)
  assert.equal(resolved.defaultMaxTokens, 131072)

  // Cached second read must not re-request the server. The first read made
  // two calls: /api/model and /api/provider.
  await adapter.listModels(OPENCODE_PROVIDER)
  assert.equal(client.calls.length, 2)
})

test("model catalog adapter hides providers without credentials", async () => {
  const client = fakeCatalogClient({
    providers: [
      { id: "openai", name: "OpenAI", settings: {} },
      { id: "myprovider", name: "myprovider", settings: { apiKey: "sk-test-1234567890" } },
    ],
    models: [
      { modelID: "gpt-4o", providerID: "openai", type: "chat", name: "GPT-4o" },
      { modelID: "gpt-x", providerID: "myprovider", type: "chat", name: "GPT X" },
    ],
  })
  const adapter = new OpenCodeCatalogAdapter(client, console)
  assert.deepEqual(await adapter.listModels("openai"), [])
  assert.deepEqual(await adapter.listModels("myprovider"), [
    { provider: "myprovider", id: "gpt-x", name: "GPT X" },
  ])
  assert.equal(adapter.providerInfo("myprovider").name, "myprovider")
})

test("model catalog adapter advertises the OpenCode free pool without a key", async () => {
  const client = fakeCatalogClient({
    providers: [
      { id: "opencode", name: "OpenCode", api: { settings: { apiKey: "public" } } },
    ],
    models: [
      { id: "qwen4-max-free", providerID: "opencode", name: "Qwen4 Max Free", enabled: true },
      { id: "grok-code", providerID: "opencode", name: "Grok Code Fast 1", enabled: true },
    ],
  })
  const adapter = new OpenCodeCatalogAdapter(client, console)
  const models = await adapter.listModels("opencode")
  assert.deepEqual(models, [
    { provider: "opencode", id: "qwen4-max-free", name: "Qwen4 Max Free" },
    { provider: "opencode", id: "grok-code", name: "Grok Code Fast 1" },
  ])
  assert.equal(adapter.providerInfo("opencode").name, "OpenCode")
})

test("model catalog adapter serves stale data when the engine is down", async () => {
  const client = fakeCatalogClient({
    models: [{ modelID: "big-pickle", providerID: OPENCODE_PROVIDER, type: "chat", name: "Big Pickle", enabled: true }],
  })
  const adapter = new OpenCodeCatalogAdapter(client, console)
  assert.equal((await adapter.listModels(OPENCODE_PROVIDER)).length, 1)

  client.api = async () => {
    throw new Error("connection refused")
  }
  const stale = await adapter.listModels(OPENCODE_PROVIDER)
  assert.deepEqual(stale, [
    { provider: OPENCODE_PROVIDER, id: "big-pickle", name: "Big Pickle" },
  ])
})

test("model catalog adapter rejects foreign providers and direct calls", async () => {
  const adapter = new OpenCodeCatalogAdapter(
    fakeCatalogClient({
      models: [{ modelID: "big-pickle", providerID: OPENCODE_PROVIDER, type: "chat", name: "Big Pickle", enabled: true }],
    }),
    console,
  )
  assert.deepEqual(await adapter.listModels("some-other-provider"), [])
  const resolved = await adapter.resolveModel("some-other-provider", "unknown-model")
  assert.deepEqual(resolved, { provider: "some-other-provider", id: "unknown-model", name: "unknown-model" })
  await assert.rejects(adapter.prepareCall(OPENCODE_PROVIDER, "big-pickle"), /OpenCode engine/)
})
