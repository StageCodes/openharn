/**
 * OpenHarn desktop shell.
 *
 * Wraps the DSH Web UI (backed by the OpenCode engine through the bridge) in a
 * native Electron window: no address bar, no browser tabs. The shell owns the
 * server lifecycle: it starts `dsh web` on launch, extracts the login URL
 * (with its one-time token) from stdout, loads it, and kills the whole server
 * tree (including the spawned OpenCode engine) when the window closes.
 *
 * Rebranding: on every launch the shell re-applies an idempotent patch that
 * swaps the upstream brand (fish logo + SVG wordmark + HARNESS boot label)
 * for the OpenHarn text brand, and injects the Onest font from ./Assets.
 */
const { app, BrowserWindow, shell, Menu, ipcMain, dialog } = require("electron")
const { spawn, spawnSync } = require("node:child_process")
const fs = require("node:fs")
const http = require("node:http")
const os = require("node:os")
const path = require("node:path")

const ROOT = path.join(__dirname, "..")
// Run the web UI server through Electron itself (ELECTRON_RUN_AS_NODE), so the
// packaged exe works on machines without a standalone Node.js installation.
const DSH_ENTRY = path.join(ROOT, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js")
const FONT_PATH = path.join(ROOT, "Assets", "Onest-Regular.ttf")

let server = null
let serverLog = []
let win = null
let targetUrl = null
let pollTimer = null
let shuttingDown = false

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on("second-instance", () => {
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })
}

// ---------------------------------------------------------------------------
// Rebrand patch (idempotent, survives DSH reinstalls because it re-runs).
// ---------------------------------------------------------------------------

/**
 * Apply literal string replacements to a file. Idempotent: each replacement
 * is skipped when its replacement text is already present.
 */
function patchFile(file, replacements) {
  let source = fs.readFileSync(file, "utf8")
  let patched = source
  let applied = 0
  for (const [from, to] of replacements) {
    if (patched.includes(to)) continue // already applied
    if (!patched.includes(from)) {
      console.warn(`[openharn] patch target not found in ${path.basename(file)}: ${from.slice(0, 60)}...`)
      continue
    }
    patched = patched.split(from).join(to)
    applied++
  }
  if (patched !== source) {
    fs.writeFileSync(file, patched)
  }
  return applied
}

const FAVICON_SVG =
  "data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%2032%2032'%3E" +
  "%3Crect%20width='32'%20height='32'%20rx='7'%20fill='%230d0e11'/%3E" +
  "%3Ctext%20x='16'%20y='22'%20font-family='Arial,sans-serif'%20font-size='17'%20font-weight='700'%20" +
  "fill='%23ffffff'%20text-anchor='middle'%3EO%3C/text%3E%3C/svg%3E"

function patchBrand() {
  const brandPlugin = path.join(
    ROOT, "node_modules", "@deepseek-ai", "dsh-client-ui-brand-official", "lib", "client.js",
  )
  const dist = path.join(ROOT, "node_modules", "@deepseek-ai", "dsh-web-frontend", "dist")
  const mainBundle = path.join(dist, "assets", "index-Ciz7DZxv.js")
  try {
    // Sidebar brand slots: drop the fish logo, render OpenHarn as text.
    patchFile(brandPlugin, [
      [
        "return(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.FishLogo,{size})",
        "return null",
      ],
      [
        "return(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.BrandWordmark,{includeMark:false})",
        "return(0,react_jsx_runtime.jsx)(`span`,{style:{fontFamily:`Onest, -apple-system, 'Segoe UI', sans-serif`,fontSize:`15px`,fontWeight:600,letterSpacing:`.01em`,whiteSpace:`nowrap`},children:`OpenHarn`})",
      ],
      [
        // Remove the DeepSeek whale artwork from the home/hero frame.
        "ctx.slots.inject(`conversation.hero.frame`,()=>ctx.slots.register({name:`conversation.hero.frame`,id:`pixel-whale`},PixelWhale));",
        "",
      ],
    ])

    // Kill the fish logo at its source: every FishLogo call site (sidebar
    // fallbacks, liveshare, version chip) renders through this function.
    patchFile(mainBundle, [
      [
        'function WH({size:e=24,className:t}){return m.jsx("svg",',
        'function WH({size:e=24,className:t}){return null;return m.jsx("svg",',
      ],
      ['this.wordmark=$r(br.wordmark,"HARNESS")', 'this.wordmark=$r(br.wordmark,"OPENHARN")'],
    ])

    // Page title.
    patchFile(path.join(dist, "index.html"), [
      ["<title>DeepSeek Harness</title>", "<title>OpenHarn</title>"],
      [
        '<link rel="icon" type="image/svg+xml" href="./favicon-dark.svg" media="(prefers-color-scheme: dark)" />',
        `<link rel="icon" type="image/svg+xml" href="${FAVICON_SVG}" />`,
      ],
      [
        '<link rel="icon" type="image/svg+xml" href="./favicon.svg" media="(prefers-color-scheme: light)" />',
        "",
      ],
    ])

    // PWA manifest.
    const manifestPath = path.join(dist, "manifest.webmanifest")
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
    if (manifest.name !== "OpenHarn" || manifest.short_name !== "OpenHarn") {
      manifest.name = "OpenHarn"
      manifest.short_name = "OpenHarn"
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
    }

    // Sweep every user-visible "DeepSeek Harness" / "DeepSeek" string in the
    // client-side plugin bundles (locales, onboarding, settings, dialogs).
    // Case-sensitive: lowercase identifiers (`deepseek-official`, npm scope)
    // are code, not UI, and stay untouched. Internal minified identifiers
    // containing "DeepSeek" are renamed consistently within each file.
    const packagesDir = path.join(ROOT, "node_modules", "@deepseek-ai")
    for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const clientPath = path.join(packagesDir, entry.name, "lib", "client.js")
      if (!fs.existsSync(clientPath)) continue
      const source = fs.readFileSync(clientPath, "utf8")
      if (!source.includes("DeepSeek")) continue
      const patched = source
        .split("DeepSeek Harness").join("OpenHarn")
        .split("DeepSeek").join("OpenHarn")
      fs.writeFileSync(clientPath, patched)
    }
  } catch (error) {
    console.warn(`[openharn] brand patch skipped: ${error?.message ?? error}`)
  }
}

// ---------------------------------------------------------------------------
// Onest font injection (data: URI, so it survives http->file restrictions).
// ---------------------------------------------------------------------------

let fontCssPromise = null
function fontCss() {
  if (fontCssPromise !== null) return fontCssPromise
  fontCssPromise = new Promise((resolve) => {
    try {
      const base64 = fs.readFileSync(FONT_PATH).toString("base64")
      resolve(
        `@font-face { font-family: 'Onest'; src: url(data:font/ttf;base64,${base64}) format('truetype'); ` +
          `font-weight: 100 900; font-style: normal; font-display: swap; }\n` +
          `:root { --dsw-font-family: 'Onest' !important; --ds-font-family: 'Onest' !important; }\n` +
          `body { font-family: 'Onest', -apple-system, 'Segoe UI', 'Helvetica Neue', Arial, sans-serif !important; }`,
      )
    } catch (error) {
      console.warn(`[openharn] Onest font unavailable: ${error?.message ?? error}`)
      resolve("")
    }
  })
  return fontCssPromise
}

// ---------------------------------------------------------------------------
// Server lifecycle.
// ---------------------------------------------------------------------------

function killTree(pid) {
  return new Promise((resolve) => {
    const taskkill = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    })
    const done = () => resolve()
    taskkill.on("exit", done)
    taskkill.on("error", done)
  })
}

function spawnServer() {
  // A bundled engine (installer builds ship one next to OpenHarn.exe) takes
  // priority over a globally installed OpenCode.
  const bundledEngine = [
    path.join(path.dirname(process.execPath), "engine", "opencode.exe"),
    path.join(ROOT, "engine", "opencode.exe"),
  ].find((candidate) => fs.existsSync(candidate))
  const engineEnv = bundledEngine ? { OPENCODE_COMMAND: bundledEngine } : {}
  // Render the machine-specific patch overlay (profiles/opencode.local.yml,
  // git-ignored) from the committed template. Runs Electron in plain-node
  // mode, so no separate Node installation is required.
  const rendered = spawnSync(
    process.execPath,
    [path.join(ROOT, "scripts", "render-profile.mjs")],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ...engineEnv },
      windowsHide: true,
    },
  )
  if (rendered.status !== 0) {
    showError("Failed to render the OpenHarn profile.", [
      rendered.stderr?.toString() ?? "",
      rendered.stdout?.toString() ?? "",
    ])
    return
  }
  server = spawn(
    process.execPath,
    [DSH_ENTRY, "web", "--patch", "./profiles/opencode.local.yml", "--no-open"],
    {
      cwd: ROOT,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ...engineEnv },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  )
  const onChunk = (chunk) => {
    const text = chunk.toString()
    serverLog.push(text)
    if (serverLog.length > 100) serverLog.shift()
    if (!targetUrl) {
      const match = text.match(/https?:\/\/\S*127\.0\.0\.1:\d+\/\?token=\S+/)
      if (match) {
        targetUrl = match[0].trim()
        pollServer()
      }
    }
  }
  server.stdout.on("data", onChunk)
  server.stderr.on("data", onChunk)
  server.on("exit", (code) => {
    if (!shuttingDown && win) {
      showError(`Сервер OpenHarn остановился (код ${code}).`, serverLog)
    }
  })
}

function probe(url) {
  return new Promise((resolve) => {
    const request = http.get(url, { timeout: 2000 }, (response) => {
      response.resume()
      resolve(true)
    })
    request.on("timeout", () => {
      request.destroy()
      resolve(false)
    })
    request.on("error", () => resolve(false))
  })
}

function pollServer() {
  clearInterval(pollTimer)
  pollTimer = setInterval(async () => {
    if (!targetUrl || !win) return
    if (await probe(targetUrl)) {
      clearInterval(pollTimer)
      pollTimer = null
      await win.loadURL(targetUrl)
    }
  }, 750)
}

// ---------------------------------------------------------------------------
// Window chrome.
// ---------------------------------------------------------------------------

function loadingHtml() {
  return (
    "data:text/html;charset=utf-8," +
    encodeURIComponent(`<!doctype html><html><head><meta charset="utf-8">
<style>
  body { margin:0; height:100vh; display:flex; flex-direction:column; gap:18px;
         align-items:center; justify-content:center; background:#0d0e11;
         color:#c9ccd4; font-family:'Segoe UI',system-ui,sans-serif; }
  .ring { width:42px; height:42px; border-radius:50%;
          border:3px solid #2a2d35; border-top-color:#7c8cf8;
          animation:spin 0.9s linear infinite; }
  @keyframes spin { to { transform:rotate(360deg); } }
  h1 { font-size:16px; font-weight:500; margin:0; }
  p { font-size:12px; color:#6b7078; margin:0; white-space:pre-line; max-width:560px;
      text-align:center; font-family:Consolas,monospace; }
</style></head><body>
<div class="ring"></div>
<h1>Запуск OpenHarn…</h1>
<p id="log"></p>
</body></html>`)
  )
}

function showError(message, logLines) {
  if (!win) return
  const tail = (logLines ?? []).join("").slice(-1200)
  const html =
    "data:text/html;charset=utf-8," +
    encodeURIComponent(`<!doctype html><html><head><meta charset="utf-8">
<style>
  body { margin:0; height:100vh; display:flex; flex-direction:column; gap:14px;
         align-items:center; justify-content:center; background:#0d0e11;
         color:#e5a648; font-family:'Segoe UI',system-ui,sans-serif; }
  h1 { font-size:16px; font-weight:500; margin:0; }
  pre { font-size:11px; color:#6b7078; max-width:80vw; max-height:50vh;
        overflow:auto; white-space:pre-wrap; font-family:Consolas,monospace; }
</style></head><body>
<h1>${message.replace(/</g, "&lt;")}</h1>
<pre>${tail.replace(/</g, "&lt;")}</pre>
</body></html>`)
  win.loadURL(html).catch(() => {})
}

function createWindow() {
  win = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: "#0d0e11",
    autoHideMenuBar: true,
    title: "OpenHarn",
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  win.once("ready-to-show", () => win.show())
  win.loadURL(loadingHtml())
  win.webContents.on("did-finish-load", async () => {
    // Injected as user-origin CSS so it wins over the page's own styles.
    const css = await fontCss()
    if (css !== "" && win !== null) {
      win.webContents.insertCSS(css, { cssOrigin: "user" }).catch(() => {})
    }
  })
  // Open external links in the system browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("http") && !url.includes("token=")) {
      shell.openExternal(url)
    }
    return { action: "deny" }
  })
  win.on("closed", () => {
    win = null
  })
}

async function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  clearInterval(pollTimer)
  if (server?.pid) {
    // /T kills the whole tree: dsh -> node -> opencode engine.
    await killTree(server.pid)
  }
}

// ---------------------------------------------------------------------------
// "Add API provider": writes a provider entry into the user's OpenCode config
// (~/.config/opencode/opencode.json[c]) as an OpenAI-compatible provider.
// ---------------------------------------------------------------------------

function userConfigPath() {
  const base = path.join(os.homedir(), ".config", "opencode")
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    const file = path.join(base, name)
    if (fs.existsSync(file)) return file
  }
  fs.mkdirSync(base, { recursive: true })
  return path.join(base, "opencode.json")
}

/** Parse JSON-with-comments leniently (comments + trailing commas). */
function parseJsonc(text) {
  try {
    return JSON.parse(text)
  } catch {
    const stripped = text
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/[^\n]*/g, "$1")
      .replace(/,(\s*[}\]])/g, "$1")
    return JSON.parse(stripped)
  }
}

/** Parse the models textarea: one per line, "id | Name" / "id:Name" / "id". */
function parseModelLines(text) {
  const models = {}
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const match = line.match(/^([^\s|:]+)\s*(?:[|:]\s*(.+))?$/)
    if (match === null) continue
    const id = match[1]
    const name = match[2]?.trim() || id
    models[id] = { name }
  }
  return models
}

/** Registry of providers added through the OpenHarn dialog. The model
 * picker advertises only the OpenCode free pool plus these ids; providers
 * configured directly in OpenCode stay out of the UI. */
function registeredProvidersFile() {
  return path.join(os.homedir(), ".openharn", "providers.json")
}

function registerProviderId(id) {
  const file = registeredProvidersFile()
  let ids = []
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"))
    if (Array.isArray(parsed)) ids = parsed
  } catch {
    // First registration.
  }
  if (!ids.includes(id)) ids.push(id)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(ids, null, 2)}\n`)
}

function saveProvider(input) {
  const id = String(input?.id ?? "").trim()
  const baseURL = String(input?.baseURL ?? "").trim()
  const apiKey = String(input?.apiKey ?? "").trim()
  const models = parseModelLines(input?.models)
  if (!/^[a-z0-9][a-z0-9-_]*$/i.test(id)) {
    return { ok: false, error: "Provider ID: letters, digits, - and _ only." }
  }
  if (!/^https?:\/\/.+/.test(baseURL)) {
    return { ok: false, error: "Base URL must be a http(s) URL." }
  }
  if (apiKey.length === 0) {
    return { ok: false, error: "API key is required." }
  }
  if (Object.keys(models).length === 0) {
    return { ok: false, error: "Add at least one model (id or id | Name)." }
  }

  const file = userConfigPath()
  let config = {}
  try {
    config = parseJsonc(fs.readFileSync(file, "utf8"))
  } catch (error) {
    return {
      ok: false,
      error: `Config ${path.basename(file)} is not valid JSON — fix it manually. ${error.message}`,
    }
  }
  config.provider = config.provider ?? {}
  config.provider[id] = {
    npm: "@ai-sdk/openai-compatible",
    name: String(input?.name ?? "").trim() || id,
    options: { baseURL, apiKey },
    models,
  }
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`)
  registerProviderId(id)
  return { ok: true, file }
}

let addApiWindow = null

function openAddApiDialog() {
  if (addApiWindow !== null) {
    addApiWindow.focus()
    return
  }
  addApiWindow = new BrowserWindow({
    width: 540,
    height: 620,
    resizable: false,
    minimizable: false,
    maximizable: false,
    autoHideMenuBar: true,
    title: "Add API Provider",
    backgroundColor: "#141519",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  addApiWindow.loadURL(addApiHtml())
  addApiWindow.on("closed", () => {
    addApiWindow = null
  })
}

function addApiHtml() {
  return (
    "data:text/html;charset=utf-8," +
    encodeURIComponent(`<!doctype html><html><head><meta charset="utf-8">
<style>
  * { box-sizing:border-box; }
  body { margin:0; padding:22px; background:#141519; color:#d7dae0;
         font-family:'Segoe UI',system-ui,sans-serif; font-size:13px; }
  h1 { font-size:15px; font-weight:600; margin:0 0 4px; }
  p.hint { margin:0 0 18px; color:#828792; font-size:12px; }
  label { display:block; margin:12px 0 5px; color:#a9aeb8; font-size:12px; }
  input, textarea { width:100%; background:#0d0e11; color:#e7e9ee;
    border:1px solid #2b2e36; border-radius:7px; padding:8px 10px;
    font-size:13px; font-family:inherit; outline:none; }
  input:focus, textarea:focus { border-color:#5a6cff; }
  textarea { height:84px; resize:vertical; font-family:Consolas,monospace; }
  .row { display:flex; gap:10px; }
  .row > div { flex:1; }
  button { margin-top:20px; width:100%; padding:10px; border:0; border-radius:8px;
    background:#5a6cff; color:#fff; font-size:14px; font-weight:600;
    font-family:inherit; cursor:pointer; }
  button:disabled { opacity:.6; cursor:default; }
  .status { margin-top:12px; min-height:16px; font-size:12px; text-align:center; }
  .err { color:#e5a648; } .ok { color:#5fd08a; }
</style></head><body>
<h1>Add API provider</h1>
<p class="hint">OpenAI-compatible endpoint. Saved to your OpenCode config; restart OpenHarn afterwards.</p>
<div class="row">
  <div><label>Provider ID (latin)</label><input id="id" placeholder="myprovider"></div>
  <div><label>Display name</label><input id="name" placeholder="My Provider"></div>
</div>
<label>Base URL</label>
<input id="baseURL" placeholder="https://api.example.com/v1">
<label>API key</label>
<input id="apiKey" type="password" placeholder="sk-...">
<label>Models (one per line: id | Name)</label>
<textarea id="models" placeholder="gpt-4o | GPT-4o&#10;claude-sonnet | Claude Sonnet"></textarea>
<button id="save">Save provider</button>
<div class="status" id="status"></div>
<script>
  const s = document.getElementById('save')
  const status = document.getElementById('status')
  s.onclick = async () => {
    s.disabled = true
    status.className = 'status'
    status.textContent = 'Saving…'
    const result = await window.openharn.saveProvider({
      id: document.getElementById('id').value,
      name: document.getElementById('name').value,
      baseURL: document.getElementById('baseURL').value,
      apiKey: document.getElementById('apiKey').value,
      models: document.getElementById('models').value,
    })
    if (result.ok) {
      status.className = 'status ok'
      status.textContent = 'Saved to ' + result.file + ' — restart OpenHarn.'
      setTimeout(() => window.openharn.closeDialog(), 1600)
    } else {
      status.className = 'status err'
      status.textContent = result.error
      s.disabled = false
    }
  }
</script>
</body></html>`)
  )
}

function setupMenu() {
  const menu = Menu.buildFromTemplate([
    {
      label: "OpenHarn",
      submenu: [
        {
          label: "Add API Provider…",
          accelerator: "CmdOrCtrl+U",
          click: () => openAddApiDialog(),
        },
        { type: "separator" },
        { role: "quit", label: "Quit OpenHarn" },
      ],
    },
    { role: "editMenu" },
  ])
  Menu.setApplicationMenu(menu)
}

ipcMain.handle("openharn:save-provider", (_event, provider) => {
  try {
    return saveProvider(provider)
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) }
  }
})

ipcMain.on("openharn:close-add-api", () => {
  if (addApiWindow !== null) addApiWindow.close()
})

app.whenReady().then(() => {
  setupMenu()
  patchBrand()
  createWindow()
  spawnServer()
})

app.on("window-all-closed", () => {
  shutdown().finally(() => app.quit())
})
