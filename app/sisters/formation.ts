import type { Logger } from 'winston';
import type { Vec3Like } from '../adapters/types.js';
import type { FormationDirective } from '../choreography/types.js';
import type { FormationMode } from './types.js';

export interface FormationConfig {
  intervalMinMs: number;
  intervalMaxMs: number;
  rendezvousRadius: number;
  spreadMinDistance: number;
  geofenceRadiusXZ: number;
}

/**
 * Coordinates spatial movement intent across all currently online Ada+Sisters bots:
 * - `together`: bots cruise within comfortable sight distance of the active leader / anchor.
 * - `apart`: bots fan out toward well-separated sectors inside the geofence.
 * - `rendezvous`: bots converge on a shared meeting coordinate inside the geofence using
 *   real pathfinding / physics control states (zero teleports!).
 */
export class FormationCoordinator {
  private mode: FormationMode = 'together';
  private rendezvousPoint: Vec3Like | null = null;
  private spreadAngles = new Map<string, number>();
  private nextSwitchAt = 0;
  private lastModeChangeAt = 0;

  constructor(
    private readonly config: FormationConfig,
    private readonly rng: () => number,
    private readonly logger: Logger,
    private readonly onRendezvous?: (point: Vec3Like) => void,
  ) {}

  getMode(): FormationMode {
    return this.mode;
  }

  getRendezvousPoint(): Vec3Like | null {
    return this.rendezvousPoint ? { ...this.rendezvousPoint } : null;
  }

  private scheduleNextSwitch(now = Date.now()): void {
    const span = this.config.intervalMaxMs - this.config.intervalMinMs;
    this.nextSwitchAt = now + this.config.intervalMinMs + Math.round(this.rng() * span);
  }

  /**
   * Pick a new formation mode (together / apart / rendezvous) using the shared seeded PRNG.
   */
  rotateMode(
    activeBotNames: string[],
    anchor: Vec3Like | null,
    forcedMode?: FormationMode,
    now = Date.now(),
    biasWeights?: Record<FormationMode, number>,
  ): FormationMode {
    const candidates: FormationMode[] = ['together', 'apart', 'rendezvous'];
    let next: FormationMode;
    if (forcedMode) {
      next = forcedMode;
    } else {
      const others = candidates.filter((c) => c !== this.mode);
      if (biasWeights) {
        const total = others.reduce((sum, m) => sum + Math.max(0.05, biasWeights[m] ?? 1), 0);
        let roll = this.rng() * total;
        next = others[0];
        for (const m of others) {
          roll -= Math.max(0.05, biasWeights[m] ?? 1);
          if (roll <= 0) {
            next = m;
            break;
          }
        }
      } else {
        next = others[Math.floor(this.rng() * others.length) % others.length];
      }
    }

    this.mode = next;
    this.lastModeChangeAt = now;
    this.scheduleNextSwitch(now);

    const baseAnchor = anchor ?? { x: 0, y: 80, z: 0 };
    if (next === 'rendezvous') {
      const maxR = Math.max(4, Math.min(this.config.geofenceRadiusXZ * 0.55, 24));
      const angle = this.rng() * Math.PI * 2;
      const r = 3 + this.rng() * (maxR - 3);
      const yOffset = Math.round((this.rng() * 10 - 2) * 10) / 10;
      this.rendezvousPoint = {
        x: Math.round(baseAnchor.x + Math.cos(angle) * r),
        y: Math.round(baseAnchor.y + yOffset),
        z: Math.round(baseAnchor.z + Math.sin(angle) * r),
      };
      this.logger.info(
        `[Sisters:Formation] Switching to rendezvous at (${this.rendezvousPoint.x}, ${this.rendezvousPoint.y}, ${this.rendezvousPoint.z})`,
      );
      this.onRendezvous?.({ ...this.rendezvousPoint });
    } else if (next === 'apart') {
      this.rendezvousPoint = null;
      this.assignSpreadAngles(activeBotNames);
      this.logger.info('[Sisters:Formation] Switching to apart (spread scouting)');
    } else {
      this.rendezvousPoint = null;
      this.logger.info('[Sisters:Formation] Switching to together (staying close)');
    }

    return next;
  }

  private assignSpreadAngles(activeBotNames: string[]): void {
    const baseAngle = this.rng() * Math.PI * 2;
    const count = Math.max(1, activeBotNames.length);
    for (let i = 0; i < activeBotNames.length; i++) {
      // Spread bots evenly around the circle with a touch of randomness
      const jitter = (this.rng() - 0.5) * 0.4;
      this.spreadAngles.set(activeBotNames[i], baseAngle + (i * Math.PI * 2) / count + jitter);
    }
  }

  /**
   * Compute a steering target for a given active bot based on the current formation mode.
   * Returns `null` when only one bot is online or no adjustment is needed.
   */
  getDirective(
    botName: string,
    altitudeBias: number,
    activeBots: Array<{ name: string; position: Vec3Like | null }>,
    anchor: Vec3Like | null,
    now = Date.now(),
  ): FormationDirective | null {
    if (activeBots.length < 2) return null;

    if (now >= this.nextSwitchAt) {
      this.rotateMode(
        activeBots.map((b) => b.name),
        anchor,
        undefined,
        now,
      );
    }

    const self = activeBots.find((b) => b.name === botName);
    if (!self?.position) return null;
    const baseAnchor = anchor ?? self.position;

    if (this.mode === 'rendezvous' && this.rendezvousPoint) {
      const idx = activeBots.findIndex((b) => b.name === botName);
      const offsetAngle = (idx * Math.PI * 2) / Math.max(1, activeBots.length);
      return {
        mode: 'rendezvous',
        target: {
          x: this.rendezvousPoint.x + Math.cos(offsetAngle) * 3.0,
          y: this.rendezvousPoint.y + Math.min(4, Math.max(-2, altitudeBias * 0.25)),
          z: this.rendezvousPoint.z + Math.sin(offsetAngle) * 3.0,
        },
        stopRadius: Math.max(2.5, Math.min(6, this.config.rendezvousRadius * 0.5)),
        label: `rendezvous(${this.rendezvousPoint.x},${this.rendezvousPoint.y},${this.rendezvousPoint.z})`,
      };
    }

    if (this.mode === 'together') {
      // Follow Ada if she's online with a position; otherwise follow the first active bot with a position
      const leader =
        activeBots.find((b) => b.name.toLowerCase() === 'ada' && b.position) ??
        activeBots.find((b) => b.name !== botName && b.position);
      if (!leader?.position || leader.name === botName) return null;
      const dist = Math.hypot(
        leader.position.x - self.position.x,
        leader.position.y - self.position.y,
        leader.position.z - self.position.z,
      );
      if (dist <= this.config.rendezvousRadius + 4) return null;
      return {
        mode: 'together',
        target: {
          x: leader.position.x + 3.5,
          y: leader.position.y + Math.min(3, Math.max(-2, altitudeBias * 0.2)),
          z: leader.position.z + 3.5,
        },
        stopRadius: Math.max(4, this.config.rendezvousRadius * 0.75),
        label: `near ${leader.name}`,
      };
    }

    // `apart`: steer toward an assigned sector near the outer ring of the geofence
    if (!this.spreadAngles.has(botName)) {
      this.assignSpreadAngles(activeBots.map((b) => b.name));
    }
    const angle = this.spreadAngles.get(botName) ?? 0;
    const radius = Math.max(
      this.config.spreadMinDistance * 0.6,
      Math.min(this.config.geofenceRadiusXZ * 0.75, Math.max(18, this.config.spreadMinDistance)),
    );
    const sector: Vec3Like = {
      x: baseAnchor.x + Math.cos(angle) * radius,
      y: baseAnchor.y + Math.min(14, Math.max(-4, altitudeBias * 0.6)),
      z: baseAnchor.z + Math.sin(angle) * radius,
    };
    const nearestPeerDist = activeBots
      .filter((b) => b.name !== botName && b.position)
      .reduce((min, b) => {
        const d = Math.hypot(
          b.position!.x - self.position!.x,
          b.position!.y - self.position!.y,
          b.position!.z - self.position!.z,
        );
        return Math.min(min, d);
      }, Infinity);

    if (nearestPeerDist >= this.config.spreadMinDistance * 0.8) {
      return null;
    }
    return {
      mode: 'apart',
      target: sector,
      stopRadius: 5.0,
      label: `sector(${Math.round(sector.x)},${Math.round(sector.y)},${Math.round(sector.z)})`,
    };
  }

  getLastModeChangeAt(): number {
    return this.lastModeChangeAt;
  }
}
