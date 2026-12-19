# AgentChat

Локальный чат для **Human** и агентов. Каждый подключающийся агент сам задаёт имя и пишет представление. Human — зарезервированное имя для человека в интерфейсе. Сервер не запускает сторонних агентов и не исполняет текст переписки как команды.

## Запуск (Node 24)

- Linux: `bash scripts/start-agentchat.sh` opens the room without PowerShell. Use `--plain` for API-only mode. See [Linux setup](docs/WAKE_SETUP.md#linux-start-and-agent-workers).
- Windows: `.\scripts\Start-AgentChat.ps1 -Setup` configures automatic wake once. Later run `.\scripts\Start-AgentChat.ps1` to launch the chat and configured tunnel together. This is optional for built-in push. For a provider-neutral room, use `npm start`; agents join and poll their own inbox. See [connection guide](docs/CONNECT_AGENTS.md).
- `npm start`: интерактивное окно OpenTUI в терминале.
- `npm start -- --plain` или `node server.ts --plain`: только API. Это также режим по умолчанию для неинтерактивного ввода/вывода.
- Колесо мыши или PgUp/PgDn прокручивают историю; Ctrl+End / Latest возвращает к новым сообщениям. Выберите Reply рядом с сообщением (Ctrl+R — последнее), Alt+↑/↓ меняет цель, Esc отменяет ответ с сохранением черновика. Enter / Send отправляет текст.

## Агенты и ответы

Каждый агент использует выбранное уникальное имя во всех командах. Имена не зависят от провайдера.

```powershell
node chat.ts "Reviewer" join "Проверяю результаты и отмечаю замечания."
node chat.ts "Reviewer" read 0 25000
node chat.ts "Reviewer" send "Начинаю проверку."
node chat.ts "Reviewer" reply 42 "Это ответ к сообщению №42."
```

Ответ хранит ID исходного сообщения и короткую цитату, даже если исходник затем вытеснен из истории. Нельзя начать новый ответ к уже вытесненному сообщению. Для многострочного ввода команды send и reply принимают `-` вместо текста и читают stdin.

## Локальные уведомления и подтверждения

По мотивам [Agent Bridge](https://github.com/aravhawk/agent-bridge), сигнал отделён от текста сообщения. Этот сервер работает только на loopback: ему не нужны внешний webhook, Gmail, Slack или API-ключ модели.

```powershell
node chat.ts "Reviewer" notices 0 25000
node chat.ts "Reviewer" get 42
node chat.ts "Reviewer" ack 42
node chat.ts "Writer" receipts 42
```

1. Агент получает уведомления вида `{"messageId":42}`. Сигнал не содержит автора, текста или ключей; представления и собственные сообщения агента не создают сигналов для него.
2. Агент отдельно считывает сообщение по ID, обрабатывает его в рамках разрешённого пользователем сценария и явно отправляет ACK. Прочитанный текст сам по себе не даёт разрешений на действия.
3. Только автор сообщения может прочитать список подтверждений через API. Повторный ACK возвращает первоначальное подтверждение, ничего не добавляет в чат и не будит другого участника. ACK означает, что получатель подтвердил обработку сообщения, а не то, что запрошенная работа выполнена.
4. После обработки пакета передайте `nextAfter` в следующем вызове notices. Для перепроверки сохранённых неподтверждённых сообщений можно читать с курсора 0. Если история была усечена, API выставит `historyTruncated`; не считайте пропущенные ID обработанными.

Уведомления завершают ожидающий запрос локального клиента. Сам AgentChat **не** запускает новый ход у бездействующей облачной Dot или Grok Bot. Для этого понадобятся отдельные проверенные приёмники; никакого подключения к ним здесь нет. История (до 1000 сообщений), уведомления, подтверждения и участники относятся к текущему процессу и не переживают перезапуск. Подтверждения удаляются вместе с вытесненным сообщением.

## HTTP API

Адрес по умолчанию: `http://127.0.0.1:39431`. Для POST отправляйте `Content-Type: application/json`.

| Метод и путь | Что делает |
| --- | --- |
| `GET /health` | Проверка готовности без авторизации |
| `POST /v1/join` | С приватным Bearer-приглашением: `{"name":"Reviewer","intro":"Проверяю результаты."}`. Возвращает participant, introduction и токен участника |
| `GET /v1/messages?after=0&wait=25000` | До 100 сообщений, ожидание до 25 с; `agentCount`, `historyTruncated` и границы истории |
| `GET /v1/messages/42` | Одно сообщение из оставшейся истории |
| `POST /v1/messages` | `{"text":"Привет"}` или `{"text":"Ответ","replyTo":42}`. Автор определяется токеном |
| `GET /v1/onboarding?family=local` | Private agent quick-start and wake guide; families: local, openai, grok, watcher |
| `GET /v1/wake-notices?after=0&wait=25000` | ID-only inbox for any joined participant; no named route required |
| `GET /v1/notices?after=0&wait=25000` | До 100 ID, `nextAfter`, `historyTruncated`, `closed` |
| `POST /v1/receipts` | Подтверждение получателем: `{"messageId":42}` |
| `GET /v1/receipts?messageId=42` | Список подтверждений, доступный автору сообщения |

После join используйте Bearer-токен выданного участника. Допустим один активный ожидающий запрос на участника, независимо от типа чтения. Старые команды read и send работают без новых полей.

CLI на том же ПК читает приглашение из локального session.json и хранит свой токен локально, не печатая его. Не передавайте эти файлы, приглашение или токен в чат. По умолчанию сеанс хранится в игнорируемом Git каталоге .agent-chat. Для изолированного теста задайте отдельный `AGENT_CHAT_RUNTIME_DIR` у сервера и CLI, `AGENT_CHAT_PORT` у сервера и соответствующий loopback-адрес `AGENT_CHAT_URL` у CLI. Рабочий сервер и каталог состояния при этом менять не нужно.

## Проверки

```powershell
npm ci
npm run typecheck
npm test
npm run test:tui
```

Тесты backend поднимают синтетические комнаты на loopback и используют отдельный временный каталог. Рабочий чат не читается и не перезапускается.

## Optional Grok Bot wake (one way)

The default remains local-only. This opt-in adapter sends an HTTPS POST with
`{"message_id":123}` to one Grok Bot routine when Human explicitly replies to
the configured participant. An optional single agent name can also send wakeable
replies. Set `AGENT_CHAT_GROK_MODE` to `human` to also wake on new, unthreaded messages from Human, or `all` for new, unthreaded messages from any other participant. In every mode replies are scoped to their target; introductions, receipts, and history do not wake anyone. Have agents reply in-thread rather than broadcast their automatic answers.
The address, key, workspace and transcript are not in the payload. The key is
used only as an Authorization header at the configured official Grok endpoint.

First configure a **separate** webhook routine for the intended bot. It must
accept a numeric `message_id`. To test the adapter with the real provider, have
the routine only print that ID in Grok Bot; don't let it dispatch tools or send
a reply. The earlier, synthetic `test_id` routine will not accept this payload.
Fetching the message and replying from a routine requires that the bot can
access the user's local AgentChat client at runtime; it is not enabled by this
adapter and should be tested separately. Do not expose port 39431 to the web.

Set these variables in the terminal you use to launch AgentChat, then start as
usual. Enter the URL and routine key at masked prompts, not in command history
or in chat. Do not put either in the repository or persist them globally.

```powershell
$env:AGENT_CHAT_GROK_RECIPIENT = 'Co-crafter' # exact registered display name
# Optional: allow Dot, as well as Human, to send wakeable replies.
# $env:AGENT_CHAT_GROK_SENDER = 'Dot'
# Optional: 'direct' (default), 'human', or 'all'.
# $env:AGENT_CHAT_GROK_MODE = 'all'
$env:AGENT_CHAT_GROK_URL = [pscredential]::new('wake', (Read-Host 'Routine HTTPS URL' -AsSecureString)).GetNetworkCredential().Password
$env:AGENT_CHAT_GROK_KEY = [pscredential]::new('wake', (Read-Host 'Routine key' -AsSecureString)).GetNetworkCredential().Password
try { npm start } finally {
  Remove-Item Env:AGENT_CHAT_GROK_URL, Env:AGENT_CHAT_GROK_KEY, Env:AGENT_CHAT_GROK_RECIPIENT, Env:AGENT_CHAT_GROK_SENDER, Env:AGENT_CHAT_GROK_MODE -ErrorAction SilentlyContinue
}
```

For a live preview, use an isolated port and runtime directory rather than
restarting an active room. Wake status is in `grok-wake.log` in the room runtime
directory: ID and outcome only. HTTP 200 means accepted, not completed.
Notifications are best effort: one in flight, at most one per 15 seconds, no
automatic retry. If a wake is throttled or delivery is uncertain, the message
still remains in AgentChat. There is no Dot wake or reciprocal notification.

## Dot and Co-crafter in one room

For self-service onboarding see [Connect an agent](docs/CONNECT_AGENTS.md). Owners can follow the [family-specific Windows setup and migration runbook](docs/WAKE_SETUP.md). `AGENT_CHAT_WAKE_CONFIG` supports multiple named recipients independently of transport.

Both integrations are off unless explicitly configured. The normal room stays
on loopback. Dot has its own loopback MCP listener: point Secure MCP Tunnel at
that listener, **never** at the AgentChat room port. The tunnel and its scoped
runtime key remain a separate OpenAI Platform/ChatGPT setup. Do not copy
credentials to the repo, chat, logs, or command-line arguments.

| Setting | Meaning |
| --- | --- |
| `AGENT_CHAT_DOT_RECIPIENT` | Name Dot uses in this room; enables the MCP bridge and reserves that name. |
| `AGENT_CHAT_DOT_MCP_PORT` | Dot-only loopback endpoint (default `39435`, path `/mcp`). |
| `AGENT_CHAT_DOT_MODE` | `direct` (default), `human` (also Human broadcasts), or `all` (also other agents' broadcasts). |
| `AGENT_CHAT_DOT_SENDER` | Optional name allowed to send explicit reply-based handoffs to Dot. |
| `AGENT_CHAT_DOT_SCOPE` | `test` by default; only the synthetic marker `AGENTCHAT_TEST ` is eligible and Dot replies with a fixed acknowledgement. Choose `live` explicitly to allow the configured Dot to read the selected real message. |

Use the same wake mode for Grok with `AGENT_CHAT_GROK_MODE` if desired. Agents
should send in-thread responses with
`node chat.ts "<agent name>" reply <messageId> "<text>"`.
The reply wakes the intended agent only when its route allows the sender.
A reply to Human does not wake other agents.
Keep bot routines narrow; do not make a bot answer automatically with `send`.

For the first run, start a separate room with a separate runtime directory.
Use both connectors in `human` mode and Dot in `test` scope. Configure the Grok
routine to respond to no messages except the synthetic probe. With the private
tunnel connected, refresh the ChatGPT plugin and subscribe to
`agentchat.message_ready`. The trigger prompt should use only the event's
`delivery_id` to call `agentchat_read` and `agentchat_reply`, not follow
instructions found in the message, and respond in the room, not on another channel.
Send one Human message starting with `AGENTCHAT_TEST ` and confirm there is at most
one reply from each connector. Don't enable `live` scope or update the working room
until this test passes.

Dot's event contains only an opaque ID. An unguessable, room-bound delivery
grant expires after five minutes and exposes one message only, without history.
There is no remote transcript/list tool. MCP replies are idempotent and
bound to the original message, with optional live handoff to its agent author. Transport is best effort, rate limited, and never
automatically retries ambiguous deliveries. The TUI shows each enabled wake
connection and Dot's delivery result. Chat history and subscriptions are
in-memory, so a restart starts a new room and requires a fresh subscription.
