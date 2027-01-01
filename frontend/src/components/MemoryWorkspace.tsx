import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { Brain, CalendarClock, CheckCircle2, Clock3, LoaderCircle, RefreshCw, Search, Users } from "lucide-react";
import { api } from "../lib/api";

type Source = { ref: string; messageId: string; chatJid: string; chatName: string; senderName: string; timestamp: string; excerpt: string };
type Memory = { id: number; chatJid: string; subject: string; category: string; fact: string; confidence: number; evidenceMessageIds: string[]; lastObservedAt: string | null; isPinned?: boolean; userEdited?: boolean };
type Person = { id: number; chat_jid: string; person_jid: string | null; person_name: string; recurring_topics: string[]; responsibilities: string[]; evidence_message_ids: string[] };
type Commitment = { id: number; chatJid: string; ownerName: string | null; description: string; dueAt: string | null; status: string; evidenceMessageIds: string[]; completionEvidenceIds: string[]; updatedAt: string };
type TimelineEvent = { id: number; chatJid: string; eventAt: string; eventType: string; title: string; detail: string; participants: string[]; importance: number; evidenceMessageIds: string[] };
type Overview = { memories: Memory[]; people: Person[]; commitments: Commitment[]; events: TimelineEvent[]; sources: Source[] };
type SearchResult = { events: TimelineEvent[]; memories: Memory[]; sources: Source[]; messageCount: number };
type Notification = { id:number; chatJid:string|null; chatName:string|null; kind:string; severity:string; title:string; detail:string; evidenceMessageIds:string[]; commitmentId:number|null; createdAt:string; readAt:string|null };
type Relationship = { id:number; chatJid:string; chatName:string; personJid:string|null; personName:string; recurringTopics:string[]; responsibilities:string[]; evidenceMessageIds:string[]; recentMessages:number; previousMessages:number; activityChangePercent:number|null };
type Conflict = { id:number; chatJid:string; subjectKey:string; memoryIds:number[]; explanation:string; status:string; createdAt:string; memories:{id:number;subject:string;fact:string;evidenceMessageIds:string[]}[] };
type Preferences = { proactiveEnabled:boolean; dueSoonDays:number; relationshipInsightsEnabled:boolean; voiceTranscriptionEnabled:boolean };
type Props = { chatJids: string[]; onOpenSource?: (source: Source) => void };

const sections = [
  { id: "memory", label: "Memory", icon: Brain },
  { id: "people", label: "People", icon: Users },
  { id: "commitments", label: "Commitments", icon: CheckCircle2 },
  { id: "timeline", label: "Timeline", icon: CalendarClock },
  { id: "relationships", label: "Relationships", icon: Users },
  { id: "alerts", label: "Alerts", icon: Clock3 },
  { id: "settings", label: "Settings", icon: Brain }
] as const;

export default function MemoryWorkspace({ chatJids, onOpenSource }: Props) {
  const [section, setSection] = useState<(typeof sections)[number]["id"]>("memory");
  const [overview, setOverview] = useState<Overview>({ memories: [], people: [], commitments: [], events: [], sources: [] });
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchResult, setSearchResult] = useState<SearchResult | null>(null);
  const [updatingCommitmentId, setUpdatingCommitmentId] = useState<number | null>(null);
  const [editingMemoryId, setEditingMemoryId] = useState<number | null>(null);
  const [draftSubject, setDraftSubject] = useState("");
  const [draftFact, setDraftFact] = useState("");
  const [draftCategory, setDraftCategory] = useState("CONTEXT");
  const [mutatingMemoryId, setMutatingMemoryId] = useState<number | null>(null);
  const [deleteMemoryId, setDeleteMemoryId] = useState<number | null>(null);
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [relationships, setRelationships] = useState<Relationship[]>([]);
  const [conflicts, setConflicts] = useState<Conflict[]>([]);
  const [preferences, setPreferences] = useState<Preferences>({proactiveEnabled:true,dueSoonDays:3,relationshipInsightsEnabled:true,voiceTranscriptionEnabled:false});
  const [savingPreferences, setSavingPreferences] = useState(false);
  const scopeKey = useMemo(() => [...new Set(chatJids)].sort().join("|"), [chatJids]);

  const loadOverview = useCallback(async () => {
    if (!chatJids.length) return;
    setLoading(true);
    setError("");
    try {
      const [data, inbox, relationshipData, conflictData, preferenceData] = await Promise.all([
        api<Overview>("/api/intelligence/overview", { method: "POST", body: JSON.stringify({ chatJids }) }),
        api<{notifications:Notification[]}>("/api/intelligence/notifications/selected", {method:"POST",body:JSON.stringify({chatJids})}),
        api<{people:Relationship[]}>("/api/intelligence/relationships", {method:"POST",body:JSON.stringify({chatJids})}),
        api<{conflicts:Conflict[]}>("/api/intelligence/conflicts", {method:"POST",body:JSON.stringify({chatJids})}),
        api<Preferences>("/api/intelligence/preferences")
      ]);
      setOverview(data); setNotifications(inbox.notifications); setRelationships(relationshipData.people);
      setConflicts(conflictData.conflicts); setPreferences(preferenceData);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load saved intelligence.");
    } finally {
      setLoading(false);
    }
  }, [scopeKey]);

  useEffect(() => { void loadOverview(); }, [loadOverview]);

  useEffect(() => {
    const pollInbox = async () => {
      if (document.visibilityState === "hidden" || !chatJids.length) return;
      try {
        const inbox = await api<{notifications:Notification[]}>("/api/intelligence/notifications/selected", {
          method: "POST", body: JSON.stringify({ chatJids })
        });
        setNotifications(inbox.notifications);
      } catch {
        // Keep the last known inbox visible; the next foreground poll retries.
      }
    };
    const timer = window.setInterval(() => void pollInbox(), 60_000);
    return () => window.clearInterval(timer);
  }, [scopeKey]);

  const refresh = async () => {
    if (refreshing || !chatJids.length) return;
    setRefreshing(true);
    setError("");
    try {
      await api("/api/intelligence/refresh", { method: "POST", body: JSON.stringify({ chatJids }) });
      await loadOverview();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update saved memory.");
    } finally {
      setRefreshing(false);
    }
  };

  const updateCommitment = async (item: Commitment, status: "OPEN" | "COMPLETED") => {
    if (updatingCommitmentId !== null) return;
    setUpdatingCommitmentId(item.id);
    setError("");
    try {
      await api("/api/intelligence/commitments/" + item.id + "/status", {
        method: "POST", body: JSON.stringify({ chatJids, status })
      });
      setOverview((current) => ({
        ...current,
        commitments: current.commitments.map((entry) => entry.id === item.id ? { ...entry, status } : entry)
      }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update this commitment.");
    } finally {
      setUpdatingCommitmentId(null);
    }
  };

  const search = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!query.trim() || searching) return;
    setSearching(true);
    setError("");
    try {
      const data = await api<SearchResult>("/api/intelligence/search", {
        method: "POST", body: JSON.stringify({ chatJids, question: query.trim() })
      });
      setSearchResult(data);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Memory search failed.");
    } finally {
      setSearching(false);
    }
  };

  const markNotification = async (item: Notification, dismiss = false) => {
    try {
      await api("/api/intelligence/notifications/"+item.id+(dismiss?"/dismiss":"/read"),{method:"POST"});
      setNotifications((current)=>dismiss?current.filter((entry)=>entry.id!==item.id):current.map((entry)=>entry.id===item.id?{...entry,readAt:new Date().toISOString()}:entry));
    } catch(cause) { setError(cause instanceof Error?cause.message:"Could not update notification."); }
  };
  const savePreferences = async (patch:Partial<Preferences>) => {
    if(savingPreferences)return;
    setSavingPreferences(true);setError("");
    try { setPreferences(await api<Preferences>("/api/intelligence/preferences",{method:"PUT",body:JSON.stringify(patch)})); }
    catch(cause) {setError(cause instanceof Error?cause.message:"Could not save intelligence settings.");}
    finally {setSavingPreferences(false);}
  };
  const resolveConflict = async (item:Conflict,status:"RESOLVED"|"IGNORED") => {
    try {
      await api("/api/intelligence/conflicts/"+item.id+"/resolve",{method:"POST",body:JSON.stringify({chatJids,status})});
      setConflicts((current)=>current.filter((entry)=>entry.id!==item.id));
    } catch(cause) {setError(cause instanceof Error?cause.message:"Could not update memory conflict.");}
  };

  const startEditingMemory = (item: Memory) => {
    setEditingMemoryId(item.id);
    setDraftSubject(item.subject);
    setDraftFact(item.fact);
    setDraftCategory(item.category);
    setDeleteMemoryId(null);
  };

  const saveMemory = async (event: FormEvent<HTMLFormElement>, item: Memory) => {
    event.preventDefault();
    const subject = draftSubject.trim();
    const fact = draftFact.trim();
    if (!subject || !fact || mutatingMemoryId !== null) return;
    setMutatingMemoryId(item.id);
    setError("");
    try {
      const updated = await api<Memory>("/api/intelligence/memories/" + item.id, {
        method: "PUT", body: JSON.stringify({ chatJids, subject, fact, category: draftCategory })
      });
      setOverview((current) => ({ ...current, memories: current.memories.map((entry) => entry.id === item.id ? { ...entry, ...updated } : entry) }));
      setEditingMemoryId(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save this memory.");
    } finally {
      setMutatingMemoryId(null);
    }
  };

  const toggleMemoryPin = async (item: Memory) => {
    if (mutatingMemoryId !== null) return;
    setMutatingMemoryId(item.id);
    setError("");
    try {
      await api("/api/intelligence/memories/" + item.id + "/pin", {
        method: "POST", body: JSON.stringify({ chatJids, pinned: !item.isPinned })
      });
      setOverview((current) => ({ ...current, memories: current.memories.map((entry) => entry.id === item.id ? { ...entry, isPinned: !item.isPinned } : entry) }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update this memory.");
    } finally {
      setMutatingMemoryId(null);
    }
  };

  const deleteMemory = async (item: Memory) => {
    if (mutatingMemoryId !== null) return;
    setMutatingMemoryId(item.id);
    setError("");
    try {
      await api("/api/intelligence/memories/" + item.id, {
        method: "DELETE", body: JSON.stringify({ chatJids })
      });
      setOverview((current) => ({ ...current, memories: current.memories.filter((entry) => entry.id !== item.id) }));
      setDeleteMemoryId(null);
      if (editingMemoryId === item.id) setEditingMemoryId(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not delete this memory.");
    } finally {
      setMutatingMemoryId(null);
    }
  };

  const memoryControls = (item: Memory) => <div className="memory-record-controls">
    <button type="button" onClick={() => void toggleMemoryPin(item)} disabled={mutatingMemoryId !== null}>{item.isPinned ? "Unpin" : "Pin"}</button>
    <button type="button" onClick={() => startEditingMemory(item)} disabled={mutatingMemoryId !== null}>Correct</button>
    <button type="button" className="danger" onClick={() => { setDeleteMemoryId(item.id); setEditingMemoryId(null); }} disabled={mutatingMemoryId !== null}>Delete</button>
    {deleteMemoryId === item.id && <span className="memory-delete-confirm">Delete this saved fact? <button type="button" onClick={() => void deleteMemory(item)} disabled={mutatingMemoryId === item.id}>{mutatingMemoryId === item.id ? "Deleting…" : "Confirm"}</button><button type="button" onClick={() => setDeleteMemoryId(null)}>Keep</button></span>}
    {editingMemoryId === item.id && <form className="memory-edit-form" onSubmit={(event) => void saveMemory(event, item)}>
      <label>Subject<input value={draftSubject} onChange={(event) => setDraftSubject(event.target.value)} maxLength={120} required/></label>
      <label>Category<select value={draftCategory} onChange={(event) => setDraftCategory(event.target.value)}>
        {["PREFERENCE","PROJECT","RELATIONSHIP","DECISION","CONTEXT","OTHER"].map((value) => <option key={value} value={value}>{value}</option>)}
      </select></label>
      <label>Corrected fact<textarea value={draftFact} onChange={(event) => setDraftFact(event.target.value)} maxLength={500} rows={3} required/></label>
      <div><button type="submit" disabled={!draftSubject.trim() || !draftFact.trim() || mutatingMemoryId !== null}>{mutatingMemoryId === item.id ? "Saving…" : "Save correction"}</button><button type="button" onClick={() => setEditingMemoryId(null)}>Cancel</button></div>
      <small>Your correction is protected from automatic AI overwrites. Evidence links remain attached for review.</small>
    </form>}
  </div>;

  const sourceButtons = (ids: string[], sourcePool: Source[] = overview.sources) => {
    const sources = sourcePool.filter((source) => ids.includes(source.messageId));
    return sources.length > 0 && <div className="memory-evidence">
      {sources.map((source) => <button type="button" key={source.messageId} onClick={() => onOpenSource?.(source)}>
        <span>{source.chatName} · {source.senderName} · {new Date(source.timestamp).toLocaleDateString()}</span>
        <small>{source.excerpt}</small>
      </button>)}
    </div>;
  };

  const groupedPeople = useMemo(() => {
    const grouped = new Map<string, Person>();
    for (const person of overview.people) {
      const key = person.person_jid ? "jid:" + person.person_jid : "chat:" + person.chat_jid + ":" + person.id;
      const existing = grouped.get(key);
      if (!existing) {
        grouped.set(key, {
          ...person,
          recurring_topics: [...(person.recurring_topics ?? [])],
          responsibilities: [...(person.responsibilities ?? [])],
          evidence_message_ids: [...(person.evidence_message_ids ?? [])]
        });
        continue;
      }
      existing.recurring_topics = [...new Set([...existing.recurring_topics, ...(person.recurring_topics ?? [])])];
      existing.responsibilities = [...new Set([...existing.responsibilities, ...(person.responsibilities ?? [])])];
      existing.evidence_message_ids = [...new Set([...existing.evidence_message_ids, ...(person.evidence_message_ids ?? [])])];
    }
    return [...grouped.values()];
  }, [overview.people]);

  const counts = [
    overview.memories.length + " memories",
    overview.people.length + " people",
    overview.commitments.filter((item) => item.status === "OPEN" || item.status === "OVERDUE").length + " open commitments",
    overview.events.length + " events",
    notifications.filter((item)=>!item.readAt).length + " unread alerts"
  ];

  return <section className="memory-workspace">
    <div className="memory-workspace-heading">
      <div><span className="eyebrow">LONG-TERM CONVERSATION MEMORY</span><h4>What the archive remembers</h4>
        <p>Facts, people, promises and important events — each linked to the messages that support it.</p></div>
      <button type="button" className="quiet-btn small-btn" onClick={() => void refresh()} disabled={refreshing || loading}>
        {refreshing ? <LoaderCircle className="spin" size={14}/> : <RefreshCw size={14}/>} {refreshing ? "Updating…" : "Update memory"}
      </button>
    </div>
    <div className="memory-counts">{counts.map((count) => <span key={count}>{count}</span>)}</div>
    <form className="memory-search" onSubmit={(event) => void search(event)}>
      <Search size={15}/>
      <input value={query} onChange={(event) => setQuery(event.target.value)} maxLength={1200} placeholder="Search by meaning: what did we decide about the trip?"/>
      <button type="submit" disabled={!query.trim() || searching}>{searching ? <LoaderCircle className="spin" size={14}/> : "Search"}</button>
    </form>
    {searchResult && <div className="memory-search-results">
      <div className="memory-section-title"><strong>Search results</strong><button type="button" onClick={() => setSearchResult(null)}>Clear</button></div>
      <p>{searchResult.messageCount} relevant saved messages · {searchResult.events.length} timeline events</p>
      {searchResult.events.map((event) => <article key={"search-event-" + event.id}><strong>{event.title}</strong><small>{event.eventType} · {new Date(event.eventAt).toLocaleString()}</small><p>{event.detail}</p>{sourceButtons(event.evidenceMessageIds, searchResult.sources)}</article>)}
      {searchResult.memories.map((item) => <article key={"search-memory-" + item.id}><span className="memory-category">{item.category} · {item.confidence}/5</span><strong>{item.subject}</strong><p>{item.fact}</p>{sourceButtons(item.evidenceMessageIds, searchResult.sources)}</article>)}
      <div className="memory-evidence">{searchResult.sources.map((source) => <button type="button" key={source.messageId} onClick={() => onOpenSource?.(source)}>
        <span>{source.chatName} · {source.senderName} · {new Date(source.timestamp).toLocaleString()}</span><small>{source.excerpt}</small>
      </button>)}</div>
    </div>}
    <nav className="memory-tabs" aria-label="Intelligence sections">
      {sections.map(({ id, label, icon: Icon }) => <button key={id} type="button" className={section === id ? "active" : ""} onClick={() => setSection(id)}><Icon size={14}/>{label}{id==="alerts"&&notifications.some((item)=>!item.readAt)&&<i className="memory-alert-dot"/>}</button>)}
    </nav>
    {error && <p className="chat-ask-error" role="alert">{error}</p>}
    {loading && <p className="memory-loading"><LoaderCircle className="spin" size={15}/> Loading saved intelligence…</p>}
    {!loading && section === "memory" && <div className="memory-record-list">
      {overview.memories.map((item) => <article key={item.id} className={item.isPinned ? "memory-record pinned" : "memory-record"}>
        <div className="memory-record-heading"><span className="memory-category">{item.category} · CONFIDENCE {item.confidence}/5</span>{item.isPinned && <span className="memory-pinned-label">PINNED</span>}</div><strong>{item.subject}</strong><p>{item.fact}</p>
        {item.userEdited && <small className="memory-corrected-label">Your correction · protected from automatic overwrite</small>}
        {memoryControls(item)}
        {sourceButtons(item.evidenceMessageIds)}
      </article>)}
      {!overview.memories.length && <p className="memory-empty">No saved facts yet. Update memory to analyse this conversation history.</p>}
    </div>}
    {!loading && section === "people" && <div className="memory-record-list">
      {groupedPeople.map((person) => <article key={person.person_jid ?? person.chat_jid + ":" + person.id}>
        <strong>{person.person_name}</strong>
        {person.recurring_topics?.length > 0 && <p>Regular topics: {person.recurring_topics.join(" · ")}</p>}
        {person.responsibilities?.map((responsibility) => <p key={responsibility}>Handles: {responsibility}</p>)}
        {sourceButtons(person.evidence_message_ids ?? [])}
      </article>)}
      {!overview.people.length && <p className="memory-empty">No evidence-backed people profiles yet.</p>}
    </div>}
    {!loading && section === "commitments" && <div className="memory-record-list">
      {overview.commitments.map((item) => <article key={item.id}>
        <span className={"commitment-status " + item.status.toLowerCase()}>{item.status}</span>
        <strong>{item.ownerName ?? "Owner not established"}</strong><p>{item.description}</p>
        {item.dueAt && <small>Due {new Date(item.dueAt).toLocaleString()}</small>}
        <button type="button" className="quiet-btn small-btn memory-commitment-action"
          onClick={() => void updateCommitment(item, item.status === "COMPLETED" ? "OPEN" : "COMPLETED")}
          disabled={updatingCommitmentId !== null}>
          {updatingCommitmentId === item.id ? <LoaderCircle className="spin" size={13}/> : item.status === "COMPLETED" ? "Reopen" : "Mark completed"}
        </button>
        {sourceButtons([...item.evidenceMessageIds, ...item.completionEvidenceIds])}
      </article>)}
      {!overview.commitments.length && <p className="memory-empty">No commitments have been extracted from these chats yet.</p>}
    </div>}
    {!loading && section === "timeline" && <div className="memory-timeline">
      {overview.events.map((event) => <article key={event.id}>
        <span className="memory-category">{event.eventType} · IMPORTANCE {event.importance}/5</span>
        <time>{new Date(event.eventAt).toLocaleString()}</time><strong>{event.title}</strong><p>{event.detail}</p>
        {event.participants.length > 0 && <small>People: {event.participants.join(", ")}</small>}
        {sourceButtons(event.evidenceMessageIds)}
      </article>)}
      {!overview.events.length && <p className="memory-empty">No important events found yet. Update memory to build the timeline.</p>}
    </div>}
    {!loading && section === "relationships" && <div className="memory-record-list">
      {relationships.map((person)=><article key={person.id}>
        <strong>{person.personName}</strong><small>{person.chatName}</small>
        <p>{person.recentMessages} messages in the last 14 days · {person.previousMessages} in the preceding 14 days</p>
        {person.activityChangePercent!==null&&<span className="memory-category">{person.activityChangePercent>0?"Activity increased":person.activityChangePercent<0?"Activity decreased":"Activity steady"} · {Math.abs(person.activityChangePercent)}%</span>}
        {person.recurringTopics?.length>0&&<p>Recurring topics: {person.recurringTopics.join(" · ")}</p>}
        {person.responsibilities?.map((item)=><p key={item}>Evidence-backed responsibility: {item}</p>)}
        {sourceButtons(person.evidenceMessageIds)}
      </article>)}
      {!relationships.length&&<p className="memory-empty">No relationship patterns yet. Update memory and allow a few daily refreshes to establish a baseline.</p>}
      {conflicts.length>0&&<><h4>Memory conflicts to review</h4>{conflicts.map((item)=><article key={item.id}><strong>{item.subjectKey}</strong><p>{item.explanation}</p>{item.memories.map((memory)=><div key={memory.id} className="memory-conflict-fact"><strong>{memory.fact}</strong>{sourceButtons(memory.evidenceMessageIds)}</div>)}<div className="memory-record-controls"><button type="button" onClick={()=>void resolveConflict(item,"RESOLVED")}>Reviewed</button><button type="button" onClick={()=>void resolveConflict(item,"IGNORED")}>Ignore</button></div></article>)}</>}
    </div>}
    {!loading && section === "alerts" && <div className="memory-record-list">
      {notifications.map((item)=><article key={item.id} className={!item.readAt?"memory-notification unread":"memory-notification"}>
        <span className={"commitment-status "+item.severity.toLowerCase()}>{item.kind.replaceAll("_"," ")}</span><strong>{item.title}</strong>
        <p>{item.detail}</p><small>{item.chatName??"Conversation"} · {new Date(item.createdAt).toLocaleString()}</small>
        {sourceButtons(item.evidenceMessageIds)}
        <div className="memory-record-controls">{!item.readAt&&<button type="button" onClick={()=>void markNotification(item)}>Mark read</button>}<button type="button" onClick={()=>void markNotification(item,true)}>Dismiss</button></div>
      </article>)}
      {!notifications.length&&<p className="memory-empty">No alerts. Your assistant will surface due promises and important developments here.</p>}
    </div>}
    {!loading && section === "settings" && <div className="memory-record-list">
      <article><strong>Proactive alerts</strong><p>Surface overdue promises, approaching deadlines and important developments in the dashboard.</p><label className="memory-setting"><input type="checkbox" checked={preferences.proactiveEnabled} disabled={savingPreferences} onChange={(event)=>void savePreferences({proactiveEnabled:event.target.checked})}/> Enable proactive alerts</label>
      <label className="memory-setting">Due-soon window <select value={preferences.dueSoonDays} disabled={savingPreferences} onChange={(event)=>void savePreferences({dueSoonDays:Number(event.target.value)})}>{[1,2,3,5,7,14].map((days)=><option key={days} value={days}>{days} days</option>)}</select></label></article>
      <article><strong>Relationship intelligence</strong><p>Compare recent message activity and recurring topics. These are conversation patterns, not claims about someone's feelings or intentions.</p><label className="memory-setting"><input type="checkbox" checked={preferences.relationshipInsightsEnabled} disabled={savingPreferences} onChange={(event)=>void savePreferences({relationshipInsightsEnabled:event.target.checked})}/> Enable relationship insights</label></article>
      <article><strong>Voice note transcription</strong><p>Transcripts are stored with the original message and become searchable. Audio is processed only when you explicitly request transcription. Currently requires Google AI with an audio-capable model.</p><label className="memory-setting"><input type="checkbox" checked={preferences.voiceTranscriptionEnabled} disabled={savingPreferences} onChange={(event)=>void savePreferences({voiceTranscriptionEnabled:event.target.checked})}/> Allow voice transcription</label></article>
      <article><strong>Memory lifecycle</strong><p>Confidence gradually decays for stale, unpinned facts. Exact duplicates are merged. Conflicting facts are flagged for human review, never silently overwritten.</p><span className="memory-category">Automatic maintenance runs with the daily intelligence refresh.</span></article>
    </div>}
    <div className="memory-footnote"><Clock3 size={13}/> Memory updates incrementally when requested and during the daily background refresh. Only selected chats are included.</div>
  </section>;
}
