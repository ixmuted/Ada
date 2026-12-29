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

export const BedrockAuthPlatformSchema = z.enum(['nintendo', 'android', 'ios', 'playstation']);

export const SisterPersonalitySchema = z.enum(['curious', 'calm', 'social', 'explorer']);

export const SisterMemberSchema = z.object({
  name: z.string().min(1).max(32),
  username: z.string().min(1).max(32),
  personality: SisterPersonalitySchema.default('curious'),
  joinWeight: z.number().min(0.1).max(10).default(1),
  edition: z.enum(['java', 'bedrock']).optional(),
  auth: z.enum(['offline', 'microsoft']).optional(),
  authCacheDir: z.string().min(1).optional(),
  bedrockAuthPlatform: BedrockAuthPlatformSchema.optional(),
  version: z.string().min(1).optional(),
});

export const DEFAULT_SISTER_ROSTER = [
  { name: 'Eve', username: 'EveSpectator', personality: 'curious' as const, joinWeight: 1.1 },
  { name: 'Natasha', username: 'NatashaSpectator', personality: 'explorer' as const, joinWeight: 1.0 },
  { name: 'Clara', username: 'ClaraSpectator', personality: 'social' as const, joinWeight: 1.0 },
  { name: 'Alga', username: 'AlgaSpectator', personality: 'calm' as const, joinWeight: 0.9 },
];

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
    bedrockAuthPlatform: BedrockAuthPlatformSchema.default('nintendo'),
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
      activeStartUtc: z
        .string()
        .regex(/^\d{2}:\d{2}$/, 'Expected HH:MM UTC format')
        .default('08:00'),
      activeEndUtc: z
        .string()
        .regex(/^\d{2}:\d{2}$/, 'Expected HH:MM UTC format')
        .default('23:00'),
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
      forceUnfreezeBeforeDisconnect: z.boolean().default(true),
      unfreezeFlushMs: z.number().int().min(100).max(5000).default(500),
      freezeDelayMs: z.number().int().min(500).default(3000),
      permissionCheck: z.boolean().default(true),
      queryIntervalMs: z.number().int().min(10000).default(60000),
    }),
    pathfinding: z
      .object({
        enabled: z.boolean().default(true),
        preferOpenAir: z.boolean().default(true),
        solidPenalty: z.number().min(2).max(100).default(14),
        maxExpansions: z.number().int().min(100).max(10000).default(1200),
        allowPhaseFallback: z.boolean().default(true),
        groundAllowParkour: z.boolean().default(true),
        groundCanOpenDoors: z.boolean().default(false),
        arrivalRadius: z.number().min(0.5).max(12).default(2.0),
      })
      .default({
        enabled: true,
        preferOpenAir: true,
        solidPenalty: 14,
        maxExpansions: 1200,
        allowPhaseFallback: true,
        groundAllowParkour: true,
        groundCanOpenDoors: false,
        arrivalRadius: 2.0,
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
  sisters: z
    .object({
      enabled: z.boolean().default(false),
      seed: z.number().int().nullable().default(null),
      maxActiveSisters: z.number().int().min(1).max(2).default(2),
      keepAda24x7: z.boolean().default(true),
      adaBreakEnabled: z.boolean().default(true),
      adaStayMinMinutes: z.number().min(0.5).default(45),
      adaStayMaxMinutes: z.number().min(1).default(180),
      adaBreakMinMinutes: z.number().min(0.1).default(3),
      adaBreakMaxMinutes: z.number().min(0.2).default(14),
      adaReplacementDelayMs: z.number().int().min(500).default(2500),
      emptyGapEnabled: z.boolean().default(true),
      emptyGapMinMs: z.number().int().min(1000).max(30000).default(4000),
      emptyGapMaxMs: z.number().int().min(1000).max(30000).default(5000),
      emptyGapIntervalMinMinutes: z.number().min(1).default(120),
      emptyGapIntervalMaxMinutes: z.number().min(2).default(360),
      sceneMinMinutes: z.number().min(0.1).default(8),
      sceneMaxMinutes: z.number().min(0.2).default(35),
      longSessionMinMinutes: z.number().min(0.5).default(120),
      longSessionMaxMinutes: z.number().min(1).default(180),
      multiDayAbsenceEnabled: z.boolean().default(true),
      absenceChance: z.number().min(0).max(1).default(0.72),
      absenceMinDays: z.number().min(0.1).default(1),
      absenceMaxDays: z.number().min(0.2).default(3.5),
      absenceMaxSimultaneous: z.number().int().min(0).max(2).default(1),
      formationIntervalMinMs: z.number().int().min(5000).default(60000),
      formationIntervalMaxMs: z.number().int().min(10000).default(240000),
      rendezvousRadius: z.number().min(3).max(64).default(10),
      spreadMinDistance: z.number().min(12).max(180).default(28),
      roster: z.array(SisterMemberSchema).min(1).max(8).default(DEFAULT_SISTER_ROSTER),
      privateChat: z
        .object({
          enabled: z.boolean().default(true),
          command: z.enum(['msg', 'tell', 'w']).default('msg'),
          minIntervalMs: z.number().int().min(5000).default(25000),
          maxIntervalMs: z.number().int().min(10000).default(110000),
          replyChance: z.number().min(0).max(1).default(0.6),
          secondReplyChance: z.number().min(0).max(1).default(0.3),
          includeAda: z.boolean().default(true),
          randomWordChance: z.number().min(0).max(0.8).default(0.12),
          typingMsPerChar: z.number().int().min(0).max(200).default(55),
          minReplyDelayMs: z.number().int().min(200).default(1500),
          maxReplyDelayMs: z.number().int().min(500).default(7500),
        })
        .default({
          enabled: true,
          command: 'msg',
          minIntervalMs: 25000,
          maxIntervalMs: 110000,
          replyChance: 0.6,
          secondReplyChance: 0.3,
          includeAda: true,
          randomWordChance: 0.12,
          typingMsPerChar: 55,
          minReplyDelayMs: 1500,
          maxReplyDelayMs: 7500,
        }),
    })
    .default({
      enabled: false,
      seed: null,
      maxActiveSisters: 2,
      keepAda24x7: true,
      adaBreakEnabled: true,
      adaStayMinMinutes: 45,
      adaStayMaxMinutes: 180,
      adaBreakMinMinutes: 3,
      adaBreakMaxMinutes: 14,
      adaReplacementDelayMs: 2500,
      emptyGapEnabled: true,
      emptyGapMinMs: 4000,
      emptyGapMaxMs: 5000,
      emptyGapIntervalMinMinutes: 120,
      emptyGapIntervalMaxMinutes: 360,
      sceneMinMinutes: 8,
      sceneMaxMinutes: 35,
      longSessionMinMinutes: 120,
      longSessionMaxMinutes: 180,
      multiDayAbsenceEnabled: true,
      absenceChance: 0.72,
      absenceMinDays: 1,
      absenceMaxDays: 3.5,
      absenceMaxSimultaneous: 1,
      formationIntervalMinMs: 60000,
      formationIntervalMaxMs: 240000,
      rendezvousRadius: 10,
      spreadMinDistance: 28,
      roster: DEFAULT_SISTER_ROSTER,
      privateChat: {
        enabled: true,
        command: 'msg',
        minIntervalMs: 25000,
        maxIntervalMs: 110000,
        replyChance: 0.6,
        secondReplyChance: 0.3,
        includeAda: true,
        randomWordChance: 0.12,
        typingMsPerChar: 55,
        minReplyDelayMs: 1500,
        maxReplyDelayMs: 7500,
      },
    }),
  security: z.object({
    vaultPath: z.string().min(1).default('./data/vault.enc'),
    rsaPrivateKeyPath: z.string().min(1).default('./keys/ada_rsa_private.pem'),
    rsaPublicKeyPath: z.string().min(1).default('./keys/ada_rsa_public.pem'),
    rsaKeyBits: z.union([z.literal(2048), z.literal(3072), z.literal(4096)]).default(2048),
    encryptAuthCache: z.boolean().default(true),
    preferTmpfsAuthCache: z.boolean().default(true),
    configManifestPath: z.string().min(1).default('./config/.integrity.json'),
    requireSignedConfig: z.boolean().default(false),
    auditLogPath: z.string().min(1).default('./logs/audit.jsonl'),
    auditEnabled: z.boolean().default(true),
    auditAnchorToWebhook: z.boolean().default(false),
  }),
  integrations: z.object({
    discord: z.object({
      enabled: z.boolean().default(false),
      statusWebhook: z.string().default(''),
      hmacSecret: z.string().default(''),
      webhookMode: z.enum(['auto', 'discord', 'relay']).default('auto'),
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
export type BedrockAuthPlatform = z.infer<typeof BedrockAuthPlatformSchema>;
export type SisterMemberConfig = z.infer<typeof SisterMemberSchema>;
export type SisterPersonality = z.infer<typeof SisterPersonalitySchema>;
