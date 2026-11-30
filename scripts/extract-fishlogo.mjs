// Find the fb (FISH_LOGO_PATH) and Ca (FISH_LOGO_VIEWBOX) definitions.
import fs from "node:fs"

const bundle = fs.readFileSync(
  "node_modules/@deepseek-ai/dsh-web-frontend/dist/assets/index-Ciz7DZxv.js",
  "utf8",
)

for (const name of ["fb=", "Ca=", "function WH("]) {
  let idx = bundle.indexOf(name)
  let n = 0
  while (idx >= 0 && n < 3) {
    const chunk = bundle.slice(idx, idx + 160).replace(/\s+/g, " ")
    console.log(`[${name} @ ${idx}] ${chunk}`)
    idx = bundle.indexOf(name, idx + 1)
    n++
  }
}

// Show the exact WH function via a smarter scan: from 'function WH(' print 400 chars.
const wh = bundle.indexOf("function WH(")
console.log("WH context (600 chars):")
console.log(bundle.slice(wh - 120, wh + 500))
