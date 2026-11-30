/**
 * Minimal OpenCode v2 HTTP/SSE client.
 *
 * Deliberately dependency-free: a hand-written fetch + SSE reader keeps the
 * bridge free of runtime coupling to any OpenCode npm package, so the same
 * file works against a locally spawned `opencode serve` or a remote one.
 */
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import net from "node:net"

const AUTH_USER = "opencode"

/** Grab an ephemeral free TCP port from the OS. */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
    server.on("error", reject)
  })
}

/** Error carrying the HTTP status and a bounded body preview. */
export class OpenCodeHttpError extends Error {
  constructor(message, status, body) {
    super(message)
    this.name = "OpenCodeHttpError"
    this.status = status
    this.body = body
  }
}

/** One OpenCode server plus its event stream. */
export class OpenCodeClient {
  #options
  #password
  #child = null
  #childLog = []
  #closed = false
  #listeners = new Set()
  #streamAbort = null
  #streamTask = null
  #startPromise = null
  #logPortSwitch = null
  /**
   * Detected request dialect: OpenCode 1.19 wraps the prompt body
   * ({ prompt: { text } }, permission reply { reply }), OpenCode 2 uses the
   * flat shapes ({ text }, { decision }). `null` means "probe on first use".
   */
  #promptDialect = null

  constructor(options) {
    this.#options = options
    this.#password = options.password ?? ""
    this.#logPortSwitch = options.logPortSwitch ?? null
  }

  get baseUrl() {
    return this.#options.baseUrl.replace(/\/+$/, "")
  }

  get password() {
    return this.#password
  }

  get spawned() {
    return this.#child !== null
  }

  /** Recent child-process output, for diagnostics. */
  get childLog() {
    return [...this.#childLog]
  }

  #headers(extra) {
    const headers = { ...extra }
    if (this.#password) {
      headers.authorization =
        "Basic " + Buffer.from(`${AUTH_USER}:${this.#password}`).toString("base64")
    }
    return headers
  }

  /** One JSON request against the server. */
  async api(method, path, body, { signal, timeoutMs = 30_000 } = {}) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error("request timed out")), timeoutMs)
    const onAbort = () => controller.abort(signal.reason)
    signal?.addEventListener("abort", onAbort, { once: true })
    try {
      const response = await fetch(this.baseUrl + path, {
        method,
        headers: this.#headers(
          body === undefined ? {} : { "content-type": "application/json" },
        ),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      })
      const text = await response.text()
      if (!response.ok) {
        throw new OpenCodeHttpError(
          `${method} ${path} -> ${response.status}: ${text.slice(0, 400)}`,
          response.status,
          text,
        )
      }
      if (!text) return undefined
      try {
        return JSON.parse(text)
      } catch {
        return text
      }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    }
  }

  /**
   * Make the server reachable: probe an existing one, otherwise spawn
   * `opencode serve` and read the generated password from its log.
   */
  async ensureStarted({ cwd } = {}) {
    if (this.#startPromise) return this.#startPromise
    this.#startPromise = this.#ensureStarted({ cwd }).catch((error) => {
      this.#startPromise = null
      throw error
    })
    return this.#startPromise
  }

  async #ensureStarted({ cwd }) {
    const state = await this.#reachable()
    if (state === "ok") return
    if (this.#options.spawn === false) {
      throw new Error(
        `OpenCode server is not reachable at ${this.baseUrl} and spawn is disabled`,
      )
    }
    if (state === "taken" && this.#password) {
      throw new Error(
        "OpenCode server rejected the configured password (401). " +
          "Set the bridge `password` option or OPENCODE_PASSWORD.",
      )
    }
    // Spawn our own engine. If the configured port is occupied by something we
    // cannot use (a foreign server we have no password for, or any listener),
    // move to a free port instead of colliding with it.
    if (!this.#password && (state !== "down" || (await this.#portTaken()))) {
      const port = await freePort()
      this.#options = { ...this.#options, baseUrl: `http://127.0.0.1:${port}` }
      this.#logPortSwitch?.(port)
    }
    await this.#spawnServer(cwd)
    const deadline = Date.now() + (this.#options.startTimeoutMs ?? 45_000)
    let lastError
    while (Date.now() < deadline) {
      if (this.#closed) throw new Error("OpenCode client closed during startup")
      try {
        if (await this.#probe()) return
      } catch (error) {
        lastError = error
      }
      await sleep(250)
    }
    throw new Error(
      `OpenCode server did not become ready at ${this.baseUrl}: ${lastError ?? "timeout"}\n` +
        this.#childLog.slice(-20).join("\n"),
    )
  }

  /** Raw TCP reachability check, independent of HTTP auth. */
  async #portTaken() {
    const url = new URL(this.baseUrl)
    const port = Number(url.port || 80)
    return await new Promise((resolve) => {
      const socket = net.connect({ host: url.hostname, port, timeout: 1000 })
      const settle = (result) => {
        socket.destroy()
        resolve(result)
      }
      socket.once("connect", () => settle(true))
      socket.once("timeout", () => settle(false))
      socket.once("error", () => settle(false))
    })
  }

  async #reachable() {
    try {
      await this.api("GET", "/api/info", undefined, { timeoutMs: 3000 })
      return "ok"
    } catch (error) {
      if (error instanceof OpenCodeHttpError && error.status === 401) {
        // Reachable, but we are not authenticated: someone else owns it.
        return "taken"
      }
      return "down"
    }
  }

  async #probe() {
    const state = await this.#reachable()
    if (state === "ok") return true
    if (state === "taken" && this.#password) {
      throw new Error(
        "OpenCode server rejected the configured password (401). " +
          "Set the bridge `password` option or OPENCODE_PASSWORD.",
      )
    }
    return false
  }

  async #spawnServer(cwd) {
    const url = new URL(this.baseUrl)
    const port = url.port || "4096"
    const host = url.hostname
    const command = this.#options.command ?? "opencode"
    const args = ["serve", "--hostname", host, "--port", port, "--print-logs"]
    // Isolate this engine's session database from any other OpenCode
    // installation (e.g. OpenCode Desktop) that shares the default
    // ~/.local/share/opencode data directory.
    const dataHome = path.join(os.homedir(), ".openharn", "opencode-data")
    fs.mkdirSync(dataHome, { recursive: true })
    const child = spawn(command, args, {
      cwd: cwd ?? process.cwd(),
      env: {
        ...process.env,
        // Relocate the data directory without touching the user's
        // ~/.config/opencode (providers, API keys stay shared).
        XDG_DATA_HOME: dataHome,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    this.#child = child
    const onLine = (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      this.#childLog.push(trimmed)
      if (this.#childLog.length > 200) this.#childLog.shift()
      if (!this.#password) {
        const match = /server password\s+(\S+)/i.exec(trimmed)
        if (match) this.#password = match[1]
      }
    }
    lineReader(child.stdout, onLine)
    lineReader(child.stderr, onLine)
    child.on("exit", (code) => {
      this.#childLog.push(`[opencode exited with code ${code}]`)
      this.#child = null
    })
    child.on("error", (error) => {
      this.#childLog.push(`[opencode spawn failed: ${error.message}]`)
    })
    // Wait for the generated password (or fail early when the process dies).
    const deadline = Date.now() + 15_000
    while (!this.#password && Date.now() < deadline && child.exitCode === null) {
      await sleep(100)
    }
    if (!this.#password && child.exitCode !== null) {
      throw new Error(
        `opencode serve exited with code ${child.exitCode}:\n` +
          this.#childLog.slice(-20).join("\n"),
      )
    }
  }

  /** Create a server-side session and return its id. */
  async createSession({ title, providerID, modelID, directory }) {
    const created = await this.api("POST", "/api/session", {
      title: title ?? null,
      model: providerID && modelID ? { providerID, id: modelID } : null,
      location: { directory },
    })
    return created?.data?.id ?? created?.id
  }

  /** Admit one prompt into a session. Resolves once the server accepted it. */
  async prompt(sessionID, text, { delivery } = {}) {
    const url = `/api/session/${sessionID}/prompt`
    const wrapped = { prompt: { text }, ...(delivery ? { delivery } : {}) }
    const flat = { text, ...(delivery ? { delivery } : {}) }
    if (this.#promptDialect === null) {
      try {
        const result = await this.api("POST", url, wrapped)
        this.#promptDialect = "wrapped"
        return result
      } catch (error) {
        if (error instanceof OpenCodeHttpError && error.status === 400) {
          // OpenCode 2 rejects the wrapped body; retry with the flat one.
          const result = await this.api("POST", url, flat)
          this.#promptDialect = "flat"
          return result
        }
        throw error
      }
    }
    return this.api("POST", url, this.#promptDialect === "wrapped" ? wrapped : flat)
  }

  /** Ask the running execution to stop. */
  async interrupt(sessionID) {
    return this.api("POST", `/api/session/${sessionID}/interrupt`)
  }

  /** Switch the model an OpenCode session uses for its next turn. */
  async setSessionModel(sessionID, providerID, modelID) {
    return this.api("POST", `/api/session/${sessionID}/model`, {
      model: { providerID, id: modelID },
    })
  }

  /** Answer one permission request. */
  async replyPermission(sessionID, requestID, decision, message) {
    const url = `/api/session/${sessionID}/permission/${requestID}/reply`
    const wrapped = { reply: decision, ...(message === undefined ? {} : { message }) }
    const flat = { decision, ...(message === undefined ? {} : { message }) }
    if (this.#promptDialect === null || this.#promptDialect === "wrapped") {
      try {
        return await this.api("POST", url, wrapped)
      } catch (error) {
        if (error instanceof OpenCodeHttpError && error.status === 400) {
          return this.api("POST", url, flat)
        }
        throw error
      }
    }
    return this.api("POST", url, flat)
  }

  /** Read one session's messages. */
  async messages(sessionID) {
    const result = await this.api("GET", `/api/session/${sessionID}/message`)
    return result?.data ?? []
  }

  /**
   * Register one event listener. Starts the SSE stream on first use.
   * @param {(event: any) => void} listener
   * @returns unsubscribe function
   */
  subscribe(listener) {
    this.#listeners.add(listener)
    if (this.#streamTask === null && !this.#closed) this.#streamTask = this.#streamLoop()
    return () => {
      this.#listeners.delete(listener)
    }
  }

  async #streamLoop() {
    let attempt = 0
    while (!this.#closed) {
      const controller = new AbortController()
      this.#streamAbort = controller
      try {
        const response = await fetch(this.baseUrl + "/api/event", {
          headers: this.#headers({ accept: "text/event-stream" }),
          signal: controller.signal,
        })
        if (!response.ok || response.body === null) {
          throw new Error(`event stream -> ${response.status}`)
        }
        attempt = 0
        const decoder = new TextDecoder()
        let buffer = ""
        const reader = response.body.getReader()
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          buffer = buffer.replace(/\r\n/g, "\n")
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
            for (const listener of [...this.#listeners]) {
              try {
                listener(event)
              } catch {
                // A listener must never break the shared stream.
              }
            }
          }
        }
      } catch (error) {
        if (this.#closed) return
        if (this.#options.onStreamError) {
          try {
            this.#options.onStreamError(error)
          } catch {}
        }
      } finally {
        this.#streamAbort = null
      }
      if (this.#closed) return
      attempt += 1
      await sleep(Math.min(5000, 250 * attempt))
    }
  }

  /** Stop the stream, terminate a spawned server, and reject later work. */
  async close() {
    this.#closed = true
    this.#listeners.clear()
    this.#streamAbort?.abort()
    await this.#streamTask?.catch(() => {})
    this.#streamTask = null
    const child = this.#child
    this.#child = null
    if (child !== null && child.exitCode === null) {
      child.kill()
      const exited = new Promise((resolve) => {
        const timer = setTimeout(resolve, 3000)
        child.once("exit", () => {
          clearTimeout(timer)
          resolve()
        })
      })
      await exited
      if (child.exitCode === null) {
        // Windows/Bun processes can ignore the default kill: tear down the
        // whole process tree so the engine never outlives the harness.
        await killTree(child.pid).catch(() => child.kill("SIGKILL"))
      }
    }
  }
}

/** Force-kill one process and its children (Windows `taskkill /T /F`). */
function killTree(pid) {
  return new Promise((resolve, reject) => {
    const taskkill = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    })
    taskkill.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`taskkill exited with ${code}`)),
    )
    taskkill.on("error", reject)
  })
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Feed complete lines from a readable stream to a callback. */
function lineReader(stream, onLine) {
  if (stream === null) return
  let buffer = ""
  stream.setEncoding("utf8")
  stream.on("data", (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, index).replace(/\r$/, "")
      buffer = buffer.slice(index + 1)
      onLine(line)
    }
  })
}
