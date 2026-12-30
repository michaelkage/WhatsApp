export type AutomationRuleCandidate = {
  id: number; name: string; triggerKeyword: string; responseText: string; matchType: string;
  caseSensitive: boolean; senderContains: string | null; enabled: boolean; priority: number;
  cooldownSeconds: number; lastMatchedAt: Date | null; createdAt: Date;
};
export type AutomationEvaluation = { winner: AutomationRuleCandidate | null; matchingRuleIds: number[]; coolingDownRuleIds: number[] };
function normalize(value: string, caseSensitive: boolean): string {
  const clean = value.trim();
  return caseSensitive ? clean : clean.toLowerCase();
}
export function matchesAutomationRule(
  rule: Pick<AutomationRuleCandidate, "triggerKeyword" | "matchType" | "caseSensitive" | "senderContains">,
  content: string, senderName: string
): boolean {
  const message = normalize(content, rule.caseSensitive);
  const keyword = normalize(rule.triggerKeyword, rule.caseSensitive);
  const sender = normalize(senderName, rule.caseSensitive);
  const senderFilter = normalize(rule.senderContains ?? "", rule.caseSensitive);
  if (!keyword || (senderFilter && !sender.includes(senderFilter))) return false;
  if (rule.matchType === "EXACT") return message === keyword;
  if (rule.matchType === "STARTS_WITH") return message.startsWith(keyword);
  return message.includes(keyword);
}
/** Higher priority wins; equal priorities preserve oldest-first creation order. */
export function evaluateAutomationRules(rules: AutomationRuleCandidate[], content: string, senderName: string, now = new Date()): AutomationEvaluation {
  const matching = rules.filter((rule) => rule.enabled && matchesAutomationRule(rule, content, senderName))
    .sort((a, b) => b.priority - a.priority || a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id);
  const coolingDownRuleIds: number[] = [];
  let winner: AutomationRuleCandidate | null = null;
  for (const rule of matching) {
    const last = rule.lastMatchedAt?.getTime() ?? 0;
    if (rule.cooldownSeconds > 0 && last > 0 && now.getTime() - last < rule.cooldownSeconds * 1000) {
      coolingDownRuleIds.push(rule.id);
      continue;
    }
    winner = rule; break;
  }
  return { winner, matchingRuleIds: matching.map((rule) => rule.id), coolingDownRuleIds };
}
