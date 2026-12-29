import type { BotChatStyle, PhraseCategory } from '../types.js';
import { ADA_PHRASES } from './ada.js';
import { ALGA_PHRASES } from './alga.js';
import { CLARA_PHRASES } from './clara.js';
import { COMMON_PHRASES } from './common.js';
import { EVE_PHRASES } from './eve.js';
import { NATASHA_PHRASES } from './natasha.js';
import { generateRandomWordPhrase } from './randomGenerator.js';
import type { BotPhraseOwner, PlayerPhrase } from './types.js';

export type { BotPhraseOwner, PlayerPhrase } from './types.js';
export {
  ADA_PHRASES,
  ALGA_PHRASES,
  CLARA_PHRASES,
  COMMON_PHRASES,
  EVE_PHRASES,
  NATASHA_PHRASES,
  generateRandomWordPhrase,
};

export const PERSONAL_PHRASES: Record<BotPhraseOwner, readonly PlayerPhrase[]> = {
  ada: ADA_PHRASES,
  eve: EVE_PHRASES,
  natasha: NATASHA_PHRASES,
  clara: CLARA_PHRASES,
  alga: ALGA_PHRASES,
};

/** Combined view of all handcrafted phrases (240+ common + 5x80 personal = 640+). */
export const PLAYER_PHRASES: readonly PlayerPhrase[] = [
  ...COMMON_PHRASES,
  ...ADA_PHRASES,
  ...EVE_PHRASES,
  ...NATASHA_PHRASES,
  ...CLARA_PHRASES,
  ...ALGA_PHRASES,
];

export function getPhraseStats(): {
  total: number;
  common: number;
  perBot: Record<BotPhraseOwner, number>;
  byCategory: Record<PhraseCategory, number>;
} {
  const byCategory: Record<PhraseCategory, number> = {
    greetings: 0,
    casual: 0,
    world: 0,
    movement: 0,
    meetup: 0,
    questions: 0,
    replies: 0,
    short_random: 0,
    brb_leave: 0,
    technical: 0,
  };
  for (const p of PLAYER_PHRASES) {
    byCategory[p.category] += 1;
  }
  return {
    total: PLAYER_PHRASES.length,
    common: COMMON_PHRASES.length,
    perBot: {
      ada: ADA_PHRASES.length,
      eve: EVE_PHRASES.length,
      natasha: NATASHA_PHRASES.length,
      clara: CLARA_PHRASES.length,
      alga: ALGA_PHRASES.length,
    },
    byCategory,
  };
}

/**
 * Apply subtle bot-specific chat habits (capitalization, punctuation drop, rare harmless typo)
 * so Ada and each sister read like distinct players.
 */
export function applyChatStyle(text: string, style: BotChatStyle, rng: () => number): string {
  let out = text.trim();

  if (style.casualStarters && style.casualStarters.length > 0 && out.length > 8 && rng() < 0.14) {
    const starter = style.casualStarters[Math.floor(rng() * style.casualStarters.length)];
    if (!out.toLowerCase().startsWith(starter.trim().toLowerCase())) {
      out = starter + out;
    }
  }

  if (rng() < style.lowercaseChance) {
    out = out.toLowerCase();
  } else if (out.length > 0 && rng() < 0.5) {
    out = out[0].toUpperCase() + out.slice(1);
  }

  if (rng() < style.dropPunctuationChance) {
    out = out.replace(/[.!]+$/g, '');
  }

  if (out.length >= 6 && rng() < style.typoChance) {
    const words = out.split(' ');
    const idx = Math.floor(rng() * words.length);
    const w = words[idx];
    if (w.length >= 4 && /^[a-z]+$/.test(w)) {
      const pos = 1 + Math.floor(rng() * (w.length - 2));
      words[idx] = w.slice(0, pos) + w[pos + 1] + w[pos] + w.slice(pos + 2);
      out = words.join(' ');
    }
  }

  return out;
}

/**
 * Stateful phrase picker blending:
 * - That bot's unique 80-phrase personality bank
 * - The 244-phrase shared common pool (including short everyday words)
 * - Occasional unscripted phrases generated via `random-words`
 */
export class MessagePicker {
  private readonly recent: string[] = [];

  constructor(private readonly cooldownSize = 35) {}

  pick(
    categories: PhraseCategory[] | undefined,
    rng: () => number,
    options?: { botName?: string; personalBias?: number; randomWordChance?: number },
  ): PlayerPhrase & { source: 'common' | 'personal' | 'random_words' } {
    const randomChance = options?.randomWordChance ?? 0;
    if (randomChance > 0 && rng() < randomChance) {
      const text = generateRandomWordPhrase(rng);
      this.remember(text);
      return { category: 'short_random', text, source: 'random_words' };
    }

    const ownerKey = options?.botName?.toLowerCase() as BotPhraseOwner | undefined;
    const personalBank = ownerKey && ownerKey in PERSONAL_PHRASES ? PERSONAL_PHRASES[ownerKey] : null;
    const usePersonal = personalBank !== null && rng() < (options?.personalBias ?? 0.52);

    const basePool = usePersonal ? personalBank : COMMON_PHRASES;
    const source = usePersonal ? 'personal' : 'common';

    const catSet = categories && categories.length > 0 ? new Set(categories) : null;
    const filtered = catSet ? basePool.filter((p) => catSet.has(p.category)) : [...basePool];
    const pool = filtered.length > 0 ? filtered : [...basePool];
    const fresh = pool.filter((p) => !this.recent.includes(p.text));
    const effective = fresh.length > 0 ? fresh : pool;
    const chosen = effective[Math.floor(rng() * effective.length) % effective.length];

    this.remember(chosen.text);
    return { ...chosen, source };
  }

  private remember(text: string): void {
    this.recent.push(text);
    if (this.recent.length > this.cooldownSize) {
      this.recent.shift();
    }
  }
}
