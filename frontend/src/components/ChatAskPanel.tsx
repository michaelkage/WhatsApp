import { useEffect, useMemo, useState, type FormEvent } from "react";
import { LoaderCircle, Send, Sparkles, Users, ChevronDown, MessageSquareQuote } from "lucide-react";
import { api } from "../lib/api";

type Source = { ref: string; messageId: string; chatJid: string; chatName: string; senderName: string; timestamp: string; excerpt: string };
type ChatChoice = { jid: string; name: string };
type Exchange = { question: string; answer: string; messageCount: number; sources: Source[] };
type Person = { name: string; recurringTopics: string[]; responsibilities: string[]; evidence: string[] };
type Commitment = { person: string; commitment: string; status: "open" | "completed" | "unclear"; dueDate: string | null; evidence: string[] };
type OpenLoop = { item: string; owner: string | null; evidence: string[] };
type Props = { chatJid: string; chatName: string; availableChats?: ChatChoice[]; onOpenSource?: (source: Source) => void };

export default function ChatAskPanel({ chatJid, chatName, availableChats = [], onOpenSource }: Props) {
  const [question, setQuestion] = useState("");
  const [exchanges, setExchanges] = useState<Exchange[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [showChatPicker, setShowChatPicker] = useState(false);
  const [selectedJids, setSelectedJids] = useState<string[]>([chatJid]);
  const [peopleLoading, setPeopleLoading] = useState(false);
  const [peopleError, setPeopleError] = useState("");
  const [people, setPeople] = useState<Person[]>([]);
  const [commitments, setCommitments] = useState<Commitment[]>([]);
  const [openLoops, setOpenLoops] = useState<OpenLoop[]>([]);
  const [peopleSources, setPeopleSources] = useState<Source[]>([]);
  const choices = useMemo(() => availableChats.filter((chat) => !chat.jid.endsWith("@broadcast")), [availableChats]);
  const selectedChats = choices.filter((chat) => selectedJids.includes(chat.jid));
  const currentName = selectedChats.length === 1 ? selectedChats[0].name : `${selectedChats.length} selected conversations`;

  useEffect(() => {
    setSelectedJids([chatJid]);
    setExchanges([]);
    setPeople([]);
    setCommitments([]);
    setOpenLoops([]);
    setPeopleSources([]);
  }, [chatJid]);

  const toggleChat = (jid: string) => {
    setSelectedJids((current) => current.includes(jid)
      ? current.length > 1 ? current.filter((item) => item !== jid) : current
      : current.length < 12 ? [...current, jid] : current);
  };

  const ask = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const cleanQuestion = question.trim();
    if (!cleanQuestion || loading || !selectedJids.length) return;
    setLoading(true);
    setError("");
    try {
      const result = await api<{ answer: string; messageCount: number; sources: Source[] }>("/api/ask", {
        method: "POST",
        body: JSON.stringify({
          question: cleanQuestion,
          chatJids: selectedJids,
          history: exchanges.slice(-6).map(({ question: priorQuestion, answer }) => ({ question: priorQuestion, answer }))
        })
      });
      setExchanges((current) => [...current, { question: cleanQuestion, answer: result.answer, messageCount: result.messageCount, sources: result.sources ?? [] }].slice(-8));
      setQuestion("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not search the selected conversations.");
    } finally {
      setLoading(false);
    }
  };

  const loadPeople = async () => {
    if (peopleLoading || !selectedJids.length) return;
    setPeopleLoading(true);
    setPeopleError("");
    try {
      const result = await api<{ people: Person[]; commitments: Commitment[]; openLoops: OpenLoop[]; sources: Source[] }>("/api/people/intelligence", {
        method: "POST", body: JSON.stringify({ chatJids: selectedJids })
      });
      setPeople(result.people);
      setCommitments(result.commitments);
      setOpenLoops(result.openLoops);
      setPeopleSources(result.sources ?? []);
    } catch (cause) {
      setPeopleError(cause instanceof Error ? cause.message : "Could not analyse people and follow-ups.");
    } finally {
      setPeopleLoading(false);
    }
  };

  const sourceButtons = (sources: Source[]) => sources.length > 0 && <div className="chat-ask-sources">
    <span><MessageSquareQuote size={13}/> ORIGINAL MESSAGES</span>
    <div>{sources.map((source) => <button type="button" key={source.ref + source.messageId} onClick={() => onOpenSource?.(source)}>
      <strong>[{source.ref}]</strong> {source.chatName} · {source.senderName} · {new Date(source.timestamp).toLocaleString()}
      <small>{source.excerpt}</small>
    </button>)}</div>
  </div>;

  return <section className="chat-ask-panel" aria-label={"Ask AI about " + chatName}>
    <div className="chat-ask-heading">
      <div><span className="eyebrow">PRIVATE WHATSAPP ARCHIVE</span><h3>Ask about your chats</h3>
        <p>Searches older saved messages as well as recent context. Only the conversations you select are included.</p></div>
      <Sparkles size={19}/>
    </div>
    <div className="chat-ask-scope">
      <button type="button" className="quiet-btn small-btn" onClick={() => setShowChatPicker((value) => !value)} aria-expanded={showChatPicker}>
        <Users size={14}/> {currentName} <ChevronDown size={14}/>
      </button>
      <small>{selectedJids.length}/12 conversations · {selectedJids.length === 1 ? "Private to this chat" : "Selected chats only"}</small>
    </div>
    {showChatPicker && <div className="chat-ask-chat-picker">
      {choices.map((chat) => <label key={chat.jid}>
        <input type="checkbox" checked={selectedJids.includes(chat.jid)} onChange={() => toggleChat(chat.jid)} disabled={!selectedJids.includes(chat.jid) && selectedJids.length >= 12}/>
        <span>{chat.name}</span><small>{chat.jid.endsWith("@g.us") ? "Group" : "Chat"}</small>
      </label>)}
      <p>Select up to 12 conversations. At least one must remain selected.</p>
    </div>}
    {exchanges.length > 0 && <div className="chat-ask-thread" aria-live="polite">
      {exchanges.map((exchange, index) => <article className="chat-ask-exchange" key={index}>
        <div className="chat-ask-question"><span>YOU ASKED</span><p>{exchange.question}</p></div>
        <div className="chat-ask-answer"><span>AI ANSWER · {exchange.messageCount} MESSAGES SEARCHED</span><p>{exchange.answer}</p></div>
        {sourceButtons(exchange.sources)}
      </article>)}
    </div>}
    {error && <p className="chat-ask-error" role="alert">{error}</p>}
    <form className="chat-ask-form" onSubmit={(event) => void ask(event)}>
      <textarea rows={2} maxLength={1200} value={question} onChange={(event) => setQuestion(event.target.value)}
        placeholder="What did Esther say about the meeting? Who still owes the group an update?…" aria-label="Ask a question about selected conversations"/>
      <div><small>Searches relevant older messages plus recent context. No summary required.</small>
        <button className="primary" type="submit" disabled={!question.trim() || loading || !selectedJids.length}>
          {loading ? <LoaderCircle className="spin" size={15}/> : <Send size={15}/>} {loading ? "Searching archive…" : "Ask AI"}
        </button></div>
    </form>
    <section className="people-intelligence">
      <div><h4>People & commitments</h4><p>Find recurring topics, stated responsibilities, promises and unresolved follow-ups in the selected chats.</p></div>
      <button className="quiet-btn small-btn" type="button" onClick={() => void loadPeople()} disabled={peopleLoading || !selectedJids.length}>
        {peopleLoading ? <LoaderCircle className="spin" size={14}/> : <Users size={14}/>} {peopleLoading ? "Analysing…" : "Analyse people"}
      </button>
      {peopleError && <p className="chat-ask-error" role="alert">{peopleError}</p>}
      {people.map((person) => <article className="people-intelligence-row" key={person.name}>
        <strong>{person.name}</strong>
        {person.recurringTopics.length > 0 && <p>Often discusses: {person.recurringTopics.join(" · ")}</p>}
        {person.responsibilities.map((item) => <p key={item}>Responsibility: {item}</p>)}
        {sourceButtons(peopleSources.filter((source) => person.evidence.includes(source.ref)))}
      </article>)}
      {commitments.length > 0 && <div className="people-intelligence-list"><h5>Commitments</h5>{commitments.map((item, index) => <article key={index}>
        <span className={"commitment-status " + item.status}>{item.status}</span><strong>{item.person}</strong><p>{item.commitment}</p>
        {item.dueDate && <small>Stated date: {item.dueDate}</small>}
        {sourceButtons(peopleSources.filter((source) => item.evidence.includes(source.ref)))}
      </article>)}</div>}
      {openLoops.length > 0 && <div className="people-intelligence-list"><h5>Still unresolved</h5>{openLoops.map((item, index) => <article key={index}>
        <strong>{item.owner ?? "No clear owner"}</strong><p>{item.item}</p>
        {sourceButtons(peopleSources.filter((source) => item.evidence.includes(source.ref)))}
      </article>)}</div>}
    </section>
  </section>;
}
