import type { BotIdentityOverride, GameMode, Vec3Like } from '../adapters/types.js';
import type { EnergyPhase } from '../choreography/types.js';
import type { ChoreographyCategory, SisterPersonality } from '../config/schema.js';
import type { HealthReport, HealthStatus } from '../core/health.js';
import type { LifecycleState } from '../core/lifecycle.js';

export type BotRole = 'ada' | 'sister';

export type PresenceScene =
  | 'ada_only'
  | 'ada_plus_one'
  | 'ada_plus_two'
  | 'one_sister'
  | 'two_sisters'
  | 'empty_gap';

export type FormationMode = 'together' | 'apart' | 'rendezvous';

export type PhraseCategory =
  | 'greetings'
  | 'casual'
  | 'world'
  | 'movement'
  | 'meetup'
  | 'questions'
  | 'replies'
  | 'short_random'
  | 'brb_leave'
  | 'technical';

export type EnergyTransitionMatrix = Record<EnergyPhase, Array<[EnergyPhase, number]>>;

export interface BotChatStyle {
  /** Probability of lowercasing the full message. */
  lowercaseChance: number;
  /** Probability of dropping trailing punctuation. */
  dropPunctuationChance: number;
  /** Probability of occasionally swapping two adjacent letters in a longer word. */
  typoChance: number;
  /** Multiplier for typing delay per character. */
  typingSpeedFactor: number;
  /** Probability multiplier for initiating standalone short pings. */
  shortPingBias: number;
  /** Probability of pulling from this bot's own 80-phrase bank vs the 240+ common pool. */
  personalPhraseBias: number;
  /** Multiplier applied to global `privateChat.randomWordChance`. */
  randomWordChanceMultiplier: number;
  /** Preferred phrase categories this bot leans toward. */
  favoriteCategories: PhraseCategory[];
  /** Probability of replying when messaged by another sister/Ada. */
  replyTendency: number;
  /** Optional casual starters used occasionally. */
  casualStarters?: string[];
}

export interface SisterProfile {
  name: string;
  role: BotRole;
  personality: SisterPersonality;
  joinWeight: number;
  stayDurationMultiplier: number;
  preferredSpeedMultiplier: number;
  /** Multiplier on choreography wait intervals (< 1 = faster/busier, > 1 = slower/lazier). */
  intervalScale: number;
  altitudeBias: number;
  categoryWeights: Partial<Record<ChoreographyCategory, number>>;
  energyTransitions: EnergyTransitionMatrix;
  formationBias: Record<FormationMode, number>;
  chatStyle: BotChatStyle;
  identity: BotIdentityOverride;
}

export interface BotRuntimeSnapshot {
  name: string;
  username: string;
  role: BotRole;
  personality: SisterPersonality;
  state: LifecycleState;
  connected: boolean;
  blockedByModeration: boolean;
  gameMode: GameMode;
  position: Vec3Like | null;
  timeFrozen: boolean;
  consecutiveFailures: number;
  choreographyPhase: string;
  actionsExecuted: number;
  lastActionId: string | null;
  health: HealthReport;
}

export type SessionDurationBand = 'quick' | 'medium' | 'long';

export interface SisterAvailabilitySnapshot {
  name: string;
  available: boolean;
  awayUntil: string | null;
  reason: 'available' | 'multi_day_break' | 'disabled';
}

export interface SistersOrchestratorStatus {
  enabled: true;
  seed: number;
  scene: PresenceScene;
  sessionBand: SessionDurationBand;
  nextSceneChangeAt: string | null;
  formation: FormationMode;
  overallHealth: HealthStatus;
  allActiveBotsHealthy: boolean;
  activeBotCount: number;
  activeSisterCount: number;
  adaOnline: boolean;
  inEmptyGap: boolean;
  bots: BotRuntimeSnapshot[];
  sisterAvailability: SisterAvailabilitySnapshot[];
  privateMessagesSent: number;
  randomWordMessagesSent: number;
  emptyGapsCompleted: number;
  nonModerationReplacements: number;
}
