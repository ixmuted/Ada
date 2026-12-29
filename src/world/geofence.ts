import type { Vec3Like } from '../adapters/types.js';
import type { Waypoint } from '../config/schema.js';

export interface GeofenceConfig {
  enabled: boolean;
  radiusXZ: number;
  minY: number;
  maxY: number;
  anchor: Vec3Like | null;
}

export interface GeofenceStatus {
  anchor: Vec3Like;
  distanceXZ: number;
  outsideXZ: boolean;
  belowMinY: boolean;
  aboveMaxY: boolean;
  nearEdge: boolean;
  needsSteerBack: boolean;
}

/**
 * Soft 3D geofence & waypoint helper.
 * Never teleports — only computes steering vectors and guidance targets so Ada flies naturally
 * inside an authorized region around spawn or a configured anchor.
 */
export class GeofenceManager {
  private anchor: Vec3Like | null;
  private waypointIndex = 0;

  constructor(
    private readonly config: GeofenceConfig,
    private readonly waypoints: Waypoint[] = [],
  ) {
    this.anchor = config.anchor ? { ...config.anchor } : null;
  }

  setSpawnIfUnset(pos: Vec3Like): void {
    if (!this.anchor) {
      this.anchor = { x: pos.x, y: pos.y, z: pos.z };
    }
  }

  resetAnchor(pos?: Vec3Like): void {
    if (this.config.anchor) {
      this.anchor = { ...this.config.anchor };
    } else {
      this.anchor = pos ? { x: pos.x, y: pos.y, z: pos.z } : null;
    }
  }

  getAnchor(): Vec3Like | null {
    return this.anchor ? { ...this.anchor } : null;
  }

  evaluate(pos: Vec3Like): GeofenceStatus | null {
    if (!this.config.enabled || !this.anchor) return null;
    const dx = pos.x - this.anchor.x;
    const dz = pos.z - this.anchor.z;
    const distanceXZ = Math.hypot(dx, dz);
    const minAbsY = this.anchor.y + this.config.minY;
    const maxAbsY = this.anchor.y + this.config.maxY;

    const outsideXZ = distanceXZ > this.config.radiusXZ;
    const belowMinY = pos.y < minAbsY;
    const aboveMaxY = pos.y > maxAbsY;
    const nearEdge = distanceXZ > this.config.radiusXZ * 0.8;

    return {
      anchor: { ...this.anchor },
      distanceXZ,
      outsideXZ,
      belowMinY,
      aboveMaxY,
      nearEdge,
      needsSteerBack: outsideXZ || belowMinY || aboveMaxY,
    };
  }

  getNextWaypoint(): Waypoint | null {
    if (this.waypoints.length === 0) return null;
    const wp = this.waypoints[this.waypointIndex % this.waypoints.length];
    this.waypointIndex = (this.waypointIndex + 1) % this.waypoints.length;
    return wp;
  }

  getRandomWaypoint(random: () => number): Waypoint | null {
    if (this.waypoints.length === 0) return null;
    const idx = Math.floor(random() * this.waypoints.length) % this.waypoints.length;
    return this.waypoints[idx];
  }

  getNearestWaypoint(pos: Vec3Like): Waypoint | null {
    if (this.waypoints.length === 0) return null;
    let best = this.waypoints[0];
    let bestDist = Infinity;
    for (const wp of this.waypoints) {
      const d = Math.hypot(wp.x - pos.x, wp.y - pos.y, wp.z - pos.z);
      if (d < bestDist) {
        bestDist = d;
        best = wp;
      }
    }
    return best;
  }
}
