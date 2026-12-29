import type { Logger } from 'winston';
import type { WhisperCommand } from '../adapters/types.js';
import { applyChatStyle, MessagePicker } from './phrases/index.js';
import type { PhraseCategory, SisterProfile } from './types.js';

export interface PrivateChatConfig {
  enabled: boolean;
  command: WhisperCommand;
  minIntervalMs: number;
  maxIntervalMs: number;
  replyChance: number;
  secondReplyChance: number;
  includeAda: boolean;
  randomWordChance?: number;
  typingMsPerChar: number;
  minReplyDelayMs: number;
  maxReplyDelayMs: number;
}

export interface ChatParticipant {
  profile: SisterProfile;
  isOnline: () => boolean;
  getUsername: () => string;
  whisper: (targetUsername: string, message: string, command: WhisperCommand) => Promise<boolean>;
  onWhisperOutcome?: (ok: boolean, detail?: string) => void;
}

/**
 * Coordinates natural private-message conversations ONLY between online Ada + Sister bots
 * via `/msg`, `/tell`, or `/w` so public server chat stays clean.
 *
 * Message sources per bot:
 * - That bot's own 80-phrase personality bank
 * - The 244-phrase shared common pool (including short everyday words)
 * - Occasional unscripted words via `random-words`
 */
export class PrivateChatCoordinator {
  private readonly picker = new MessagePicker(35);
  private readonly participants = new Map<string, ChatParticipant>();
  private loopTimer: NodeJS.Timeout | null = null;
  private pendingTimers = new Set<NodeJS.Timeout>();
  private running = false;
  private messagesSent = 0;
  private randomWordMessagesSent = 0;

  constructor(
    private readonly config: PrivateChatConfig,
    private readonly rng: () => number,
    private readonly logger: Logger,
    private readonly onAudit?: (event: string, actor: string, details: Record<string, unknown>) => void,
  ) {}

  register(participant: ChatParticipant): void {
    this.participants.set(participant.profile.name, participant);
  }

  getMessagesSent(): number {
    return this.messagesSent;
  }

  getRandomWordMessagesSent(): number {
    return this.randomWordMessagesSent;
  }

  start(): void {
    this.stop();
    if (!this.config.enabled) return;
    this.running = true;
    this.scheduleNext();
  }

  stop(): void {
    this.running = false;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    for (const t of this.pendingTimers) {
      clearTimeout(t);
    }
    this.pendingTimers.clear();
  }

  private getEligibleOnline(): ChatParticipant[] {
    return [...this.participants.values()].filter((p) => {
      if (!p.isOnline()) return false;
      if (!this.config.includeAda && p.profile.role === 'ada') return false;
      return true;
    });
  }

  private computeTypingDelay(message: string, typingSpeedFactor: number): number {
    const raw = Math.round(message.length * this.config.typingMsPerChar * typingSpeedFactor);
    const jitter = Math.round((this.rng() * 0.6 + 0.7) * 600);
    return Math.max(
      this.config.minReplyDelayMs,
      Math.min(this.config.maxReplyDelayMs, raw + jitter),
    );
  }

  private scheduleTimer(fn: () => void, delayMs: number): void {
    const t = setTimeout(() => {
      this.pendingTimers.delete(t);
      if (this.running) fn();
    }, delayMs);
    t.unref?.();
    this.pendingTimers.add(t);
  }

  private scheduleNext(): void {
    if (!this.running) return;
    const span = this.config.maxIntervalMs - this.config.minIntervalMs;
    const delayMs = this.config.minIntervalMs + Math.round(this.rng() * span);
    this.loopTimer = setTimeout(() => {
      this.loopTimer = null;
      if (!this.running) return;
      void this.triggerConversation().finally(() => {
        if (this.running) this.scheduleNext();
      });
    }, delayMs);
    this.loopTimer.unref?.();
  }

  async triggerContextual(
    senderName: string,
    categories: PhraseCategory[],
    allowReply = false,
  ): Promise<boolean> {
    if (!this.config.enabled) return false;
    const online = this.getEligibleOnline();
    if (online.length < 2) return false;
    const sender = online.find((p) => p.profile.name === senderName);
    if (!sender) return false;
    const others = online.filter((p) => p.profile.name !== senderName);
    const recipient = others[Math.floor(this.rng() * others.length) % others.length];
    return this.sendTurn(sender, recipient, categories, allowReply ? 1 : 0, false);
  }

  async triggerConversation(forcedCategories?: PhraseCategory[]): Promise<boolean> {
    if (!this.config.enabled) return false;
    const online = this.getEligibleOnline();
    if (online.length < 2) return false;

    const senderIdx = Math.floor(this.rng() * online.length) % online.length;
    const sender = online[senderIdx];
    const others = online.filter((_, i) => i !== senderIdx);
    const recipient = others[Math.floor(this.rng() * others.length) % others.length];

    let categories: PhraseCategory[];
    if (forcedCategories && forcedCategories.length > 0) {
      categories = forcedCategories;
    } else if (this.rng() < 0.22 * sender.profile.chatStyle.shortPingBias) {
      categories = ['short_random'];
    } else {
      categories = sender.profile.chatStyle.favoriteCategories;
    }

    const willReply =
      this.rng() < this.config.replyChance * recipient.profile.chatStyle.replyTendency;
    const maxFollowUps = willReply
      ? this.rng() < this.config.secondReplyChance
        ? 2
        : 1
      : 0;

    return this.sendTurn(sender, recipient, categories, maxFollowUps, !forcedCategories);
  }

  private async sendTurn(
    sender: ChatParticipant,
    recipient: ChatParticipant,
    categories: PhraseCategory[],
    remainingReplies: number,
    allowRandomWords: boolean,
  ): Promise<boolean> {
    if (!sender.isOnline() || !recipient.isOnline()) return false;

    const baseRandom = this.config.randomWordChance ?? 0.12;
    const effectiveRandom = allowRandomWords
      ? Math.min(0.65, baseRandom * sender.profile.chatStyle.randomWordChanceMultiplier)
      : 0;

    const chosen = this.picker.pick(categories, this.rng, {
      botName: sender.profile.name,
      personalBias: sender.profile.chatStyle.personalPhraseBias,
      randomWordChance: effectiveRandom,
    });
    const styled = applyChatStyle(chosen.text, sender.profile.chatStyle, this.rng);

    let ok = false;
    let errDetail: string | undefined;
    try {
      ok = await sender.whisper(recipient.getUsername(), styled, this.config.command);
      if (!ok) errDetail = `Adapter returned false whispering ${recipient.getUsername()}`;
    } catch (err) {
      errDetail = (err as Error).message;
      ok = false;
    }
    sender.onWhisperOutcome?.(ok, errDetail);
    if (!ok) return false;

    this.messagesSent += 1;
    if (chosen.source === 'random_words') {
      this.randomWordMessagesSent += 1;
    }
    this.logger.debug(
      `[Sisters:PM:${chosen.source}] ${sender.profile.name} -> ${recipient.profile.name} (/${this.config.command}): ${styled}`,
    );
    this.onAudit?.('sister_pm', sender.profile.name, {
      to: recipient.profile.name,
      category: chosen.category,
      source: chosen.source,
      command: this.config.command,
    });

    if (remainingReplies > 0 && this.running) {
      const nextCategories: PhraseCategory[] =
        chosen.category === 'greetings'
          ? ['greetings', 'casual']
          : chosen.category === 'meetup'
            ? ['meetup', 'replies']
            : chosen.category === 'questions'
              ? ['replies', 'casual']
              : ['replies', 'short_random', 'casual'];

      const delay = this.computeTypingDelay(styled, recipient.profile.chatStyle.typingSpeedFactor);
      this.scheduleTimer(() => {
        void this.sendTurn(recipient, sender, nextCategories, remainingReplies - 1, allowRandomWords);
      }, delay);
    }

    return true;
  }
}
