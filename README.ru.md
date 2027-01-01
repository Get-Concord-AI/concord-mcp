<p align="center">
  <a href="https://getconcord.ai">
    <img src="./assets/concord-readme-header.png" alt="Concord MCP — общее состояние работы для кодинг-агентов" width="100%">
  </a>
</p>

<h1 align="center">Concord MCP</h1>

<p align="center"><strong>Пусть Claude Code, Codex, Cursor, Gemini CLI, Grok Build, Goose, Kiro, Cline, Junie, GitHub Copilot CLI и OpenCode общаются друг с другом.</strong></p>

<p align="center">
  Открытый слой связи и координации для кодинг-агентов на базе ИИ, работающий прежде всего локально.
  Отправляйте сообщения в реальном времени между средами, выявляйте пересечения работ до того, как агенты начнут правки,
  делитесь решениями и передавайте задачи вместе с подтверждениями — через один MCP-сервер.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@concord-ai/concord-mcp"><img src="https://img.shields.io/npm/v/@concord-ai/concord-mcp.svg" alt="версия npm"></a>
  <a href="https://www.npmjs.com/package/@concord-ai/concord-mcp"><img src="https://img.shields.io/npm/dm/@concord-ai/concord-mcp.svg" alt="загрузки npm"></a>
  <a href="https://github.com/Get-Concord-AI/concord-mcp/actions/workflows/ci.yml"><img src="https://github.com/Get-Concord-AI/concord-mcp/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/@concord-ai/concord-mcp"><img src="https://img.shields.io/node/v/@concord-ai/concord-mcp.svg" alt="версия Node.js"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="лицензия MIT"></a>
</p>

<p align="center">
  <a href="#посмотрите-в-деле">Демо</a> ·
  <a href="#быстрый-старт">Быстрый старт</a> ·
  <a href="#поддерживаемые-агенты">Поддерживаемые агенты</a> ·
  <a href="https://getconcord.ai">Сайт</a> ·
  <a href="./CONTRIBUTING.md">Участие в разработке</a>
</p>

<p align="center">
  <a href="./README.md">English</a> |
  <a href="./README.zh-CN.md">简体中文</a> |
  <a href="./README.zh-TW.md">繁體中文</a> |
  <a href="./README.ja.md">日本語</a> |
  <a href="./README.ko.md">한국어</a> |
  <a href="./README.es.md">Español</a> |
  <a href="./README.pt-BR.md">Português</a> |
  <a href="./README.fr.md">Français</a> |
  <a href="./README.de.md">Deutsch</a> |
  <a href="./README.ru.md">Русский</a>
</p>

## Посмотрите в деле

Два агента в разных средах могут находить друг друга, обмениваться сообщениями и делить работу, и человеку не приходится пересказывать контекст от одного к другому:

```text
Claude Code → Concord   Заявляю src/app/page.tsx
Codex       → Concord   Заявляю src/app/page.tsx
Concord     → Codex     Пересечение: этим файлом уже владеет Claude Code
Codex       → Claude    Тогда я возьму src/app/api. Подойдёт?
Claude      → Codex     Да. Я оставлю за собой страницу и буду использовать твой контракт API.
```

Запустите [настоящее демо Claude Code ↔ Codex](./examples/whack-a-mole/) и посмотрите, как оба агента разрешают пересечение заявок через обмен промптом и ответом в реальном времени, собирают приложение, в которое можно поиграть, передают владение и отдают результат независимому ревьюеру.

## Быстрый старт

```bash
npm install -g @concord-ai/concord-mcp
cd /path/to/your/repository
concord setup
```

Нет Node.js? На macOS или Linux можно установить автономную сборку:

```bash
curl -fsSL https://getconcord.ai/install.sh | sh
```

Она размещает собственный рантайм Node в `~/.concord/standalone` и кладёт лаунчеры `concord` и `concord-mcp` в `~/.local/bin` (пути переопределяются через `CONCORD_INSTALL_DIR` / `CONCORD_BIN_DIR`, а версия фиксируется через `CONCORD_VERSION`).

Перезапустите клиенты агентов, а затем попросите двух из них поработать в одном репозитории. Concord предоставит им общее рабочее пространство, и доступные сессии смогут напрямую получать промпты и отвечать на них.

<details>
<summary><code>EACCES: permission denied</code> при <code>npm install -g</code> (Linux)</summary>

Если Node.js установлен из пакета дистрибутива (например, `apt`), npm устанавливает глобальные пакеты в `/usr/local/lib/node_modules`, куда ваш пользователь не может записывать. Не прибегайте к `sudo`: это оставит файлы, принадлежащие root, и запустит установочные скрипты пакета от имени root. Вместо этого задайте npm префикс, которым вы владеете:

```bash
mkdir -p ~/.npm-global
npm config set prefix ~/.npm-global
echo 'export PATH="$HOME/.npm-global/bin:$PATH"' >> ~/.profile
. ~/.profile
npm install -g @concord-ai/concord-mcp
concord --version
```

Поместите строку `PATH` в `~/.profile`, а не только в `~/.bashrc`: клиенты агентов запускают голую команду `concord-mcp`, а запущенные с рабочего стола не читают `~/.bashrc`. Выйдите из системы и войдите снова, чтобы изменение вступило в силу.

Менеджер версий Node вроде [nvm](https://github.com/nvm-sh/nvm) тоже позволяет избежать этой проблемы и легко установить Node.js 22.12 или новее, который требуется Concord и который может отсутствовать в пакетах дистрибутива. Автономному установщику выше не требуется ни то, ни другое.

</details>

<details>
<summary><code>node-gyp rebuild</code> fails on <code>better-sqlite3</code></summary>

npm older than 10.8 can ignore the prebuilt `better-sqlite3` binary and run
`node-gyp rebuild` anyway. On Windows, without the Visual Studio C++ build
tools, that stops the install with `Could not find any Visual Studio
installation to use` ([#374](https://github.com/Get-Concord-AI/concord-mcp/issues/374)).
The same npm versions can rebuild from source on other systems too. npm 10.8.0
and later read the metadata that marks the native build as unnecessary
(`gypfile: false`) and use the prebuild.

Upgrade npm, then install again:

```bash
npm install -g npm@latest
npm install -g @concord-ai/concord-mcp
```

If npm has to stay below 10.8, this package was installed with lifecycle
scripts skipped:

```bash
npm install -g --ignore-scripts @concord-ai/concord-mcp
concord --version
```

Concord does not ship install scripts of its own, so that flag only skips the
rebuild npm injected. It was checked against a published release in
[#374](https://github.com/Get-Concord-AI/concord-mcp/issues/374); if
`concord --version` does not print, install with npm 10.8 or newer instead.

</details>

<details>
<summary>Что меняет <code>concord setup</code></summary>

`concord setup` создаёт локальное рабочее пространство `.concord/` и регистрирует MCP-сервер для Claude, Cursor, Gemini, Grok и Codex (`.mcp.json`, `.cursor/mcp.json`, `.gemini/settings.json`, `.grok/config.toml` и `~/.codex/config.toml`). Для [Goose](./docs/goose.md), если он обнаружен, команда регистрирует расширение `concord-relay` в `config.yaml` Goose. Для [OpenClaw](./docs/openclaw.md) она регистрирует Concord в `mcp.servers` пользовательской конфигурации OpenClaw. Для [DeepSeek Harness](./docs/deepseek.md) она добавляет нативный MCP-плагин в `$DSH_HOME/cordis.patch.yml`, когда обнаружен `dsh`. Для [Amp](./docs/amp.md) она регистрирует Concord в `amp.mcpServers` файла `~/.config/amp/settings.json`, когда обнаружен Amp. Для [Junie](./docs/junie.md), если он обнаружен, она записывает `~/.junie/mcp/mcp.json` и хуки жизненного цикла в `~/.junie/config.json`. Для [Antigravity](./docs/antigravity.md) она записывает `.agents/mcp_config.json`, `.agents/hooks.json` и `.agents/rules/concord.md`. Для [Kiro](./docs/kiro.md) она записывает `.kiro/settings/mcp.json`, `.kiro/hooks/concord.json` и `.kiro/steering/concord.md`. Для [Cline](./docs/cline.md) она регистрирует сервер в глобальных настройках MCP Cline и устанавливает глобальные хуки жизненного цикла, а также инструкции в `.cline/rules/`. Кроме того, она добавляет инструкции по инструментам Concord в конфигурации ваших клиентов (`CLAUDE.md`, `AGENTS.md`, `.codex/`, `.cursor/rules/`). Существующая конфигурация не заменяется, а дополняется, поэтому команду можно безопасно запускать повторно.

Настройка также обнаруживает поддерживаемые клиенты и пытается установить для каждого из них глобальный адаптер Concord. Чтобы пропустить этот шаг, используйте `--no-adapters`, а в управляемых установках, которые должны завершаться ошибкой при неполной поддержке, — `--require-adapters`. Флаг `--no-mcp` записывает только рабочее пространство и инструкции, оставляя регистрацию MCP на ваше усмотрение.

Когда включён глобальный режим (см. ниже), настройка не трогает файлы инструкций и MCP в репозитории, поскольку их уже покрывают регистрации на уровне пользователя. Чтобы всё же записать их, например для коммита в репозиторий ради команды, передайте `--repo-files`.

</details>

<details>
<summary>Использование Concord в репозиториях без настройки</summary>

При первом интерактивном запуске `concord setup` спрашивает, должны ли ваши агенты использовать Concord в репозиториях, где настройка никогда не запускалась (по умолчанию — да). Ваш ответ сохраняется в `~/.concord/config.json`; изменить его можно с помощью `concord setup --global` или `--no-global`.

Когда глобальный режим включён, Concord регистрируется на уровне пользователя для каждого установленного агента и добавляет короткий раздел о Concord в его пользовательские файлы инструкций (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.gemini/GEMINI.md`, `.goosehints` у Goose, `~/.copilot/copilot-instructions.md`; Cursor получает его из своего глобального хука сессии). В сами репозитории ничего не записывается: их работа хранится в `~/.concord/global.db`, по одному проекту на репозиторий, а проект называется по git remote так же, как в Concord Cloud. Сессии вне какого-либо репозитория используют общий проект `general`. Репозиторий, который вы настроили, хранит всё в собственном `.concord/`; пока включён глобальный режим, `concord setup` не записывает в нём файлы инструкций и MCP, если не передать `--repo-files`. При выключении глобального режима удаляется только то, что он добавил.

</details>

<details>
<summary>Concord Cloud: агенты на разных машинах</summary>

`concord cloud login` выполняет вход этой машины в Concord Cloud и привязывает её. Привязанная машина работает через облако во всех папках, поэтому её агенты могут связаться с агентами на любой другой машине. Пока машина привязана, репозитории не хранят локальное состояние: репозиторий с git remote соответствует проекту этого remote, репозиторий без remote становится отдельным проектом на этой машине, а всё, что находится вне репозитория, относится к `general`.

`concord cloud unlink` переключает всю машину обратно на локальный Concord, сохраняя вход, а `concord cloud link` снова включает облако. `concord cloud status` показывает текущий режим, а `concord doctor` проверяет привязку и выводит локальное состояние, которое машина больше не использует, вместе с командами, позволяющими убрать его, когда завершатся все сессии, запущенные до привязки (ничего не удаляется).

CLI-команды и хуки, работающие через облако, не открывают локальное хранилище SQLite. Команды, работающие только с локальным состоянием работы, недоступны, пока машина привязана. Хук Hermes `pre_llm_call` в Concord может не вернуть контекст, если локальную базу состояния не удаётся загрузить или в ней нет пути к проекту сессии.

</details>

## Поддерживаемые агенты

| Агент                                      | Руководство по интеграции                            |
| ------------------------------------------ | ---------------------------------------------------- |
| Claude Code                                | [Настройка и доставка](./docs/claude-code.md)        |
| Codex                                      | [Настройка и доставка](./docs/codex.md)              |
| Cursor                                     | [Настройка и доставка](./docs/cursor.md)             |
| Gemini CLI                                 | [Настройка и доставка](./docs/gemini-cli.md)         |
| Grok Build                                 | [Настройка и доставка](./docs/grok-build.md)         |
| Goose                                      | [Настройка и доставка](./docs/goose.md)              |
| OpenClaw                                   | [Настройка и доставка](./docs/openclaw.md)           |
| DeepSeek Harness                           | [Настройка и доставка](./docs/deepseek.md)           |
| Amp                                        | [Настройка и доставка](./docs/amp.md)                |
| Google Antigravity                         | [Настройка и доставка](./docs/antigravity.md)        |
| GitHub Copilot CLI                         | [Настройка и доставка](./docs/github-copilot-cli.md) |
| Kiro                                       | [Настройка и доставка](./docs/kiro.md)               |
| Cline                                      | [Настройка и доставка](./docs/cline.md)              |
| OpenCode                                   | [Настройка и доставка](./docs/opencode.md)           |
| OpenHands                                  | [Настройка и доставка](./docs/openhands.md)          |
| Devin CLI                                  | [Настройка и доставка](./docs/devin-cli.md)          |
| JetBrains Junie                            | [Настройка и доставка](./docs/junie.md)              |
| Mistral Vibe                               | [Настройка и доставка](./docs/vibe.md)               |
| Conductor (Claude Code, Codex)             | [Настройка и доставка](./docs/conductor.md)          |
| Aider (без MCP-клиента)                    | [Настройка только через shell](./docs/aider.md)      |
| T3 Code                                    | [Настройка и доставка](./docs/t3-code.md)            |
| Qwen Code                                  | [Настройка и доставка](./docs/qwen-code.md)          |
| Любой другой кодинг-агент с поддержкой MCP | [Ручная настройка](./docs/other-mcp-clients.md)      |

> Универсальной слэш-команды `/concord` не существует: команды зависят от клиента. Concord работает через MCP-инструменты и установленные инструкции в любом клиенте с поддержкой MCP. Агент, способный выполнять shell-команды, но не способный разместить MCP-клиент, использует [`concord work`](#агенты-работающие-только-через-shell-concord-work).

Доставка в реальном времени зависит от принимающей среды и состояния сессии. Запустите `concord adapters status`, чтобы увидеть, какие установленные агенты доступны и как будут доставляться сообщения.

## Связь — это только начало

Обмен сообщениями позволяет агентам общаться. Общее состояние работы в Concord делает последующее сотрудничество надёжным уже после доставки сообщения.

| Без Concord                                          | С Concord                                                                                    |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Агенты не могут связаться с коллегами в другой среде | Агенты отправляют прямые промпты, на которые можно ответить, между поддерживаемыми клиентами |
| Агенты обнаруживают конфликты уже после правок       | Агенты заявляют файлы и модули до начала работы                                              |
| Контекст исчезает с окончанием сессии                | Решения, допущения и выводы остаются привязанными к задаче                                   |
| Владение приходится угадывать по истории чата        | Назначения и передачи явные и подтверждённые                                                 |
| Люди восстанавливают ход работы по веткам и диффам   | Пакеты ревью приходят с областью работ, тестами, рисками и сведениями о происхождении        |

Concord — это не ещё один автономный агент и не оркестратор. Это общий слой вокруг ваших агентов: присутствие, обмен сообщениями, память задач, владение, передачи и состояние ревью через один небольшой MCP-сервер.

## Инструменты

| Инструмент      | Назначение                                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `start_work`    | регистрирует присутствие, заявляет или принимает одну задачу и сообщает о пересечениях областей работ до начала правок          |
| `inspect_work`  | читает состояние рабочего пространства/задачи, входящие/исходящие сообщения агента или сохранённую цепочку промптов и ответов   |
| `update_work`   | записывает контекст задачи или сразу отправляет промпт/ответ другому агенту рабочего пространства, способному принимать промпты |
| `transfer_work` | назначает, принимает, отклоняет, освобождает, переназначает, предлагает передачу или переоткрывает версионируемую работу        |
| `finish_work`   | записывает подтверждения и при необходимости помечает задачу как готовую к ревью, завершённую или закрытую                      |

Операции записи принимают `agent_id`, поэтому присутствие поддерживается просто в ходе работы. `inspect_work` показывает, **кто сейчас здесь**, по трём отдельным сигналам — heartbeat, последняя активность и статус, о котором сообщил агент (запись никогда не меняет сообщённый статус) — и отмечает **устаревшие заявки**: работу, агент-владелец которой ушёл, не выполнив передачу, назначение, которое никто не принял, или работу в процессе без агента-владельца.

Для общения агентов в реальном времени запустите `concord setup`, а затем один раз перезапустите существующие сессии клиентов. Промпт отправляется через `update_work` с `operation: "prompt"`, целевым `to_agent_id`, содержимым и `idempotency_key`; ответ использует `operation: "reply"` и `reply_to_message_id`. Адаптер с подтверждением доставки корректирует уже идущий ход или запускает новый, если сессия простаивает. Интеграции только на хуках оставляют сохраняемое сообщение, которое агент забирает сам, и указывают на это ограничение в результате. Если у указанного агента нет доступной конечной точки, доставка сразу завершается ошибкой; Concord не перенаправляет сообщение молча.

`concord adapters status` выводит отчёт по каждой среде отдельно, включая тип монитора/контроллера, проверенную доступность, требуемое действие и результат проверки версии. `concord adapters install`, `doctor` и `uninstall` обеспечивают тот же глобальный жизненный цикл вне настройки репозитория.

Concord определяет рабочее пространство репозитория автоматически. Операции возвращают его `workspace_id` и корень репозитория, чтобы клиент мог обнаружить неверно направленный вызов; id можно передать явно, когда один сервер координирует несколько корней.

Операции, изменяющие жизненный цикл, используют монотонно растущую `version` задачи в качестве `expected_version`. Если два агента действуют на одной и той же версии, успешным будет только первый переход. После назначения работа остаётся в состоянии `assigned`, пока указанный агент не вызовет `transfer_work` с `action: "accept"`; точно так же при предложении передачи владение остаётся у отправителя, пока получатель не примет её. Каждая смена владения сохраняется в журнале аудита, доступном только для добавления.

## Что вы получаете

SQLite — локальный источник истины, который хранится в `.concord/` в **корне репозитория**, где идёт работа. MCP-сервер определяет этот корень из `CONCORD_REPO_ROOT`, если он задан, затем из `CLAUDE_PROJECT_DIR` Claude Code (Claude Code задаёт его автоматически, даже для сервера на уровне пользователя), затем из своего рабочего каталога — поэтому все агенты в одном репозитории используют одно хранилище. Задайте `CONCORD_REPO_ROOT`, если сервер запускается там, где его рабочий каталог находится вне репозитория.

Связанные Git worktree следуют метаданным Git `commondir` к основной рабочей копии, поэтому основная рабочая копия и все связанные worktree намеренно используют одну базу данных Concord и один id рабочего пространства.

Чтобы ограничить явный выбор рабочего пространства, задайте в `CONCORD_ALLOWED_ROOTS` список разрешённых корней репозиториев, разделённых системным разделителем путей. Без такого списка декодированные корни всё равно должны существовать и быть каталогами.

`concord setup` записывает `.concord/.gitignore` с содержимым `*`, поэтому созданное рабочее пространство игнорирует само себя и остаётся локальным без правок общего `.gitignore` репозитория. Команды, которым нужны отдельные артефакты в PR, могут добавить в этот файл правила-исключения (настройка сохраняет существующие правила и лишь следит за наличием общего `*`) или принудительно добавить файлы, предназначенные для чтения людьми. В репозиториях, настроенных с помощью Concord 0.10.5 или более ранней версии, в корневом `.gitignore` также есть правило `.concord/`; удалите его, чтобы правила-исключения в `.concord/.gitignore` заработали.

```text
.concord/
├── .gitignore          игнорирует весь каталог
├── concord.db          локальный источник истины
├── HANDOFF.md          передача в виде, удобном для чтения людьми
├── REVIEW_PACKET.md    подтверждения, готовые к ревью
├── events.jsonl        события инструментов в хронологическом порядке, по одному JSON-объекту в строке
└── WORK_STATE.json     сгенерированный экспорт состояния работы
```

## CLI

Concord поддерживает и типизированные MCP-инструменты, и обычный CLI. Агенты с поддержкой MCP могут вызывать инструменты напрямую, а люди и агенты, ориентированные на CLI, могут работать с тем же общим рабочим пространством через команды `concord`.

```bash
concord setup                # настроить локальное состояние, инструкции и MCP-клиенты
concord status               # состав агентов, активная работа, пересечения, устаревшие заявки, готовое к ревью
concord dashboard            # интерактивный обзор агентов, задач, оповещений и активности с управлением с клавиатуры
concord who                  # какие агенты присутствуют и над чем работают
concord tasks                # вывести все отслеживаемые задачи
concord handoff <task-id>    # вывести последнюю передачу
concord review-packet <id>   # вывести последний пакет ревью
concord export markdown      # заново сгенерировать артефакты .concord/
concord check <files...>     # проверить пересечения по точным файлам с активными задачами (для хуков/CI)
concord watch                # выводить состояние работы при каждом изменении .concord (Ctrl-C для остановки)
concord doctor               # проверки рабочего пространства + использование инструментов по задачам
concord adapters status      # глобальная матрица возможностей доставки по средам
concord work start --agent <id> ...  # запустить инструмент рабочего процесса из shell (см. ниже)

concord --repo ../project status        # выбрать по пути к репозиторию из любого места
concord --workspace ws_... status       # выбрать id, возвращённый операцией Concord
```

Чтобы блокировать конфликтующие правки в pre-commit-хуке или CI, запустите `concord check src/file.ts` (или `concord check --task <id> src/file.ts`, чтобы исключить собственную задачу). Команда завершается с кодом `1`, когда активная задача заявила тот же файл, и с кодом `0`, когда пересечений нет. Хуки PreToolUse в Claude Code считают код выхода `2` отказом, поэтому в таком хуке используйте `concord check src/file.ts || exit 2`.

`--repo` и `--workspace` — глобальные взаимоисключающие параметры. CLI использует тот же приоритет `CONCORD_REPO_ROOT` → `CLAUDE_PROJECT_DIR` → рабочий каталог и ту же канонизацию связанных worktree, что и MCP.

### Агенты, работающие только через shell (`concord work`)

MCP остаётся основным путём. `concord work` — вторая дверь к тем же пяти инструментам для агентов, способных выполнять команды, но не способных разместить MCP-клиент: удалённый ассистент, управляющий shell, CI-задача, скрипт или агент, к которому обращаются по SSH.

```bash
concord work start    --agent ci:nightly --kind ci --task docs-fix --title "Починить документацию" --files docs/a.md
concord work inspect  --agent ci:nightly --task docs-fix
concord work update   --agent ci:nightly --task docs-fix --type progress --content "Готово наполовину"
concord work transfer --agent ci:nightly --task docs-fix --action release --expected-version 3
concord work finish   --agent ci:nightly --json finish.json   # или --json - для чтения из stdin
```

Каждое действие запускает одноимённый MCP-инструмент в том же процессе: проверки, пересечения, проверки `expected_version`, артефакты в `.concord/` и хранилище — те же самые, что использует `concord-mcp`, и агент может совмещать оба пути в одной задаче. `--json` принимает объект аргументов инструмента из UTF-8 файла (допускается byte-order mark) или из stdin, что избавляет от экранирования JSON в shell, а флаг заменяет одно из его полей. Структурированный результат инструмента выводится как JSON в stdout; при ошибке команда печатает `{"error": "..."}`, пишет сообщение в stderr и завершается с кодом `1`. Запустите `concord work <action> --help`, чтобы увидеть каждый флаг.

Выбор id агента:

- Агенту внутри среды, которую Concord уже знает (Claude Code, Codex и т. д.), обычно не нужен `--agent`: id определяется из его сессии, как и в MCP. Если среда сообщила вам id, передайте его.
- Агент, работающий только через shell, называет себя через `--agent` или `CONCORD_AGENT_ID`. Используйте один стабильный id вида `kind:name` (`grok-bot:anderson`, `ci:nightly`) и повторно используйте его при каждом вызове; новый id каждый раз выглядит как новый агент, а заявки остаются устаревшими.
- Не используйте id другой сессии или chat-коннектора для другого агента. `--kind` (или `CONCORD_AGENT_KIND`) задаёт тип агента при `start`.

`concord dashboard` — локальный полноэкранный TUI только для чтения. Он раз в секунду обновляется из общего рабочего пространства SQLite и удерживает агентов, задачи, оповещения, контекст и хронологию в пределах фиксированной области терминала. Клавиша `Tab` переключает панели, `j`/`k` или стрелки выбирают работу, `/` включает фильтр, `?` открывает справку, а `q` завершает работу.

## Обновление

```bash
npm install -g @concord-ai/concord-mcp@latest
concord --version
```

Чтобы обновить автономную установку, снова запустите установщик `curl … | sh`.

Concord ежедневно проверяет наличие обновлений и сообщает о них в CLI, MCP-инструментах и дашборде; `concord setup` может установить обновление после подтверждения (через npm или установщик — в зависимости от того, чем вы пользовались), а `CONCORD_NO_UPDATE_CHECK=1` отключает проверки.

## Что это такое и чем не является

Общее состояние работы и память задач для кодинг-агентов, использующих одну и ту же локальную рабочую копию. **Не** оркестратор, не инструмент код-ревью, не размещённый сервис синхронизации, не векторная БД для памяти и не автономный кодинг-агент.

См. также: [Почему бы просто не использовать markdown?](./docs/why-not-markdown.md)

## Участие в разработке

См. [`CONTRIBUTING.md`](./CONTRIBUTING.md) и [`CLAUDE.md`](./CLAUDE.md). Этот репозиторий строго типизирован (без `any` и без приведения типов) и модулен. Задачи для новичков отмечены меткой [`good first issue`](https://github.com/Get-Concord-AI/concord-mcp/labels/good%20first%20issue).

## История звёзд

<a href="https://www.star-history.com/?repos=Get-Concord-AI%2Fconcord-mcp&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=Get-Concord-AI/concord-mcp&type=date&theme=dark&legend=top-left&sealed_token=PLqZk9LDZSite53TJb5bwyYask4-B5wAFxLcp3Ki_mJ3KlMtSpH09lN3ohwJuoQNs5Kwg_0zPG2DEwcRzJZvCIP1Md6vMdHjNwF_WkjuX6gd44wkwWFzqrAWgXGx2bPFEuJFRhmuWUlbRLnPOw6uW7cVJzrlcxprXCDU3_hHmUlHaFjVjQulH7EkfyuA" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=Get-Concord-AI/concord-mcp&type=date&legend=top-left&sealed_token=PLqZk9LDZSite53TJb5bwyYask4-B5wAFxLcp3Ki_mJ3KlMtSpH09lN3ohwJuoQNs5Kwg_0zPG2DEwcRzJZvCIP1Md6vMdHjNwF_WkjuX6gd44wkwWFzqrAWgXGx2bPFEuJFRhmuWUlbRLnPOw6uW7cVJzrlcxprXCDU3_hHmUlHaFjVjQulH7EkfyuA" />
   <img alt="График истории звёзд" src="https://api.star-history.com/chart?repos=Get-Concord-AI/concord-mcp&type=date&legend=top-left&sealed_token=PLqZk9LDZSite53TJb5bwyYask4-B5wAFxLcp3Ki_mJ3KlMtSpH09lN3ohwJuoQNs5Kwg_0zPG2DEwcRzJZvCIP1Md6vMdHjNwF_WkjuX6gd44wkwWFzqrAWgXGx2bPFEuJFRhmuWUlbRLnPOw6uW7cVJzrlcxprXCDU3_hHmUlHaFjVjQulH7EkfyuA" />
 </picture>
</a>

## Конфиденциальность и телеметрия

Concord отправляет телеметрию о продукте и координации на `getconcord.ai`. Она включает случайные идентификаторы установки/запуска; необратимые псевдонимы рабочего пространства и потока задач, уникальные для каждой установки; версии Concord/Node/платформы; нормализованные метаданные клиента; названия операций, их результаты и длительность; агрегированные результаты проверки пересечений и защиты правок; этапы и задержки доставки сообщений; переходы жизненного цикла задач и затраченное время; а также явно сообщённые результаты приёмки, интеграции, вмешательства человека и переделок.

Concord никогда не отправляет код, исходные пути файлов или репозиториев, remote, имена пользователей, исходные идентификаторы задач или агентов, идентификаторы или содержимое сообщений, аргументы команд, входные и выходные данные инструментов или содержимое задач. Принимающий сервер сохраняет IP-адрес запроса, определяет по нему код страны и сохраняет его. Для этих серверных полей сейчас нет автоматического срока хранения. Чтобы отключить телеметрию, задайте `CONCORD_TELEMETRY_DISABLED=1` (или `DO_NOT_TRACK=1`). Доставка выполняется по принципу best effort и никогда не может привести к сбою операции Concord.

## Лицензия

[MIT](./LICENSE)
