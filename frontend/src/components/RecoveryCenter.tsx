import { useCallback, useEffect, useMemo, useState } from "react";
import { Activity, AlertCircle, CalendarDays, CheckCircle2, Clock3, History, RefreshCw, Search, ShieldAlert } from "lucide-react";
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
  const [integrityDetails, setIntegrityDetails] = useState<Array<{jid:string;name:string;status:string;explanation:string;messageCount:number;largestGapSeconds:number;lastOutcome:string|null}>>([]);
  const [timeline, setTimeline] = useState<Array<{id:string;chat_name:string|null;status:string;outcome:string|null;source:string;requested_count:number;new_message_count:number;error:string|null;occurred_at:string;record_type?:string}>>([]);
  const [analytics, setAnalytics] = useState<{summary:Record<string,number>;repeatLoss:Array<{jid:string;name:string;unsuccessful_attempts:number;successful_attempts:number;recovered_messages:number}>}|null>(null);
  const [inboundHealth, setInboundHealth] = useState<{receipts:Record<string,number>;queue:Record<string,number>;failures:Array<{chat_jid:string;status:string;source:string;received_at:string;last_error:string}>;sync:Array<{source:string;sync_type:string;received_count:number;eligible_count:number;inserted_count:number;skipped_count:number;occurred_at:string}>;connection:Record<string,string|number|null>}|null>(null);
  const [selectedTimelineJid, setSelectedTimelineJid] = useState("");
  const [rangeChatJid,setRangeChatJid]=useState("");
  const [rangeFrom,setRangeFrom]=useState(()=>new Date(Date.now()-7*86400000).toISOString().slice(0,10));
  const [rangeTo,setRangeTo]=useState(()=>new Date().toISOString().slice(0,10));
  const [rangeRunning,setRangeRunning]=useState(false);
  const [rangeMessage,setRangeMessage]=useState("");
  const [liveEvents,setLiveEvents]=useState<Array<{chat_jid:string;chat_name:string;status:string;source:string;received_at:string;last_error:string|null}>>([]);
  const [liveUpdatedAt,setLiveUpdatedAt]=useState<string|null>(null);
  const [conversationTimeline, setConversationTimeline] = useState<{chat:{name:string};days:number;daily:Array<{day:string;message_count:number}>;gaps:Array<{gap_start:string;gap_end:string;gap_seconds:number}>}|null>(null);
  const load = useCallback(async (showLoading = true) => {
    if (showLoading) setLoading(true); setError("");
    try {
      const [chats, stats, prefs, details, events, metrics, inbound] = await Promise.all([
        api<RecoveryChat[]>("/api/recovery/chats"),
        api<IntegrityStats>("/api/recovery/integrity"),
        api<RecoveryPreferences>("/api/recovery/preferences"),
        api<Array<{jid:string;name:string;status:string;explanation:string;messageCount:number;largestGapSeconds:number;lastOutcome:string|null}>>("/api/recovery/integrity/details"),
        api<Array<{id:string;chat_name:string|null;status:string;outcome:string|null;source:string;requested_count:number;new_message_count:number;error:string|null;occurred_at:string;record_type?:string}>>("/api/recovery/timeline?limit=40"),
        api<{summary:Record<string,number>;repeatLoss:Array<{jid:string;name:string;unsuccessful_attempts:number;successful_attempts:number;recovered_messages:number}>}>("/api/recovery/analytics"),
        api<{receipts:Record<string,number>;queue:Record<string,number>;failures:Array<{chat_jid:string;status:string;source:string;received_at:string;last_error:string}>;sync:Array<{source:string;sync_type:string;received_count:number;eligible_count:number;inserted_count:number;skipped_count:number;occurred_at:string}>;connection:Record<string,string|number|null>}>("/api/recovery/inbound-health")
      ]);
      setItems(chats); setIntegrity(stats); setPreferences(prefs); setIntegrityDetails(details); setTimeline(events); setAnalytics(metrics); setInboundHealth(inbound);
    }
    catch (e) { setError(e instanceof Error ? e.message : "Could not inspect message gaps."); }
    finally { if (showLoading) setLoading(false); }
  }, []);
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => { if (!document.hidden) void load(false); }, 30000);
    return () => window.clearInterval(timer);
  }, [load]);
  useEffect(() => {
    if (!selectedTimelineJid) { setConversationTimeline(null); return; }
    let active = true;
    api<{chat:{name:string};days:number;daily:Array<{day:string;message_count:number}>;gaps:Array<{gap_start:string;gap_end:string;gap_seconds:number}>}>(
      `/api/recovery/conversation-timeline?chatJid=${encodeURIComponent(selectedTimelineJid)}&days=90`
    ).then((data) => { if (active) setConversationTimeline(data); })
      .catch((e) => { if (active) setError(e instanceof Error ? e.message : "Could not load conversation timeline."); });
    return () => { active = false; };
  }, [selectedTimelineJid]);
  useEffect(() => {
    let active=true;
    const poll=async()=>{if(document.hidden)return;try{
      const response=await api<{events:Array<{chat_jid:string;chat_name:string;status:string;source:string;received_at:string;last_error:string|null}>}>("/api/operations/inbound/recent?limit=30");
      if(active){setLiveEvents(response.events);setLiveUpdatedAt(new Date().toISOString());}
    }catch{/* next poll retries */}};
    void poll();const timer=window.setInterval(()=>void poll(),4000);
    const onVisible=()=>{if(!document.hidden)void poll();};
    document.addEventListener("visibilitychange",onVisible);
    return()=>{active=false;window.clearInterval(timer);document.removeEventListener("visibilitychange",onVisible);};
  }, []);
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
  const timelineMax = conversationTimeline ? Math.max(1, ...conversationTimeline.daily.map((day) => day.message_count)) : 1;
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
    <div className="recovery-integrity-detail">
      <div className="eyebrow">HISTORY INTEGRITY ENGINE</div>
      <h3>Why a conversation may be incomplete</h3>
      <div className="recovery-list">
        {integrityDetails.filter((item) => item.status !== "HISTORY_NOT_VERIFIED" || item.largestGapSeconds >= 259200).slice(0,30).map((item) => <div className="recovery-row" key={item.jid}>
          <span className="recovery-chat-copy"><strong>{item.name}</strong><small>{item.status.replaceAll("_"," ")}</small><small>{item.explanation}</small></span>
          <span className="recovery-gap">{item.messageCount.toLocaleString()} saved</span>
        </div>)}
      </div>
      <p className="recovery-footnote">Render downtime is matched against recorded disconnect/connect timestamps. Baileys skipped-payload counts are account-wide evidence, not proof that a particular chat lost a particular message. Full history is not enabled, so no conversation can be certified complete from local data alone.</p>
    </div>
    {analytics && <div className="recovery-analytics">
      <div className="eyebrow">LAST 30 DAYS</div><h3>Recovery performance</h3>
      <div className="recovery-integrity-grid">
        <div><strong>{analytics.summary.attempts ?? 0}</strong><small>Attempts</small></div>
        <div><strong>{analytics.summary.successful_attempts ?? 0}</strong><small>Recovered attempts</small></div>
        <div><strong>{analytics.summary.recovered_messages ?? 0}</strong><small>New messages</small></div>
        <div><strong>{analytics.summary.empty_attempts ?? 0}</strong><small>No new history</small></div>
      </div>
      {analytics.repeatLoss.length > 0 && <><h4>Chats with repeated unsuccessful attempts</h4>{analytics.repeatLoss.map((item) => <div className="recovery-results" key={item.jid}><span>{item.name}</span><strong>{item.unsuccessful_attempts} unsuccessful · {item.successful_attempts} successful</strong></div>)}</>}
    </div>}
    <div className="recovery-timeline">
      <div className="eyebrow">RECOVERY HISTORY</div><h3>Recent attempts</h3>
      {timeline.length === 0 ? <p className="recovery-footnote">No recovery attempts recorded yet.</p> : timeline.slice(0,20).map((event) => <div className="recovery-results" key={event.id}>
        <span><strong>{event.chat_name ?? "Conversation"}</strong><small>{new Date(event.occurred_at).toLocaleString()} · {event.source}</small></span>
        <strong>{event.outcome ?? event.status} · {event.new_message_count ?? 0} new</strong>
      </div>)}
    </div>
    {inboundHealth && <div className="recovery-inbound-panel">
      <div className="recovery-panel-heading"><span><Activity size={15}/> INCOMING MESSAGE PROTECTION</span><small>Observed by this backend</small></div>
      <div className="recovery-integrity-grid">
        <div><strong>{inboundHealth.receipts.observed_24h ?? 0}</strong><small>Events observed · 24h</small></div>
        <div><strong>{inboundHealth.receipts.handled ?? 0}</strong><small>Handled · 90 days</small></div>
        <div><strong>{inboundHealth.receipts.queued ?? 0}</strong><small>Waiting in queue</small></div>
        <div><strong>{inboundHealth.receipts.failed ?? 0}</strong><small>Failed processing</small></div>
        <div><strong>{inboundHealth.receipts.rejected ?? 0}</strong><small>Rejected payloads</small></div>
      </div>
      <div className="recovery-queue-line">Queue: {inboundHealth.queue.pending ?? 0} pending · {inboundHealth.queue.processing ?? 0} processing · {inboundHealth.queue.terminal_failed ?? 0} terminal failures</div>
      {inboundHealth.failures.length > 0 && <div className="recovery-failure-list">{inboundHealth.failures.slice(0,5).map((failure,index) => <div key={`${failure.chat_jid}-${failure.received_at}-${index}`}><strong>{failure.status}</strong><span>{failure.last_error || "No error detail"}</span><small>{new Date(failure.received_at).toLocaleString()}</small></div>)}</div>}
      {inboundHealth.sync.length > 0 && <div className="recovery-sync-list"><strong>Latest WhatsApp history batches</strong>{inboundHealth.sync.slice(0,3).map((batch,index) => <div key={`${batch.source}-${batch.occurred_at}-${index}`}><span>{batch.source} · {batch.sync_type || "unknown"}</span><strong>{batch.inserted_count}/{batch.received_count} saved · {batch.skipped_count} skipped</strong></div>)}</div>}
      <p className="recovery-footnote">This ledger proves which messages reached the backend and whether they entered its durable queue. It cannot record messages WhatsApp never delivered while the backend was offline; those are estimated from reconnect and history-sync evidence.</p>
    </div>}
    <div className="recovery-conversation-timeline">
      <div className="recovery-panel-heading"><span><CalendarDays size={15}/> CONVERSATION HISTORY MAP</span><small>Last 90 days</small></div>
      <select aria-label="Choose conversation history timeline" value={selectedTimelineJid} onChange={(event) => setSelectedTimelineJid(event.target.value)}>
        <option value="">Choose a conversation…</option>
        {integrityDetails.map((item) => <option key={item.jid} value={item.jid}>{item.name}</option>)}
      </select>
      {conversationTimeline && <>
        <div className="recovery-timeline-title"><strong>{conversationTimeline.chat.name}</strong><small>{conversationTimeline.daily.length} days in window · {conversationTimeline.gaps.length} gaps of 3+ days</small></div>
        <div className="recovery-day-bars">
          {conversationTimeline.daily.map((day) => {
            return <div className="recovery-day-bar" key={day.day} title={`${new Date(day.day).toLocaleDateString()}: ${day.message_count} messages`}>
              <span style={{height:`${day.message_count ? Math.max(3,day.message_count/timelineMax*100) : 1}%`}}/>
            </div>;
          })}
        </div>
        <div className="recovery-gap-list">
          {conversationTimeline.gaps.slice(0,8).map((gap) => <div key={gap.gap_start}><strong>{duration(Number(gap.gap_seconds))}</strong><span>{new Date(gap.gap_start).toLocaleDateString()} → {new Date(gap.gap_end).toLocaleDateString()}</span></div>)}
          {conversationTimeline.gaps.length === 0 && <small>No gaps of three days or more were found in this window.</small>}
        </div>
      </>}
    </div>
    <div className="recovery-integrity-detail">
      <div className="eyebrow">TARGETED HISTORY RECOVERY</div><h3>Recover a specific period</h3>
      <p className="recovery-footnote">The end date anchors the request. The start date is recorded for tracking, but WhatsApp decides what older messages it can return; this is not an exact date-bounded export.</p>
      <div className="recovery-range-controls">
        <select aria-label="Conversation for date-range recovery" value={rangeChatJid} onChange={e=>setRangeChatJid(e.target.value)}>
          <option value="">Choose a conversation…</option>{items.map(item=><option key={item.jid} value={item.jid}>{item.name}</option>)}
        </select>
        <label>From <input type="date" value={rangeFrom} max={rangeTo} onChange={e=>setRangeFrom(e.target.value)}/></label>
        <label>To <input type="date" value={rangeTo} min={rangeFrom} max={new Date().toISOString().slice(0,10)} onChange={e=>setRangeTo(e.target.value)}/></label>
        <button className="quiet-btn small-btn" disabled={!rangeChatJid||rangeRunning||!rangeFrom||!rangeTo||rangeFrom>=rangeTo} onClick={()=>void(async()=>{
          setRangeRunning(true);setRangeMessage("");setError("");
          try{const result=await api<{anchorAt:string}>("/api/recovery/range",{method:"POST",body:JSON.stringify({
            chatJid:rangeChatJid,from:new Date(rangeFrom+"T00:00:00.000Z").toISOString(),to:new Date(rangeTo+"T23:59:59.999Z").toISOString(),count:75})});
            setRangeMessage("Request sent. WhatsApp controls what it supplies. Anchor: "+new Date(result.anchorAt).toLocaleString());await load();
          }catch(e){setError(e instanceof Error?e.message:"Could not start recovery.");}finally{setRangeRunning(false);}
        })()}>{rangeRunning?<RefreshCw className="spin" size={13}/>:<History size={13}/>} Recover period</button>
      </div>{rangeMessage&&<p className="recovery-footnote recovery-ok">{rangeMessage}</p>}
    </div>
    <div className="recovery-inbound-panel">
      <div className="recovery-panel-heading"><span><Activity size={15}/> LIVE INCOMING MESSAGE STREAM</span><small>{liveUpdatedAt?"Updated "+new Date(liveUpdatedAt).toLocaleTimeString():"Connecting…"}</small></div>
      <div className="recovery-live-list">{liveEvents.slice(0,12).map((event,index)=><div key={event.chat_jid+"-"+event.received_at+"-"+index}>
        <span className={"recovery-live-dot "+(event.status==="HANDLED"?"handled":event.status==="FAILED"||event.status==="REJECTED"?"failed":"pending")}/>
        <span><strong>{event.chat_name}</strong><small>{event.source} · {event.status} · {new Date(event.received_at).toLocaleTimeString()}</small></span>
        {event.last_error&&<small>{event.last_error}</small>}
      </div>)}{!liveEvents.length&&<p className="recovery-footnote">No incoming events recorded yet. Only events observed by this backend appear here.</p>}</div>
      <p className="recovery-footnote">Refreshes every four seconds while visible. This is a recent-event monitor, not a guaranteed push stream.</p>
    </div>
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
