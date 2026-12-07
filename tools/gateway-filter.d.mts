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
}

export const FILTER_LIMITS: Readonly<{ maxRules: number; maxExpressionBytes: number }>;
export const GATEWAY_EVENT_TYPES: readonly string[];
export function checkFilterExpression(when: string): string[];
export function inspectFilterExpression(when: string): { errors: string[]; uses: Set<string> };
export function gatewayRulesChecks(gateway: unknown): string[];
export function compileGatewayRules(rules: readonly GatewayRule[]): {
  decide(event: { t: string; d: unknown; bot: BotFacts }): string | null;
  errors: Map<string, number>;
};
