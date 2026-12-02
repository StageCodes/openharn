# OpenHarn

English | [Русский](README.ru.md) | [简体中文](README.zh-CN.md)

A native desktop shell that turns [OpenCode](https://opencode.ai) into a full
agent workbench. The interface is
[DeepSeek Harness](https://www.npmjs.com/package/@deepseek-ai/dsh) (DSH): it
provides workspaces, sessions, the conversation trace and streaming, while the
OpenCode engine owns the agent loop, providers, tools, and tool-calls.

- **No API setup required** — the built-in **OpenCode Free** model pool works
  out of the box (55+ free models).
- **Bring your own API** — add any OpenAI-compatible provider (base URL +
  API key + model list) through the in-app dialog (`OpenHarn → Add API
  Provider…`, `Ctrl+U`).
- **Native app** — an Electron window wrapping the web UI: no address bar,
  server lifecycle managed for you (started on launch, stopped on close).

## How it works

```
Electron window (app/main.cjs)
  └─ spawns the web UI server (dsh web --patch profiles/opencode.local.yml)
       └─ Cordis patch replaces the built-in agent loop with
          packages/opencode-bridge — an OpenCode-backed AgentFactory
               └─ spawns / attaches to `opencode serve` (the engine)
```

The bridge ([packages/opencode-bridge](packages/opencode-bridge)) projects
every OpenCode engine event (streaming deltas, tool calls, tool results,
permissions, usage) into the session log, so the UI renders a normal
conversation with a live trace. Session links are persisted, so conversations
survive page reloads and app restarts.

## Requirements

- [Node.js](https://nodejs.org) ≥ 20 and npm
- [OpenCode](https://opencode.ai) **2.x** — `npm install -g @opencode/cli`
  (auto-detected; older 1.x installs also work but do not support most
  free-pool models)

## Quick start

```powershell
npm install
npm start          # or: powershell -ExecutionPolicy Bypass -File ./scripts/dev.ps1
```

The app opens at `http://127.0.0.1:3080` inside its own window. The first
launch may take ~30 seconds (the engine boots and discovers models).

## Install (Windows)

Download `OpenHarn-Setup-<version>.exe` from
[GitHub Releases](https://github.com/StageCodes/openharn/releases), run it —
done. The installer is per-user (no admin rights), bundles the OpenCode
engine, creates Start-menu/desktop shortcuts and a standard uninstaller.

<details>
<summary>Build the installer yourself</summary>

```powershell
npm install
npm run dist       # distribution -> dist\OpenHarn-win32-x64
# Inno Setup 7 required (https://jrsoftware.org/isinfo.php):
ISCC.exe scripts\installer.iss   # -> dist\installer\OpenHarn-Setup-<version>.exe
```
</details>

## Portable exe (Windows)

Build a self-contained distribution — a folder with `OpenHarn.exe` that runs
on any Windows x64 machine without Node.js, npm or a global OpenCode install
(the engine is resolved from the PATH, or install it on the target machine
with `npm install -g @opencode/cli`):

```powershell
npm install
npm run dist       # scripts/dist.ps1
```

The result lands in `dist\OpenHarn-win32-x64\` — copy the whole folder and run
`OpenHarn.exe` with a double click. The first launch may take ~30 seconds.

> Note: Electron is pinned to `44.11.5` because the DSH runtime loader only
> accepts specific Electron versions.

### Adding your own API

`OpenHarn → Add API Provider…` (`Ctrl+U`), then fill in:

- **Provider ID** — latin identifier, e.g. `myprovider`
- **Base URL** — OpenAI-compatible endpoint, e.g. `https://api.example.com/v1`
- **API key** and **models** (one per line: `id | Display Name`)

Restart OpenHarn — the provider appears in the model picker next to
**OpenCode Free**.

## Project layout

```
app/main.cjs              Electron shell: window, server lifecycle, branding,
                          font injection, Add-API dialog
app/preload.cjs           Dialog ↔ main-process bridge
packages/opencode-bridge/
  lib/index.js            Bridge service: AgentFactory registration,
                          model catalog, session persistence
  src/agent.js            Agent surface + event projection (streaming,
                          tool calls, permissions, interrupts)
  src/client.js           Dependency-free OpenCode HTTP/SSE client
  src/catalog.js          Model catalog adapter (multi-provider)
  src/inbox.js            Durable inbox projection
  src/sessions.js         Session-link persistence (resume)
profiles/
  opencode.template.yml   Patch overlay template (committed, no local paths)
scripts/render-profile.mjs  Renders profiles/opencode.local.yml (git-ignored)
scripts/dev.ps1           Dev launcher (server without the Electron shell)
scripts/dist.ps1          Portable exe build (see "Portable exe" above)
```

## How is this different from the OpenCode desktop app?

OpenCode ships its own interface (TUI and desktop app) — and it is good.
OpenHarn takes a different approach: OpenCode is used strictly as an engine
over its HTTP/SSE API, and the whole shell around it comes from DeepSeek
Harness — workspaces, UI plugins, session projections and the trace. Nothing
in OpenCode is forked or modified; the bridge connects through a patch
overlay. If you like the native OpenCode UI, use it — OpenHarn is for when
you want the DSH shell around the same engine.

## Notes

- The UI shell is a patched build of the upstream web frontend; the branding
  patch is re-applied on every launch, so it survives dependency reinstalls.
- The engine keeps its session database in `~/.openharn/opencode-data`,
  isolated from any other OpenCode installation. Providers added through the
  dialog are recorded in `~/.openharn/providers.json`.

## Changelog

Notable changes per release: [CHANGELOG.md](CHANGELOG.md).

## Contact

Questions or feedback: [Habr](https://habr.com/ru/users/StageCode/) (Russian)
or the [issue tracker](https://github.com/StageCodes/openharn/issues).

## License

[MIT](LICENSE). The bundled [Onest](https://github.com/antonkochev/onest) font
is licensed under the [SIL Open Font License 1.1](assets/OFL.txt).
