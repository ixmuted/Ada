import { generate } from 'random-words';

const SHORT_FILLERS = [
  'uh',
  'wait',
  'idk',
  'just',
  'kinda',
  'lowkey',
  'random',
  'like',
  'ngl',
  'tbh',
  'oh',
  'hm',
];

const SUFFIX_BITS = ['rn', 'lol', 'ig', '?', '...', 'vibes', 'tho', 'moment'];

/**
 * Generates genuinely unscripted random words / short player-like blurbs using
 * the real `random-words` English dictionary package seeded by the orchestrator's PRNG.
 * Never pulls from the hardcoded phrase list.
 */
export function generateRandomWordPhrase(rng: () => number): string {
  const seedStr = () => String(Math.floor(rng() * 2_147_483_647));
  const pickWord = (): string => {
    const out = generate({ exactly: 1, minLength: 3, maxLength: 9, seed: seedStr() });
    return Array.isArray(out) ? (out[0] ?? 'hmm') : out;
  };
  const roll = rng();

  if (roll < 0.32) {
    return pickWord();
  }
  if (roll < 0.62) {
    return `${pickWord()} ${pickWord()}`;
  }
  if (roll < 0.82) {
    const filler = SHORT_FILLERS[Math.floor(rng() * SHORT_FILLERS.length) % SHORT_FILLERS.length];
    const word = pickWord();
    const suffix = rng() < 0.45 ? ` ${SUFFIX_BITS[Math.floor(rng() * SUFFIX_BITS.length) % SUFFIX_BITS.length]}` : '';
    return `${filler} ${word}${suffix}`;
  }
  return `${pickWord()} ${pickWord()} ${pickWord()}`;
}
