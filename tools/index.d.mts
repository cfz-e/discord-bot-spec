// Types for discord-bot-spec/tools (tools/index.mjs).

/** One requirements v1 §4 `sql.migrations` entry. */
export interface Migration {
  name: string;
  path: string;
  sha256: string;
}

/** What {@link generate} passes to the bot's `buildRequirements`. */
export interface ManifestInput {
  /** Every `migrations/NNNN_name.sql` file, sorted, with its sha256. */
  migrations: Migration[];
  /** package.json "version". */
  version: string | undefined;
}

/** The bot's build-time module: both functions build the files from the bot's own constants. */
export interface Manifest {
  buildRequirements(input: ManifestInput): unknown;
  buildConfigSchema(): unknown;
}

/** js-module v1 §2 paths, relative to the package root, "/"-separated. */
export interface PackageLayout {
  requirementsPath: string;
  configSchemaPath: string;
  bundlePath: string | null;
}

export class SpecToolError extends Error {
  readonly errors: string[];
  constructor(message: string, errors: string[]);
}

export function generate(options: { root: string; manifest: Manifest; write?: boolean }): Promise<{
  requirements: unknown;
  configSchema: unknown;
  requirementsPath: string;
  configSchemaPath: string;
}>;
export function formatJson(value: unknown): string;

/** Reads a package-relative file, or undefined when it is not there. */
export type TextReader = (rel: string) => string | undefined;

/** The package directory after the build (for `prepack`). */
export function checkPackage(options: { root: string }): { errors: string[] };
/** An `npm pack` tarball: what will actually be published. */
export function checkTarball(file: string): { errors: string[] };
export function checkFiles(readText: TextReader, options?: { where?: string; hint?: string }): { errors: string[] };
/** Regular files of an `npm pack` tarball, keyed by path inside package/. */
export function readTarball(file: string): Map<string, Buffer>;

export function validateRequirements(doc: unknown, configSchema?: unknown): string[];
export function validateConfigSchema(doc: unknown): string[];
export function validateManifest(requirements: unknown, configSchema: unknown): string[];
export const MAX_REQUIREMENTS_BYTES: number;
export const ANNOTATION_KEYWORDS: readonly ["x-secret", "x-generate", "x-platform-filled"];

export function readMigrations(root: string, dir?: string): Migration[];
export function migrationSha256(content: string): string;
export const MIGRATION_FILE_RE: RegExp;

export function packageLayout(pkg: unknown): { layout: PackageLayout | null; errors: string[] };
export function migrationFileErrors(readText: TextReader, requirements: unknown): string[];
export function directoryReader(root: string): TextReader;
export function readPackageJson(root: string): unknown;

export function configSchemaChecks(schema: unknown): string[];
export function requirementsChecks(requirements: unknown, configSchema?: unknown): string[];
export function countPlatformFilled(schema: unknown, value: string): number;
export function permissionsBitfield(names?: readonly string[]): string;
export const DISCORD_PERMISSION_BITS: Readonly<Record<string, number>>;

export interface GatewayRule {
  name: string;
  events: string[];
  when: string;
}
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
