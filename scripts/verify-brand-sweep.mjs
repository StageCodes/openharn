// Verify: no "DeepSeek" left in any plugin client bundle; syntax still valid.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const packagesDir = path.join(process.cwd(), "node_modules", "@deepseek-ai")
let remaining = 0
let checked = 0
const broken = []
for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  const clientPath = path.join(packagesDir, entry.name, "lib", "client.js")
  if (!fs.existsSync(clientPath)) continue
  const text = fs.readFileSync(clientPath, "utf8")
  if (text.includes("DeepSeek")) {
    remaining++
    console.log(`STILL HAS DeepSeek: ${entry.name}`)
  }
  try {
    execFileSync(process.execPath, ["--check", clientPath], { stdio: "pipe" })
    checked++
  } catch (error) {
    broken.push(entry.name)
    console.log(`SYNTAX BROKEN: ${entry.name}: ${String(error.stderr).slice(0, 200)}`)
  }
}
console.log(`checked ${checked} client bundles, remaining with DeepSeek: ${remaining}, broken: ${broken.length}`)
