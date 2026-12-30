import { describe, expect, it } from "vitest";
import { evaluateAutomationRules, matchesAutomationRule, type AutomationRuleCandidate } from "./automation-engine.js";
const now = new Date("2026-12-27T12:00:00Z");
const makeRule = (overrides: Partial<AutomationRuleCandidate> = {}): AutomationRuleCandidate => ({
  id: 1, name: "Default", triggerKeyword: "price", responseText: "Thanks", matchType: "CONTAINS",
  caseSensitive: false, senderContains: null, enabled: true, priority: 100, cooldownSeconds: 0,
  lastMatchedAt: null, createdAt: new Date("2026-12-01T00:00:00Z"), ...overrides
});
describe("automation rule evaluation", () => {
  it("supports contains, exact and starts-with", () => {
    expect(matchesAutomationRule(makeRule(), "What is the PRICE?", "Ada")).toBe(true);
    expect(matchesAutomationRule(makeRule({ matchType: "EXACT" }), " price ", "Ada")).toBe(true);
    expect(matchesAutomationRule(makeRule({ matchType: "STARTS_WITH" }), "Price please", "Ada")).toBe(true);
  });
  it("honours case and sender filters", () => {
    expect(matchesAutomationRule(makeRule({ caseSensitive: true }), "PRICE", "Ada")).toBe(false);
    expect(matchesAutomationRule(makeRule({ senderContains: "Ada" }), "price", "Ada Lovelace")).toBe(true);
    expect(matchesAutomationRule(makeRule({ senderContains: "Grace" }), "price", "Ada")).toBe(false);
  });
  it("selects highest priority and oldest rule on ties", () => {
    const result = evaluateAutomationRules([
      makeRule({ id: 3, priority: 20 }), makeRule({ id: 2, createdAt: new Date("2026-12-02") }),
      makeRule({ id: 1, createdAt: new Date("2026-12-01") })
    ], "price", "Ada", now);
    expect(result.winner?.id).toBe(1);
  });
  it("skips cooling rules and chooses the next eligible rule", () => {
    const result = evaluateAutomationRules([
      makeRule({ id: 1, priority: 200, cooldownSeconds: 3600, lastMatchedAt: new Date("2026-12-27T11:30:00Z") }),
      makeRule({ id: 2, priority: 100 })
    ], "price", "Ada", now);
    expect(result.winner?.id).toBe(2);
    expect(result.coolingDownRuleIds).toEqual([1]);
  });
});
