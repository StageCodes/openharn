// Probe: what the OpenHarn model picker will show, via the real adapter.
//
// Usage:
//   node scripts/probe-adapter.mjs [--url http://127.0.0.1:4096]
//
// With no reachable server the script spawns one itself (OPENCODE_COMMAND or
// `opencode` on PATH).

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { OpenCodeClient } from "../packages/opencode-bridge/src/client.js"
import { OPENCODE_PROVIDER, OpenCodeCatalogAdapter } from "../packages/opencode-bridge/src/catalog.js"

const urlIndex = process.argv.indexOf("--url")
const baseUrl = urlIndex >= 0 ? process.argv[urlIndex + 1] : "http://127.0.0.1:4096"

/** Same resolution order as scripts/render-profile.mjs. */
function resolveEngineCommand() {
  if (process.env.OPENCODE_COMMAND) return process.env.OPENCODE_COMMAND
  if (process.platform === "win32" && process.env.APPDATA) {
    const candidates = [
      path.join(process.env.APPDATA, "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe"),
      path.join(process.env.APPDATA, "npm", "node_modules", "opencode-ai", "bin", "opencode.exe"),
    ]
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate
    }
  }
  return "opencode"
}

const client = new OpenCodeClient({
  baseUrl,
  command: resolveEngineCommand(),
  directory: process.cwd(),
  spawn: true,
})

async function main() {
  await client.ensureStarted({ cwd: process.cwd() })
  const adapter = new OpenCodeCatalogAdapter(client, console)
  for (let attempt = 1; attempt <= 20; attempt++) {
    const models = await adapter.listModels(OPENCODE_PROVIDER)
    if (models.length > 0) {
      console.log(`${OPENCODE_PROVIDER} models (attempt ${attempt}): ${models.length}`)
      for (const model of models.slice(0, 10)) console.log(`  - ${model.id} | ${model.name}`)
      if (models.length > 10) console.log(`  … and ${models.length - 10} more`)
      console.log(`providerInfo: ${adapter.providerInfo(OPENCODE_PROVIDER).name}`)
      const resolved = await adapter.resolveModel(OPENCODE_PROVIDER, models[0].id)
      console.log(`resolveModel: ${JSON.stringify(resolved)}`)
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 1250))
  }
  console.log("TIMEOUT: the adapter never exposed any models")
}

try {
  await main()
} finally {
  await client.close()
}
