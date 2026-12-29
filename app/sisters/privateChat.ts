import type { Logger } from 'winston';
import type { WhisperCommand } from '../adapters/types.js';
import { applyChatStyle, MessagePicker } from './phrases/index.js';
import type { BotChatStyle, PhraseCategory, SisterProfile } from './types.js';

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

export interface ConversationTopic {
  topic: PhraseCategory;
  intent: PhraseCategory;
  turnsLeft: number;
  lastSpeaker: string;
  lastRecipient: string;
  seedTag: number;
  startedAt: number;
  updatedAt: number;
}

export type IncomingWhisperOutcome =
  | 'replied'
  | 'skipped_probability'
  | 'ignored_disabled'
  | 'ignored_ineligible'
  | 'ignored_echo'
  | 'ignored_cooldown'
  | 'ignored_topic_ended';

const TOPIC_TTL_MS = 180_000;
const OUTBOUND_ECHO_TTL_MS = 15_000;
const PAIR_COOLDOWN_MS = 4_000;

const FAREWELL_RE =
  /\b(bye+|goodbye|cya|cu|gn|good\s*night|brb|gtg|g2g|gotta\s+go|have\s+to\s+go|need\s+to\s+go|leaving\s+now|logging\s+off|heading\s+out|see\s+(?:ya|you|u)|take\s+care|peace\s+out|ttyl|bbl|afk|i(?:'?m|\s+am|\s+will|\s*'?ll)\s+(?:be\s+)?(?:go|going|head(?:ing)?|log(?:ging)?|hop(?:ping)?|leav(?:e|ing)|bounc(?:e|ing)|dip(?:ping)?|off|sleep(?:ing)?)(?:\s+(?:now|soon|off|out|to\s+bed))?)\b/i;

const GREETING_RE =
  /\b(hi+|hey+|hello+|yo+|sup|gm|good\s+morning|wb|welcome\s+back|howdy|heya|hiya|what'?s\s+up|whats\s+up|how\s+(?:are|r)\s+(?:you|u)|how\s+u\s+doing)\b/i;

const TECHNICAL_RE =
  /\b(lag|laggy|lagging|ping|tps|fps|rubberband|desync|tick\s*rate|server\s+freeze|chunk\s+load|render\s+distance|wifi|connection|spike|stutter|timeout|crash|disconnected|\bdc\b|\bms\b)\b/i;

const MEETUP_RE =
  /\b(where\s+(?:are|r)\s+(?:you|u)|coords?|coordinates?|meet(?:\s+up)?|come\s+(?:here|over|to\s+me)|on\s+my\s+way|\bomw\b|follow\s+me|head(?:ing)?\s+over|wait\s+(?:up|for\s+me)|spawn|near\s+me|found\s+you|right\s+behind\s+you|next\s+to\s+you)\b/i;

const WORLD_RE =
  /\b(rain|raining|storm|thunder|snow|sunny|sunset|sunrise|dawn|dusk|night|daytime|clouds?|moon|stars?|sky|biome|ocean|mountain|cave|village|forest|desert|swamp|nether|weather|view|pretty|fog|river|valley)\b/i;

const MOVEMENT_RE =
  /\b(fly|flying|float|floating|orbit|hover|drift|walk|walking|run|running|sprint|climb|glide|cruise|speed|slow\s+down|fast|zoom|circle|loop|turn|jump|parkour)\b/i;

const REPLY_ACK_RE =
  /\b(yeah|yep|yup|nope|nah|ok|okay|kk|alright|sure|true|\bfr\b|fair|makes\s+sense|gotcha|got\s+it|nice|cool|neat|same|lol|lmao|haha|ikr|sounds\s+good|bet|\bnp\b|no\s+worries|\bty\b|tysm|thx|thanks)\b/i;

const QUESTION_START_RE =
  /^(what|where|when|why|how|who|did|do|does|can|could|should|is|are|was|were|have|has|any|anyone)\b/i;

/**
 * Classify natural Minecraft whisper text into its dominant conversational intent.
 */
export function classifyMessageIntent(message: string): PhraseCategory | null {
  const clean = message.trim();
  if (!clean) return null;

  if (FAREWELL_RE.test(clean)) return 'brb_leave';
  if (GREETING_RE.test(clean)) return 'greetings';
  if (MEETUP_RE.test(clean)) return 'meetup';
  if (clean.endsWith('?') || QUESTION_START_RE.test(clean)) return 'questions';
  if (TECHNICAL_RE.test(clean)) return 'technical';
  if (WORLD_RE.test(clean)) return 'world';
  if (MOVEMENT_RE.test(clean)) return 'movement';
  if (REPLY_ACK_RE.test(clean)) return 'replies';
  if (clean.length <= 8 && clean.split(/\s+/).length <= 2) return 'short_random';
  return null;
}

/**
 * Choose contextually appropriate reply categories from the detected intent, message keywords,
 * and active seeded conversation topic.
 */
export function pickReplyCategories(
  intent: PhraseCategory | null,
  message: string,
  activeTopic: PhraseCategory | null,
  rng: () => number,
): PhraseCategory[] {
  const lower = message.toLowerCase();

  switch (intent) {
    case 'brb_leave':
      return ['brb_leave'];
    case 'greetings':
      return ['greetings', 'casual'];
    case 'technical':
      return ['technical', 'replies'];
    case 'meetup':
      return ['meetup', 'movement'];
    case 'world':
      return ['world', 'replies'];
    case 'movement':
      return ['movement', 'replies'];
    case 'questions':
      if (TECHNICAL_RE.test(lower)) return ['technical', 'replies'];
      if (WORLD_RE.test(lower)) return ['world', 'replies'];
      if (MEETUP_RE.test(lower)) return ['meetup', 'movement'];
      if (MOVEMENT_RE.test(lower)) return ['movement', 'replies'];
      return ['replies', 'casual'];
    case 'replies':
    case 'short_random':
    default:
      if (activeTopic && activeTopic !== 'brb_leave' && rng() < 0.72) {
        return [activeTopic, 'replies'];
      }
      return ['replies', 'short_random', 'casual'];
  }
}

/**
 * Coordinates natural private-message conversations ONLY between online Ada + Sister bots
 * via `/msg`, `/tell`, or `/w` so public server chat stays clean.
 *
 * Features:
 * - Intent classification (e.g., farewell -> goodbye reply, greeting -> greet back, lag -> technical)
 * - Seeded active conversation topics lasting 2–4 turns so exchanges feel coherent
 * - Probabilistic human-like replies (never replies 100% of the time, even to farewells)
 * - Echo suppression + pair cooldown + turn caps to prevent reply loops
 * - Message sources: bot's own 80-phrase bank + 244 common phrases + `random-words`
 */
export class PrivateChatCoordinator {
  private readonly picker = new MessagePicker(35);
  private readonly participants = new Map<string, ChatParticipant>();
  private readonly recentOutbound = new Map<string, number>();
  private readonly lastPairReplyAt = new Map<string, number>();
  private loopTimer: NodeJS.Timeout | null = null;
  private pendingTimers = new Set<NodeJS.Timeout>();
  private activeTopic: ConversationTopic | null = null;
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

  getActiveTopic(now = Date.now()): ConversationTopic | null {
    if (!this.activeTopic) return null;
    if (now - this.activeTopic.updatedAt > TOPIC_TTL_MS || this.activeTopic.turnsLeft <= 0) {
      this.activeTopic = null;
      return null;
    }
    return { ...this.activeTopic };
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

  private findParticipantByUsername(username: string): ChatParticipant | undefined {
    const target = username.trim().toLowerCase();
    for (const p of this.participants.values()) {
      if (p.getUsername().toLowerCase() === target || p.profile.name.toLowerCase() === target) {
        return p;
      }
    }
    return undefined;
  }

  private normalizeEchoKey(fromName: string, toName: string, message: string): string {
    return `${fromName.toLowerCase()}->${toName.toLowerCase()}:${message.trim().toLowerCase()}`;
  }

  private recordOutbound(fromName: string, toName: string, message: string, now = Date.now()): void {
    for (const [key, expiresAt] of this.recentOutbound) {
      if (expiresAt <= now) this.recentOutbound.delete(key);
    }
    this.recentOutbound.set(this.normalizeEchoKey(fromName, toName, message), now + OUTBOUND_ECHO_TTL_MS);
  }

  private consumeOutboundEcho(fromName: string, toName: string, message: string, now = Date.now()): boolean {
    const key = this.normalizeEchoKey(fromName, toName, message);
    const expiresAt = this.recentOutbound.get(key);
    if (expiresAt === undefined || expiresAt <= now) {
      this.recentOutbound.delete(key);
      return false;
    }
    this.recentOutbound.delete(key);
    return true;
  }

  private computePairKey(a: string, b: string): string {
    return [a.toLowerCase(), b.toLowerCase()].sort().join('|');
  }

  private computeTypingDelay(message: string, typingSpeedFactor: number): number {
    const raw = Math.round(message.length * this.config.typingMsPerChar * typingSpeedFactor);
    const jitter = Math.round((this.rng() * 0.6 + 0.7) * 600);
    return Math.max(
      this.config.minReplyDelayMs,
      Math.min(this.config.maxReplyDelayMs, raw + jitter),
    );
  }

  /**
   * Probabilistic reply chance tuned per intent so bots feel human (e.g., often saying bye
   * when someone says they're leaving, but NOT replying 100% of the time).
   */
  computeReplyProbability(intent: PhraseCategory | null, style: BotChatStyle): number {
    switch (intent) {
      case 'brb_leave':
        return Math.min(0.86, Math.max(0.45, 0.68 * (0.8 + 0.35 * style.replyTendency)));
      case 'greetings':
        return Math.min(0.9, Math.max(0.5, 0.78 * (0.8 + 0.3 * style.replyTendency)));
      case 'questions':
        return Math.min(0.88, Math.max(0.48, 0.76 * (0.8 + 0.3 * style.replyTendency)));
      case 'meetup':
        return Math.min(0.85, Math.max(0.45, 0.72 * (0.8 + 0.3 * style.replyTendency)));
      case 'technical':
      case 'world':
      case 'movement':
        return Math.min(0.85, this.config.replyChance * style.replyTendency);
      case 'replies':
      case 'short_random':
      default:
        return Math.min(0.6, this.config.replyChance * style.replyTendency * 0.6);
    }
  }

  private seedOrAdvanceTopic(
    topic: PhraseCategory,
    intent: PhraseCategory,
    speaker: string,
    recipient: string,
    now = Date.now(),
  ): ConversationTopic {
    const existing = this.getActiveTopic(now);
    const shouldKeep =
      existing !== null &&
      existing.topic !== 'brb_leave' &&
      topic !== 'brb_leave' &&
      (existing.topic === topic || intent === 'replies' || intent === 'short_random');

    if (shouldKeep && existing) {
      this.activeTopic = {
        ...existing,
        intent,
        turnsLeft: Math.max(0, existing.turnsLeft - 1),
        lastSpeaker: speaker,
        lastRecipient: recipient,
        updatedAt: now,
      };
    } else {
      const turns = topic === 'brb_leave' ? 1 : 2 + Math.floor(this.rng() * 3); // seeded 2–4 turns
      this.activeTopic = {
        topic,
        intent,
        turnsLeft: turns,
        lastSpeaker: speaker,
        lastRecipient: recipient,
        seedTag: Math.floor(this.rng() * 0xffffffff),
        startedAt: now,
        updatedAt: now,
      };
    }
    return { ...this.activeTopic };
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

  /**
   * When a bot voluntarily leaves while another stays online, send a casual farewell
   * and let the staying peer probabilistically say bye back (human-like, not 100%).
   */
  async triggerFarewellFromLeavingBot(leavingBotName: string): Promise<boolean> {
    if (!this.config.enabled) return false;
    const online = this.getEligibleOnline();
    if (online.length < 2) return false;
    const leaver = online.find((p) => p.profile.name === leavingBotName);
    if (!leaver) return false;
    const staying = online.filter((p) => p.profile.name !== leavingBotName);
    const peer = staying[Math.floor(this.rng() * staying.length) % staying.length];

    const sent = await this.sendTurn(leaver, peer, ['brb_leave'], 0, false);
    if (!sent) return false;

    const byeProb = this.computeReplyProbability('brb_leave', peer.profile.chatStyle);
    if (this.running && this.rng() < byeProb) {
      const delay = this.computeTypingDelay('bye', peer.profile.chatStyle.typingSpeedFactor);
      this.scheduleTimer(() => {
        if (!peer.isOnline()) return;
        const ack = this.picker.pick(['brb_leave'], this.rng, {
          botName: peer.profile.name,
          personalBias: peer.profile.chatStyle.personalPhraseBias,
          randomWordChance: 0,
        });
        const styled = applyChatStyle(ack.text, peer.profile.chatStyle, this.rng);
        // Attempt private reply even if leaver just left? Skip if offline to avoid failed command spam
        if (leaver.isOnline()) {
          void this.dispatchWhisper(peer, leaver, styled, ack.category, ack.source);
        }
      }, delay);
    }
    return true;
  }

  async triggerConversation(forcedCategories?: PhraseCategory[]): Promise<boolean> {
    if (!this.config.enabled) return false;
    const online = this.getEligibleOnline();
    if (online.length < 2) return false;

    const senderIdx = Math.floor(this.rng() * online.length) % online.length;
    const sender = online[senderIdx];
    const others = online.filter((_, i) => i !== senderIdx);
    const recipient = others[Math.floor(this.rng() * others.length) % others.length];

    // Seeded conversation topic continuity: occasionally continue the recent topic naturally
    const existing = this.getActiveTopic();
    let categories: PhraseCategory[];
    if (forcedCategories && forcedCategories.length > 0) {
      categories = forcedCategories;
    } else if (existing && existing.topic !== 'brb_leave' && existing.turnsLeft > 0 && this.rng() < 0.45) {
      categories = [existing.topic];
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

  /**
   * Handle an incoming in-game whisper between family bots (Ada + Sisters) with:
   * - echo suppression (won't double-reply to our own scheduled `sendTurn` turns)
   * - intent classification (farewell/greeting/question/technical/world/meetup/movement)
   * - seeded topic continuity + turn caps + pair cooldown (anti-loop)
   * - probabilistic reply decision (never 100%, mimicking humans)
   */
  async handleIncomingWhisper(
    toBotName: string,
    fromUsername: string,
    message: string,
    options?: { immediate?: boolean; now?: number },
  ): Promise<IncomingWhisperOutcome> {
    if (!this.config.enabled) return 'ignored_disabled';
    const now = options?.now ?? Date.now();
    const recipient = this.participants.get(toBotName);
    const sender = this.findParticipantByUsername(fromUsername);
    if (!recipient || !sender || recipient.profile.name === sender.profile.name) {
      return 'ignored_ineligible';
    }
    if (!recipient.isOnline() || !sender.isOnline()) {
      return 'ignored_ineligible';
    }
    if (!this.config.includeAda && (recipient.profile.role === 'ada' || sender.profile.role === 'ada')) {
      return 'ignored_ineligible';
    }

    if (this.consumeOutboundEcho(sender.profile.name, recipient.profile.name, message, now)) {
      return 'ignored_echo';
    }

    const pairKey = this.computePairKey(sender.profile.name, recipient.profile.name);
    const lastReply = this.lastPairReplyAt.get(pairKey) ?? 0;
    if (now - lastReply < PAIR_COOLDOWN_MS) {
      return 'ignored_cooldown';
    }

    const intent = classifyMessageIntent(message);
    const currentTopic = this.getActiveTopic(now);
    const effectiveIntent: PhraseCategory = intent ?? currentTopic?.topic ?? 'casual';

    // Stop ping-ponging once the seeded topic turn budget is exhausted (except fresh greetings/farewells/questions)
    if (
      currentTopic &&
      currentTopic.turnsLeft <= 0 &&
      intent !== 'greetings' &&
      intent !== 'brb_leave' &&
      intent !== 'questions'
    ) {
      this.activeTopic = null;
      return 'ignored_topic_ended';
    }

    const replyProb = this.computeReplyProbability(intent, recipient.profile.chatStyle);
    if (this.rng() >= replyProb) {
      // Even when choosing not to reply, close the topic on farewells
      if (intent === 'brb_leave') this.activeTopic = null;
      return 'skipped_probability';
    }

    const nextTopic = this.seedOrAdvanceTopic(
      effectiveIntent === 'replies' || effectiveIntent === 'short_random'
        ? (currentTopic?.topic ?? effectiveIntent)
        : effectiveIntent,
      effectiveIntent,
      sender.profile.name,
      recipient.profile.name,
      now,
    );

    const replyCats = pickReplyCategories(intent, message, nextTopic.topic, this.rng);
    const allowRandom = intent === null || intent === 'short_random' || intent === 'replies';
    this.lastPairReplyAt.set(pairKey, now);

    const executeReply = async (): Promise<boolean> => {
      if (!recipient.isOnline() || !sender.isOnline()) return false;
      const baseRandom = this.config.randomWordChance ?? 0.12;
      const effectiveRandom = allowRandom
        ? Math.min(0.65, baseRandom * recipient.profile.chatStyle.randomWordChanceMultiplier)
        : 0;
      const chosen = this.picker.pick(replyCats, this.rng, {
        botName: recipient.profile.name,
        personalBias: recipient.profile.chatStyle.personalPhraseBias,
        randomWordChance: effectiveRandom,
      });
      const styled = applyChatStyle(chosen.text, recipient.profile.chatStyle, this.rng);
      const ok = await this.dispatchWhisper(recipient, sender, styled, chosen.category, chosen.source, nextTopic.topic);
      if (intent === 'brb_leave') {
        this.activeTopic = null;
      }
      return ok;
    };

    if (options?.immediate) {
      const ok = await executeReply();
      return ok ? 'replied' : 'ignored_ineligible';
    }

    const delay = this.computeTypingDelay(message, recipient.profile.chatStyle.typingSpeedFactor);
    if (this.running) {
      this.scheduleTimer(() => {
        void executeReply();
      }, delay);
      return 'replied';
    }
    return 'ignored_disabled';
  }

  private async dispatchWhisper(
    sender: ChatParticipant,
    recipient: ChatParticipant,
    styled: string,
    category: PhraseCategory,
    source: 'common' | 'personal' | 'random_words',
    topic?: PhraseCategory,
  ): Promise<boolean> {
    let ok = false;
    let errDetail: string | undefined;
    try {
      this.recordOutbound(sender.profile.name, recipient.profile.name, styled);
      ok = await sender.whisper(recipient.getUsername(), styled, this.config.command);
      if (!ok) errDetail = `Adapter returned false whispering ${recipient.getUsername()}`;
    } catch (err) {
      errDetail = (err as Error).message;
      ok = false;
    }
    sender.onWhisperOutcome?.(ok, errDetail);
    if (!ok) return false;

    this.messagesSent += 1;
    if (source === 'random_words') {
      this.randomWordMessagesSent += 1;
    }
    this.logger.debug(
      `[Sisters:PM:${source}${topic ? `:${topic}` : ''}] ${sender.profile.name} -> ${recipient.profile.name} (/${this.config.command}): ${styled}`,
    );
    this.onAudit?.('sister_pm', sender.profile.name, {
      to: recipient.profile.name,
      category,
      topic: topic ?? category,
      source,
      command: this.config.command,
    });
    return true;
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
    const detectedIntent = classifyMessageIntent(chosen.text) ?? chosen.category;
    const topicState = this.seedOrAdvanceTopic(
      chosen.category,
      detectedIntent,
      sender.profile.name,
      recipient.profile.name,
    );

    const ok = await this.dispatchWhisper(
      sender,
      recipient,
      styled,
      chosen.category,
      chosen.source,
      topicState.topic,
    );
    if (!ok) return false;

    if (chosen.category === 'brb_leave') {
      this.activeTopic = null;
    }

    if (remainingReplies > 0 && this.running) {
      const replyProb = this.computeReplyProbability(detectedIntent, recipient.profile.chatStyle);
      if (this.rng() < replyProb) {
        const nextCategories = pickReplyCategories(detectedIntent, styled, topicState.topic, this.rng);
        const delay = this.computeTypingDelay(styled, recipient.profile.chatStyle.typingSpeedFactor);
        this.scheduleTimer(() => {
          void this.sendTurn(recipient, sender, nextCategories, remainingReplies - 1, allowRandomWords);
        }, delay);
      }
    }

    return true;
  }
}

