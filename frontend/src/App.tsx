import { useCallback, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import {
  Activity as ActivityIcon, Check, CircleHelp, FileText, History as HistoryIcon,
  LogOut, MessageCircle, MessageSquareText, RefreshCw, Search, Send,
  Settings2, ShieldCheck, Smartphone, Sparkles, Wifi, X, LoaderCircle, Download
} from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { api, clearConfig, savedConfig, saveConfig, type Activity, type Chat, type DailyDigest, type MessageRecord, type Output, type ReplyMode, type WhatsAppStatus } from "./lib/api";
import SetupGuide from "./components/SetupGuide";
import SummaryContent from "./components/SummaryContent";
import AutomationCenter from "./components/AutomationCenter";

type Tab = "drafts" | "summaries" | "digests" | "automations" | "chats" | "history" | "activity";
type ChatMessage = { id: string; senderName: string; content: string; fromMe: boolean; timestamp: string };
type ChatRule = { id: number; name: string; triggerKeyword: string; responseText: string; enabled: boolean };
interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}
const fmt = (value: string) => new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(value));
const modeLabel: Record<ReplyMode, string> = { DRAFT_ONLY: "Draft", AUTO_REPLY: "Auto", IGNORE: "Ignore" };
export default function App() {
  const [config, setConfig] = useState(savedConfig);
  const [backend, setBackend] = useState(config.backend);
  const [key, setKey] = useState(config.key);
  const [connected, setConnected] = useState(Boolean(config.backend && config.key));
  const [tab, setTab] = useState<Tab>("chats");
  const [status, setStatus] = useState<WhatsAppStatus | null>(null);
  const [drafts, setDrafts] = useState<Output[]>([]);
  const [summaries, setSummaries] = useState<Output[]>([]);
  const [dailyDigests, setDailyDigests] = useState<DailyDigest[]>([]);
  const [chats, setChats] = useState<Chat[]>([]);
  const [activity, setActivity] = useState<Activity[]>([]);
  const [messageHistory, setMessageHistory] = useState<MessageRecord[]>([]);
  const [historySearch, setHistorySearch] = useState("");
  const [messageSearch, setMessageSearch] = useState("");
  const [composer, setComposer] = useState("");
  const [avatarUrls, setAvatarUrls] = useState<Record<string, string>>({});
  const [summarySearch, setSummarySearch] = useState("");
  const [historyScope, setHistoryScope] = useState<{ chatJid: string; senderName: string } | null>(null);
  const [search, setSearch] = useState("");
  const [chatFilter, setChatFilter] = useState<"active" | "archived" | "muted">("active");
  const [selectedChatJid, setSelectedChatJid] = useState<string | null>(null);
  const [mobileConversationOpen, setMobileConversationOpen] = useState(false);
  const [selectedChatTab, setSelectedChatTab] = useState<"messages" | "replies" | "summaries" | "activity" | "rules" | "settings">("messages");
  const [selectedMessages, setSelectedMessages] = useState<ChatMessage[]>([]);
  const [selectedOutputs, setSelectedOutputs] = useState<Output[]>([]);
  const [selectedActivity, setSelectedActivity] = useState<Activity[]>([]);
  const [selectedRules, setSelectedRules] = useState<ChatRule[]>([]);
  const [phone, setPhone] = useState("");
  const [pairCode, setPairCode] = useState("");
  const [pairCodeExpiresAt, setPairCodeExpiresAt] = useState<number | null>(null);
  const [pairCodeRemaining, setPairCodeRemaining] = useState(0);
  const [pairingMethod, setPairingMethod] = useState<"phone" | "qr">("phone");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [chatSettingsOpen, setChatSettingsOpen] = useState(false);
  const [promptDraft, setPromptDraft] = useState("");
  const [thresholdDraft, setThresholdDraft] = useState("30");
  const [installPrompt, setInstallPrompt] = useState<InstallPromptEvent | null>(null);
  const refresh = useCallback(async () => {
    if (!connected) return;
    try {
      const [s, d, g, c, a, m, dg] = await Promise.all([
        api<WhatsAppStatus>("/api/whatsapp/status"), api<Output[]>("/api/outputs?type=DRAFT&status=PENDING"),
        api<Output[]>("/api/outputs?type=SUMMARY&limit=60"), api<Chat[]>("/api/chats"), api<Activity[]>("/api/activity"),
        api<MessageRecord[]>("/api/messages?limit=120"), api<DailyDigest[]>("/api/digests?limit=30")
      ]);
      setStatus(s); setDrafts(d); setSummaries(g); setChats(c); setActivity(a); setMessageHistory(m); setDailyDigests(dg); setError("");
    } catch (e) { setError(e instanceof Error ? e.message : "Could not load dashboard"); }
  }, [connected]);
  useEffect(() => { void refresh(); if (!connected) return; const timer = window.setInterval(() => void refresh(), 12_000); return () => window.clearInterval(timer); }, [refresh, connected]);
  useEffect(() => {
    if (!connected || !selectedChatJid) return;
    const jid = encodeURIComponent(selectedChatJid);
    const query = messageSearch.trim() ? "&q=" + encodeURIComponent(messageSearch.trim()) : "";
    const timer = window.setTimeout(() => {
      void Promise.all([
        api<ChatMessage[]>(`/api/chats/${jid}/messages?limit=200${query}`),
        api<Output[]>(`/api/outputs?chatJid=${jid}&limit=100`),
        api<Activity[]>(`/api/activity?chatJid=${jid}&limit=60`),
        api<ChatRule[]>(`/api/automation-rules?chatJid=${jid}`)
      ]).then(([messages, outputs, events, rules]) => {
        setSelectedMessages(messages);
        setSelectedOutputs(outputs);
        setSelectedActivity(events);
        setSelectedRules(rules);
      }).catch((e) => setError(e instanceof Error ? e.message : "Could not open conversation"));
    }, messageSearch.trim() ? 220 : 0);
    return () => window.clearTimeout(timer);
  }, [connected, selectedChatJid, messageSearch]);
  useEffect(() => {
    if (!connected || !selectedChatJid) return;
    const jid = encodeURIComponent(selectedChatJid);
    void api(`/api/chats/${jid}/read`, { method: "POST" })
      .then(() => setChats((current) => current.map((chat) => chat.jid === selectedChatJid ? { ...chat, unreadCount: 0 } : chat)))
      .catch(() => undefined);
  }, [connected, selectedChatJid]);
  useEffect(() => {
    const activeChat = chats.find((chat) => chat.jid === selectedChatJid);
    if (!connected || !activeChat?.isGroup || avatarUrls[activeChat.jid]) return;
    const jid = encodeURIComponent(activeChat.jid);
    void api<{ url: string | null }>(`/api/chats/${jid}/avatar`)
      .then(({ url }) => { if (url) setAvatarUrls((current) => ({ ...current, [activeChat.jid]: url })); })
      .catch(() => undefined);
  }, [connected, selectedChatJid, chats, avatarUrls]);
  useEffect(() => {
    if (!connected || tab !== "summaries") return;
    const timer = window.setTimeout(() => {
      const query = summarySearch.trim();
      const url = "/api/outputs?type=SUMMARY&limit=100" + (query ? "&q=" + encodeURIComponent(query) : "");
      void api<Output[]>(url).then(setSummaries).catch((e) => setError(e instanceof Error ? e.message : "Summary search failed"));
    }, 250);
    return () => window.clearTimeout(timer);
  }, [connected, tab, summarySearch]);
  useEffect(() => {
    if (!pairCodeExpiresAt) { setPairCodeRemaining(0); return; }
    const updateRemaining = () => {
      const remaining = Math.max(0, Math.ceil((pairCodeExpiresAt - Date.now()) / 1000));
      setPairCodeRemaining(remaining);
      if (remaining === 0) { setPairCode(""); setPairCodeExpiresAt(null); }
    };
    updateRemaining();
    const timer = window.setInterval(updateRemaining, 1000);
    return () => window.clearInterval(timer);
  }, [pairCodeExpiresAt]);
  useEffect(() => {
    if (status?.state === "connected") { setPairCode(""); setPairCodeExpiresAt(null); }
  }, [status?.state]);
  useEffect(() => {
    const handleInstallPrompt = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as InstallPromptEvent);
    };
    window.addEventListener("beforeinstallprompt", handleInstallPrompt);
    return () => window.removeEventListener("beforeinstallprompt", handleInstallPrompt);
  }, []);
  const installApp = async () => {
    if (!installPrompt) return;
    await installPrompt.prompt();
    await installPrompt.userChoice;
    setInstallPrompt(null);
  };
  const filteredChats = useMemo(() => chats.filter((c) => {
    const matchesSearch = `${c.name} ${c.jid}`.toLowerCase().includes(search.toLowerCase());
    const matchesView = chatFilter === "active" ? !c.isArchived && !c.isMuted
      : chatFilter === "archived" ? c.isArchived : c.isMuted;
    return matchesSearch && matchesView;
  }), [chats, search, chatFilter]);
  useEffect(() => {
    if (selectedChatJid && !filteredChats.some((chat) => chat.jid === selectedChatJid)) {
      setSelectedChatJid(null);
      setMobileConversationOpen(false);
    }
  }, [filteredChats, selectedChatJid]);
  const selectedChat = chats.find((chat) => chat.jid === selectedChatJid) ?? null;
  const summaryGroups = useMemo(() => {
    const grouped = new Map<string, Output[]>();
    for (const item of summaries) grouped.set(item.chatName, [...(grouped.get(item.chatName) ?? []), item]);
    return [...grouped.entries()];
  }, [summaries]);
  const notify = (message: string) => { setToast(message); window.setTimeout(() => setToast(""), 2600); };
  const run = async (id: string, fn: () => Promise<void>) => {
    setBusy(id); setError("");
    try { await fn(); await refresh(); }
    catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); }
    finally { setBusy(null); }
  };
  if (!connected) return <SetupGuide
    backend={backend}
    apiKey={key}
    onBackendChange={setBackend}
    onApiKeyChange={setKey}
    onConnect={() => { saveConfig(backend.trim(), key.trim()); setConfig(savedConfig()); setConnected(true); }}
  />;

  const updateMode = async (chat: Chat, replyMode: ReplyMode) => {
    await api(`/api/chats/${encodeURIComponent(chat.jid)}`, { method: "PATCH", body: JSON.stringify({ replyMode }) });
    notify(`${chat.name}: ${modeLabel[replyMode]} mode`);
  };
  const saveChatSettings = async (chat: Chat) => {
    await api(`/api/chats/${encodeURIComponent(chat.jid)}`, {
      method: "PATCH", body: JSON.stringify({ customPrompt: promptDraft.trim() || null, autoSummaryThreshold: Math.max(5, Math.min(500, Number(thresholdDraft) || 30)) })
    });
    setExpanded(null); notify("Chat settings saved.");
  };
  return <div className="app-shell">
    <aside className="sidebar">
      <div className="brand"><div className="brand-mark small"><MessageCircle size={19} /></div><div><strong>wa / assistant</strong><small>PERSONAL INSTANCE</small></div></div>
      <div className="side-status"><span className={status?.state === "connected" ? "pulse-dot" : "status-dot"} /> <span>{status?.state?.replace("_", " ") ?? "checking"}</span><span className="mono">LIVE</span></div>
      <nav><div className="nav-label">WORKSPACE</div>
        <button className={tab === "drafts" ? "nav-item active" : "nav-item"} onClick={() => setTab("drafts")}><MessageSquareText size={17} /> Draft queue <b>{drafts.length}</b></button>
        <button className={tab === "summaries" ? "nav-item active" : "nav-item"} onClick={() => setTab("summaries")}><FileText size={17} /> Group summaries</button>
        <button className={tab === "digests" ? "nav-item active" : "nav-item"} onClick={() => setTab("digests")}><FileText size={17} /> Daily digests <b>{dailyDigests.length}</b></button>
        <button className={tab === "automations" ? "nav-item active" : "nav-item"} onClick={() => setTab("automations")}><Settings2 size={17} /> Automations</button>
        <button className={tab === "chats" ? "nav-item active" : "nav-item"} onClick={() => setTab("chats")}><MessageCircle size={17} /> WhatsApp chats <b>{chats.filter((c) => !c.isArchived && !c.isMuted).length}</b></button>
        <button className={tab === "history" ? "nav-item active" : "nav-item"} onClick={() => setTab("history")}><HistoryIcon size={17} /> Message history</button>
        <button className={tab === "activity" ? "nav-item active" : "nav-item"} onClick={() => setTab("activity")}><ActivityIcon size={17} /> Activity</button>
      </nav>
      <div className="sidebar-bottom"><div className="privacy-note"><ShieldCheck size={17} /><span>Replies stay drafts until you approve them. Auto-reply is per chat.</span></div><button className="nav-item" onClick={() => { clearConfig(); setConnected(false); }}><LogOut size={16} /> Disconnect dashboard</button></div>
    </aside>
    <main className="main">
      <header className="topbar"><div><div className="eyebrow">WHATSAPP / CONTROL ROOM</div><h1>{({ drafts: "Draft queue", summaries: "Group summaries", digests: "Daily digests", automations: "Automations", chats: "WhatsApp", history: "Message history", activity: "Activity" } as const)[tab]}</h1></div><div className="top-actions"><button className="secondary ai-test-btn" disabled={!!busy} onClick={() => void run("ai-test", async () => { const result = await api<{ success: boolean; provider: string; model: string; latencyMs: number; response: string }>("/api/ai/test", { method: "POST" }); notify(`AI ready · ${result.provider} · ${result.latencyMs} ms`); })}><Sparkles size={14} /> Test AI</button>{installPrompt && <button className="secondary install-btn" onClick={() => void installApp()}><Download size={14} /> Install</button>}<span className={status?.state === "connected" ? "connection good" : "connection"}><span className="status-dot" /> {status?.state ?? "loading"}</span><button className="icon-btn" title="Refresh" onClick={() => void refresh()}><RefreshCw size={17} /></button></div></header>
      <section className="connection-panel">
        <div className="connection-copy"><div className="connection-icon"><Wifi size={19} /></div><div><strong>WhatsApp connection</strong><p>{status?.state === "connected" ? "Your account is online and listening for new messages." : status?.reconnectInSeconds ? `Connection interrupted. Automatic retry in ${status.reconnectInSeconds}s.` : "Link your personal WhatsApp account to start."}</p></div></div>
        <span className={status?.state === "connected" ? "state-pill online" : "state-pill"}>{status?.state ?? "checking"}</span>
        {status?.state === "connected" && <button className="quiet-btn" onClick={() => { if (confirm("Log out this WhatsApp session? You will need to link it again.")) void run("logout", async () => { await api("/api/whatsapp/logout", { method: "POST" }); notify("WhatsApp logged out."); }); }}>Log out WhatsApp</button>}
        {status?.state !== "connected" && <div className="pair-area">
          <div className="pair-methods" role="tablist" aria-label="WhatsApp linking method">
            <button type="button" className={pairingMethod === "phone" ? "active" : ""} onClick={() => { setPairingMethod("phone"); setPairCode(""); setPairCodeExpiresAt(null); }}>Phone number <span>Recommended</span></button>
            <button type="button" className={pairingMethod === "qr" ? "active" : ""} onClick={() => { setPairingMethod("qr"); setPairCode(""); setPairCodeExpiresAt(null); }}>QR code</button>
          </div>
          {pairingMethod === "phone" ? <div className="phone-pair-card">
            <div className="pair-step"><span>01</span><div><strong>Enter the number on your WhatsApp account</strong><p>Include your country code. For Nigeria, start with 234 — leave out the leading zero and the + sign.</p></div></div>
            <div className="pair-row"><input inputMode="tel" autoComplete="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="2348012345678" aria-label="WhatsApp phone number" /><button className="primary" disabled={!!busy || phone.replace(/\D/g, "").length < 8} onClick={() => void run("pair", async () => { const result = await api<{ code: string; expiresInSeconds?: number }>("/api/whatsapp/pair-code", { method: "POST", body: JSON.stringify({ phoneNumber: phone }) }); setPairCode(result.code); setPairCodeExpiresAt(Date.now() + (result.expiresInSeconds ?? 60) * 1000); notify("Pairing code generated."); })}>{busy === "pair" ? <LoaderCircle className="spin" size={15} /> : <Smartphone size={15} />} Get pairing code</button></div>
            {pairCode && <div className="pair-code-wrap"><small>ENTER THIS CODE IN WHATSAPP</small><div className="pair-code">{pairCode}</div><p>Expires in <b>{pairCodeRemaining}s</b>. Switch back to WhatsApp and enter it before it runs out.</p></div>}
            <div className="pair-step instructions"><span>02</span><div><strong>Open WhatsApp on this same phone</strong><p>Settings → Linked Devices → Link a Device → <b>Link with phone number instead</b>.</p></div></div>
            <div className="pair-step instructions"><span>03</span><div><strong>Enter the code shown above</strong><p>Switch back here to read it, then return to WhatsApp and enter it. No camera or second device needed.</p></div></div>
            {status?.state === "disconnected" && <button className="secondary reconnect-btn" disabled={!!busy} onClick={() => void run("reconnect", async () => { await api("/api/whatsapp/connect", { method: "POST" }); notify("Connection retry started."); })}><RefreshCw size={14} /> Retry connection now</button>}
          </div> : <div className="qr-pair-card">
            {status?.qr ? <div className="qr"><QRCodeSVG value={status.qr} size={160} bgColor="#ffffff" fgColor="#111815" /></div> : <div className="qr-wait"><LoaderCircle className="spin" size={22} /><span>{status?.state === "disconnected" ? "Waiting for the connection to start…" : "Preparing QR code…"}</span></div>}
            <p>Use another device to scan this code with WhatsApp → Linked Devices.</p>
            {status?.state === "disconnected" && <button className="secondary" disabled={!!busy} onClick={() => void run("connect", async () => { await api("/api/whatsapp/connect", { method: "POST" }); })}>Start connection</button>}
          </div>}
        </div>}
      </section>
      {error && <div className="error-banner"><CircleHelp size={16} /> {error}<button onClick={() => setError("")}><X size={15} /></button></div>}
      {tab === "drafts" && <section className="content"><div className="section-head"><div><div className="eyebrow">NEEDS YOUR APPROVAL</div><h2>Suggested replies <span className="count">{drafts.length}</span></h2><p>AI suggestions are never sent from this queue without your approval.</p></div></div>
        {drafts.length === 0 ? <Empty icon={<Sparkles />} title="Nothing waiting" body="New incoming messages will appear here as editable reply drafts." /> : <div className="draft-list">{drafts.map((item) => <DraftCard key={item.id} item={item} busy={busy === `draft-${item.id}`} onSend={(content) => run(`draft-${item.id}`, async () => { await api(`/api/outputs/${item.id}/send`, { method: "POST", body: JSON.stringify({ editedContent: content }) }); notify("Reply sent."); })} onRegenerate={() => run(`draft-${item.id}`, async () => { await api(`/api/outputs/${item.id}/regenerate`, { method: "POST" }); notify("Draft regenerated."); })} onDismiss={() => run(`draft-${item.id}`, async () => { await api(`/api/outputs/${item.id}/dismiss`, { method: "POST" }); notify("Draft dismissed."); })} />)}</div>}
      </section>}
      {tab === "summaries" && <section className="content"><div className="section-head"><div><div className="eyebrow">GROUP INTELLIGENCE</div><h2>Recent summaries</h2><p>Automatic threshold summaries, daily digests and on-demand recaps.</p></div></div><div className="search-box"><Search size={16} /><input placeholder="Search summaries, people or topics..." value={summarySearch} onChange={(e) => setSummarySearch(e.target.value)} /></div>
        {summaries.length === 0 ? <Empty icon={<FileText />} title="No summaries yet" body="Group summaries appear when a group reaches its threshold or you request one." /> : <div className="summary-list">{summaryGroups.map(([name, items]) => <section className="summary-group" key={name}><div className="summary-group-title">{name}<span>{items.length} {items.length === 1 ? "summary" : "summaries"}</span></div>{items.map((item) => <article className="summary-card" key={item.id}><div className="summary-top"><div><span className="tag">GROUP SUMMARY</span><h3>{item.chatName}</h3></div><time>{fmt(item.createdAt)}</time></div><SummaryContent content={item.content} chatJid={item.chatJid} onPersonClick={(name) => { setHistoryScope({ chatJid: item.chatJid, senderName: name }); setHistorySearch(""); setTab("history"); void api<MessageRecord[]>("/api/messages?chatJid=" + encodeURIComponent(item.chatJid) + "&sender=" + encodeURIComponent(name) + "&limit=200").then(setMessageHistory).catch((e) => setError(e instanceof Error ? e.message : "Could not load participant messages")); }} /><div className="summary-foot"><span>{item.model ?? "AI summary"}</span><button className="text-btn" onClick={() => void navigator.clipboard.writeText(item.content)}><FileText size={14} /> Copy summary</button></div></article>)}</section>)}</div>}
      </section>}
      {tab === "digests" && <section className="content"><div className="section-head"><div><div className="eyebrow">ONE REPORT · SELECTED GROUPS</div><h2>Daily digests</h2><p>One consolidated report across the groups marked Digest on in Chats & rules. The scheduled report uses the last 24 hours.</p></div></div>
        {dailyDigests.length === 0 ? <Empty icon={<FileText />} title="No daily digests yet" body="Enable Digest on for the groups you want included. The next scheduled daily run will create one combined report." /> : <div className="digest-list">{dailyDigests.map((digest) => <article className="digest-card" key={digest.id}><div className="summary-top"><div><span className="tag">CONSOLIDATED DAILY REPORT</span><h3>{digest.reportDate}</h3></div><time>{fmt(digest.createdAt)}</time></div><div className="digest-groups">{digest.groupNames.map((name) => <span key={name}>{name}</span>)}</div><div className="summary-body">{digest.content}</div><div className="summary-foot"><span>{digest.groupNames.length} groups · Africa/Lagos</span><button className="text-btn" onClick={() => void navigator.clipboard.writeText(digest.content)}><FileText size={14}/> Copy report</button></div></article>)}</div>}
      </section>}
      {tab === "automations" && <AutomationCenter chats={chats} />}
      {tab === "chats" && <section className="content"><div className="section-head"><div><div className="eyebrow">BEHAVIOUR PER CONVERSATION</div><h2>Your chats</h2><p>Every new chat starts in Draft mode. Auto is always an explicit choice.</p></div></div>
        <div className="search-box"><Search size={16} /><input placeholder="Search names or numbers..." value={search} onChange={(e) => setSearch(e.target.value)} /></div>
        <div className="chat-filters" role="tablist" aria-label="Chat visibility">
          <button className={chatFilter === "active" ? "selected" : ""} onClick={() => setChatFilter("active")}>Chats <span>{chats.filter((c) => !c.isArchived && !c.isMuted).length}</span></button>
          <button className={chatFilter === "archived" ? "selected" : ""} onClick={() => setChatFilter("archived")}>Archived <span>{chats.filter((c) => c.isArchived).length}</span></button>
          <button className={chatFilter === "muted" ? "selected" : ""} onClick={() => setChatFilter("muted")}>Muted <span>{chats.filter((c) => c.isMuted).length}</span></button>
        </div>
        <div className={mobileConversationOpen ? "chat-workspace conversation-open" : "chat-workspace"}><div className="chat-list chat-list-pane">{filteredChats.map((chat) => <article className={selectedChatJid === chat.jid ? "chat-card selected-chat" : "chat-card"} key={chat.jid} onClick={() => { setSelectedChatJid(chat.jid); setSelectedChatTab("messages"); setMobileConversationOpen(true); }}><div className="chat-main"><div className={chat.isGroup ? "chat-avatar group" : "chat-avatar"}>{chat.isGroup ? <MessageCircle size={18} /> : <Smartphone size={18} />}</div><div className="chat-title"><strong>{chat.name}</strong><small>{chat.isGroup ? "GROUP" : "DIRECT"} · {chat.jid}</small></div><div className="chat-counts">{chat.unreadCount > 0 && <span>{chat.unreadCount} new</span>}{chat.isGroup && <span>{chat.unsummarizedCount} to summarize</span>}</div><button className="chat-open" onClick={() => { setSelectedChatJid(chat.jid); setSelectedChatTab("messages"); }}>Open</button></div>
          <details className="chat-manage" onClick={(event) => event.stopPropagation()}><summary>Manage chat</summary><div className="chat-controls">{!chat.isGroup && <div className="mode-switch">{(["DRAFT_ONLY", "AUTO_REPLY", "IGNORE"] as ReplyMode[]).map((mode) => <button key={mode} className={chat.replyMode === mode ? `selected ${mode.toLowerCase()}` : ""} onClick={() => void run(`mode-${chat.jid}`, () => updateMode(chat, mode))}>{modeLabel[mode]}</button>)}</div>}{chat.isGroup && <span className="group-replies-off">Group replies disabled</span>}<button className="quiet-btn small-btn" onClick={() => void run(`mute-${chat.jid}`, async () => { await api(`/api/chats/${encodeURIComponent(chat.jid)}`, { method: "PATCH", body: JSON.stringify({ isMuted: !chat.isMuted }) }); notify(chat.isMuted ? "Chat unmuted." : "Chat muted."); })}>{chat.isMuted ? "Unmute" : "Mute"}</button><button className="quiet-btn small-btn" onClick={() => void run(`archive-${chat.jid}`, async () => { await api(`/api/chats/${encodeURIComponent(chat.jid)}`, { method: "PATCH", body: JSON.stringify({ isArchived: !chat.isArchived }) }); notify(chat.isArchived ? "Chat restored." : "Chat archived."); })}>{chat.isArchived ? "Restore" : "Archive"}</button>{chat.isGroup && <button className="quiet-btn small-btn" onClick={() => void run(`digest-${chat.jid}`, async () => { await api(`/api/chats/${encodeURIComponent(chat.jid)}`, { method: "PATCH", body: JSON.stringify({ digestEnabled: !chat.digestEnabled }) }); notify(chat.digestEnabled ? "Removed from daily digest." : "Added to daily digest."); })}>{chat.digestEnabled ? "Digest on" : "Digest off"}</button>}<button className="icon-btn" title="Chat settings" onClick={() => { setExpanded(expanded === chat.jid ? null : chat.jid); setPromptDraft(chat.customPrompt ?? ""); setThresholdDraft(String(chat.autoSummaryThreshold)); }}><Settings2 size={17} /></button><button className="secondary small-btn" disabled={busy === `history-${chat.jid}`} onClick={() => void run(`history-${chat.jid}`, async () => { const result = await api<{ requested: number }>(`/api/chats/${encodeURIComponent(chat.jid)}/history`, { method: "POST", body: JSON.stringify({ count: 50 }) }); notify(`Requested up to ${result.requested} older messages. WhatsApp may take a moment.`); })}><HistoryIcon size={14} /> Load older</button>{chat.isGroup && <button className="secondary small-btn" onClick={() => void run(`sum-${chat.jid}`, async () => { await api(`/api/chats/${encodeURIComponent(chat.jid)}/summarize`, { method: "POST" }); notify("Summary created."); })}>Summarize now</button>}</div>
          {expanded === chat.jid && <div className="chat-settings"><label>Custom AI instructions</label><textarea rows={2} value={promptDraft} onChange={(e) => setPromptDraft(e.target.value)} placeholder="Keep replies casual and short..." /><label>Summary threshold (messages)</label><input type="number" min="5" max="500" value={thresholdDraft} onChange={(e) => setThresholdDraft(e.target.value)} /><div className="settings-actions"><button className="text-btn" onClick={() => setExpanded(null)}>Cancel</button><button className="primary" onClick={() => void run(`settings-${chat.jid}`, () => saveChatSettings(chat))}><Check size={15} /> Save settings</button></div></div>}
          </details>
        </article>)}</div>
        {selectedChat && <section className="chat-conversation-pane">
          <div className="conversation-head"><button className="mobile-back" onClick={() => setMobileConversationOpen(false)}>‹ Chats</button><div className={selectedChat.isGroup ? "chat-avatar group" : "chat-avatar"}>{selectedChat.isGroup ? <MessageCircle size={18}/> : <Smartphone size={18}/>}</div><div><strong>{selectedChat.name}</strong><small>{selectedChat.isGroup ? "GROUP CONVERSATION" : "DIRECT CONVERSATION"}</small></div></div>
          <div className="conversation-tabs">
            {(["messages", "summaries", "activity", "rules"] as const).map((panel) => <button key={panel} className={selectedChatTab === panel ? "active" : ""} onClick={() => setSelectedChatTab(panel)}>{panel}</button>)}
          </div>
          <div className="conversation-content">
            {selectedChatTab === "messages" && (selectedMessages.length ? <div className="conversation-messages">{selectedMessages.slice().reverse().map((message) => <article className={message.fromMe ? "conversation-bubble mine" : "conversation-bubble"} key={message.id}><small>{message.fromMe ? "You" : message.senderName} · {fmt(message.timestamp)}</small><p>{message.content}</p></article>)}</div> : <Empty icon={<MessageCircle/>} title="No messages in this chat yet" body="Recorded messages for this conversation will appear here."/>)}
            {selectedChatTab === "summaries" && (selectedOutputs.filter((item) => item.type === "SUMMARY").length ? <div className="conversation-results">{selectedOutputs.filter((item) => item.type === "SUMMARY").map((item) => <article className="summary-card" key={item.id}><div className="summary-top"><span className="tag">SUMMARY</span><time>{fmt(item.createdAt)}</time></div><SummaryContent content={item.content} chatJid={item.chatJid} onPersonClick={(name) => { setHistoryScope({ chatJid: item.chatJid, senderName: name }); setTab("history"); void api<MessageRecord[]>("/api/messages?chatJid=" + encodeURIComponent(item.chatJid) + "&sender=" + encodeURIComponent(name) + "&limit=200").then(setMessageHistory); }}/></article>)}</div> : <Empty icon={<FileText/>} title="No summaries yet" body="Summaries for this conversation will appear here."/>)}
            {selectedChatTab === "activity" && (selectedActivity.length ? <div className="activity-list">{selectedActivity.map((event) => <article className="activity-row" key={event.id}><div className="activity-symbol"><ActivityIcon size={15}/></div><div className="activity-info"><strong>{event.action.replaceAll("_", " ")}</strong><small>{event.detail ?? event.provider ?? "Activity"}</small></div><time>{fmt(event.createdAt)}</time></article>)}</div> : <Empty icon={<ActivityIcon/>} title="No activity yet" body="AI and automation events for this chat will appear here."/>)}
            {selectedChatTab === "rules" && (selectedChat.isGroup ? <Empty icon={<ShieldCheck/>} title="Group replies are disabled" body="Groups can be summarized and included in daily digests, but never receive generated replies."/> : selectedRules.length ? <div className="automation-rows">{selectedRules.map((rule) => <article className="automation-row" key={rule.id}><div className="automation-row-main"><strong>{rule.name}</strong><p>Keyword: {rule.triggerKeyword}</p><small>{rule.responseText}</small></div><span className={rule.enabled ? "rule-enabled" : "rule-paused"}>{rule.enabled ? "Enabled" : "Paused"}</span></article>)}</div> : <Empty icon={<Settings2/>} title="No rules for this chat" body="Create a keyword rule in the Automations section."/>)}
          </div>
        </section>}
      </div>
      </section>}
      {tab === "history" && <section className="content"><div className="section-head"><div><div className="eyebrow">MESSAGE ARCHIVE</div><h2>{historyScope ? historyScope.senderName + " in this chat" : "Recent messages"}</h2><p>{historyScope ? "Messages are filtered to this exact person and the originating group." : "Search the messages this dashboard has recorded. History is retained for 7 days."}</p></div>{historyScope && <button className="quiet-btn" onClick={() => { setHistoryScope(null); void api<MessageRecord[]>("/api/messages?limit=120").then(setMessageHistory); }}>Clear person filter</button>}</div><div className="search-box"><Search size={16} /><input placeholder="Search message text, sender or chat..." value={historySearch} onChange={(e) => setHistorySearch(e.target.value)} /></div><div className="message-history">{messageHistory.filter((message) => `${message.chatName} ${message.senderName} ${message.content}`.toLowerCase().includes(historySearch.toLowerCase())).map((message) => <article className={message.fromMe ? "history-message mine" : "history-message"} key={message.id}><div className="history-meta"><strong>{message.chatName}</strong><time>{fmt(message.timestamp)}</time></div><div className="history-sender">{message.fromMe ? "You" : message.senderName}</div><p>{message.content}</p></article>)}{messageHistory.length === 0 && <Empty icon={<HistoryIcon />} title="No messages recorded yet" body="Once WhatsApp is connected, incoming and outgoing text messages will appear here." />}</div></section>}
      {tab === "activity" && <section className="content"><div className="section-head"><div><div className="eyebrow">SYSTEM ACTIVITY</div><h2>Activity ledger</h2><p>Automation, AI checks, replies, summaries and connection events.</p></div></div>
        <div className="activity-list">{activity.map((event) => <article className="activity-row" key={event.id}><div className="activity-symbol"><ActivityIcon size={16} /></div><div className="activity-info"><strong>{event.action.replaceAll("_", " ")}</strong><small>{event.chatName ?? event.chatJid ?? "WhatsApp"}{event.detail ? ` · ${event.detail}` : ""}</small></div><div className="activity-meta"><span>{event.model ?? event.provider ?? "System"}</span><time>{fmt(event.createdAt)}</time></div></article>)}</div>
      </section>}
      <footer className="footer"><span>WHATSAPP CONTROL WORKSPACE</span><span>Messages retained for 7 days · Session keys stored in Neon</span></footer>
    </main>
    {toast && <div className="toast"><Check size={16} /> {toast}</div>}
  </div>;
}

function DraftCard({ item, busy, onSend, onRegenerate, onDismiss }: {
  item: Output & { triggerMessageContent?: string | null }; busy: boolean;
  onSend: (content: string) => void; onRegenerate: () => void; onDismiss: () => void;
}) {
  const [content, setContent] = useState(item.content);
  return <article className="draft-card"><div className="draft-head"><div className="contact"><div className="contact-avatar"><MessageCircle size={17} /></div><div><strong>{item.chatName}</strong><small>{item.chatJid}</small></div></div><time>{fmt(item.createdAt)}</time></div>
    {item.triggerMessageContent && <div className="incoming"><small>INCOMING MESSAGE</small><p>{item.triggerMessageContent}</p></div>}
    <label className="reply-label">YOUR REPLY <span>EDIT BEFORE SENDING</span></label><textarea value={content} onChange={(e) => setContent(e.target.value)} rows={3} />
    <div className="draft-actions"><button className="quiet-btn" disabled={busy} onClick={onDismiss}><X size={15} /> Dismiss</button><button className="quiet-btn" disabled={busy} onClick={onRegenerate}><RefreshCw size={15} /> Regenerate</button><button className="primary" disabled={busy || !content.trim()} onClick={() => onSend(content)}>{busy ? <LoaderCircle className="spin" size={15} /> : <Send size={15} />} Send reply</button></div>
  </article>;
}
function Empty({ icon, title, body }: { icon: ReactNode; title: string; body: string }) {
  return <div className="empty-state"><div>{icon}</div><h3>{title}</h3><p>{body}</p></div>;
}
