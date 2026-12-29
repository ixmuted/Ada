import type { PhraseCategory } from '../types.js';

export interface PlayerPhrase {
  category: PhraseCategory;
  text: string;
}

export type BotPhraseOwner = 'ada' | 'eve' | 'natasha' | 'clara' | 'alga';
