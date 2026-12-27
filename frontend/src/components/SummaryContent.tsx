import { useState } from "react";

type Props = {
  content: string;
  chatJid: string;
  onPersonClick: (name: string) => void;
};

const HEADINGS = [
  "People & Contributions",
  "Key Topics",
  "Decisions Made",
  "Open Questions & Action Items"
];

export default function SummaryContent({ content, chatJid, onPersonClick }: Props) {
  const [expanded, setExpanded] = useState(true);
  const sections: Array<{ title: string; lines: string[] }> = [];
  let current: { title: string; lines: string[] } | null = null;

  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    const heading = HEADINGS.find((item) =>
      line.replace(/^#+\s*/, "").replace(/:$/, "").toLowerCase() === item.toLowerCase()
    );
    if (heading) {
      current = { title: heading, lines: [] };
      sections.push(current);
    } else if (current) {
      current.lines.push(raw);
    }
  }

  return <div className="summary-content" data-chat={chatJid}>
    <button className="summary-expand" onClick={() => setExpanded((value) => !value)} aria-expanded={expanded}>
      {expanded ? "Hide details" : "Show details"} <span>{expanded ? "−" : "+"}</span>
    </button>
    {expanded && (sections.length ? <div className="summary-sections">
      {sections.map((section) => <section className="summary-section" key={section.title}>
        <h4>{section.title}</h4>
        <ul>{section.lines.map((raw, index) => {
          const line = raw.trim().replace(/^[-*•]\s*/, "");
          const person = section.title === "People & Contributions"
            ? line.match(/^\*\*(.+?)\*\*\s*(.*)$/)
            : null;
          return <li key={index}>
            {person
              ? <><button className="summary-person" onClick={() => onPersonClick(person[1])}>{person[1]}</button>{person[2] ? " " + person[2] : ""}</>
              : line}
          </li>;
        })}</ul>
      </section>)}
    </div> : <div className="summary-body">{content}</div>)}
  </div>;
}
