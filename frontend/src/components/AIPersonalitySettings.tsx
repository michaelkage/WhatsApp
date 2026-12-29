import { useEffect, useState } from "react";
import { Check, LoaderCircle, Sparkles } from "lucide-react";
import { api } from "../lib/api";

type Preferences = {
  summaryPersonalityEnabled: boolean;
  replyPersonalityEnabled: boolean;
  summaryTone: "CASUAL" | "NEUTRAL" | "PROFESSIONAL" | "CONCISE" | "PLAYFUL";
  replyTone: "FRIENDLY" | "WARM" | "PROFESSIONAL" | "CONCISE" | "PLAYFUL";
};
const defaults: Preferences = {
  summaryPersonalityEnabled: true,
  replyPersonalityEnabled: true,
  summaryTone: "CASUAL",
  replyTone: "FRIENDLY"
};
const summaryLabels: Record<Preferences["summaryTone"], string> = {
  CASUAL: "Casual",
  NEUTRAL: "Neutral",
  PROFESSIONAL: "Professional",
  CONCISE: "Concise",
  PLAYFUL: "Playful"
};
const replyLabels: Record<Preferences["replyTone"], string> = {
  FRIENDLY: "Friendly",
  WARM: "Warm",
  PROFESSIONAL: "Professional",
  CONCISE: "Short & direct",
  PLAYFUL: "Playful"
};

export default function AIPersonalitySettings() {
  const [preferences, setPreferences] = useState<Preferences>(defaults);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void api<Preferences>("/api/ai/preferences")
      .then((value) => { if (active) setPreferences(value); })
      .catch((reason) => { if (active) setError(reason instanceof Error ? reason.message : "Could not load AI preferences."); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);
  const update = async (patch: Partial<Preferences>) => {
    const previous = preferences;
    const next = { ...previous, ...patch };
    setPreferences(next);
    setSaving(true);
    setError("");
    try {
      const saved = await api<Preferences>("/api/ai/preferences", { method: "PATCH", body: JSON.stringify(patch) });
      setPreferences(saved);
    } catch (reason) {
      setPreferences(previous);
      setError(reason instanceof Error ? reason.message : "Could not save AI preferences.");
    } finally {
      setSaving(false);
    }
  };
  return <section className="settings-panel ai-personality-settings">
    <div className="ai-personality-heading"><div className="settings-panel-icon"><Sparkles size={20}/></div><div><h3>AI personality</h3><p>Give summaries and replies a voice. These preferences are saved to this WhatsApp account.</p></div>{saving ? <LoaderCircle className="spin" size={16}/> : !loading && <Check size={16} className="settings-saved-icon"/>}</div>
    {loading ? <div className="request-progress"><div className="request-progress-track"><span/></div><span>Loading personality preferences…</span></div> : <>
      <label className="ai-personality-toggle"><span><strong>Personality in summaries</strong><small>On by default. Turn off to keep every recap neutral and factual.</small></span><input type="checkbox" checked={preferences.summaryPersonalityEnabled} disabled={saving || loading} onChange={(event) => void update({ summaryPersonalityEnabled: event.target.checked })}/></label>
      <label className="ai-personality-field"><span><strong>Summary tone</strong><small>Used for manual, automatic and daily summaries unless a chat overrides it.</small></span><select value={preferences.summaryTone} disabled={saving || loading} onChange={(event) => void update({ summaryTone: event.target.value as Preferences["summaryTone"] })}>{Object.entries(summaryLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label className="ai-personality-toggle"><span><strong>Personality in automatic replies</strong><small>On by default. Switch off for plain, neutral replies.</small></span><input type="checkbox" checked={preferences.replyPersonalityEnabled} disabled={saving || loading} onChange={(event) => void update({ replyPersonalityEnabled: event.target.checked })}/></label>
      <label className="ai-personality-field"><span><strong>Automatic reply tone</strong><small>Also applies to AI reply suggestions.</small></span><select value={preferences.replyTone} disabled={saving || loading} onChange={(event) => void update({ replyTone: event.target.value as Preferences["replyTone"] })}>{Object.entries(replyLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
    </>}
    {error && <p className="settings-inline-error" role="alert">{error}</p>}
  </section>;
}
