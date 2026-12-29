import { z } from 'zod';

export const WaypointSchema = z.object({
  name: z.string().min(1).max(64),
  x: z.number().finite(),
  y: z.number().finite(),
  z: z.number().finite(),
  note: z.string().max(240).optional(),
});

export const ChoreographyCategorySchema = z.enum([
  'aerial',
  'orbital',
  'gaze',
  'waypoint',
  'environment',
  'social',
  'calm',
  'imperfection',
  'cinematic',
  'sequence',
  'utility',
  'surface',
]);

export const AdaConfigSchema = z.object({
  bot: z.object({
    name: z.string().min(1).max(64).default('Ada'),
    edition: z.enum(['java', 'bedrock']).default('java'),
    host: z.string().min(1).max(255).default('127.0.0.1'),
    port: z.number().int().min(1).max(65535).default(25565),
    username: z.string().min(1).max(32).default('AdaSpectator'),
    version: z.string().min(1).default('auto'),
    auth: z.enum(['offline', 'microsoft']).default('offline'),
    authCacheDir: z.string().min(1).default('./data/auth-cache'),
    raknetBackend: z.enum(['jsp-raknet', 'raknet-native', 'raknet-node']).default('jsp-raknet'),
    spectatorOnly: z.boolean().default(true),
    requestSpectatorOnJoin: z.boolean().default(false),
    resourcePackPolicy: z.enum(['decline', 'prompt', 'accept']).default('decline'),
    viewDistance: z
      .union([z.enum(['tiny', 'short', 'normal', 'far']), z.number().int().min(2).max(32)])
      .default('normal'),
  }),
  lifecycle: z.object({
    autoReconnect: z.boolean().default(true),
    reconnectBaseMs: z.number().int().min(5000).default(30000),
    reconnectMinMs: z.number().int().min(5000).default(20000),
    reconnectMaxMs: z.number().int().min(10000).default(300000),
    reconnectJitterRatio: z.number().min(0).max(0.5).default(0.25),
    spawnWatchdogMs: z.number().int().min(10000).default(60000),
    stableResetMs: z.number().int().min(10000).default(120000),
    maxConsecutiveFailures: z.number().int().min(0).default(0),
    schedule: z.object({
      enabled: z.boolean().default(false),
      activeStartUtc: z.string().regex(/^\d{2}:\d{2}$/, 'Expected HH:MM UTC format').default('08:00'),
      activeEndUtc: z.string().regex(/^\d{2}:\d{2}$/, 'Expected HH:MM UTC format').default('23:00'),
      sessionMaxMinutes: z.number().int().min(0).default(0),
      restBreakMinutes: z.number().int().min(1).default(5),
    }),
  }),
  world: z.object({
    tickFreeze: z.object({
      enabled: z.boolean().default(true),
      freezeWhenAlone: z.boolean().default(true),
      unfreezeOnJoin: z.boolean().default(true),
      unfreezeBeforeDisconnect: z.boolean().default(true),
      freezeDelayMs: z.number().int().min(500).default(3000),
      permissionCheck: z.boolean().default(true),
      queryIntervalMs: z.number().int().min(10000).default(60000),
    }),
    geofence: z.object({
      enabled: z.boolean().default(true),
      radiusXZ: z.number().min(4).max(512).default(48),
      minY: z.number().min(-128).max(256).default(-16),
      maxY: z.number().min(4).max(320).default(48),
      anchor: z
        .object({
          x: z.number().finite(),
          y: z.number().finite(),
          z: z.number().finite(),
        })
        .nullable()
        .default(null),
    }),
    waypoints: z.array(WaypointSchema).default([]),
  }),
  choreography: z.object({
    enabled: z.boolean().default(true),
    minIntervalMs: z.number().int().min(300).default(1200),
    maxIntervalMs: z.number().int().min(500).default(6500),
    mouseSensitivity: z.number().min(0.05).max(1.0).default(0.5),
    maxTurnDegPerTick: z.number().min(1).max(30).default(9),
    pitchMinDeg: z.number().min(-89).max(0).default(-80),
    pitchMaxDeg: z.number().min(0).max(89).default(80),
    enabledCategories: z
      .array(ChoreographyCategorySchema)
      .min(1)
      .default([
        'aerial',
        'orbital',
        'gaze',
        'waypoint',
        'environment',
        'social',
        'calm',
        'imperfection',
        'cinematic',
        'sequence',
        'utility',
      ]),
    repeatCooldownCount: z.number().int().min(0).max(50).default(10),
    playerScanRadius: z.number().min(4).max(256).default(48),
    adaptiveEnergy: z.boolean().default(true),
    seed: z.number().int().nullable().default(null),
  }),
  security: z.object({
    vaultPath: z.string().min(1).default('./data/vault.enc'),
    rsaPrivateKeyPath: z.string().min(1).default('./keys/ada_rsa_private.pem'),
    rsaPublicKeyPath: z.string().min(1).default('./keys/ada_rsa_public.pem'),
    rsaKeyBits: z.union([z.literal(2048), z.literal(3072), z.literal(4096)]).default(2048),
    auditLogPath: z.string().min(1).default('./logs/audit.jsonl'),
    auditEnabled: z.boolean().default(true),
  }),
  integrations: z.object({
    discord: z.object({
      enabled: z.boolean().default(false),
      statusWebhook: z.string().default(''),
      hmacSecret: z.string().default(''),
      minIntervalMs: z.number().int().min(250).default(1500),
      maxRetries: z.number().int().min(0).max(5).default(2),
    }),
  }),
  logging: z.object({
    level: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    file: z.string().min(1).default('./logs/ada.log'),
    prettyConsole: z.boolean().default(true),
  }),
});

export type AdaConfig = z.infer<typeof AdaConfigSchema>;
export type ChoreographyCategory = z.infer<typeof ChoreographyCategorySchema>;
export type Waypoint = z.infer<typeof WaypointSchema>;
