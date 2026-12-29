import { EventEmitter } from 'node:events';

/**
 * Strongly typed event bus wrapper around Node's EventEmitter.
 */
export class TypedEventEmitter<Events extends Record<string, (...args: never[]) => void>> {
  private readonly emitter = new EventEmitter();

  constructor(maxListeners = 32) {
    this.emitter.setMaxListeners(maxListeners);
  }

  on<K extends keyof Events & string>(event: K, listener: Events[K]): this {
    this.emitter.on(event, listener as unknown as (...args: unknown[]) => void);
    return this;
  }

  once<K extends keyof Events & string>(event: K, listener: Events[K]): this {
    this.emitter.once(event, listener as unknown as (...args: unknown[]) => void);
    return this;
  }

  off<K extends keyof Events & string>(event: K, listener: Events[K]): this {
    this.emitter.off(event, listener as unknown as (...args: unknown[]) => void);
    return this;
  }

  emit<K extends keyof Events & string>(event: K, ...args: Parameters<Events[K]>): boolean {
    return this.emitter.emit(event, ...args);
  }

  removeAllListeners(): void {
    this.emitter.removeAllListeners();
  }
}
