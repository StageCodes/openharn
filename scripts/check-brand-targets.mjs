// Check exact patch-target strings before writing the patcher.
import fs from "node:fs"

const brandPath = "node_modules/@deepseek-ai/dsh-client-ui-brand-official/lib/client.js"
const dist = "node_modules/@deepseek-ai/dsh-web-frontend/dist"

const brand = fs.readFileSync(brandPath, "utf8")
const targets = {
  mark: "function OfficialBrandMark({size}){return(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.FishLogo,{size})}",
  name: "function OfficialBrandName(){return(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.BrandWordmark,{includeMark:false})}",
}
console.log("brand.mark found:", brand.includes(targets.mark))
console.log("brand.name found:", brand.includes(targets.name))

const bundlePath = `${dist}/assets/index-Ciz7DZxv.js`
const bundle = fs.readFileSync(bundlePath, "utf8")
console.log("bundle HARNESS count:", (bundle.match(/"HARNESS"/g) ?? []).length)
console.log("bundle boot wordmark:", bundle.includes('this.wordmark=$r(br.wordmark,"HARNESS")'))
console.log("bundle 'DeepSeek Harness':", bundle.includes("DeepSeek Harness"))

const html = fs.readFileSync(`${dist}/index.html`, "utf8")
console.log("html title:", html.match(/<title>[^<]*<\/title>/)?.[0])

const manifest = JSON.parse(fs.readFileSync(`${dist}/manifest.webmanifest`, "utf8"))
console.log("manifest:", JSON.stringify(manifest).slice(0, 300))
