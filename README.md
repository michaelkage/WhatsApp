# WhatsApp Control Workspace

A private control panel for a WhatsApp account, built with Baileys, Fastify, Neon PostgreSQL and a separate React PWA. AI is one capability alongside message history, per-chat automation rules, scheduled operations and multi-device dashboard access. New chats default to **DRAFT_ONLY**: suggestions are saved for approval and never sent automatically. **AUTO_REPLY** must be enabled per chat.

## Conversation workspace

The open conversation keeps its chat header and tool tabs in a compact, persistent toolbar. Scrolling long message histories moves only the conversation body; the exit-to-chats control and conversation tools remain available. Saved history can be fetched in cursor-based pages without repeatedly loading the newest 200 messages. On smaller screens, an open conversation uses the full screen so returning to the chat list never requires scrolling back to the top.

## Architecture

### Code organization

Backend HTTP handlers are grouped by feature: `routes/system.ts`, `routes/connection.ts`, `routes/conversations.ts`, `routes/automation.ts` and `routes/intelligence.ts`. `routes/index.ts` now only wires health checks, authentication and those route groups. The dashboard keeps workspace-level state in `App.tsx`; message contracts are shared from `frontend/src/types/messages.ts`, and photo/sticker viewing plus voice-note playback live in `frontend/src/components/MessageMedia.tsx`.


- `backend/`: Node.js 22+, TypeScript, Fastify and Baileys. API route registration lives in `backend/src/routes/index.ts`; authentication and device-session lifecycle are isolated in `backend/src/routes/auth.ts`.
- `frontend/`: React/Vite control dashboard, built as an installable Progressive Web App (PWA).
- `backend/src/whatsapp/send-policy.ts` is the shared policy gate for manual, AI-suggested, automatic and scheduled outbound messages.
- GitHub Pages hosts the dashboard at [michaelkage.github.io/WhatsApp](https://michaelkage.github.io/WhatsApp/); the app itself is at [michaelkage.github.io/WhatsApp/app](https://michaelkage.github.io/WhatsApp/app/).
- Render hosts only the API. Neon PostgreSQL stores Baileys credentials, messages, chat rules and AI outputs.
- Vercel AI SDK adapters support Google, OpenAI and Anthropic.
- WhatsApp credentials and Signal keys are stored in Neon. No Baileys auth files are written to disk.
- Media retrieval keeps the WhatsApp download authenticated behind the device-session guard, limits concurrent downloads to two, and enforces per-type size caps before returning bytes. Failures are logged by safe stage (`payload_decode`, `whatsapp_download_start`, `whatsapp_stream_read`, `response_build`, or `response_send`) without logging message IDs, chat identifiers, media keys or bearer tokens. This makes real sticker failures distinguishable from missing browser authorization and incomplete saved metadata.
- Incoming live WhatsApp events are first written to a PostgreSQL-backed durable queue before processing. Queue writes retry transient database failures with bounded backoff before reporting a dropped event. Workers claim jobs with PostgreSQL row locking, retry processing failures, recover stale in-progress jobs after restarts, and retain failed jobs for protected manual recovery. Workers claim jobs with PostgreSQL row locking, retry transient failures with backoff, recover stale in-progress jobs after restarts, and retain failed jobs for protected manual recovery. WhatsApp protobuf timestamps are normalized safely; malformed timestamps are recorded using receive time and excluded from automation. Completed queue records are pruned after seven days; failed records after 30 days. Messages are deduplicated by WhatsApp message ID, searchable in the dashboard history, and retained for seven days by default (configurable from 1 to 3650 days). Opening a conversation sends real WhatsApp read receipts only when that privacy setting is enabled; the active conversation is checked periodically so newly arriving messages are marked read too. Muted chats are excluded from new AI drafts, automatic group summaries, daily digests, global message history, summary feeds and global activity; they remain available in the Muted management filter. Group automatic summaries are opt-in per group: new groups default to off, and the “Auto summaries” control enables both message-threshold summaries and inclusion in the consolidated daily digest. Manual summaries always recap the latest 120 saved messages, even when those messages were already included in an automatic summary or daily digest. Each conversation also has an Ask AI tool that answers questions directly from up to 80 recent saved messages without requiring a summary; questions and answers stay scoped to that one chat. Summary cards provide a shortcut into the same chat assistant. Status auto-viewing has both a master switch (off on fresh installs) and a per-contact allowlist; only explicitly selected contacts are eligible, and the master switch can pause all status views without losing selections.
- Group metadata is used to resolve participant display names and determine whether the linked account can send in admin-only announcement groups. Unverified group permissions default to read-only until refreshed.
- The dashboard can be opened on multiple devices using the same private backend URL. The backend API key is exchanged for a random browser/device session token with a rolling 30-day inactivity expiry; authenticated use refreshes that expiry at most once every five minutes, so an actively used device stays signed in. Only the token's SHA-256 hash is stored server-side, and access can be revoked from the Devices panel. The WhatsApp session itself remains one linked companion-device session.
- AI calls run through `backend/src/ai/runner.ts`: concurrency is bounded, each attempt has a deadline, transient rate-limit/server/network failures receive one retry, and an explicitly configured fallback provider can take over. The actual provider/model used is recorded with generated outputs. Prompt context is bounded and treated as untrusted data. Selected and configured fallback provider keys are validated at startup.

## Guided self-hosting setup

The dashboard login screen includes a setup guide for new installations.

1. Choose **Neon** or **Supabase** as the PostgreSQL provider.
2. Create a project in that provider's dashboard.
3. Deploy this repository's Render Blueprint. Render creates the API service and generates `APP_API_KEY` and `CRON_SECRET`.
4. Add the provider's PostgreSQL connection string to Render as `DATABASE_URL`.
   - Neon: use the pooled connection string (the hostname contains `-pooler`).
   - Supabase: use the Session Pooler connection string on port 5432.
5. Add the selected AI provider key, deploy, then enter the Render service URL and `APP_API_KEY` in the dashboard.

The backend uses the standard Node PostgreSQL driver, so both Neon and Supabase PostgreSQL connection strings are supported. The Render Blueprint configures the API service; it does not silently create a Neon or Supabase project in your name. Users sign in to those providers and approve creation in their own accounts. Database migrations run automatically at backend startup and are safe to repeat.

**Important:** Render is the application host, not the database in this setup. Neon or Supabase stores the WhatsApp session and application data. A Render Postgres database is a separate alternative, but is not needed when using either provider above.

## Local setup

1. Create a Neon or Supabase PostgreSQL project and copy its pooled/session-pooler connection string into `backend/.env` as `DATABASE_URL`.
2. Copy the root `.env.example` to `backend/.env`. Set long random values for `APP_API_KEY` and `CRON_SECRET`; configure the API key for your selected AI provider.
3. Install dependencies and apply the versioned SQL migrations:

   ```bash
   cd backend
   npm install
   npm run db:setup
   npm run dev
   ```

4. In another terminal:

   ```bash
   cd frontend
   npm install
   # optional: set VITE_BACKEND_URL=http://localhost:3000 in frontend/.env
   npm run dev
   ```

5. Open the Vite URL, enter the backend URL and `APP_API_KEY`, then choose **Phone number** in the connection panel. Enter the WhatsApp number in international format and request a code. In WhatsApp on that same phone, open Settings → Linked Devices → Link a Device → Link with phone number instead, then enter the code. QR pairing remains available as an alternative.

## GitHub Pages dashboard / PWA

The dashboard is built into `docs/app/` and deployed by `.github/workflows/pages.yml` whenever code is pushed to `main`.

- Site: `https://michaelkage.github.io/WhatsApp/`
- Installable dashboard: `https://michaelkage.github.io/WhatsApp/app/`
- On Android, open the dashboard in Chrome and use **Install app** when it appears (or Chrome menu → Install app / Add to Home screen).
- On iOS, open in Safari and use Share → Add to Home Screen.
- The service worker caches only the app shell and same-origin static assets, and falls back to the last cached app shell after a short navigation timeout. Versioned shell caches are cleaned up when an update activates; open dashboards are notified and show a refresh control instead of silently replacing the page. API calls, WhatsApp content, drafts, credentials and other private responses are never cached for offline use. The API client uses `cache: no-store`, and the backend marks private API responses `Cache-Control: private, no-store`. When offline, the dashboard shows a connection banner and blocks outbound actions instead of queuing messages for later delivery.
- GitHub Pages is public hosting. The dashboard still requires your private backend URL and API key; never put Neon or AI provider secrets in frontend code or GitHub Pages variables.

The Pages build does not need a backend URL baked into it. Enter the Render API URL and generated `APP_API_KEY` in the dashboard login screen.

## Dashboard performance and multi-device behavior

Dashboard status, chat-list and digest refreshes run every 30 seconds while the page is visible. Recovery monitoring polls the bounded inbound-event endpoint every four seconds only while visible; date-range recovery anchors a WhatsApp history request at a saved message after the selected end date; the start date is recorded for tracking but cannot constrain what WhatsApp returns. Polling pauses in background tabs and resumes immediately when the tab becomes visible or the network returns. A single in-flight refresh guard prevents slow API responses from stacking duplicate refresh work. Each dashboard device keeps its own authenticated browser session, and the Devices panel can revoke other sessions without signing out the current one.

- `GET /health/live` is a process-only liveness check. `/health` and `/health/ready` both verify a live PostgreSQL query and return HTTP 503 when the database is unavailable; Render's configured `/health` probe therefore detects database outages instead of reporting a false healthy state.

## Render backend deployment

The root `render.yaml` defines one Free web service:

- Root directory: `backend`
- Runtime: Node.js 22
- Region: Ohio (near the selected Neon database region)
- Build: `npm install --include=dev && npm run build`
- Start: `npm run db:setup && npm start` (versioned migrations run before startup; V8 heap capped at 160 MB)
- Health check: `/health`
- Frontend CORS origin: `https://michaelkage.github.io`

The Blueprint generates `APP_API_KEY` and `CRON_SECRET`. Database migrations run automatically before the API starts. Supply these required values in the Render service Environment page before expecting the backend to work:

- `DATABASE_URL`: Neon pooled connection string.
- `GOOGLE_GENERATIVE_AI_API_KEY`: Google AI Studio API key (or configure the provider you selected).

The backend will not be able to generate AI replies until a valid provider key is configured. Do not paste secrets into GitHub files or public Pages settings.

## Uptime and scheduled summaries

- Add the backend `/health` URL to UptimeRobot with a 10-minute interval. The response includes the WhatsApp connection state.
- Add a daily cron job (for example, cron-job.org) calling `POST https://YOUR-BACKEND/api/cron/daily-digest` once per day.
- Add a second cron job calling `POST https://YOUR-BACKEND/api/cron/dispatch` every minute to send due scheduled messages. Both endpoints require the `x-cron-secret: YOUR_CRON_SECRET` header.
- Add request header `x-cron-secret: YOUR_CRON_SECRET`.
- The daily endpoint creates one consolidated report from the last 24 hours across unmuted groups marked **Digest on**, including groups with at least five unsummarized messages, then prunes messages outside the configured retention window (seven days by default). Muting a group pauses both threshold summaries and future digest inclusion; unmuting allows new processing to resume. The dispatch endpoint sends due scheduled messages and retries dispatches left in a sending state for more than five minutes.

**Hosting limit:** Render Free services can spin down. Periodic health checks may reduce idle spin-down, but do not guarantee an always-on WhatsApp WebSocket. A Render restart interrupts the connection briefly; reconnect is automatic after ordinary disconnects. The V8 heap cap is not a guarantee of total process RSS.

## AI providers

Set `AI_PROVIDER` to `google`, `openai` or `anthropic`, set `AI_MODEL`, and provide the matching API key. The default is Gemini 3.5 Flash-Lite. Optional resilience: set `AI_FALLBACK_PROVIDER` and `AI_FALLBACK_MODEL` to a different provider/model and supply that provider's API key. The fallback is used only after transient primary-provider failures; its model is never guessed. Leave both fallback settings blank to keep a single-provider setup. The runner retries a transient primary failure once before switching providers, and records which provider/model actually generated the result.

## API

All endpoints except `GET /health`, `GET /health/ready` and the cron endpoints require `Authorization: Bearer APP_API_KEY`.

- `GET /health` (process liveness)
- `GET /health/ready` (database readiness; returns HTTP 503 when PostgreSQL cannot answer)
- `POST /api/auth/session` (exchange the backend bootstrap key for a random 30-day device token; only a SHA-256 hash is stored server-side)
- `GET /api/auth/sessions` and `DELETE /api/auth/sessions/:id` (list and revoke connected dashboard devices)
- `GET /api/data/export` (private JSON export; excludes WhatsApp credentials, media download keys and original media files)
- `POST /api/data/clear` (requires `CLEAR_LOCAL_WORKSPACE`; clears local app data but preserves the linked WhatsApp session)
- `GET /api/operations/queue` (protected queue counts and age, PostgreSQL pool usage, process memory and connection diagnostics; shown in the dashboard System panel)
- `GET /api/operations/queue/failed` (recent retained failed ingestion jobs)\n- `GET /api/operations/inbound/recent?limit=30` (recent inbound processing events for the live monitor)\n- `POST /api/recovery/range` (request older history using a selected conversation and date-range anchor; WhatsApp controls what it supplies)
- `GET /api/operations/outbound/uncertain` (outbound sends whose WhatsApp delivery result needs manual confirmation)
- `POST /api/operations/queue/:id/retry` (retry a retained failed ingestion job)
- `GET /api/whatsapp/status`
- `GET /api/whatsapp/avatar` (on-demand profile picture for the linked WhatsApp account)
- `GET /api/privacy/settings` / `PATCH /api/privacy/settings` (status-view master switch, automatic read receipts and message retention)
- `GET /api/status-watchers` / `PATCH /api/status-watchers/:jid` (selected direct-contact status allowlist)
- `GET /api/chats/:jid/permissions` (refresh group send permission and participant names)
- `POST /api/whatsapp/connect`
- `POST /api/whatsapp/pair-code` (waits for Baileys pairing readiness; does not require scanning a QR code)
- `POST /api/whatsapp/logout`
- `POST /api/ai/test`
- `GET /api/messages?q=search&limit=120&before=ISO&beforeId=ID` (indexed fuzzy/substring search with stable keyset pagination)
- `GET /api/chats`
- `PATCH /api/chats/:jid`
- `POST /api/chats/:jid/read`
- `GET /api/chats/:jid/messages?q=search&limit=200` (messages scoped to one conversation)
- `GET /api/chats/:jid/media?limit=60&type=IMAGE` (private, cursor-paginated media gallery)
- `GET /api/chats/:jid/insights?days=7` (group activity and participant contribution counts)
- `GET /api/chats/:jid/avatar` (on-demand WhatsApp group profile picture)
- `POST /api/chats/:jid/messages` (send a manually written text message, optionally quoting a message ID; requires an `Idempotency-Key` header)
- `POST /api/chats/:jid/messages/:messageId/generate-reply` (generate a contextual reply draft for an incoming direct message)
- `DELETE /api/chats/:jid/messages/:messageId` (delete for me or, for your own messages, request delete for everyone)
- `DELETE /api/chats/:jid/cleanup` (remove only this app's local chat data; never changes WhatsApp)
- `POST /api/chats/:jid/summarize`
- `GET /api/outputs?type=DRAFT&status=PENDING&q=search`
- `GET /api/digests`
- `GET /api/scheduled-messages`
- `POST /api/scheduled-messages`
- `PATCH /api/scheduled-messages/:id` (edit a message that is still scheduled)
- `PATCH /api/scheduled-messages/:id/cancel`
- `GET /api/automation-rules`
- `POST /api/automation-rules`
- `PATCH /api/automation-rules/:id`
- `POST /api/automation-rules/preview` (dry-run rule matching; never sends)
- `GET /api/automation-rules/:id/runs` (rule execution history)
- `DELETE /api/automation-rules/:id`
- `GET /api/outputs?type=DRAFT&status=PENDING` (only drafts triggered by incoming messages)
- `POST /api/outputs/:id/send` (idempotent approved-reply delivery)
- `POST /api/outputs/:id/regenerate`
- `POST /api/outputs/:id/dismiss`
- `GET /api/activity`
- `POST /api/cron/daily-digest`
- `POST /api/cron/dispatch`

## Source layout

The backend route entry point is intentionally small: `backend/src/routes/index.ts` installs the health checks, authentication hook and feature route modules. Route handlers are grouped by responsibility in `system.ts`, `connection.ts`, `conversations.ts`, `automation.ts` and `intelligence.ts`. WhatsApp connection/session lifecycle, inbound message processing and outbound delivery remain isolated under `backend/src/whatsapp/`.

The dashboard root in `frontend/src/App.tsx` owns workspace navigation and cross-screen state. Shared message types live in `frontend/src/types/messages.ts`, while media playback and the photo/sticker viewer are isolated in `frontend/src/components/MessageMedia.tsx`. Other self-contained screens remain under `frontend/src/components/`.

## Product direction

The product is a WhatsApp control workspace, not an AI-only chatbot. The default landing view is the WhatsApp conversation list. Chat rows show only the contact/group name, last-message preview, time and unread count; messages, replies, summaries, activity, rules and settings are shown only after opening that chat. Sending a manually written message is available in the conversation composer. Suggested replies are restricted to incoming messages. Group profile pictures are loaded on demand when a group is opened. Chat cleanup deletes that conversation and its linked local records (including queued scheduled messages) from this app database only; it never deletes or modifies the WhatsApp conversation. Historical consolidated daily digests remain as generated reports. The login screen includes a guided Neon/Supabase + Render setup flow; the Render Blueprint configures the API, while users create their own database project. The intended feature set is grouped into independent tools:

- **Connection:** phone-number pairing, QR fallback, session status and recovery.
- **Message history:** searchable text archive with a seven-day default retention window, configurable per backend/account from the Privacy controls.
- **Automation:** per-chat draft, auto-reply and ignore settings; durable scheduled messages; keyword-triggered reply drafts that require approval; and a cron dispatcher.
- **Intelligence:** AI drafts, provider choice and group summaries.
- **Access:** responsive PWA that can be opened from multiple browsers/devices using the same private credentials. Team accounts and role-based access are future work.

Scheduled messages use a durable PostgreSQL queue and an external cron dispatcher, not browser timers or in-memory jobs. Configure the dispatcher cron at one-minute intervals. Every manual send, approved AI reply, automatic reply and scheduled send also receives a durable outbound-delivery record with an idempotency key. Repeated requests with the same key return the recorded result instead of sending twice. If the WhatsApp call or process ends with an unknown result, the message is marked **Uncertain** and is never automatically resent; check the WhatsApp conversation before taking action. The System status panel lists these messages. Successful send receipts are retained for 30 days; uncertain records remain visible for operator review. Keyword rules only create drafts for individual chats; they do not bypass the normal approval flow. Multiple dashboard devices do not mean multiple independent Baileys sessions; one backend owns the linked WhatsApp companion session.

## Search, automation and data indexes

The database uses PostgreSQL trigram indexes for message text, sender names, chat names and AI output text. Global message search supports substring and fuzzy matching, stable timestamp/id cursors and muted-chat exclusion. Media browsing uses a chat/type/time index and loads bounded pages instead of expanding the full message history.

## Safety and operational notes

- The listener stores WhatsApp history batches and refreshes chat metadata through app-state sync for already-linked sessions. Historical messages are stored as context but never trigger AI replies. Draft endpoints and the dashboard exclude messages sent by the account owner; direct manual sending remains available in each conversation. Live reply generation ignores status broadcasts, messages from the account owner, non-text messages and messages older than two minutes.
- Summaries can be requested from any conversation, including direct chats and groups. Holding a chat in the inbox opens a recap preview without marking it read; the user chooses whether to mark it viewed or leave it unread. Recaps use Overview, Discussion, People & Contributions and Follow-ups, avoid decorative Markdown, and report the number of messages included.
- Group summaries can still include text messages from the owner.
- `IGNORE` stores eligible text messages for context/summary but never generates a reply.
- Group messages are stored and summarized, but the assistant never generates or sends group replies. The API also rejects attempts to enable group auto-reply or send old group drafts.
- Groups configured as announcements are checked against the linked account's participant role. Non-admin members cannot use the composer or schedule messages there; the backend checks permissions again before each send.
- Automatic replies send only after an explicit per-chat `AUTO_REPLY` setting.
- Baileys is an unofficial WhatsApp Web client. Use it in accordance with WhatsApp's terms; unofficial clients can be restricted. This project is intended for a personal account.
- Keep AI prompts and message content private. Never put Neon or AI provider keys in the frontend.

### Recurrence, conditional rules, reactions and media previews

- Scheduled messages can repeat daily, weekly or monthly. The dispatcher advances the next run only after a confirmed successful send; a pre-submit failure is surfaced as failed, while an interrupted or ambiguous send is marked uncertain and is not automatically repeated.
- Individual-chat keyword rules support contains, exact-message and starts-with matching, optional case sensitivity, sender-name conditions, explicit priority (0–1000), and cooldowns (up to 24 hours). Higher-priority matches win; ties use creation order. Matching creates drafts for approval only. Rule previews are read-only, execution history is retained, and group reply automation remains disabled.
- Scheduled recurring messages advance to the next future occurrence after a delayed dispatch; the system does not burst-send every missed recurrence after an outage. Scheduled messages can be edited while still pending.
- Group insights show recent participant contributions and daily activity without changing summary preferences. Group summaries remain opt-in and muted groups remain excluded.
- Media gallery pages load only when opened, with cursor pagination. Media binaries are still retrieved on demand and held only in memory for the response.
- Hold a message on touch devices or right-click on desktop to open its actions: direct reply, contextual AI reply for incoming one-to-one messages, reactions, Delete for me, and Delete for everyone on your own messages. Swipe a message to the right to reply, just like WhatsApp. The reaction picker offers a larger emoji grid, shows your selected reaction, and lets you remove it. Reactions are sent directly without an AI call, saved per reacting WhatsApp account, and displayed as grouped emoji chips beneath the original message. Reaction changes and removals from other participants are mirrored from WhatsApp events. Consecutive messages from one sender are visually grouped, local-day separators divide the timeline, and quoted replies show the original sender and message preview. Tap a quoted preview to jump to the original message; if it is outside the loaded timeline, the app retrieves that exact message first and briefly highlights it.
- The conversation composer supports real quoted replies; the outgoing WhatsApp message references the selected original message. Incoming and outgoing quoted-message snapshots are retained so reply bubbles remain readable even when the original message is outside the loaded timeline.
- Media messages retain only a small WhatsApp media envelope (download key/path) and optional compact thumbnail; original binary files are fetched from WhatsApp on demand, bounded by media-type size limits and a two-download concurrency cap, and held only in memory for the response. Original files are never copied into the database or filesystem. Responses are private, marked no-store and protected against content-type sniffing.
- The connection panel shows the linked WhatsApp account number while connected. The service currently maintains one WhatsApp session per backend instance; it is not a multi-account session manager.

### Live testing boundaries

- Read-only health, database migration and service status checks can be performed without sending a real WhatsApp message.
- Sending, scheduled dispatch and reactions are real outbound WhatsApp actions. Test those only against a chat you control and with explicit approval; no automated test sends messages to a contact.

## Dashboard usability and media

- The dashboard no longer keeps the backend API key in persistent browser local storage. It exchanges the key for a random, revocable device session with a rolling 30-day inactivity expiry; active use refreshes the expiry every five minutes at most. The revocable token is held in browser storage and the backend stores only its SHA-256 hash. Use **Devices** to inspect active sessions and revoke access from other devices. For backward compatibility, the backend still accepts the original `APP_API_KEY` as a direct bearer credential. The current dashboard uses revocable sessions; remove legacy direct-key access in a later breaking-change release after all clients have migrated. Existing browser account profiles are migrated automatically; the bootstrap key is removed from persistent local storage.

The System panel shows incoming-queue counts and age, outbound-delivery counts, PostgreSQL connection-pool usage, process memory, uptime and failed message jobs; failed ingestion jobs can be retried there. The API also exposes a public liveness check and a database-backed readiness check. It lists outbound messages with uncertain delivery so the operator can check WhatsApp before manually deciding what to do next, and provides a private JSON export and a two-step local-data clearing action that deliberately preserves the WhatsApp linked-device session. The export omits media download keys and original media binaries.

Privacy controls let the account owner pause all status auto-viewing, independently opt in selected direct contacts, disable automatic read receipts, and choose message retention from 1 to 3650 days. The status-view master switch is off on a fresh account; selecting a contact explicitly enables it. Preferences are stored per backend/account and survive local workspace cleanup. Message history pruning uses the saved retention window during the daily maintenance run; deleting local data never deletes WhatsApp messages. The privacy settings are included in the workspace export.

The dashboard defaults to 12-hour time display. Use the time-format control in the top bar to switch between 12-hour and 24-hour display; the choice is saved in this browser.
- Long-running actions show a visible, indeterminate progress bar and a plain-language status. The app does not invent percentages for operations (such as AI summarization) whose backend progress is not measurable.
- Group chat previews include the last speaker. Messages in a group conversation show each sender's WhatsApp profile name; opening a group refreshes participant names for its saved history.
- The account switcher selects which WhatsApp backend is active. Status auto-viewing is controlled from **Privacy**: the master switch can pause all viewing, and only selected direct contacts are eligible. Unselected contacts are never automatically marked as viewed. The conversation composer supports Ctrl/Command + Enter to send, and message actions include Copy text.
- Media messages can be opened from the conversation timeline or the Media tab. The gallery has one-tap filters for photos, videos, voice notes, stickers, audio and files, with counts for the current chat. Image and sticker previews open in a full-screen viewer with keyboard dismissal, previous/next controls, left/right keyboard navigation, swipe navigation and swipe-down dismissal; the viewer browses all loaded photos and stickers in the chat and fetches the next item only when needed. Animated WebP stickers retain their animation in browsers that support it. Videos use an inline player; voice notes use a compact waveform player with seeking and 1×/1.5×/2× speed, start playing after the first load tap, and pause another voice note when playback begins. Other audio and documents use distinct file cards. Media is fetched only after a user taps to view or play it; original binaries are not retained in PostgreSQL, Render storage or the browser cache.

## Multiple WhatsApp accounts

The dashboard can save and switch between multiple account profiles. Each profile points to a separate backend URL and API key. For the current Render Free memory limit and to avoid mixing chat history or Baileys credentials, deploy one backend + database per WhatsApp number, then add each backend as an account in the dashboard. Switching profiles changes the active workspace; it does not copy credentials or delete the remote session. Removing a profile only removes its saved connection from this browser.

## Scheduled automation runner

The repository includes .github/workflows/whatsapp-automation.yml:

- Due scheduled messages are dispatched every five minutes (GitHub Actions schedule cadence; jobs may start later during platform load).
- Consolidated daily digests run at 00:00 UTC (01:00 Lagos time).

To activate it, open GitHub → michaelkage/WhatsApp → Settings → Secrets and variables → Actions and add one repository secret:

- CRON_SECRET = the exact CRON_SECRET already configured on the Render backend. Do not paste this value into chat. The public Render API URL is already configured in the workflow.

After saving the secret, allow the next scheduled run to execute. The dispatcher runs every five minutes and sends only messages you previously scheduled. The workflow intentionally has no manual-run button, to avoid accidentally sending due WhatsApp messages.

## Message identity and read state

- Messages authored by the linked account are consistently labelled **You**. Group participant names are resolved from WhatsApp group metadata before falling back to a push name, avoiding the account profile name being shown as another participant.
- The conversation quick-action bar sits below the scrolling message area, so chat actions remain available without scrolling through the history.
- Read state is synchronized from WhatsApp chat unread-count updates. When WhatsApp reports a chat as read on the primary phone or a linked device, incoming messages in that chat are marked read locally. Opening a conversation in this dashboard also records its read state. The privacy setting controls only whether a WhatsApp read receipt is sent.
- Outgoing messages show delivery/read ticks when WhatsApp provides message status or receipt updates. Group and privacy settings can limit the detail WhatsApp reports, so the dashboard only shows states actually received.


## Inbox navigation and workspace presentation

- The inbox uses one consistent folder row: **All**, **Unread**, **Groups**, **Chats**, **Muted**, and **Archived**. Each folder is independently selectable; unread conversations are prioritised by recent activity, and groups/direct chats are not hidden in nested sections. Holding a conversation on touch devices or right-clicking it on desktop creates a summary without opening the chat. The summary preview reports how many chats and messages were processed, then lets you mark the conversation viewed or leave it unread.
- Local read state is recorded whenever a conversation is opened, even when automatic WhatsApp read receipts are disabled. The explicit **Mark all as viewed** action advances the chat read watermark through its latest saved incoming message and marks every saved incoming message up to that point locally; when WhatsApp read receipts are enabled, the app sends the corresponding receipts in batches of 100. New messages arriving after the read watermark remain unread. That privacy setting controls only whether the dashboard sends a receipt back to WhatsApp.
- Initial workspace loading and initial connection failures use a full-screen gate with a retry action; the rest of the dashboard is not shown until the workspace data is ready.
- AI provider diagnostics, account management, privacy, connected devices and system status are grouped under Settings. The main header keeps only the account selector, connection state, Settings and refresh controls; the large connection/pairing panel is shown only while WhatsApp is not connected.
- The dashboard uses the Phosphor React icon library and Animate.css motion utilities, plus short CSS transitions for taps, navigation, conversation entry, inbox rows and individual message bubbles. Reduced-motion preferences are respected.
- The conversation view keeps its identity header and section tabs separate from the scrolling timeline, anchors newly opened chats and newly sent messages at the latest message, and keeps the reply composer and quick-action strip in easy reach. The composer has a clear focus state and quoted-reply preview; quick actions provide latest, media, recent-message refresh, older history, search and tools. Swiping a message to the right starts a quoted reply.
- AI-generated replies include a **Quote original in WhatsApp** toggle. Users can send the generated text as a quoted reply or as a normal standalone message. The quote choice is included in the send idempotency identity.

## Connection and queue recovery

Concurrent WhatsApp start requests share one in-flight startup operation, so pairing and reconnect requests cannot create competing sockets. Events from a socket that has already been replaced are ignored. Outgoing receipt updates are monotonic: a delayed lower-level acknowledgement cannot overwrite a newer delivered, read or played state.

When WhatsApp reconnects, Baileys `messages.upsert` events of type `append` are imported into the local conversation archive as history-only context. They are deliberately not sent through the live message queue, so old messages cannot create AI drafts, run keyword rules or trigger automatic replies. Live `notify` events continue through the durable queue. History-sync batches are also persisted idempotently. The System status panel records the last live inbound event, last connect/disconnect times and most recent catch-up batch so connection gaps are visible. Catch-up diagnostics distinguish received messages from eligible messages and skipped payloads, including why a payload was skipped (missing identity, unsupported chat address, empty message content or invalid timestamp). Full-history download remains disabled to avoid pulling a large account archive into the 512 MB service; recovery is limited to history WhatsApp actually sends to the linked device.

The inbound message worker claims jobs with PostgreSQL row locks and renews each processing lease every 30 seconds. Startup only reclaims processing jobs whose lease is older than five minutes. Shutdown waits for outstanding queue inserts and the active worker drain, reducing the chance of losing an event during a normal service restart. Failed jobs remain visible for deliberate operator retry; ambiguous outbound sends are not automatically repeated.

## Database migration safety

Database migrations run on one dedicated PostgreSQL connection and acquire a PostgreSQL advisory lock before inspecting or applying migration files. This serializes schema changes when more than one backend instance starts during a restart or scale event. Each migration and its `schema_migrations` ledger entry are committed in the same transaction; a failed migration is rolled back and the lock is released with the connection.

Migration filenames use the format `NNNN_description.sql` and are applied in deterministic filename order. Existing migration filenames are immutable once applied: add a new migration instead of editing or renaming an applied migration.

## Delivery, media, search and automation safeguards

Outbound sends use a durable idempotency ledger. A request is not marked confirmed unless Baileys returns a WhatsApp message ID; missing acknowledgements, interrupted sends and local-history persistence failures stay in an uncertain state that requires the operator to check WhatsApp before attempting another send. The service validates message size and source before creating a delivery record.

The media viewer supports fullscreen image, sticker and video browsing, including navigation between supported media items in a conversation. Media is still fetched on demand with bounded concurrent downloads and per-type size limits; original media is not retained in the browser cache.

Message archive search runs against the database rather than only filtering the currently loaded page. Searches across message text, sender and chat name use PostgreSQL trigram similarity to rank likely matches, while ordinary archive browsing remains newest-first.

AI requests now have explicit context/token limits and all provider responses pass through a shared output boundary that rejects empty or oversized text and normalizes line endings. The configured provider retry/fallback policy and cancellation deadlines remain in place. Chat-specific drafting preferences are length-bounded.

Automation rule runs reserve the unique rule/message pair before creating a draft. This prevents duplicate drafts when the same incoming message is processed concurrently by more than one worker, including rules without a cooldown. Cooldown skips remain recorded in the rule-run history.



## Scheduling, security and data lifecycle hardening

Monthly recurring messages retain their original calendar-day anchor. A message scheduled for the 31st therefore moves to the last valid day in shorter months and returns to the 31st when possible, rather than drifting permanently to the 28th. The anchor is stored with the schedule and survives edits and backend restarts.

Connected dashboard devices can be revoked individually or signed out in one action while keeping the current device active. Session tokens remain hashed in PostgreSQL and expire after 30 days of inactivity.

Message-retention cleanup runs transactionally across the message and its message-scoped reactions, AI outputs and activity records. This prevents related private content from lingering after its source message has expired.

The System status panel reports scheduled-message states and highlights processing jobs whose leases have become stale, alongside existing queue and outbound-delivery diagnostics. Archive search results are rendered directly from the database's ranked results, with a quick clear-search action.


## AI personality and conversation density

AI personality is enabled by default but can be switched off independently for summaries and automatic replies. Summary tones are **Casual** (default), **Neutral**, **Professional**, **Concise**, and **Playful**. Reply tones are **Friendly** (default), **Warm**, **Professional**, **Short & direct**, and **Playful**. These preferences are stored per WhatsApp backend/account in Neon and apply to manual summaries, threshold summaries, daily digests, AI reply suggestions and automatic replies.

Each chat can override the global summary tone, reply tone, and whether personality is enabled for either feature. Leave a chat on **Use account default** to inherit the account preference. Chat-specific custom instructions remain available alongside these settings. The casual summary voice connects the conversation into a readable catch-up, attributes statements to saved participant names and uses restrained humour. It must not invent flirting, motives, decisions, attendance requests, deadlines or other events; uncertain interpretations must be clearly framed as uncertain. Disabling personality restores a neutral reporting/reply voice.

Message reaction controls are revealed through the existing hold/right-click message action menu rather than a permanent floating emoji toolbar. Incoming messages no longer carry a separate "Viewed" label; outgoing delivery state uses compact WhatsApp-style single/double ticks, with read ticks highlighted only when WhatsApp reports them.

## Dashboard themes and mobile interaction polish

The dashboard includes persistent **Dark**, **OLED black**, and **Light** themes. The selected theme is saved locally on the device and applied across the workspace. Chat bubbles, message spacing, controls, reaction pickers, and navigation use more consistent sizing and touch feedback. Mobile navigation remains fixed to the bottom with safe-area spacing; conversation scrolling is contained, the composer stays reachable above the keyboard, and message swipe-right continues to reply while a long press opens message actions.


## Conversation performance and media access

- Long message timelines use variable-height list virtualization. Only the visible window plus an overscan buffer is mounted, while message grouping, date separators, reactions and quoted replies are calculated against the complete loaded timeline. The virtualized list follows new messages and preserves the existing older-message pagination flow.
- Media previews use a bounded in-memory object-URL cache (24 MiB) shared across chat switches in the same browser session. Least-recently-used entries are evicted and their object URLs are revoked; media still loads only after a user opens or plays it. The cache is not persisted to disk.
- Sticker media requests use the same authenticated device session as the rest of the dashboard. If the backend returns an authorization failure, the viewer now explains that the device session must be reconnected instead of presenting an ambiguous media error. This does not bypass session authentication.
- Offscreen message rows use browser content-visibility as an additional rendering optimization. Navigation and message surfaces use short transitions, with reduced-motion preferences still respected.


### Media authorization diagnostics

- Rejected API requests now emit a warning with a non-identifying route category and a coarse reason (missing bearer token, expired device session, revoked device session, or unknown token). Bearer values and token hashes are never logged.
- A 401 during a sticker/media request now gives a media-specific explanation. It does not retry with a revoked credential or weaken device-session checks.

### Media retrieval and authorization follow-up

- Device authentication is enforced only on `/api/*` routes; health checks, root probes and static assets never enter the API session guard. Public liveness and readiness probes therefore report service state rather than producing misleading missing-session warnings.
- Authentication rejection logs use only a route category and coarse failure reason; credentials, session hashes, chat identifiers and message identifiers are never written to logs.
- WhatsApp media parsing unwraps ephemeral, view-once (including V2), document-caption and edited-message envelopes before extracting image, video, audio, document or sticker metadata. This improves retrieval for media sent inside those message wrappers.
- Media retrieval failures now distinguish missing saved media metadata, malformed saved metadata and failures while downloading from WhatsApp. Logs contain only media type, failure stage and a coarse error code/name.
- Images and stickers use asynchronous browser decoding and lazy loading. The chat timeline uses a smaller virtualization buffer to reduce unnecessary mounted message rows on phones and lower-memory devices.
- Sticker authorization remains protected by the same device-session check as every private API route. No unauthenticated media endpoint or session bypass was introduced.


## Missing-message recovery centre

The **Recover messages** workspace scans saved conversation timelines for unusually large gaps (three days or more), shows the largest gap and previous recovery request state, and lets you request older history for up to eight selected conversations at once. Each request is recorded in PostgreSQL; the backend enforces the existing per-chat cooldown and processes batches sequentially. Gap detection is heuristic: quiet conversations can naturally have long pauses, and a successful request does not guarantee WhatsApp will return older messages. Recovery requests only ask WhatsApp for history; they do not trigger AI replies or automations.


## Recovery intelligence

The Recovery Centre compares saved history-sync batches with the message IDs already stored, so progress reflects genuinely new messages rather than a successful request acknowledgement. The dashboard refreshes recovery outcomes and message-integrity metrics periodically. Automatic reconnect recovery is opt-in and disabled by default; when enabled, it prioritises a small set of recently active conversations after a sustained disconnection, avoids chats attempted in the previous six hours, and records each attempt as reconnect-originated. Recovery requests are sequential, bounded, and never enter the live auto-reply/automation queue. A two-minute quiet window is used to classify an attempt as recovered or no-new-messages; this is an estimate of the returned batch, not proof that WhatsApp's full remote history is complete.

## History integrity and recovery forensics

The Recovery Centre now exposes an evidence-based integrity view for every active conversation with saved messages. It distinguishes a recorded Render disconnect overlap, a pending WhatsApp history request, an attempt that returned no new message IDs, observed Baileys skipped-payload counts, partial recovery, and history that remains unverified. These are evidence labels, not claims that the complete remote WhatsApp archive is known. Baileys full-history import remains disabled, and account-level skipped-payload telemetry cannot safely be attributed to an individual conversation.

Recovery attempts are available as a chronological timeline with source, request size, returned/new message counts, outcome and error details. A 30-day analytics view reports successful and empty attempts, recovered message totals, and conversations with repeated unsuccessful attempts. Actual recovered-message events are written only when new message IDs are inserted into the archive. History-sync batch diagnostics are retained separately with received, eligible, inserted and skipped counts plus structured skip reasons. No historical messages are deleted or rewritten by these integrity views.

## Recovery intelligence, incoming-message protection and history maps

The Recovery Centre now has a bounded retry policy: when a high-priority recovery attempt finishes without new message IDs, the scheduler may make one additional request after a 12-hour cooling period. A retry is recorded as its own attempt and is never repeated indefinitely. Scheduled, reconnect, manual and retry requests appear in the recovery event timeline, including their final recovered/no-new-history outcome.

Live `notify` events now receive a durable receipt record in the same PostgreSQL transaction that queues their processing job. Each receipt tracks the conversation/message identity, event source, payload size, queue state, attempts, handling time and a bounded error description. A successful worker run marks the receipt handled; a terminal queue failure remains visible. If the same message later arrives through Baileys history or offline append, the receipt ledger reconciles a previously failed/rejected record without enqueueing old history into AI replies or automations.

The incoming-message monitor reports observed events, queued/handled/failed/rejected receipts, queue depth, recent failures, and recent history-sync batch counts. This is an audit of events that reached the backend. It cannot prove that WhatsApp delivered an event while Render was asleep; those windows remain inferred from recorded disconnect/reconnect and subsequent history-sync evidence. History-sync skipped counts are account-level diagnostics and are not falsely attributed to individual chats.

A per-conversation history map shows every day in a rolling 90-day window, including zero-message days, plus the largest three-day-or-longer gaps. It uses indexed per-chat timestamp queries and is loaded only when a conversation is selected. The Recovery Centre refreshes its overview every 15 seconds while the browser tab is visible, rather than repeatedly running heavy scans every few seconds. Inbound receipt metadata is retained for 90 days; completed queue payloads are cleaned separately, and original message content is not duplicated into the receipt ledger.

## Archive-wide AI, evidence links and people intelligence

The conversation AI can search older saved WhatsApp messages instead of relying only on the latest page of a chat. Ask AI lets you choose up to 12 conversations and searches only those selected JIDs, combining older messages that match the question with a bounded recent-context window. Answers are asked to cite retrieved message references; each reference opens the exact original saved message in its WhatsApp conversation. The feature searches the local archive only: it cannot retrieve messages that WhatsApp never delivered to the linked device or that have already been removed by the configured retention policy.

The **People & commitments** analysis can be run against the same selected conversations. It separates recurring topics and stated responsibilities from promises, open follow-ups and unclear ownership. Every displayed evidence reference is checked against the messages retrieved for that analysis. A commitment is not labelled completed unless the supplied messages explicitly confirm completion; inferred owners and dates are not filled in. This analysis is generated on demand from saved messages and is not a permanent psychological profile or a guarantee that the remote WhatsApp history is complete.

Cross-chat questions and people analysis are limited to 12 explicitly selected conversations per request. The model receives only messages retrieved from that selection; previous Q&A is context, not evidence. Message references include the conversation, speaker, timestamp and a short excerpt so the user can inspect the original context.

## Persistent semantic memory and intelligence

Ask AI now uses hybrid archive retrieval. The configured AI model expands a question into paraphrases and related search language, then PostgreSQL full-text search ranks matching messages across the entire retained archive. Recent context is included as a fallback. This is meaning-aware query expansion plus indexed lexical retrieval, not vector embeddings; it requires no extra embedding provider, model download or database extension. Answers remain constrained to the explicitly selected conversation JIDs and carry references to original messages.

The **Memory** workspace stores durable facts with a category, confidence, observation dates and exact supporting message IDs. **People** stores recurring topics and explicitly stated responsibilities per conversation. **Commitments** records the named owner when established, the promised action, stated due date, evidence and status; overdue is calculated from an open commitment's due date. You can manually mark a commitment completed or reopen it; user-set status is preserved across subsequent AI refreshes. **Timeline** stores important decisions, plans, milestones, announcements and other events with participants, event dates and supporting message IDs. Every displayed evidence link opens the source message.

Select up to 12 chats and use **Update memory** to analyse saved history. The first pass processes up to 240 unprocessed saved messages per selected chat; later passes process new messages incrementally in batches of up to 180. Processed message IDs are tracked separately, so late-arriving history recovered with older timestamps can still be analysed without repeatedly reprocessing the same messages. The selected chats become intelligence scopes and the daily digest cron refreshes up to four due scopes per run, without reprocessing their already-indexed message range. If a chat is quiet, the cursor still advances its refresh timestamp. All records are scoped to their original chat; selecting multiple chats creates a combined view but does not merge identities or facts across chat boundaries.

Memory records can now be managed directly in the Memory section. Pin important facts so they stay easy to spot, correct the subject/category/fact when an extraction needs fixing, or delete a fact that should no longer be retained. User corrections are marked and protected from automatic AI overwrites; their original evidence references remain attached. Deletion removes the saved memory record from Neon, while the underlying WhatsApp messages are untouched. Management requests are restricted to the currently selected conversations.

The intelligence workspace also includes proactive alerts for overdue commitments, approaching due dates and important timeline developments. Alerts are deduplicated, evidence-linked, dismissible and configurable (including the due-soon window). Relationship insights compare a person's recent 14-day message activity with the preceding 14 days and show recurring topics/responsibilities with evidence; large, sustained activity shifts can also create at-most-weekly alerts when both periods contain enough messages. These describe observable conversation patterns, not emotional states or intent. Large activity changes (at least five messages in each comparison window and a 70% or greater change) can create one weekly, evidence-linked relationship alert. The dashboard refreshes its selected-chat alert inbox every 60 seconds while visible. Proactive deadline and development alerts are limited to enabled memory scopes, and muted/archived conversations are excluded from development alerts. Duplicate consolidation runs atomically so an interrupted cleanup cannot strand half-merged facts. Memory maintenance runs with the daily intelligence job: stale unpinned facts lose confidence gradually, exact duplicates are merged, and differing facts about the same subject are flagged for human review rather than silently resolved. Non-pinned, uncorrected facts that remain at minimum confidence and have not been reconfirmed for a year are pruned automatically; pinned and manually corrected facts are exempt.

Voice-note transcription is opt-in and explicitly requested per message. When enabled, the backend retrieves the original WhatsApp voice note, transcribes it through the configured Google AI audio-capable model, stores the transcript alongside the original message, and makes it searchable by the archive and memory engine. Transcription is disabled by default; no background audio upload occurs. Other AI providers are not silently switched to for transcription.

The memory engine is intentionally evidence-first: it stores only extracted claims that cite message IDs present in the processed batch. A promise is not marked completed without an explicit completion signal in later messages. Relative dates are only stored when they can be resolved from message timestamps. The archive is still limited by WhatsApp delivery and the configured message-retention window. Semantic query expansion improves retrieval when wording differs, but it is not a vector database and can still miss indirect references or context absent from saved messages.

