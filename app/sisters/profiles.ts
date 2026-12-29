import path from 'node:path';
import type { AdaConfig, SisterMemberConfig, SisterPersonality } from '../config/schema.js';
import type { EnergyTransitionMatrix, FormationMode, SisterProfile } from './types.js';

interface NamedBotPreset {
  stayDurationMultiplier: number;
  preferredSpeedMultiplier: number;
  intervalScale: number;
  altitudeBias: number;
  categoryWeights: SisterProfile['categoryWeights'];
  energyTransitions: EnergyTransitionMatrix;
  formationBias: Record<FormationMode, number>;
  chatStyle: SisterProfile['chatStyle'];
}

/**
 * Completely distinct custom weights, Markov energy transition matrices, flight tempos,
 * formation preferences, and chat habits for Ada and each of her four sisters.
 */
const NAMED_PRESETS: Record<string, NamedBotPreset> = {
  ada: {
    stayDurationMultiplier: 1.0,
    preferredSpeedMultiplier: 0.95,
    intervalScale: 1.0,
    altitudeBias: 4,
    categoryWeights: {
      aerial: 1.2,
      orbital: 1.35,
      gaze: 1.3,
      waypoint: 1.15,
      environment: 1.1,
      social: 1.35,
      calm: 1.25,
      imperfection: 0.75,
      cinematic: 1.1,
      sequence: 1.2,
      utility: 1.3,
    },
    energyTransitions: {
      active: [
        ['active', 0.3],
        ['cruise', 0.45],
        ['observe', 0.2],
        ['rest', 0.05],
      ],
      cruise: [
        ['active', 0.15],
        ['cruise', 0.5],
        ['observe', 0.25],
        ['rest', 0.1],
      ],
      observe: [
        ['active', 0.1],
        ['cruise', 0.35],
        ['observe', 0.4],
        ['rest', 0.15],
      ],
      rest: [
        ['active', 0.15],
        ['cruise', 0.35],
        ['observe', 0.3],
        ['rest', 0.2],
      ],
    },
    formationBias: { together: 0.4, apart: 0.25, rendezvous: 0.35 },
    chatStyle: {
      lowercaseChance: 0.72,
      dropPunctuationChance: 0.7,
      typoChance: 0.02,
      typingSpeedFactor: 0.95,
      shortPingBias: 0.85,
      personalPhraseBias: 0.55,
      randomWordChanceMultiplier: 0.6,
      favoriteCategories: ['greetings', 'casual', 'meetup', 'replies', 'world'],
      replyTendency: 0.86,
      casualStarters: ['hey ', 'oh '],
    },
  },
  eve: {
    stayDurationMultiplier: 0.95,
    preferredSpeedMultiplier: 1.22,
    intervalScale: 0.78, // Busier, quicker curiosity
    altitudeBias: 3,
    categoryWeights: {
      aerial: 1.4,
      orbital: 1.25,
      gaze: 1.55,
      waypoint: 1.3,
      environment: 1.3,
      social: 1.4,
      calm: 0.45,
      imperfection: 1.7,
      cinematic: 1.75,
      sequence: 1.5,
      utility: 0.8,
    },
    energyTransitions: {
      active: [
        ['active', 0.55],
        ['cruise', 0.25],
        ['observe', 0.17],
        ['rest', 0.03],
      ],
      cruise: [
        ['active', 0.4],
        ['cruise', 0.3],
        ['observe', 0.25],
        ['rest', 0.05],
      ],
      observe: [
        ['active', 0.35],
        ['cruise', 0.3],
        ['observe', 0.28],
        ['rest', 0.07],
      ],
      rest: [
        ['active', 0.5],
        ['cruise', 0.3],
        ['observe', 0.15],
        ['rest', 0.05],
      ],
    },
    formationBias: { together: 0.3, apart: 0.25, rendezvous: 0.45 },
    chatStyle: {
      lowercaseChance: 0.82,
      dropPunctuationChance: 0.68,
      typoChance: 0.07,
      typingSpeedFactor: 0.82,
      shortPingBias: 1.15,
      personalPhraseBias: 0.6,
      randomWordChanceMultiplier: 1.15,
      favoriteCategories: ['questions', 'world', 'movement', 'casual', 'meetup'],
      replyTendency: 0.88,
      casualStarters: ['ooh ', 'wait ', 'yo '],
    },
  },
  natasha: {
    stayDurationMultiplier: 0.88,
    preferredSpeedMultiplier: 1.32,
    intervalScale: 1.08,
    altitudeBias: 15, // High-altitude solo scout
    categoryWeights: {
      aerial: 1.85,
      orbital: 1.6,
      gaze: 0.9,
      waypoint: 1.75,
      environment: 0.85,
      social: 0.55,
      calm: 0.85,
      imperfection: 0.6,
      cinematic: 1.3,
      sequence: 1.0,
      utility: 1.45,
    },
    energyTransitions: {
      active: [
        ['active', 0.5],
        ['cruise', 0.35],
        ['observe', 0.1],
        ['rest', 0.05],
      ],
      cruise: [
        ['active', 0.3],
        ['cruise', 0.48],
        ['observe', 0.12],
        ['rest', 0.1],
      ],
      observe: [
        ['active', 0.2],
        ['cruise', 0.45],
        ['observe', 0.25],
        ['rest', 0.1],
      ],
      rest: [
        ['active', 0.25],
        ['cruise', 0.4],
        ['observe', 0.15],
        ['rest', 0.2],
      ],
    },
    formationBias: { together: 0.15, apart: 0.6, rendezvous: 0.25 },
    chatStyle: {
      lowercaseChance: 0.96,
      dropPunctuationChance: 0.95,
      typoChance: 0.04,
      typingSpeedFactor: 1.12,
      shortPingBias: 1.25,
      personalPhraseBias: 0.6,
      randomWordChanceMultiplier: 0.9,
      favoriteCategories: ['movement', 'world', 'technical', 'short_random'],
      replyTendency: 0.55,
      casualStarters: ['btw ', 'nah '],
    },
  },
  clara: {
    stayDurationMultiplier: 1.1,
    preferredSpeedMultiplier: 0.92,
    intervalScale: 0.95,
    altitudeBias: -2, // Flies lower & closer to friends
    categoryWeights: {
      aerial: 1.0,
      orbital: 1.3,
      gaze: 1.35,
      waypoint: 1.15,
      environment: 1.25,
      social: 2.2,
      calm: 1.3,
      imperfection: 0.8,
      cinematic: 1.15,
      sequence: 1.4,
      utility: 1.0,
    },
    energyTransitions: {
      active: [
        ['active', 0.3],
        ['cruise', 0.4],
        ['observe', 0.22],
        ['rest', 0.08],
      ],
      cruise: [
        ['active', 0.18],
        ['cruise', 0.48],
        ['observe', 0.26],
        ['rest', 0.08],
      ],
      observe: [
        ['active', 0.12],
        ['cruise', 0.35],
        ['observe', 0.42],
        ['rest', 0.11],
      ],
      rest: [
        ['active', 0.2],
        ['cruise', 0.38],
        ['observe', 0.27],
        ['rest', 0.15],
      ],
    },
    formationBias: { together: 0.55, apart: 0.1, rendezvous: 0.35 },
    chatStyle: {
      lowercaseChance: 0.4,
      dropPunctuationChance: 0.45,
      typoChance: 0.02,
      typingSpeedFactor: 0.85,
      shortPingBias: 0.72,
      personalPhraseBias: 0.62,
      randomWordChanceMultiplier: 0.5,
      favoriteCategories: ['greetings', 'meetup', 'replies', 'casual', 'world'],
      replyTendency: 0.94,
      casualStarters: ['hey ', 'haha '],
    },
  },
  alga: {
    stayDurationMultiplier: 1.2,
    preferredSpeedMultiplier: 0.78,
    intervalScale: 1.38, // Unhurried, unpredictable "doing whatever" vibe
    altitudeBias: 9,
    categoryWeights: {
      aerial: 1.15,
      orbital: 0.65,
      gaze: 1.5,
      waypoint: 0.7,
      environment: 1.65,
      social: 0.7,
      calm: 2.15,
      imperfection: 2.0,
      cinematic: 0.9,
      sequence: 0.55,
      utility: 0.7,
    },
    // Wildcard transitions: drifts randomly between rest, observe, and sudden bursts
    energyTransitions: {
      active: [
        ['active', 0.2],
        ['cruise', 0.2],
        ['observe', 0.3],
        ['rest', 0.3],
      ],
      cruise: [
        ['active', 0.25],
        ['cruise', 0.25],
        ['observe', 0.25],
        ['rest', 0.25],
      ],
      observe: [
        ['active', 0.2],
        ['cruise', 0.2],
        ['observe', 0.3],
        ['rest', 0.3],
      ],
      rest: [
        ['active', 0.3],
        ['cruise', 0.15],
        ['observe', 0.25],
        ['rest', 0.3],
      ],
    },
    formationBias: { together: 0.33, apart: 0.34, rendezvous: 0.33 },
    chatStyle: {
      lowercaseChance: 0.97,
      dropPunctuationChance: 0.95,
      typoChance: 0.08,
      typingSpeedFactor: 1.28,
      shortPingBias: 1.7,
      personalPhraseBias: 0.58,
      randomWordChanceMultiplier: 1.9, // Sends spontaneous random words more often
      favoriteCategories: ['short_random', 'world', 'casual', 'movement'],
      replyTendency: 0.62,
      casualStarters: ['hm ', 'oh ', 'uh '],
    },
  },
};

const PERSONALITY_FALLBACK: Record<SisterPersonality, string> = {
  calm: 'alga',
  curious: 'eve',
  social: 'clara',
  explorer: 'natasha',
};

function cacheDirFor(baseDir: string, name: string): string {
  const safe = name.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  return path.join(baseDir, safe);
}

function clonePreset(preset: NamedBotPreset): NamedBotPreset {
  return {
    ...preset,
    categoryWeights: { ...preset.categoryWeights },
    energyTransitions: {
      active: preset.energyTransitions.active.map(([p, w]) => [p, w]),
      cruise: preset.energyTransitions.cruise.map(([p, w]) => [p, w]),
      observe: preset.energyTransitions.observe.map(([p, w]) => [p, w]),
      rest: preset.energyTransitions.rest.map(([p, w]) => [p, w]),
    },
    formationBias: { ...preset.formationBias },
    chatStyle: {
      ...preset.chatStyle,
      favoriteCategories: [...preset.chatStyle.favoriteCategories],
      casualStarters: preset.chatStyle.casualStarters ? [...preset.chatStyle.casualStarters] : undefined,
    },
  };
}

export function buildAdaProfile(config: AdaConfig): SisterProfile {
  const preset = clonePreset(NAMED_PRESETS.ada);
  return {
    name: config.bot.name,
    role: 'ada',
    personality: 'calm',
    joinWeight: 10,
    ...preset,
    identity: {
      name: config.bot.name,
      username: config.bot.username,
      edition: config.bot.edition,
      auth: config.bot.auth,
      authCacheDir: config.bot.authCacheDir,
      bedrockAuthPlatform: config.bot.bedrockAuthPlatform,
      version: config.bot.version,
    },
  };
}

export function buildSisterProfile(member: SisterMemberConfig, config: AdaConfig): SisterProfile {
  const key = member.name.toLowerCase();
  const preset = clonePreset(NAMED_PRESETS[key] ?? NAMED_PRESETS[PERSONALITY_FALLBACK[member.personality]]);
  return {
    name: member.name,
    role: 'sister',
    personality: member.personality,
    joinWeight: member.joinWeight,
    ...preset,
    identity: {
      name: member.name,
      username: member.username,
      edition: member.edition ?? config.bot.edition,
      auth: member.auth ?? config.bot.auth,
      authCacheDir: member.authCacheDir ?? cacheDirFor(config.bot.authCacheDir, member.name),
      bedrockAuthPlatform: member.bedrockAuthPlatform ?? config.bot.bedrockAuthPlatform,
      version: member.version ?? config.bot.version,
    },
  };
}
