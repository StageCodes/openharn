// Enumerate user-visible "DeepSeek"/"HARNESS"/whale references in frontend code.
import fs from "node:fs"
import path from "node:path"

const root = process.cwd()
const dist = path.join(root, "node_modules/@deepseek-ai/dsh-web-frontend/dist")

function scan(file, text) {
  const hits = []
  const re = /DeepSeek|HARNESS|FishLogo|breach-atlas|PixelWhale/g
  let m
  while ((m = re.exec(text)) !== null) {
    const start = Math.max(0, m.index - 90)
    const context = text.slice(start, m.index + m[0].length + 90).replace(/\s+/g, " ")
    hits.push({ at: m.index, what: m[0], context })
    if (hits.length > 40) break
  }
  return hits
}

// 1. Frontend dist bundles
for (const name of ["assets/index-Ciz7DZxv.js", "assets/vendor-BUMdD3V7.js", "index.html"]) {
  const file = path.join(dist, name)
  const hits = scan(file, fs.readFileSync(file, "utf8"))
  console.log(`=== ${name}: ${hits.length} hits`)
  for (const h of hits) console.log(`  [${h.what}] ...${h.context}...`)
}

// 2. All client-side plugin bundles (ModuleLoader plugins)
const clients = []
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full)
    else if (entry.name === "client.js" && full.includes("@deepseek-ai")) clients.push(full)
  }
}
walk(path.join(root, "node_modules", "@deepseek-ai"))
console.log(`\n=== plugin client.js files: ${clients.length}`)
for (const file of clients) {
  const text = fs.readFileSync(file, "utf8")
  const hits = scan(file, text)
  if (hits.length > 0) {
    console.log(`--- ${path.relative(root, file)}: ${hits.length}`)
    for (const h of hits.slice(0, 6)) console.log(`  [${h.what}] ...${h.context}...`)
  }
}
