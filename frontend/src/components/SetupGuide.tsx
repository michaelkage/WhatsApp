import { useState } from "react";
import { ArrowUpRight, Copy, Database, ExternalLink, KeyRound, Rocket, Server, ShieldCheck, Sparkles } from "lucide-react";

type Props = {
  backend: string;
  apiKey: string;
  onBackendChange: (value: string) => void;
  onApiKeyChange: (value: string) => void;
  onConnect: () => void;
};

const renderBlueprint = "https://render.com/deploy?repo=https%3A%2F%2Fgithub.com%2Fmichaelkage%2FWhatsApp";
const neonDashboard = "https://console.neon.tech/app/projects";
const supabaseDashboard = "https://supabase.com/dashboard/new";

export default function SetupGuide({ backend, apiKey, onBackendChange, onApiKeyChange, onConnect }: Props) {
  const [database, setDatabase] = useState<"neon" | "supabase">("neon");
  const [copied, setCopied] = useState(false);
  const connectionHint = database === "neon"
    ? "Neon → your project → Connect → choose the pooled connection string. Keep the -pooler hostname."
    : "Supabase → Project Settings → Database → Connection string → Session pooler. Use port 5432.";
  const copyEnv = async () => {
    const text = `DATABASE_URL=<paste-your-${database}-postgres-connection-string>\nAPP_API_KEY=<generate-a-long-random-secret>\nCRON_SECRET=<generate-another-long-random-secret>\nGOOGLE_GENERATIVE_AI_API_KEY=<your-google-ai-key>`;
    await navigator.clipboard.writeText(text);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };
  return <main className="setup-wrap">
    <div className="setup-shell">
      <div className="setup-brand"><div className="brand-mark"><Sparkles size={23} /></div><div><div className="eyebrow">WHATSAPP CONTROL WORKSPACE</div><h1>Your chats.<br/><span>Your rules.</span></h1></div></div>
      <p className="setup-intro">A private WhatsApp workspace for messages, summaries and automations. Connect an existing installation or set up your own in a few guided steps.</p>
      <div className="setup-grid">
        <section className="setup-panel">
          <div className="setup-panel-head"><span className="setup-step">01</span><div><h2>Choose your database</h2><p>Both options use PostgreSQL. Your data stays in your own database account.</p></div></div>
          <div className="provider-switch">
            <button type="button" className={database === "neon" ? "selected" : ""} onClick={() => setDatabase("neon")}><Database size={16}/> Neon <small>Recommended</small></button>
            <button type="button" className={database === "supabase" ? "selected" : ""} onClick={() => setDatabase("supabase")}><Database size={16}/> Supabase</button>
          </div>
          <div className="provider-detail">
            <strong>{database === "neon" ? "Neon Serverless Postgres" : "Supabase Postgres"}</strong>
            <p>{database === "neon" ? "A lightweight managed PostgreSQL database. Use its pooled connection string for the Render backend." : "A managed PostgreSQL project. Use the Session Pooler connection string so the Node backend can connect reliably."}</p>
            <a className="setup-link" href={database === "neon" ? neonDashboard : supabaseDashboard} target="_blank" rel="noreferrer">Create {database === "neon" ? "Neon" : "Supabase"} project <ExternalLink size={13}/></a>
          </div>
          <div className="setup-note"><ShieldCheck size={16}/><span>{connectionHint}</span></div>
        </section>
        <section className="setup-panel">
          <div className="setup-panel-head"><span className="setup-step">02</span><div><h2>Deploy the backend</h2><p>Use the repository's Render Blueprint to create the API service with the right build and health-check settings.</p></div></div>
          <div className="blueprint-row"><div className="blueprint-icon"><Server size={20}/></div><div><strong>Render Blueprint</strong><small>Node API · health check · generated app secrets</small></div><a href={renderBlueprint} target="_blank" rel="noreferrer" aria-label="Deploy Render Blueprint"><ArrowUpRight size={18}/></a></div>
          <ol className="setup-steps"><li>Create the Render service from the Blueprint.</li><li>Add your database connection string as <code>DATABASE_URL</code>.</li><li>Add your AI provider key, then deploy.</li><li>Copy the service URL and generated <code>APP_API_KEY</code> from Render.</li></ol>
          <div className="setup-note"><Rocket size={16}/><span>Render hosts the backend API. Neon or Supabase hosts the database. They are separate services.</span></div>
        </section>
      </div>
      <section className="setup-panel setup-connect">
        <div className="setup-panel-head"><span className="setup-step">03</span><div><h2>Connect your installation</h2><p>Already deployed? Enter the private details from your Render service.</p></div></div>
        <form onSubmit={(event) => { event.preventDefault(); onConnect(); }}>
          <label>Render backend URL</label><input required type="url" placeholder="https://your-api.onrender.com" value={backend} onChange={(event) => onBackendChange(event.target.value)}/>
          <label>Application API key</label><input required type="password" minLength={24} placeholder="APP_API_KEY from Render" value={apiKey} onChange={(event) => onApiKeyChange(event.target.value)}/>
          <button className="primary full" type="submit"><KeyRound size={16}/> Open workspace <ArrowUpRight size={15}/></button>
        </form>
        <div className="setup-footer"><span><ShieldCheck size={14}/> Your API key is exchanged for a revocable device session. Active use keeps it signed in with a rolling 30-day inactivity expiry; you can revoke it from Devices.</span><button type="button" className="text-btn" onClick={() => void copyEnv()}><Copy size={13}/>{copied ? "Copied setup template" : "Copy environment template"}</button></div>
      </section>
      <div className="setup-disclaimer">The setup guide prepares the services and configuration; it cannot create resources inside your Neon, Supabase or Render accounts without you signing in and approving them. Never paste database or AI secrets into public files.</div>
    </div>
  </main>;
}
