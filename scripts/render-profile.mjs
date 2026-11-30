// Render profiles/opencode.template.yml into profiles/opencode.local.yml
// with machine-specific absolute paths. The local file is git-ignored; the
// committed tree never contains user-specific paths.
//
//   node scripts/render-profile.mjs
//
// Environment overrides:
//   OPENCODE_COMMAND  absolute path to the opencode executable
//   OPENCODE_PASSWORD attach to an already running OpenCode server
//   OPENCODE_MODEL    default model as provider/model (default: opencode/qwen4-max-free)

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const TEMPLATE = path.join(ROOT, "profiles", "opencode.template.yml")
const OUTPUT = path.join(ROOT, "profiles", "opencode.local.yml")

/** Find the opencode executable without hard-coding user paths. */
function resolveEngineCommand() {
  if (process.env.OPENCODE_COMMAND) return process.env.OPENCODE_COMMAND
  const candidates = []
  if (process.platform === "win32") {
    if (process.env.APPDATA) {
      // OpenCode 2 (npm @opencode/cli) — supports the full free model pool.
      candidates.push(
        path.join(process.env.APPDATA, "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe"),
      )
      // Legacy OpenCode 1 (npm opencode-ai) — free pool mostly unsupported.
      candidates.push(
        path.join(process.env.APPDATA, "npm", "node_modules", "opencode-ai", "bin", "opencode.exe"),
      )
    }
    candidates.push(path.join(os.homedir(), ".opencode", "bin", "opencode.exe"))
  } else {
    candidates.push("/usr/local/bin/opencode", path.join(os.homedir(), ".opencode", "bin", "opencode"))
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  // Fall back to PATH resolution by the engine spawner itself.
  return "opencode"
}

const replacements = {
  "{{BRIDGE}}": path
    .join(ROOT, "packages", "opencode-bridge", "lib", "index.js")
    .replaceAll("\\", "/"),
  "{{COMMAND}}": resolveEngineCommand().replaceAll("\\", "/"),
  "{{DIRECTORY}}": ROOT.replaceAll("\\", "/"),
  "{{PASSWORD}}": process.env.OPENCODE_PASSWORD ?? "",
}

let yaml = fs.readFileSync(TEMPLATE, "utf8")
for (const [from, to] of Object.entries(replacements)) {
  yaml = yaml.split(from).join(to)
}
// Default selection: OpenCode Free unless overridden.
const [defaultProvider, defaultModel = "qwen4-max-free"] = (
  process.env.OPENCODE_MODEL ?? "opencode"
).split("/")
if (process.env.OPENCODE_MODEL) {
  yaml = yaml
    .replace(/provider: opencode/g, `provider: ${defaultProvider}`)
    .replace(/model: qwen4-max-free/g, `model: ${defaultModel}`)
}
fs.writeFileSync(OUTPUT, yaml)
console.log(`[openharn] profile written: ${OUTPUT}`)
