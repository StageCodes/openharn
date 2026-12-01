#!/usr/bin/env node
/**
 * Probe the OpenCode v2 HTTP API and record the event stream for one prompt.
 *
 * Usage:
 *   $env:OPENCODE_URL="http://127.0.0.1:4096"
 *   $env:OPENCODE_PASSWORD="<server password>"
 *   node scripts/probe-opencode.mjs [--seconds 25] [--model provider/model]
 *
 * Output: prints a compact event log and writes the raw frames to
 *   .probe/events-<timestamp>.jsonl
 */
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

const args = process.argv.slice(2)
const seconds = Number(readArg("--seconds") ?? 25)
const promptText =
  readArg("--prompt") ?? "Reply with exactly one word: pong. Do not use any tools."
const modelArg = readArg("--model") ?? "opencode/deepseek-v4.1-flash-free"
const [providerID, ...modelParts] = modelArg.split("/")
const modelID = modelParts.join("/")

const baseUrl = (process.env.OPENCODE_URL ?? "http://127.0.0.1:4096").replace(/\/$/, "")
const password = process.env.OPENCODE_PASSWORD
if (!password) {
  console.error("OPENCODE_PASSWORD is required")
  process.exit(1)
}

const auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64")
const headers = { authorization: auth, "content-type": "application/json" }

function readArg(name) {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

async function api(method, path, body) {
  const response = await fetch(baseUrl + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let json
  try {
    json = text ? JSON.parse(text) : undefined
  } catch {
    json = text
  }
  if (!response.ok) {
    throw new Error(`${method} ${path} -> ${response.status}: ${text.slice(0, 500)}`)
  }
  return json
}

function log(...parts) {
  console.log(new Date().toISOString(), ...parts)
}

const info = await api("GET", "/api/info")
log("server", info.version, info.url)
const providers = await api("GET", "/api/provider")
log("providers", JSON.stringify(providers).slice(0, 800))
const defaultModel = await api("GET", "/api/model/default")
log("default model", JSON.stringify(defaultModel))

const created = await api("POST", "/api/session", {
  title: "openharn probe",
  model: { providerID, id: modelID },
  location: { directory: process.cwd() },
})
const sessionID = created.data.id
log("session", sessionID, "model", providerID + "/" + modelID)

const frames = []
const controller = new AbortController()
const events = await fetch(baseUrl + "/api/event", {
  headers: { authorization: auth, accept: "text/event-stream" },
  signal: controller.signal,
})
if (!events.ok) throw new Error(`event stream -> ${events.status}`)

const decoder = new TextDecoder()
let buffer = ""
const reader = events.body.getReader()

const consume = (async () => {
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let boundary
    while ((boundary = buffer.indexOf("\n\n")) !== -1) {
      const block = buffer.slice(0, boundary)
      buffer = buffer.slice(boundary + 2)
      const data = block
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n")
      if (!data) continue
      let event
      try {
        event = JSON.parse(data)
      } catch {
        continue
      }
      if (event.sessionID && event.sessionID !== sessionID) continue
      if (event.data?.sessionID && event.data.sessionID !== sessionID) continue
      frames.push({ at: Date.now(), event })
      summarize(event)
    }
  }
})().catch((error) => {
  if (error.name !== "AbortError") log("stream error", error.message)
})

await api("POST", `/api/session/${sessionID}/prompt`, {
  text: promptText,
})
log("prompt sent")

await new Promise((resolve) => setTimeout(resolve, seconds * 1000))
controller.abort()
await consume

const dir = join(process.cwd(), ".probe")
await mkdir(dir, { recursive: true })
const file = join(dir, `events-${Date.now()}.jsonl`)
await writeFile(file, frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n", "utf8")
log("wrote", file, frames.length, "frames")

function summarize(event) {
  const type = event.type ?? event.event ?? "?"
  switch (type) {
    case "session.text.delta":
    case "session.reasoning.delta":
    case "session.tool.input.delta":
      return
    case "session.text.started":
      log("text.started")
      return
    case "session.text.ended":
      log("text.ended", JSON.stringify(event.data?.text ?? event.text ?? "").slice(0, 200))
      return
    case "session.tool.input.started":
      log("tool.input.started", JSON.stringify(event.data).slice(0, 500))
      return
    case "session.tool.input.ended":
      log("tool.input.ended", JSON.stringify(event.data).slice(0, 800))
      return
    case "session.tool.called":
      log("tool.called", JSON.stringify(event.data).slice(0, 1200))
      return
    case "session.tool.success":
    case "session.tool.failed":
      log(type, JSON.stringify(event.data).slice(0, 1500))
      return
    case "permission.asked":
    case "permission.v2.asked":
    case "permission.updated": {
      const data = event.data ?? event
      log("permission.asked", JSON.stringify(data).slice(0, 1200))
      // Auto-approve so tool-using prompts can complete unattended.
      api("POST", `/api/session/${data.sessionID}/permission/${data.id}/reply`, {
        decision: "once",
      })
        .then(() => log("permission.replied", "once"))
        .catch((error) => log("permission.reply failed", error.message))
      return
    }
    case "session.execution.failed":
    case "session.step.failed":
      log(type, JSON.stringify(event.data).slice(0, 1500))
      return
    default:
      log(type, JSON.stringify(event.data ?? event).slice(0, 240))
  }
}
