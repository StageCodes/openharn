# OpenHarn

[English](README.md) | Русский | [简体中文](README.zh-CN.md)

Нативное десктоп-приложение, превращающее [OpenCode](https://opencode.ai) в
полнноценную агентскую рабочую станцию. Интерфейс —
[DeepSeek Harness](https://www.npmjs.com/package/@deepseek-ai/dsh) (DSH): он
отвечает за воркспейсы, сессии, трассу диалога и стриминг, а движок OpenCode
владеет агентским циклом, провайдерами, инструментами и tool-calls.

- **Настройка API не требуется** — встроенный пул моделей **OpenCode Free**
  работает сразу после установки (55+ бесплатных моделей).
- **Подключите свой API** — любой OpenAI-совместимый провайдер (base URL +
  API-ключ + список моделей) через диалог в приложении
  (`OpenHarn → Add API Provider…`, `Ctrl+U`).
- **Нативное приложение** — окно Electron вокруг веб-UI: без адресной строки,
  жизненный цикл сервера управляется автоматически (запуск при старте,
  остановка при закрытии).

## Как это работает

```
Окно Electron (app/main.cjs)
  └─ запускает сервер веб-UI (dsh web --patch profiles/opencode.local.yml)
       └─ Cordis-патч заменяет встроенный агентский цикл на
          packages/opencode-bridge — AgentFactory на базе OpenCode
               └─ запускает / подключается к `opencode serve` (движок)
```

Мост ([packages/opencode-bridge](packages/opencode-bridge)) проецирует каждое
событие движка OpenCode (стриминг-дельты, вызовы инструментов, результаты,
разрешения, usage) в лог сессии, поэтому UI показывает обычный диалог с живой
трассой. Связки сессий сохраняются, так что диалоги переживают перезагрузку
страницы и перезапуск приложения.

## Требования

- [Node.js](https://nodejs.org) ≥ 20 и npm
- [OpenCode](https://opencode.ai) **2.x** — `npm install -g @opencode/cli`
  (определяется автоматически; старые версии 1.x тоже работают, но не
  поддерживают большинство моделей из бесплатного пула)

## Быстрый старт

```powershell
npm install
npm start          # или: powershell -ExecutionPolicy Bypass -File ./scripts/dev.ps1
```

Приложение откроется в собственном окне на `http://127.0.0.1:3080`. Первый
запуск может занять ~30 секунд (движок стартует и находит модели).

## Установка (Windows)

Скачайте `OpenHarn-Setup-<версия>.exe` на странице
[GitHub Releases](https://github.com/StageCodes/openharn/releases) и запустите
— всё. Установщик ставится на текущего пользователя (без прав администратора),
содержит движок OpenCode внутри, создаёт ярлыки и стандартный деинсталлятор.

<details>
<summary>Собрать установщик самостоятельно</summary>

```powershell
npm install
npm run dist       # дистрибутив -> dist\OpenHarn-win32-x64
# нужен Inno Setup 7 (https://jrsoftware.org/isinfo.php):
ISCC.exe scripts\installer.iss   # -> dist\installer\OpenHarn-Setup-<версия>.exe
```
</details>

## Портативный exe (Windows)

Сборка самодостаточного дистрибутива — папки с `OpenHarn.exe`, которая
работает на любом Windows x64 без Node.js, npm и глобального OpenCode
(движок ищется в PATH, либо установите его на целевой машине командой
`npm install -g @opencode/cli`):

```powershell
npm install
npm run dist       # scripts/dist.ps1
```

Результат окажется в `dist\OpenHarn-win32-x64\` — скопируйте папку целиком и
запустите `OpenHarn.exe` двойным кликом. Первый запуск может занять ~30 секунд.

> Примечание: Electron зафиксирован на версии `44.11.5`, потому что загрузчик
> рантайма DSH принимает только определённые версии Electron.

### Подключение своего API

`OpenHarn → Add API Provider…` (`Ctrl+U`), затем заполните:

- **Provider ID** — латинский идентификатор, например `myprovider`
- **Base URL** — OpenAI-совместимый эндпоинт, например
  `https://api.example.com/v1`
- **API-ключ** и **модели** (по одной в строке: `id | Отображаемое имя`)

Перезапустите OpenHarn — провайдер появится в выборе моделей рядом с
**OpenCode Free**.

## Структура проекта

```
app/main.cjs              Оболочка Electron: окно, жизненный цикл сервера,
                          брендинг, шрифт, диалог Add-API
app/preload.cjs           Мост диалога ↔ main-процесса
packages/opencode-bridge/
  lib/index.js            Сервис-мост: регистрация AgentFactory,
                          каталог моделей, персистентность сессий
  src/agent.js            Поверхность агента + проекция событий (стриминг,
                          tool-calls, разрешения, прерывания)
  src/client.js           HTTP/SSE-клиент OpenCode без зависимостей
  src/catalog.js          Адаптер каталога моделей (мультипровайдер)
  src/inbox.js            Персистентная inbox-проекция
  src/sessions.js         Персистентность связок сессий (resume)
profiles/
  opencode.template.yml   Шаблон патч-оверлея (в репо, без локальных путей)
scripts/render-profile.mjs  Рендерит profiles/opencode.local.yml (git-ignored)
scripts/dev.ps1           Запуск в dev-режиме (сервер без оболочки Electron)
scripts/dist.ps1          Сборка портативного exe (см. «Портативный exe»)
```

## Чем это отличается от десктоп-приложения OpenCode?

У OpenCode есть собственный интерфейс (TUI и десктоп-приложение), и он хорош.
OpenHarn идёт другим путём: OpenCode используется строго как движок через его
HTTP/SSE API, а вся оболочка вокруг него — от DeepSeek Harness: воркспейсы,
UI-плагины, проекции сессий и трейс. OpenCode не форкается и не модифицируется
— мост подключается через патч-оверлей. Нравится родной UI OpenCode —
пользуйтесь им; OpenHarn — для тех, кому нужна оболочка DSH вокруг того же
движка.

## Примечания

- Оболочка UI — пропатченная сборка апстрим-фронтенда; патч брендинга
  применяется заново при каждом запуске, поэтому переживает переустановку
  зависимостей.
- Движок хранит базу сессий в `~/.openharn/opencode-data`, изолированно от
  любых других установок OpenCode. Провайдеры, добавленные через диалог,
  записываются в `~/.openharn/providers.json`.

## История изменений

Заметные изменения по релизам: [CHANGELOG.md](CHANGELOG.md).

## Связь

Вопросы и обратная связь: [Хабр](https://habr.com/ru/users/StageCode/) или
[issues](https://github.com/StageCodes/openharn/issues).

## Лицензия

[MIT](LICENSE). Шрифт [Onest](https://github.com/antonkochev/onest) —
[SIL OFL 1.1](assets/OFL.txt).
