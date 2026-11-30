/**
 * Durable DSH-session → OpenCode-session mapping.
 *
 * DSH owns the session log; this sidecar only remembers which OpenCode
 * conversation mirrors it, so a reload can resume the same upstream session.
 * The file is small, human-readable, and written atomically.
 */
import { promises as fs } from "node:fs"
import path from "node:path"
import os from "node:os"

export class SessionLinks {
  #file
  #cache = null
  #writeChain = Promise.resolve()

  constructor(file = path.join(os.homedir(), ".openharn", "opencode-sessions.json")) {
    this.#file = file
  }

  get file() {
    return this.#file
  }

  async #load() {
    if (this.#cache !== null) return this.#cache
    try {
      const text = await fs.readFile(this.#file, "utf8")
      const parsed = JSON.parse(text)
      this.#cache = parsed && typeof parsed === "object" ? parsed : {}
    } catch {
      this.#cache = {}
    }
    return this.#cache
  }

  /** Read the OpenCode session id linked to one DSH session, if any. */
  async get(dshSessionID) {
    const all = await this.#load()
    const entry = all[dshSessionID]
    return typeof entry?.opencodeSessionID === "string" ? entry : undefined
  }

  /** Link one DSH session to an OpenCode session and persist it. */
  async set(dshSessionID, opencodeSessionID, directory) {
    const all = await this.#load()
    all[dshSessionID] = {
      opencodeSessionID,
      ...(directory === undefined ? {} : { directory }),
      updatedAt: Date.now(),
    }
    this.#writeChain = this.#writeChain.then(() => this.#flush(all))
    return this.#writeChain
  }

  async #flush(all) {
    await fs.mkdir(path.dirname(this.#file), { recursive: true })
    const temp = `${this.#file}.${process.pid}.tmp`
    await fs.writeFile(temp, JSON.stringify(all, null, 2), "utf8")
    await fs.rename(temp, this.#file)
  }
}
