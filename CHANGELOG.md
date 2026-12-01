# Changelog

All notable changes to OpenHarn are documented here.
The project follows [Semantic Versioning](https://semver.org/); dates are YYYY-MM-DD.

## [0.1.1] — 2026-12-01

### Fixed

- Tool calls in the session trace now show the real tool name (for example
  `shell`) instead of a generic `tool`. OpenCode 2.x carries the tool name on
  `session.tool.input.started` and omits it from `session.tool.called`; the
  bridge now tracks names per call id.
- With `autoApprove` disabled, incoming OpenCode permission requests are now
  rejected so the turn completes with a visible denial in the transcript.
  Previously the request stayed pending and the session stalled forever.

### Changed

- `scripts/probe-opencode.mjs` auto-approves permission requests during
  probes, so tool-using prompts can run unattended.

## [0.1.0] — 2026-11-30

### Added

- OpenCode engine (v2) inside the DSH shell: Electron window, DSH Web UI,
  OpenCode-backed agent loop via a Cordis patch (`packages/opencode-bridge`).
- Windows installer bundling the OpenCode engine — no Node.js or OpenCode
  installation required on the target machine (per-user install, shortcuts,
  uninstaller).
- Portable build via `npm run dist` and installer build via Inno Setup
  (`scripts/installer.iss`).
- OpenCode Free model pool out of the box; custom providers through the
  `OpenHarn → Add API Provider…` dialog (`~/.openharn/providers.json`).
- Engine data isolated under `~/.openharn/opencode-data`.
- Documentation in English, Russian, and Chinese.
