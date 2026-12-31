import { useEffect, useMemo, useState, type FormEvent } from "react";
import { LoaderCircle, Send, Sparkles, Users, ChevronDown, MessageSquareQuote } from "lucide-react";
import { api } from "../lib/api";
import MemoryWorkspace from "./MemoryWorkspace";

type Source = { ref: string; messageId: string; chatJid: string; chatName: string; senderName: string; timestamp: string; excerpt: string };
type ChatChoice = { jid: string; name: string };
type Exchange = { question: string; answer: string; messageCount: number; sources: Source[] };
type Props = { chatJid: string; chatName: string; availableChats?: ChatChoice[]; onOpenSource?: (source: Source) => void };

export default function ChatAskPanel({ chatJid, chatName, availableChats = [], onOpenSource }: Props) {
  const [question, setQuestion] = useState("");
  const [exchanges, setExchanges] = useState<Exchange[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [showChatPicker, setShowChatPicker] = useState(false);
  const [selectedJids, setSelectedJids] = useState<string[]>([chatJid]);
  const choices = useMemo(() => availableChats.filter((chat) => !chat.jid.endsWith("@broadcast")), [availableChats]);
  const selectedChats = choices.filter((chat) => selectedJids.includes(chat.jid));
  const currentName = selectedChats.length === 1 ? selectedChats[0].name : `${selectedChats.length} selected conversations`;

  useEffect(() => {
    setSelectedJids([chatJid]);
    setExchanges([]);
    setError("");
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
        <p>Searches by meaning across older saved messages. Only the conversations you select are included.</p></div>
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
      <div><small>Meaning-based archive search. No summary required.</small>
        <button className="primary" type="submit" disabled={!question.trim() || loading || !selectedJids.length}>
          {loading ? <LoaderCircle className="spin" size={15}/> : <Send size={15}/>} {loading ? "Searching archive…" : "Ask AI"}
        </button></div>
    </form>
    <MemoryWorkspace chatJids={selectedJids} onOpenSource={onOpenSource}/>
  </section>;
}
