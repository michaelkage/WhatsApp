import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import { CalendarClock, Check, Clock3, Plus, RefreshCw, ShieldCheck, ToggleLeft, ToggleRight } from "lucide-react";
import { api, type Chat } from "../lib/api";

type Props = { chats: Chat[]; timeFormat: "12h" | "24h" };
type ScheduledMessage = {
  id: number; chatJid: string; chatName: string; content: string; sendAt: string; recurrence: string | null;
  status: string; sentAt: string | null; lastError: string | null;
};
type AutomationRule = {
  id: number; chatJid: string; chatName: string; name: string; triggerKeyword: string;
  responseText: string; enabled: boolean; matchType: string; caseSensitive: boolean; senderContains: string | null;
  priority: number; cooldownSeconds: number; lastMatchedAt: string | null; createdAt: string;
};
const displayDateTime = (value: string, format: "12h" | "24h") => new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", hour12: format === "12h" }).format(new Date(value));
const localDateTime = (value: Date) => {
  const offset = value.getTimezoneOffset() * 60_000;
  return new Date(value.getTime() - offset).toISOString().slice(0, 16);
};

export default function AutomationCenter({ chats, timeFormat }: Props) {
  const [scheduled, setScheduled] = useState<ScheduledMessage[]>([]);
  const [editingScheduleId, setEditingScheduleId] = useState<number | null>(null);
  const [editingContent, setEditingContent] = useState("");
  const [editingSendAt, setEditingSendAt] = useState("");
  const [editingRecurrence, setEditingRecurrence] = useState<"NONE" | "DAILY" | "WEEKLY" | "MONTHLY">("NONE");
  const [rules, setRules] = useState<AutomationRule[]>([]);
  const [chatJid, setChatJid] = useState("");
  const [message, setMessage] = useState("");
  const [sendAt, setSendAt] = useState(localDateTime(new Date(Date.now() + 30 * 60_000)));
  const [recurrence, setRecurrence] = useState<"NONE" | "DAILY" | "WEEKLY" | "MONTHLY">("NONE");
  const [ruleChatJid, setRuleChatJid] = useState("");
  const [ruleName, setRuleName] = useState("");
  const [keyword, setKeyword] = useState("");
  const [responseText, setResponseText] = useState("");
  const [matchType, setMatchType] = useState<"CONTAINS" | "EXACT" | "STARTS_WITH">("CONTAINS");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [senderContains, setSenderContains] = useState("");
  const [priority, setPriority] = useState("100");
  const [cooldownSeconds, setCooldownSeconds] = useState("0");
  const [previewMessage, setPreviewMessage] = useState("");
  const [previewResult, setPreviewResult] = useState<{ matchedRule: { id: number; name: string; priority: number; isPreviewCandidate: boolean } | null; coolingDownRuleIds: number[]; action: string; muted: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
    const [messages, automations] = await Promise.all([
      api<ScheduledMessage[]>("/api/scheduled-messages?limit=60"),
      api<AutomationRule[]>("/api/automation-rules")
    ]);
    setScheduled(messages);
    setRules(automations);
    const firstSendableChat = chats.find((chat) => chat.canSend);
    if (!chatJid && firstSendableChat) setChatJid(firstSendableChat.jid);
    const direct = chats.find((chat) => !chat.isGroup);
    if (!ruleChatJid && direct) setRuleChatJid(direct.jid);
    } finally { setLoading(false); }
  }, [chats, chatJid, ruleChatJid]);

  useEffect(() => { void refresh().catch((e) => setError(e instanceof Error ? e.message : "Could not load automations")); }, [refresh]);

  const scheduleMessage = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true); setError(""); setNotice("");
    try {
      await api("/api/scheduled-messages", {
        method: "POST",
        body: JSON.stringify({ chatJid, content: message.trim(), sendAt: new Date(sendAt).toISOString(), recurrence })
      });
      setMessage("");
      setNotice("Message scheduled. It will send even if this browser is closed.");
      await refresh();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not schedule message"); }
    finally { setBusy(false); }
  };

  const createRule = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true); setError(""); setNotice("");
    try {
      await api("/api/automation-rules", {
        method: "POST",
        body: JSON.stringify({ chatJid: ruleChatJid, name: ruleName.trim(), triggerKeyword: keyword.trim(), responseText: responseText.trim(), matchType, caseSensitive, senderContains: senderContains.trim() || undefined, priority: Number(priority), cooldownSeconds: Number(cooldownSeconds) })
      });
      setRuleName(""); setKeyword(""); setResponseText(""); setSenderContains(""); setPreviewResult(null);
      setNotice("Keyword rule created. Matching messages will create a draft for approval.");
      await refresh();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not create rule"); }
    finally { setBusy(false); }
  };

  const previewRule = async () => {
    if (!ruleChatJid || !previewMessage.trim()) return;
    setBusy(true); setError(""); setPreviewResult(null);
    try {
      const result = await api<{ matchedRule: { id: number; name: string; priority: number; isPreviewCandidate: boolean } | null; coolingDownRuleIds: number[]; action: string; muted: boolean }>("/api/automation-rules/preview", {
        method: "POST",
        body: JSON.stringify({
          chatJid: ruleChatJid, content: previewMessage.trim(),
          senderName: senderContains.trim() || "Preview sender",
          candidate: {
            name: ruleName.trim() || "New rule", triggerKeyword: keyword.trim(),
            responseText: responseText.trim(), matchType, caseSensitive,
            senderContains: senderContains.trim() || null,
            priority: Number(priority), cooldownSeconds: Number(cooldownSeconds)
          }
        })
      });
      setPreviewResult(result);
    } catch (e) { setError(e instanceof Error ? e.message : "Could not preview this rule."); }
    finally { setBusy(false); }
  };

  const cancelScheduled = async (id: number) => {
    setBusy(true); setError(""); setNotice("");
    try {
      await api("/api/scheduled-messages/" + id + "/cancel", { method: "PATCH" });
      setNotice("Scheduled message cancelled.");
      await refresh();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not cancel message"); }
    finally { setBusy(false); }
  };

  const beginScheduleEdit = (item: ScheduledMessage) => {
    setEditingScheduleId(item.id);
    setEditingContent(item.content);
    setEditingSendAt(localDateTime(new Date(item.sendAt)));
    setEditingRecurrence((item.recurrence as "DAILY" | "WEEKLY" | "MONTHLY" | null) ?? "NONE");
  };

  const saveScheduleEdit = async (id: number) => {
    if (!editingContent.trim() || !editingSendAt) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await api("/api/scheduled-messages/" + id, {
        method: "PATCH",
        body: JSON.stringify({
          content: editingContent.trim(),
          sendAt: new Date(editingSendAt).toISOString(),
          recurrence: editingRecurrence
        })
      });
      setEditingScheduleId(null);
      setNotice("Scheduled message updated.");
      await refresh();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not update scheduled message"); }
    finally { setBusy(false); }
  };

  const toggleRule = async (rule: AutomationRule) => {
    setBusy(true); setError(""); setNotice("");
    try {
      await api("/api/automation-rules/" + rule.id, {
        method: "PATCH", body: JSON.stringify({ enabled: !rule.enabled })
      });
      await refresh();
      setNotice(rule.enabled ? "Rule paused." : "Rule enabled.");
    } catch (e) { setError(e instanceof Error ? e.message : "Could not update rule"); }
    finally { setBusy(false); }
  };

  const directChats = chats.filter((chat) => !chat.isGroup);
  return <section className="content automation-center">
    <div className="section-head"><div><div className="eyebrow">AUTOMATION WORKSHOP</div><h2>Scheduled messages & rules</h2><p>Scheduled messages are sent by the backend. Keyword rules create drafts; they never send on their own.</p></div><button className="icon-btn" title="Refresh automations" onClick={() => void refresh()}><RefreshCw size={16}/></button></div>
    {error && <div className="error-banner">{error}</div>}
    {notice && <div className="automation-notice"><Check size={15}/>{notice}</div>}
    {(busy || loading) && <div className="request-progress automation-progress" role="status" aria-live="polite"><div className="request-progress-track"><span/></div><span>{busy ? "Saving automation changes…" : "Loading your automations…"}</span></div>}\n    <div className="automation-grid">
      <section className="automation-panel">
        <div className="automation-heading"><CalendarClock size={18}/><div><h3>Schedule a message</h3><p>Choose a chat and a future send time.</p></div></div>
        <form onSubmit={scheduleMessage}>
          <label>Send to</label>
          <select required value={chatJid} onChange={(event) => setChatJid(event.target.value)}>
            <option value="">Choose a chat</option>
            {chats.filter((chat) => chat.canSend).map((chat) => <option value={chat.jid} key={chat.jid}>{chat.name}{chat.isGroup ? " · Group" : ""}</option>)}
          </select>
          <label>Message</label>
          <textarea required rows={4} maxLength={4000} value={message} onChange={(event) => setMessage(event.target.value)} placeholder="Write the message you want sent..."/>
          <label>Send at (your local time)</label>
          <input required type="datetime-local" value={sendAt} min={localDateTime(new Date(Date.now() + 10_000))} onChange={(event) => setSendAt(event.target.value)}/>
          <label>Repeat</label><select value={recurrence} onChange={(event) => setRecurrence(event.target.value as typeof recurrence)}><option value="NONE">Once</option><option value="DAILY">Every day</option><option value="WEEKLY">Every week</option><option value="MONTHLY">Every month</option></select>
          <button className="primary full" type="submit" disabled={busy || !chatJid || !message.trim()}><Plus size={15}/> Schedule message</button>
        </form>
      </section>
      <section className="automation-panel">
        <div className="automation-heading"><ShieldCheck size={18}/><div><h3>Keyword rule</h3><p>When a direct chat message contains a keyword, create a ready-to-review reply draft.</p></div></div>
        <form onSubmit={createRule}>
          <label>Individual chat</label>
          <select required value={ruleChatJid} onChange={(event) => setRuleChatJid(event.target.value)}>
            <option value="">Choose a direct chat</option>
            {directChats.map((chat) => <option value={chat.jid} key={chat.jid}>{chat.name}</option>)}
          </select>
          <label>Rule name</label>
          <input required maxLength={80} value={ruleName} onChange={(event) => setRuleName(event.target.value)} placeholder="e.g. Pricing questions"/>
          <label>Match type</label><select value={matchType} onChange={(event) => setMatchType(event.target.value as typeof matchType)}><option value="CONTAINS">Contains this text</option><option value="EXACT">Exact message</option><option value="STARTS_WITH">Starts with</option></select>
          <label>Match text</label>
          <input required minLength={2} maxLength={100} value={keyword} onChange={(event) => setKeyword(event.target.value)} placeholder="e.g. price"/>
          <label>Only when sender name contains (optional)</label><input maxLength={120} value={senderContains} onChange={(event) => setSenderContains(event.target.value)} placeholder="e.g. Esther"/>
          <label className="automation-check"><input type="checkbox" checked={caseSensitive} onChange={(event) => setCaseSensitive(event.target.checked)}/> Match uppercase/lowercase exactly</label>
          <label>Priority (0–1000; higher wins)</label><input type="number" min="0" max="1000" value={priority} onChange={(event) => setPriority(event.target.value)} />
          <label>Cooldown (seconds; 0 means no cooldown)</label><input type="number" min="0" max="86400" value={cooldownSeconds} onChange={(event) => setCooldownSeconds(event.target.value)} />
          <label>Create this draft reply</label>
          <textarea required rows={3} maxLength={2000} value={responseText} onChange={(event) => setResponseText(event.target.value)} placeholder="The reply to prepare for your approval..."/>
          <label>Try a sample incoming message</label><textarea rows={2} maxLength={4000} value={previewMessage} onChange={(event) => setPreviewMessage(event.target.value)} placeholder="Paste a message to see which rule would win..."/>
          <button className="secondary full" type="button" disabled={busy || !ruleChatJid || !previewMessage.trim()} onClick={() => void previewRule()}>Preview rule match</button>
          {previewResult && <div className="automation-notice">{previewResult.muted ? "This chat is muted, so automations are paused." : previewResult.matchedRule ? previewResult.matchedRule.isPreviewCandidate ? "Your new rule would win and create a draft for approval." : `An existing rule (“${previewResult.matchedRule.name}”, priority ${previewResult.matchedRule.priority}) would win first.` : previewResult.coolingDownRuleIds.length ? "Matching rules are currently cooling down." : "No enabled rule would match this message."} No message will be sent.</div>}
          <button className="primary full" type="submit" disabled={busy || !ruleChatJid || !ruleName.trim() || !keyword.trim() || !responseText.trim() || !Number.isInteger(Number(priority)) || Number(priority) < 0 || Number(priority) > 1000 || !Number.isInteger(Number(cooldownSeconds)) || Number(cooldownSeconds) < 0 || Number(cooldownSeconds) > 86400}><Plus size={15}/> Create rule</button>
        </form>
      </section>
    </div>
    <section className="automation-panel automation-list-panel">
      <div className="automation-heading"><Clock3 size={18}/><div><h3>Scheduled messages</h3><p>Upcoming, sent, cancelled, failed and uncertain messages. Uncertain means WhatsApp may have received it; check the conversation before retrying.</p></div></div>
      {scheduled.length ? <div className="automation-rows">{scheduled.map((item) => <article className="automation-row" key={item.id}>
        {editingScheduleId === item.id ? <div className="schedule-edit-form">
          <textarea rows={3} maxLength={4000} value={editingContent} onChange={(event) => setEditingContent(event.target.value)} />
          <label>Send at</label><input type="datetime-local" min={localDateTime(new Date(Date.now() + 10_000))} value={editingSendAt} onChange={(event) => setEditingSendAt(event.target.value)} />
          <label>Repeat</label><select value={editingRecurrence} onChange={(event) => setEditingRecurrence(event.target.value as typeof editingRecurrence)}><option value="NONE">Once</option><option value="DAILY">Every day</option><option value="WEEKLY">Every week</option><option value="MONTHLY">Every month</option></select>
          <div className="schedule-edit-actions"><button className="primary" disabled={busy || !editingContent.trim() || !editingSendAt} onClick={() => void saveScheduleEdit(item.id)}>Save changes</button><button className="quiet-btn" disabled={busy} onClick={() => setEditingScheduleId(null)}>Discard</button></div>
        </div> : <div className="automation-row-main"><strong>{item.chatName}</strong><p>{item.content}</p><small>{displayDateTime(item.sendAt, timeFormat)} · {item.status}{item.recurrence ? ` · repeats ${item.recurrence.toLowerCase()}` : ""}</small>{item.lastError && <small className="automation-error">{item.lastError}</small>}</div>}
        {item.status === "SCHEDULED" && editingScheduleId !== item.id && <div className="schedule-row-actions"><button className="quiet-btn small-btn" disabled={busy} onClick={() => beginScheduleEdit(item)}>Edit</button><button className="quiet-btn small-btn" disabled={busy} onClick={() => void cancelScheduled(item.id)}>Cancel</button></div>}
      </article>)}</div> : <p className="automation-empty">No scheduled messages yet.</p>}
    </section>
    <section className="automation-panel automation-list-panel">
      <div className="automation-heading"><ShieldCheck size={18}/><div><h3>Keyword rules</h3><p>Rules only run for individual chats. Group replies remain disabled.</p></div></div>
      {rules.length ? <div className="automation-rows">{rules.map((rule) => <article className="automation-row" key={rule.id}>
        <div className="automation-row-main"><strong>{rule.name} · {rule.chatName}</strong><p>{rule.matchType.toLowerCase().replace("_", " ")} <b>{rule.triggerKeyword}</b>{rule.senderContains ? ` · sender contains ${rule.senderContains}` : ""}</p><small>{rule.caseSensitive ? "Case-sensitive" : "Case-insensitive"} · Priority {rule.priority} · Cooldown {rule.cooldownSeconds ? rule.cooldownSeconds + "s" : "off"} · Draft: {rule.responseText}</small></div>
        <button className="quiet-btn small-btn" disabled={busy} onClick={() => void toggleRule(rule)}>{rule.enabled ? <><ToggleRight size={15}/> Enabled</> : <><ToggleLeft size={15}/> Paused</>}</button>
      </article>)}</div> : <p className="automation-empty">No keyword rules yet.</p>}
    </section>
  </section>;
}
