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

/**
 * Parse a YAML or JSON configuration file, merge with defaults, apply environment overrides,
 * validate strictly with Zod 4, and optionally decrypt `enc:` values through {@link SecretVault}.
 */
export function loadConfig(options: LoadConfigOptions = {}): AdaConfig {
  const env = options.env ?? process.env;
  const resolvedPath = path.resolve(
    options.configPath ?? env.ADA_CONFIG_PATH ?? './config/config.yaml',
  );

  let fileData: Record<string, unknown> = {};
  if (fs.existsSync(resolvedPath)) {
    const raw = fs.readFileSync(resolvedPath, 'utf8');
    if (resolvedPath.endsWith('.json')) {
      fileData = JSON.parse(raw) as Record<string, unknown>;
    } else {
      const parsed = YAML.parse(raw);
      if (parsed && typeof parsed === 'object') {
        fileData = parsed as Record<string, unknown>;
      }
    }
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

  const integrations = merged.integrations as Record<string, unknown>;
  const discord = integrations.discord as Record<string, unknown>;
  if (env.ADA_DISCORD_STATUS_WEBHOOK) discord.statusWebhook = env.ADA_DISCORD_STATUS_WEBHOOK;
  if (env.ADA_DISCORD_HMAC_SECRET) discord.hmacSecret = env.ADA_DISCORD_HMAC_SECRET;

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

  // Optional vault secret resolution for enc:<key> fields
  if (options.resolveVaultSecrets !== false) {
    const refs = [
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

/**
 * Redact sensitive fields before printing configuration summaries.
 */
export function redactConfig(config: AdaConfig): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(config)) as AdaConfig;
  if (clone.integrations.discord.statusWebhook) clone.integrations.discord.statusWebhook = '[REDACTED]';
  if (clone.integrations.discord.hmacSecret) clone.integrations.discord.hmacSecret = '[REDACTED]';
  return clone as unknown as Record<string, unknown>;
}
