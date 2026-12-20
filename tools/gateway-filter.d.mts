// Types for discord-bot-spec/gateway-filter (tools/gateway-filter.mjs).
// This entry point imports no Node.js built-in, so it runs in Workers and browsers too.

/** One gateway filter rules v1 rule. */
export interface GatewayRule {
  readonly name: string;
  readonly events: readonly string[];
  readonly when: string;
}

/** The `bot` variable of gateway filter rules v1 §4. */
export interface BotFacts {
  user_id: string;
  role_ids?: string[];
  threads?: Record<string, { archived: boolean; parent_id: string }>;
  dm_channels?: string[];
  watched_channels?: string[];
}

export const FILTER_LIMITS: Readonly<{ maxRules: number; maxExpressionBytes: number }>;
/** The cost model of gateway filter rules v1 §3.3. */
export const FILTER_COST: Readonly<{
  step: number;
  error: number;
  eventSize: number;
  eventEntries: number;
  entrySize: number;
  idSize: number;
  roleIds: number;
  trackedEntries: number;
  watchedEntries: number;
  maxCostPerEvent: number;
}>;
export const GATEWAY_EVENT_TYPES: readonly string[];
/** The cost of one `when` expression (§3.3); `Infinity` if it does not parse. */
export function filterExpressionCost(when: string): number;
/** The cost of a rule set per event type (§3.3). */
export function gatewayRulesCost(rules: readonly GatewayRule[]): Map<string, number>;
export function checkFilterExpression(when: string): string[];
export function inspectFilterExpression(when: string): { errors: string[]; uses: Set<string> };
export function gatewayRulesChecks(gateway: unknown): string[];
export function compileGatewayRules(rules: readonly GatewayRule[]): {
  decide(event: { t: string; d: unknown; bot: BotFacts }): string | null;
  errors: Map<string, number>;
};
