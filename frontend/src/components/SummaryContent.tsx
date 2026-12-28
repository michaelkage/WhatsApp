import { useMemo, useState } from "react";

type Props = { content: string; chatJid: string; onPersonClick: (name: string) => void };
const HEADINGS = ["Overview", "Discussion", "People & Contributions", "Follow-ups"];
const LEGACY_HEADINGS: Record<string, string> = {
  "key topics": "Discussion",
  "decisions made": "Discussion",
  "open questions & action items": "Follow-ups"
};
const cleanLine = (value: string) => value.trim()
  .replace(/^#{1,6}\s*/, "")
  .replace(/^[-*•]\s*/, "")
  .replace(/\*\*(.*?)\*\*/g, "$1")
  .replace(/\*(.*?)\*/g, "$1")
  .replace(/`(.*?)`/g, "$1")
  .trim();

export default function SummaryContent({ content, chatJid, onPersonClick }: Props) {
  const [expanded, setExpanded] = useState(true);
  const sections = useMemo(() => {
    const result: Array<{ title: string; lines: string[] }> = [];
    let current: { title: string; lines: string[] } | null = null;
    for (const raw of content.split(/\r?\n/)) {
      const line = raw.trim();
      const headingText = cleanLine(line).replace(/:$/, "").toLowerCase();
      const heading = HEADINGS.find((item) => item.toLowerCase() === headingText) ?? LEGACY_HEADINGS[headingText];
      if (heading) {
        current = result.find((section) => section.title === heading) ?? { title: heading, lines: [] };
        if (!result.includes(current)) result.push(current);
      } else if (current && line) current.lines.push(raw);
    }
    return result.map((section) => ({ ...section, lines: section.lines.map(cleanLine).filter(Boolean) }));
  }, [content]);
  const hasStructuredSections = sections.length > 0;
  return <div className="summary-content" data-chat={chatJid}>
    <button className="summary-expand" onClick={() => setExpanded((value) => !value)} aria-expanded={expanded}>
      {expanded ? "Hide details" : "Show details"} <span>{expanded ? "−" : "+"}</span>
    </button>
    {expanded && (hasStructuredSections ? <div className="summary-sections">
      {sections.map((section) => <section className="summary-section" key={section.title}>
        <h4>{section.title}</h4>
        <ul>{section.lines.map((line, index) => {
          const person = section.title === "People & Contributions" ? line.match(/^([^:—]{1,60})\s*[—:]\s*(.*)$/) : null;
          return <li key={index}>{person
            ? <><button className="summary-person" onClick={() => onPersonClick(person[1].trim())}>{person[1].trim()}</button>{person[2] ? " — " + person[2] : ""}</>
            : line}</li>;
        })}</ul>
      </section>)}
    </div> : <div className="summary-body">{content.split(/\r?\n/).map(cleanLine).filter(Boolean).join("\n")}</div>)}
  </div>;
}
