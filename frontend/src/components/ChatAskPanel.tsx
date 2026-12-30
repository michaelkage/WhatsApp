import { useState, type FormEvent } from "react";
import { LoaderCircle, Send, Sparkles } from "lucide-react";
import { api } from "../lib/api";

type Exchange = { question: string; answer: string; messageCount: number };
type Props = { chatJid: string; chatName: string };

export default function ChatAskPanel({ chatJid, chatName }: Props) {
  const [question, setQuestion] = useState("");
  const [exchanges, setExchanges] = useState<Exchange[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const ask = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const cleanQuestion = question.trim();
    if (!cleanQuestion || loading) return;
    setLoading(true);
    setError("");
    try {
      const result = await api<{ answer: string; messageCount: number }>("/api/chats/" + encodeURIComponent(chatJid) + "/ask", {
        method: "POST",
        body: JSON.stringify({
          question: cleanQuestion,
          history: exchanges.slice(-6).map(({ question: priorQuestion, answer }) => ({ question: priorQuestion, answer }))
        })
      });
      setExchanges((current) => [...current, { question: cleanQuestion, answer: result.answer, messageCount: result.messageCount }].slice(-8));
      setQuestion("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not ask about this conversation.");
    } finally {
      setLoading(false);
    }
  };

  return <section className="chat-ask-panel" aria-label={"Ask AI about " + chatName}>
    <div className="chat-ask-heading">
      <div><span className="eyebrow">PRIVATE CONVERSATION AI</span><h3>Ask about {chatName}</h3>
        <p>No summary needed. Questions are answered directly from this chat's saved messages.</p></div>
      <Sparkles size={19}/>
    </div>
    {exchanges.length > 0 && <div className="chat-ask-thread" aria-live="polite">
      {exchanges.map((exchange, index) => <article className="chat-ask-exchange" key={index}>
        <div className="chat-ask-question"><span>YOU ASKED</span><p>{exchange.question}</p></div>
        <div className="chat-ask-answer"><span>AI ANSWER · {exchange.messageCount} MESSAGES CHECKED</span><p>{exchange.answer}</p></div>
      </article>)}
    </div>}
    {error && <p className="chat-ask-error" role="alert">{error}</p>}
    <form className="chat-ask-form" onSubmit={(event) => void ask(event)}>
      <textarea rows={2} maxLength={1200} value={question} onChange={(event) => setQuestion(event.target.value)}
        placeholder="What did Esther say about the meeting? What are the unresolved issues?…" aria-label="Ask a question about this conversation"/>
      <div><small>Uses up to 80 recent saved messages from this chat only.</small>
        <button className="primary" type="submit" disabled={!question.trim() || loading}>
          {loading ? <LoaderCircle className="spin" size={15}/> : <Send size={15}/>} {loading ? "Thinking…" : "Ask AI"}
        </button></div>
    </form>
  </section>;
}
