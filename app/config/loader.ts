import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { SecretVault } from '../security/vault.js';
import { AdaConfigSchema, type AdaConfig } from './schema.js';

export interface LoadConfigOptions {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  resolveVaultSecrets?: boolean;
}

/**
 * Create a baseline default configuration object with all Zod defaults applied.
 */
export function getDefaultConfig(): AdaConfig {
  return AdaConfigSchema.parse({
    bot: {},
    lifecycle: { schedule: {} },
    world: { tickFreeze: {}, geofence: {} },
    choreography: {},
    security: {},
    integrations: { discord: {} },
    logging: {},
  });
}

function deepMerge(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(patch)) {
    if (
      val !== null &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      typeof out[key] === 'object' &&
      out[key] !== null &&
      !Array.isArray(out[key])
    ) {
      out[key] = deepMerge(out[key] as Record<string, unknown>, val as Record<string, unknown>);
    } else if (val !== undefined) {
      out[key] = val;
    }
  }
  return out;
}

function parseConfigFile(filePath: string): Record<string, unknown> {
  const raw = fs.readFileSync(filePath, 'utf8');
  if (filePath.endsWith('.json')) {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  }
  const parsed = YAML.parse(raw);
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
}

const MODULAR_PARTS = [
  'bot.yaml',
  'lifecycle.yaml',
  'world.yaml',
  'choreography.yaml',
  'sisters.yaml',
  'security.yaml',
  'integrations.yaml',
  'logging.yaml',
];

function loadModularConfig(resolvedPath: string): Record<string, unknown> {
  const stat = fs.statSync(resolvedPath);
  if (stat.isDirectory()) {
    let combined: Record<string, unknown> = {};
    for (const part of MODULAR_PARTS) {
      const partPath = path.join(resolvedPath, part);
      if (fs.existsSync(partPath)) {
        combined = deepMerge(combined, parseConfigFile(partPath));
      }
    }
    const manifestPath = path.join(resolvedPath, 'config.yaml');
    if (fs.existsSync(manifestPath)) {
      const manifest = parseConfigFile(manifestPath);
      const { includes: _includes, ...overrides } = manifest;
      combined = deepMerge(combined, overrides);
    }
    return combined;
  }

  const root = parseConfigFile(resolvedPath);
  const includes = Array.isArray(root.includes) ? root.includes : null;
  const baseDir = path.dirname(resolvedPath);
  let combined: Record<string, unknown> = {};

  if (includes) {
    for (const rel of includes) {
      if (typeof rel !== 'string' || !rel.trim()) continue;
      const target = path.resolve(baseDir, rel);
      // Guard against accidental path traversal outside the config directory
      if (!target.startsWith(baseDir + path.sep) && target !== baseDir) {
        throw new Error(`Config include escapes config directory: ${rel}`);
      }
      if (!fs.existsSync(target)) {
        throw new Error(`Included config file not found: ${target}`);
      }
      combined = deepMerge(combined, parseConfigFile(target));
    }
  }

  const { includes: _ignored, ...rootOverrides } = root;
  return deepMerge(combined, rootOverrides);
}

/**
 * Parse a YAML/JSON config file, manifest with `includes`, or directory of modular YAML parts,
 * merge with defaults, apply environment overrides, validate strictly with Zod 4, and optionally
 * decrypt `enc:` values through {@link SecretVault}.
 */
export function loadConfig(options: LoadConfigOptions = {}): AdaConfig {
  const env = options.env ?? process.env;
  const resolvedPath = path.resolve(
    options.configPath ?? env.ADA_CONFIG_PATH ?? './config/config.yaml',
  );

  let fileData: Record<string, unknown> = {};
  if (fs.existsSync(resolvedPath)) {
    fileData = loadModularConfig(resolvedPath);
  } else if (options.configPath) {
    throw new Error(`Configuration file not found: ${resolvedPath}`);
  }

  const defaults = getDefaultConfig() as unknown as Record<string, unknown>;
  const merged = deepMerge(defaults, fileData);

  // Environment variable overrides
  const bot = merged.bot as Record<string, unknown>;
  if (env.ADA_BOT_HOST) bot.host = env.ADA_BOT_HOST;
  if (env.ADA_BOT_PORT) bot.port = Number.parseInt(env.ADA_BOT_PORT, 10);
  if (env.ADA_BOT_USERNAME) bot.username = env.ADA_BOT_USERNAME;
  if (env.ADA_BOT_EDITION) bot.edition = env.ADA_BOT_EDITION;
  if (env.ADA_BOT_VERSION) bot.version = env.ADA_BOT_VERSION;
  if (env.ADA_BOT_AUTH) bot.auth = env.ADA_BOT_AUTH;
  if (env.ADA_BOT_BEDROCK_AUTH_PLATFORM) {
    bot.bedrockAuthPlatform = env.ADA_BOT_BEDROCK_AUTH_PLATFORM;
  }

  const integrations = merged.integrations as Record<string, unknown>;
  const discord = integrations.discord as Record<string, unknown>;
  if (env.ADA_DISCORD_STATUS_WEBHOOK) discord.statusWebhook = env.ADA_DISCORD_STATUS_WEBHOOK;
  if (env.ADA_DISCORD_HMAC_SECRET) discord.hmacSecret = env.ADA_DISCORD_HMAC_SECRET;

  const sisters = merged.sisters as Record<string, unknown> | undefined;
  if (sisters) {
    if (env.ADA_SISTERS_ENABLED !== undefined) {
      sisters.enabled = env.ADA_SISTERS_ENABLED === 'true' || env.ADA_SISTERS_ENABLED === '1';
    }
    if (env.ADA_SISTERS_SEED !== undefined && env.ADA_SISTERS_SEED !== '') {
      const parsedSeed = Number.parseInt(env.ADA_SISTERS_SEED, 10);
      if (!Number.isNaN(parsedSeed)) sisters.seed = parsedSeed;
    }
  }

  const parsedConfig = AdaConfigSchema.parse(merged);

  // Cross-field invariants
  if (parsedConfig.choreography.minIntervalMs > parsedConfig.choreography.maxIntervalMs) {
    throw new Error('choreography.minIntervalMs must be <= choreography.maxIntervalMs');
  }
  if (parsedConfig.choreography.pitchMinDeg >= parsedConfig.choreography.pitchMaxDeg) {
    throw new Error('choreography.pitchMinDeg must be < choreography.pitchMaxDeg');
  }
  if (parsedConfig.lifecycle.reconnectMinMs > parsedConfig.lifecycle.reconnectMaxMs) {
    throw new Error('lifecycle.reconnectMinMs must be <= lifecycle.reconnectMaxMs');
  }
  const s = parsedConfig.sisters;
  if (s.emptyGapMinMs > s.emptyGapMaxMs) {
    throw new Error('sisters.emptyGapMinMs must be <= sisters.emptyGapMaxMs');
  }
  if (s.adaStayMinMinutes > s.adaStayMaxMinutes) {
    throw new Error('sisters.adaStayMinMinutes must be <= sisters.adaStayMaxMinutes');
  }
  if (s.adaBreakMinMinutes > s.adaBreakMaxMinutes) {
    throw new Error('sisters.adaBreakMinMinutes must be <= sisters.adaBreakMaxMinutes');
  }
  if (s.emptyGapIntervalMinMinutes > s.emptyGapIntervalMaxMinutes) {
    throw new Error('sisters.emptyGapIntervalMinMinutes must be <= sisters.emptyGapIntervalMaxMinutes');
  }
  if (s.sceneMinMinutes > s.sceneMaxMinutes) {
    throw new Error('sisters.sceneMinMinutes must be <= sisters.sceneMaxMinutes');
  }
  if (s.longSessionMinMinutes > s.longSessionMaxMinutes) {
    throw new Error('sisters.longSessionMinMinutes must be <= sisters.longSessionMaxMinutes');
  }
  if (s.absenceMinDays > s.absenceMaxDays) {
    throw new Error('sisters.absenceMinDays must be <= sisters.absenceMaxDays');
  }
  if (s.formationIntervalMinMs > s.formationIntervalMaxMs) {
    throw new Error('sisters.formationIntervalMinMs must be <= sisters.formationIntervalMaxMs');
  }
  if (s.privateChat.minIntervalMs > s.privateChat.maxIntervalMs) {
    throw new Error('sisters.privateChat.minIntervalMs must be <= sisters.privateChat.maxIntervalMs');
  }
  if (s.privateChat.minReplyDelayMs > s.privateChat.maxReplyDelayMs) {
    throw new Error('sisters.privateChat.minReplyDelayMs must be <= sisters.privateChat.maxReplyDelayMs');
  }
  if (s.enabled) {
    const names = new Set<string>([parsedConfig.bot.name.toLowerCase()]);
    const usernames = new Set<string>([parsedConfig.bot.username.toLowerCase()]);
    for (const member of s.roster) {
      if (names.has(member.name.toLowerCase())) {
        throw new Error(`Duplicate bot name in sisters.roster: ${member.name}`);
      }
      if (usernames.has(member.username.toLowerCase())) {
        throw new Error(`Duplicate bot username in sisters.roster: ${member.username}`);
      }
      names.add(member.name.toLowerCase());
      usernames.add(member.username.toLowerCase());
    }
  }

  // Optional vault secret resolution for enc:<key> fields
  if (options.resolveVaultSecrets !== false) {
    const hostRef = parsedConfig.bot.host;
    const refs = [
      hostRef,
      parsedConfig.integrations.discord.statusWebhook,
      parsedConfig.integrations.discord.hmacSecret,
    ];
    if (refs.some((v) => v.startsWith('enc:'))) {
      const vaultKey = env.ADA_VAULT_KEY;
      if (!vaultKey) {
        throw new Error(
          'config references encrypted vault secret(s) (enc:...), but ADA_VAULT_KEY is not set',
        );
      }
      const vault = new SecretVault(parsedConfig.security.vaultPath, vaultKey);
      if (hostRef.startsWith('enc:')) {
        parsedConfig.bot.host = vault.resolveRef(hostRef);
        encryptedHostConfigs.add(parsedConfig);
      }
      parsedConfig.integrations.discord.statusWebhook = vault.resolveRef(
        parsedConfig.integrations.discord.statusWebhook,
      );
      parsedConfig.integrations.discord.hmacSecret = vault.resolveRef(
        parsedConfig.integrations.discord.hmacSecret,
      );
    }
  }

  return parsedConfig;
}

const encryptedHostConfigs = new WeakSet<AdaConfig>();

/**
 * Redact sensitive fields before printing configuration summaries.
 */
export function redactConfig(config: AdaConfig): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(config)) as AdaConfig;
  if (encryptedHostConfigs.has(config) || clone.bot.host.startsWith('enc:')) {
    clone.bot.host = '[REDACTED]';
  }
  if (clone.integrations.discord.statusWebhook) clone.integrations.discord.statusWebhook = '[REDACTED]';
  if (clone.integrations.discord.hmacSecret) clone.integrations.discord.hmacSecret = '[REDACTED]';
  return clone as unknown as Record<string, unknown>;
}
