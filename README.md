# WhatsApp Auto

A private, local Windows workspace for WhatsApp, with a clean Thai interface, a REST API and persistent scheduled messages. One Node process uses Fastify 5 to serve both the UI and API. Tailwind CSS is compiled locally; there is no CDN, separate frontend service, database, Docker requirement or cloud account.

## Start in three steps

1. Extract `WhatsAppAuto-1.0.5-win-x64.zip` into a normal writable folder. **Extract everything first**; do not run from inside the ZIP. The release already contains Node 24.20.0, compiled CSS and runtime dependencies. No Node installation, terminal or build is required.
2. Double-click **Start.cmd**. Open [the local workspace](http://127.0.0.1:4318). Create a local password of at least 12 characters. The launcher starts a hidden process; closing the browser does not stop it.
3. Click **เปิดพื้นที่สาธิต**. Add a sample destination from **ผู้ติดต่อและกลุ่ม**, then try **ส่งข้อความ** or **งานอัตโนมัติ**. Demo messages never leave this application.

Use **Stop.cmd** to stop the app, **Status.cmd** to check it, **Install-Background.cmd** to register startup at Windows sign-in, and **Uninstall-Background.cmd** to remove that registration. Installation is per Windows user and does not install a Windows service. Start the app separately after installation. A company policy may block Task Scheduler registration; the app still works through Start.cmd. Background registration points to the extracted folder: reinstall it after moving the folder.

Automatic connection is **off by default**. To resume unattended after Windows sign-in, first pair manually and verify the expected live account, then enable **เชื่อมต่อบัญชีเดิมอัตโนมัติเมื่อเปิดแอป** in Settings and install background startup. On subsequent process starts, only that previously confirmed, signed linked session may reconnect; enabled jobs can send once it is connected. The app never starts unattended pairing or shows a QR during automatic resume. Missing, expired, logged-out or mismatched credentials disable automatic resume and require manual Connect/pairing. No fallback to demo occurs.

Clicking **Disconnect**, resetting the local session, or changing mode/account **disables automatic resume**. Stop.cmd/process shutdown preserves an existing opt-in so the next start can resume. To stop future unattended sends, pause jobs or use Disconnect before stopping. With automatic resume off, manually click Connect after each restart.

## Features

- Password-protected Thai UI with desktop/mobile layouts and an in-app beginner guide.
- Separate demo and live destinations, messages, contacts and jobs.
- QR linked-device connection, expected account check, default-off automatic resume of a confirmed existing session, bounded reconnect attempts, local session reset, participating groups and synced/observed contacts.
- Read captured text and attachment metadata, send text or a document up to 10 MB.
- Optional allowlisted ChatBot replies through same-machine Ollama or Claude, with local text-file knowledge retrieval, reply caching, cooldown and duplicate protection.
- A destination allowlist, one-time/interval/daily schedules, IANA timezones and template preview.
- Latest-file jobs: choose 1–10 newest documents, optionally from the newest matching file’s calendar day in the job timezone; frozen batch recovery and per-item receipts. Latest UTF-8 TXT can instead become message text. Thai Buddhist-year captions include `Ai สรุปงาน <date.format(DD.MM.BB)>`.
- Observed pairing age, a qualified 10-day maintenance warning and an optional explicitly allowed WhatsApp notification. Legacy session age remains unknown; reconnect does not reset it. See [session age](docs/SESSION-AGE.md).
- Templates from fixed text, newly observed incoming WhatsApp text, or an allowlisted public HTTPS JSON endpoint.
- Atomic JSON persistence, single-process data lock, global send serialization, durable request IDs and a conservative unknown-outcome policy.
- Browser session isolation from REST bearer authentication, token reveal/rotation with password confirmation, password change, local data export and message clearing.
- Copyable PowerShell/HTTP/JSON examples with a prompted target or explicit current-mode approved contact/group, masked token prompt and UTF-8 Thai message support. Copying does not send.

## Connect a real account

1. Use a dedicated test account and an explicitly approved test recipient first.
2. In **ตั้งค่า**, select live mode and enter the expected account. Version 1.0.5 accepts a Thai 10-digit mobile number beginning `06`, `08` or `09`, or an international number with an optional leading `+`. The app stores canonical international digits: Thai `09…` becomes `669…`, never `6609…`. Other international country numbers retain their country code; unsupported local formats are rejected. Save. Changing to a different canonical account disconnects and pauses jobs; equivalent formatting does not invalidate a confirmed session.
3. Open **เชื่อมต่อ WhatsApp**, click Connect, then use WhatsApp on the phone → Linked devices → Link a device → scan the QR. The QR is private and expires/refreshes with WhatsApp.
4. After connection, refresh groups and allow only the intended recipient. A full phone address book is not available: contacts are only those synced or observed. Group listing contains participating groups the provider can retrieve.
5. Send a unique, synthetic text; check the destination on the phone. Then send a synthetic document. Follow [live acceptance](docs/LIVE-ACCEPTANCE.md) before enabling real schedules.

This app uses **Baileys 7.0.0-rc14**, an unofficial WhatsApp linked-device library, not the official Meta Cloud API. It is a release candidate and protocol changes can break it. Account restrictions and WhatsApp terms apply. Meta offers official business messaging APIs, including a Groups API with eligibility/access constraints; those APIs are a different integration and are not implemented here. This app is not affiliated with WhatsApp or Meta.

## Local ChatBot with Ollama

1. Install and start Ollama on the same Windows computer as WhatsApp Auto. Pull at least one chat model, for example `ollama pull qwen3:8b`.
2. Open **Settings → ChatBot** (the *default* AI shared by every chat), choose **Ollama · AI local ในเครื่อง**, keep `http://127.0.0.1:11434`. The installed models load automatically into a dropdown (click **โหลดรายการโมเดลใหม่** to refresh). OCR/embedding models are labelled as unsuitable for chat, and the best installed general chat model (for example `qwen3:8b`) is marked ★ and preselected when none is saved yet.
3. Switch the bot on **per chat**: open **Inbox (กล่องข้อความ)**, pick the group or contact and press *ตั้งค่า ChatBot ของแชทนี้* (or use the *ตั้งค่า ChatBot ของแชท…* dropdown for chats that have no message yet). Turning a chat on also allows it as a destination. Nothing is answered until you do this.
4. Optionally set system rules and knowledge folders. Knowledge indexing reads bounded UTF-8 `.txt`, `.md`, `.csv` and `.json` files locally; only matching chunks are included in the prompt sent to the selected provider. With Ollama, that request remains on the same computer.
5. Save the settings and tick the master switch *เปิดใช้ ChatBot*. Test in demo mode first. For live mode, WhatsApp must remain connected and Ollama must remain running.

The Ollama URL is restricted to loopback (`127.0.0.1`, `localhost` or `::1`) with plain local HTTP. Remote/LAN Ollama servers are intentionally refused. The model list comes from Ollama `GET /api/tags`; answers use non-streaming `POST /api/chat`. Changing provider, Ollama URL/model, rules or knowledge content produces a distinct/cleared answer cache. ChatBot is single-turn: the current incoming message plus retrieved knowledge is sent to the model, not the preceding WhatsApp conversation.

**Claude (cloud AI) instead of Ollama.** The API key is account-wide: in **Settings → ChatBot** paste it and press *บันทึกคีย์*. Then choose *Claude* either as the default AI there or for individual chats (below), with a model (suggestions: `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-opus-5-5`, `claude-fable-5-2`; empty = the default model). Nothing is configured through environment variables. The key is stored in `state.json` inside the app's private data folder on this computer (plain text, owner-only file permissions where the OS supports them), is write-only in the UI (only the last 4 characters are shown), is never part of the settings, `/api/state` or the export, and is sent only to `api.anthropic.com` in the `x-api-key` header. Claude cannot be selected before a key is saved, and removing the key switches the ChatBot off. With Claude the text sent to the bot (and, for the follow-up check, the group messages and summary PDF text) leaves this computer; with Ollama it never does. Changing the model starts a fresh answer cache.

**Settings are per chat (Inbox → ตั้งค่า ChatBot ของแชทนี้).** Every group and contact has its own bot settings, because each group works differently:
- *On/off* for that chat. A chat that was never configured is never answered, and the master switch in Settings turns everything off at once.
- *Who may talk to the bot* (groups): the phone numbers (e.g. `0812345678`, `+66 81 234 5678`, or a WhatsApp LID; you can add them from the group's member list) of the people allowed to use it. In a group the bot replies only when **both** hold: the sender is on that group's list **and** the message **@mentions the number linked to WhatsApp Auto** (*ต้อง Tag / @ เบอร์ของบัญชีนี้*, on by default; the number is shown in the panel). Others, or messages without the tag, are ignored; a group with nobody listed is never answered. The mention is removed from the text before it reaches the AI. Private chats need neither list nor tag.
- *Which AI*: *use the default*, *Ollama* (local) with its own model, *Claude* (cloud) with its own model, or *none*. So one group can use a local model while another uses the cloud.
- *Prompt* for that chat (blank = the default prompt from Settings), with the prompt builder and test button described below.
- *Knowledge folders* for that chat: the chat answers from the shared folders in Settings **plus its own folders**, and never sees another chat's folders (so one group can use its own price list or documents). Browsers cannot pick a folder on your computer, so type or paste the full path; *ตรวจโฟลเดอร์* checks that it exists and how many `.txt`/`.md`/`.csv`/`.json` files it holds without indexing anything.
- *Follow-up check* (groups) with its own phrases, time window, reply limit and summary folder.

Settings saved by earlier versions (one global allow-list, global sender list and follow-up options) are converted automatically into per-chat settings the first time the app starts. The Settings page now holds only the master switch and the defaults shared by all chats (default AI, Ollama URL/timeout, Claude key, default prompt, shared knowledge folders, cooldown, cache, reply length) plus a list of the chats that have the bot.


**Daily follow-up check (ติดตามงานค้างในกลุ่ม).** Optional, off by default, configured per group in the chat's settings panel. When a listed person tags the account and writes a configured phrase (default `ไม่มีงานค้าง`, e.g. “@bot ผมไม่มีงานค้างนะครับ”), the bot reads the group's messages from the last N hours (default 24), asks the selected AI which questions and tasks addressed to the listed people or the account owner have not been answered yet, and then **replies in the group straight away, with no approval step**: one summary that quote-replies to the message that started the check, plus a short quote-reply on each unanswered message (at most *reply เตือนรายข้อความสูงสุดต่อครั้ง*, default 10; 0 = summary only). An allowed member or the owner quote-replying to a message always counts as answered, even if the AI disagrees. Messages are sent through the normal serialized, idempotent send lane, with 1.5 s between them. If you set a **summary folder**, the newest `.pdf` in it is read as text and given to the AI as background about previous task status (use *ทดสอบอ่าน PDF ล่าสุด* to check it; scanned/image-only PDFs have no text). A failed or unparsable AI answer posts nothing.

*Learning from mistakes.* Every check is kept under *ประวัติการตรวจล่าสุด* with the exact prompt the AI saw, its raw answer, every request it found with its verdict, which items were dropped because someone quote-replied, which could not be quoted (no sender data) and which were skipped by the reply limit. Press *ตรวจถูกต้อง* or *ตรวจผิด* (with a short note) to record your verdict; audit data is kept for the newest 20 checks and for any check you rated. Use these records to decide whether to change the prompt, the model (e.g. a larger local model, or a cloud provider later) or the reply limit. While this feature is on, messages of the ticked groups (including the owner's and the bot's own) are kept in the private `chatbot-cache.sqlite` on this computer and deleted after 4 days; private chats are never logged. Small local models can miss or misjudge requests, and because replies are posted automatically in front of the group, start with a small test group.

**Prompt.** The default prompt lives in Settings and each chat can override it. *ตัวช่วยสร้าง prompt* builds a Thai system prompt from the business name, role (shop / support / booking / general), tone, language, ending particle, fallback sentence and a list of forbidden behaviour; you can edit the result (max 8000 characters). The app always appends fixed WhatsApp-format and anti-prompt-injection rules. The **ทดสอบ prompt** button sends a sample message to the selected AI with the unsaved form values and shows the reply; it never sends anything to WhatsApp and does not read the knowledge folders. Small local models can still invent facts that are not in the prompt, so put prices, hours and policies in a knowledge folder and keep the rule *do not guess*.

Incoming WhatsApp text is captured by the Baileys adapter, then the ChatBot filters out own messages, history, media-only items, chats that were not switched on, and, in groups, senders who are not listed or did not tag the account. Accepted messages enter a bounded FIFO queue. The selected AI creates a reply, and the reply is submitted through the same serialized/idempotent send lane used by other WhatsApp sends. A provider error or timeout sends nothing and is not automatically retried.

If version 1.0.1 reported an account mismatch after a Thai local number was entered, correct the expected setting to `66` plus the number without its first `0` (no `+` in 1.0.1), save and try Connect again **before deleting/unlinking the session**. Version 1.0.5 normalizes saved settings on startup without deleting credentials. It never converts a legacy local-number “confirmation” into trusted identity. A different or unverifiable account remains blocked; check the actual phone account if canonical formatting does not resolve it. The adapter uses exact phone-number JID fields, not numeric LID identifiers or suffix matches.

## Schedule behavior

Create/edit a task in **งานอัตโนมัติ**. New tasks are paused unless the enabled checkbox is selected. Choose:

| Source | Behavior |
| --- | --- |
| Fixed text | Sends the template as written. `{{now}}` inserts an ISO UTC timestamp. |
| Incoming WhatsApp | `{{data}}` contains newly captured, non-history, non-own incoming text from the selected source JID. New/edited tasks start from the current receive sequence. Source and target must differ. At most the earliest 20 messages fitting the 16,000-character output limit are consumed per run. Equal timestamps are handled by persisted receive sequence. No media forwarding occurs; attachment names appear as metadata. |
| JSON API | Fetches a public HTTPS JSON URL. Add its exact hostname in settings first. `{{data}}` renders JSON; `{{json.total}}` or nested own-property paths render a field. Oversized output fails before submission. No arbitrary code, request headers, redirects, local network requests or authentication secrets in URLs are supported. |
| Latest file | Selects up to 1–10 newest matching files, defaulting to the newest matching modification day in the job timezone. Sends each as a separate document with caption; 10 MB each, 50 MB batch. Preview lists shortfall and already-recorded versions. See [latest-file guide](docs/LATEST-FILE.md). |
| Latest TXT as text | Reads the newest stable `.txt`, strict UTF-8 up to 64 KiB. Inserts literal content into `{{data}}`; output must fit 16,000 characters. No document attachment or silent truncation. |

Draft preview uses currently stored messages for an example; saving a new/edited inbox task starts with **future** incoming messages. Retention is bounded (default 500 messages across modes); input removed by retention, manual clearing or disconnected periods cannot be processed. Use a suitable retention and interval for the expected volume. The inbox feature is a convenience summary, not a durable message broker or complete WhatsApp archive.

Interval schedules run after the chosen number of minutes; daily schedules use the job's IANA timezone. One-time input in the UI uses the computer's local timezone and is stored as UTC. Missed intervals are coalesced into one run after the process and provider return. No burst of all missed runs occurs. While disconnected/connecting, tasks wait without using their retry budget or advancing their due slot. Once connected, other preparation failures retry after 1 and 2 minutes, then pause after the third failure. The application never retries a provider submission automatically.

| Result | Meaning and action |
| --- | --- |
| `simulated` | A demo operation, stored locally only. |
| `submitted` | Baileys returned a message ID. This is **not** confirmation that the recipient received or read it. Delivery/read updates may later be observed while connected. |
| `unknown` | Timeout, provider error or interrupted process before the result was saved. Inspect WhatsApp and the recipient before deciding whether to create a **new** request. Affected scheduled jobs pause. No automatic replay occurs. |
| `preparation_failed` | No provider call was made; check connection, allowlist, JSON source, size or storage. |
| `not_submitted` | The connection disappeared before provider invocation. No send was attempted; the job keeps its original slot/cursor for a safe later preparation. An identical API send key may be retried. |

Idempotency prevents the app from replaying a saved request key, including after restart; it cannot provide exactly-once delivery across WhatsApp and a local filesystem. Do not delete/edit the ledger to “retry.” A crash between committing an attempt and invoking the provider can conservatively produce `unknown` even if nothing was sent.

## Private data and maintenance

Default state is `%LOCALAPPDATA%\WhatsAppAuto`, separate from the extracted app. The launcher restricts the folder ACL to the current user, SYSTEM and administrators. State and linked-device credentials are plaintext protected by the local account/Windows disk security; they are not encrypted by this app. Other programs running as the same user are outside this trust boundary.

| Path in private folder | Purpose |
| --- | --- |
| `state.json` | Settings, password hash, API token, destination allowlists, jobs, run ledger, contacts and captured messages. |
| `auth\` | Baileys linked-device credentials. Never share or publish. |
| `outbox\` | Private frozen multi-file payloads retained until batch completion/cancel. Include in secure full-folder backups. |
| `instance.lock` | Prevents two app processes using one state folder. A stale lock is checked against its recorded PID. |
| `launcher.json` | Launcher process ownership and port. |
| `startup.log`, `error.log` | Minimal startup diagnostics. No message content, QR, password or API token is intentionally logged. |

Version 1.0.5 preserves previous settings, jobs and receipt history with additive fields. Old file jobs default to one file and retain their previous behavior. A pending batch must be explicitly continued or canceled before editing/deleting its job. Stop the old version before starting the new one with the same private directory; update background registration if the extracted path changes.

Before upgrading or backing up, stop the app. Back up the **entire private directory** to a secure location, then extract the new app separately. Do not run two versions against one directory. Export JSON from the UI contains message content and metadata but excludes the password hash, token and linked-device credentials; it is an inspection export, not a restorable backup. The current-mode export and UI show at most 300 recent runs/messages. The full idempotency ledger stays in private state and has a safety cap of 10,000 attempts. At that cap, sending stops; use a separately planned secure archival/migration before continued operation. No destructive ledger-reset button is provided.

Changing the browser password invalidates sessions. Restart also invalidates browser sessions. An API token remains valid until rotated. Forgotten password recovery requires stopping the app and restoring a known secure backup or starting a new private data directory; there is no insecure default/recovery password. A fresh directory requires pairing again and does not inherit old idempotency protection.

Deleting the local session pauses all jobs; also unlink this device in the WhatsApp phone app. Deleting local files alone does not necessarily unlink it on the phone. Uninstall background startup and stop the app before deleting the extracted application. Private data is deliberately retained until you choose to remove it.

## Continuous deployment to a Windows PC

A push to `main` that passes build, test and audit is packaged and installed on a self-hosted GitHub Actions runner by `scripts/deploy.ps1`, into `%USERPROFILE%\Apps\WhatsAppAuto`. If the new version does not become ready, the previous one is restored. Use this only with a **private** repository: anyone who can change `main` can run code on that PC.

One-time setup on the PC:

1. Stop any app started from another folder (**Stop.cmd** there).
2. GitHub repository → Settings → Actions → Runners → New self-hosted runner → Windows. Follow the shown commands, add the label `whatsapp-auto`, and answer **N** to running as a service.
3. Keep `run.cmd` running under the same Windows user (for example, put a shortcut to it in `shell:startup`).
4. Settings → Secrets and variables → Actions → Variables: add `DEPLOY_ENABLED` = `true`.

A restart does not reconnect WhatsApp unless automatic reconnection is enabled in Settings, and a send interrupted by a deployment is recorded as `unknown`.

## Developer workflow

```powershell
npm ci
npm run build
npx playwright install chromium
npm test
npm start
```

Node 24.x is required. `npm run build` compiles local Tailwind CSS; `npm start` uses the same one-process server as the release. While editing, `npm run watch` (or double-click **Watch.cmd** in a source checkout) rebuilds on every save in `public\`; refresh the browser to see the change. No Vite development server is needed. **No environment variable is needed to use the app**: every setting, including the Claude API key and model, is entered on the Settings page. The two variables below are optional developer overrides only (testing in an isolated folder or on another port); the Windows launcher and the `.cmd` files never require them:

```powershell
$env:WAA_DATA_DIR = 'C:\MyPrivateTest\WhatsAppAuto'
$env:WAA_PORT = '4319'
npm start
```

The Windows launcher supports `-DataDirectory`, `-Port`, `-NoBrowser`, and `-Action Start|Stop|Status|Install|Uninstall` through `scripts/manage.ps1`. Default `.cmd` files use port 4318. Port collisions fail without altering the existing service. Open the app as `127.0.0.1`, not `localhost`, because Host/Origin checks are exact. Do not proxy or expose it to a LAN/public network.

`npm run release` creates a clean portable stage and ZIP in `release\`, installs only locked production dependencies without install scripts, validates the official Node ZIP SHA256, includes the Node license and file-hash manifest. An existing stage/ZIP is not overwritten. It does not install background tasks, connect WhatsApp, run migrations, publish or upload anything.

See [API](docs/API.md), [architecture and tests](docs/ARCHITECTURE.md), [troubleshooting](docs/TROUBLESHOOTING.md), [live acceptance](docs/LIVE-ACCEPTANCE.md), and [third-party notices](THIRD-PARTY-NOTICES.md).
