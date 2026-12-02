# Contributing to OpenHarn

Thanks for your interest in improving OpenHarn! This repository contains:

- an Electron desktop shell (`app/`) wrapping the DSH web UI, and
- an OpenCode-backed agent bridge (`packages/opencode-bridge/`) that replaces
  the built-in agent loop through a Cordis patch overlay.

## Development setup

Requirements: Node.js ≥ 20, npm, and OpenCode 2.x (`npm install -g @opencode/cli`).

```powershell
npm install
npm start        # launch the desktop shell in dev mode
npm test         # run the bridge test suite (node --test)
```

Useful scripts:

| Command | Purpose |
|---|---|
| `npm start` | Dev run: Electron shell + server + engine |
| `npm test` | Bridge unit tests |
| `npm run dist` | Build the portable exe into `dist/` |
| `npm run render-profile` | Re-render `profiles/opencode.local.yml` from the template |

## Pull requests

- Keep the dependency footprint minimal; the bridge is intentionally
  dependency-free apart from `zod`.
- Run `npm test` before submitting and include the failure output if you
  cannot fix it.
- Never commit secrets, API keys or machine-specific paths. Local settings
  belong in `profiles/opencode.local.yml` (git-ignored) or
  `~/.openharn/`.

## Reporting issues

Include the OpenHarn version, Windows version, OpenCode version
(`opencode --version`), and the relevant console/log output.

## Contact

Questions and feedback are welcome on Habr:
[habr.com/ru/users/StageCode](https://habr.com/ru/users/StageCode/) (Russian)
or right here in the issue tracker.
