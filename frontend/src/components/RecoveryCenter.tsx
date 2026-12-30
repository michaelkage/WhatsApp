import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertCircle, CheckCircle2, Clock3, History, RefreshCw, Search, ShieldAlert } from "lucide-react";
import { api } from "../lib/api";

type RecoveryChat = {
  jid: string; name: string; isGroup: boolean; messageCount: number;
  oldestMessageAt: string; newestMessageAt: string; largestGapSeconds: number;
  largeGapCount: number; lastStatus: "REQUESTED" | "FAILED" | null;
  lastRequestedCount: number | null; lastRequestedAt: string | null;
  lastReceivedCount: number | null; lastError: string | null; newMessageCount: number | null;
  lastOutcome: string | null; lastCompletedAt: string | null; lastSource: string | null; lastPriority: number | null;
};
type RecoveryOutcome = { jid: string; status: string; error?: string };
type RecoveryPreferences = { automaticRecoveryEnabled: boolean; maxReconnectChats: number };
type IntegrityStats = { chats_scanned: number; chats_with_gaps: number; total_large_gaps: number; messages_scanned: number };
const duration = (seconds: number) => {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  return days ? `${days}d ${hours}h` : `${hours}h`;
};
const relative = (value: string | null) => {
  if (!value) return "Never requested";
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 60000));
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
};
export default function RecoveryCenter() {
  const [items, setItems] = useState<RecoveryChat[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<RecoveryOutcome[]>([]);
  const [error, setError] = useState("");
  const [preferences, setPreferences] = useState<RecoveryPreferences>({ automaticRecoveryEnabled: false, maxReconnectChats: 3 });
  const [integrity, setIntegrity] = useState<IntegrityStats | null>(null);
  const [savingPreferences, setSavingPreferences] = useState(false);
  const load = useCallback(async (showLoading = true) => {
    if (showLoading) setLoading(true); setError("");
    try {
      const [chats, stats, prefs] = await Promise.all([
        api<RecoveryChat[]>("/api/recovery/chats"),
        api<IntegrityStats>("/api/recovery/integrity"),
        api<RecoveryPreferences>("/api/recovery/preferences")
      ]);
      setItems(chats); setIntegrity(stats); setPreferences(prefs);
    }
    catch (e) { setError(e instanceof Error ? e.message : "Could not inspect message gaps."); }
    finally { if (showLoading) setLoading(false); }
  }, []);
  useEffect(() => { void load(); const timer = window.setInterval(() => { void load(false); }, 6000); return () => window.clearInterval(timer); }, [load]);
  const visible = useMemo(() => items.filter((item) => item.name.toLowerCase().includes(search.toLowerCase())), [items, search]);
  const toggle = (jid: string) => setSelected((current) => current.includes(jid) ? current.filter((id) => id !== jid) : current.length < 8 ? [...current, jid] : current);
  const updateAutomaticRecovery = async (enabled: boolean) => {
    setSavingPreferences(true); setError("");
    try {
      const updated = await api<RecoveryPreferences>("/api/recovery/preferences", {
        method: "PATCH", body: JSON.stringify({ automaticRecoveryEnabled: enabled })
      });
      setPreferences(updated);
    } catch (e) { setError(e instanceof Error ? e.message : "Could not save recovery settings."); }
    finally { setSavingPreferences(false); }
  };
  const recover = async () => {
    if (!selected.length || running) return;
    setRunning(true); setError(""); setResult([]);
    try {
      const response = await api<{success:boolean;outcomes:RecoveryOutcome[]}>("/api/recovery/run", {
        method: "POST", body: JSON.stringify({ chatJids: selected, count: 50 })
      });
      setResult(response.outcomes);
      setSelected([]);
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not start recovery."); }
    finally { setRunning(false); }
  };
  return <section className="content recovery-center">
    <div className="section-head"><div><div className="eyebrow">MESSAGE INTEGRITY</div><h2>Missing-message recovery</h2><p>Find conversations with unusually large gaps in their saved timeline and request older messages in batches.</p></div><button className="quiet-btn small-btn" disabled={loading || running} onClick={() => void load()}><RefreshCw size={13}/> Refresh</button></div>
    {integrity && <div className="recovery-integrity-grid">
      <div><strong>{integrity.chats_scanned.toLocaleString()}</strong><small>Chats scanned</small></div>
      <div><strong>{integrity.chats_with_gaps.toLocaleString()}</strong><small>Chats with gaps</small></div>
      <div><strong>{integrity.total_large_gaps.toLocaleString()}</strong><small>Gaps over 3 days</small></div>
      <div><strong>{integrity.messages_scanned.toLocaleString()}</strong><small>Messages checked</small></div>
    </div>}
    <div className="recovery-auto-setting">
      <span><strong>Automatic reconnect recovery</strong><small>When enabled, prioritises recently active chats after a long WhatsApp disconnection. It requests up to 30 messages from a maximum of three chats by default.</small></span>
      <input aria-label="Enable automatic reconnect recovery" type="checkbox" checked={preferences.automaticRecoveryEnabled} disabled={savingPreferences} onChange={(event) => void updateAutomaticRecovery(event.target.checked)}/>
    </div>
    <div className="recovery-explainer"><ShieldAlert size={17}/><span>Gap detection is a clue, not proof that messages are missing. Quiet conversations can naturally have long pauses. Recovery only asks WhatsApp for older messages it is willing to provide.</span></div>
    <div className="recovery-toolbar"><div className="search-box"><Search size={15}/><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Find a conversation…"/></div><button className="primary" disabled={!selected.length || running} onClick={() => void recover()}>{running ? <RefreshCw className="spin" size={14}/> : <History size={14}/>} Recover selected ({selected.length}/8)</button></div>
    {error && <div className="recovery-error" role="alert"><AlertCircle size={15}/>{error}</div>}
    {result.length > 0 && <div className="recovery-results">{result.map((item) => <div key={item.jid}><span>{items.find((chat) => chat.jid === item.jid)?.name ?? "Conversation"}</span><strong className={item.status === "REQUESTED" ? "recovery-ok" : "recovery-failed"}>{item.status === "REQUESTED" ? "Request sent" : item.error ?? "Failed"}</strong></div>)}</div>}
    {loading ? <div className="request-progress"><div className="request-progress-track"><span/></div><span>Checking saved conversation timelines…</span></div> : visible.length === 0 ? <div className="system-clean-state">{items.length ? "No conversations match this search." : "No suspicious gaps found. Your saved message timelines look consistent."}</div> : <div className="recovery-list">
      {visible.map((item) => <label className={selected.includes(item.jid) ? "recovery-row selected" : "recovery-row"} key={item.jid}>
        <input type="checkbox" checked={selected.includes(item.jid)} disabled={!selected.includes(item.jid) && selected.length >= 8} onChange={() => toggle(item.jid)}/>
        <span className="recovery-chat-copy"><strong>{item.name}</strong><small>{item.isGroup ? "Group" : "Direct chat"} · {item.messageCount.toLocaleString()} saved messages · {item.largeGapCount} gaps over 3 days</small><small>Largest gap: {duration(item.largestGapSeconds)} · Last saved: {new Date(item.newestMessageAt).toLocaleString()}</small><small>Recovery: {item.lastOutcome ? `${item.lastOutcome.replaceAll("_", " ").toLowerCase()} · ${relative(item.lastRequestedAt)}` : item.lastStatus ? `waiting for WhatsApp · ${relative(item.lastRequestedAt)}` : "Not attempted"}</small><small>{item.newMessageCount ? `${item.newMessageCount} new messages recovered` : item.lastStatus === "REQUESTED" && !item.lastOutcome ? "Waiting for incoming history…" : item.lastSource === "RECONNECT" ? "Reconnect priority recovery" : ""}</small>{item.lastError && <small className="recovery-last-error">{item.lastError}</small>}</span>
        <span className="recovery-gap"><Clock3 size={13}/>{duration(item.largestGapSeconds)}</span>
        {item.lastStatus === "REQUESTED" ? <CheckCircle2 className="recovery-state-ok" size={17}/> : item.lastStatus === "FAILED" ? <AlertCircle className="recovery-state-failed" size={17}/> : null}
      </label>)}
    </div>}
    <p className="recovery-footnote">Up to 8 manual conversations per batch · 50 messages per manual request · live progress refreshes every 6 seconds. Recovered counts include only message IDs not previously saved. A request being accepted does not guarantee WhatsApp will return messages.</p>
  </section>;
}
