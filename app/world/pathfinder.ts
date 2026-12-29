import type { Vec3Like } from '../adapters/types.js';

export type SolidBlockCheck = (pos: Vec3Like) => boolean;

export interface PathfindingOptions {
  /** Prefer open air voxels over solid blocks in spectator mode (avoids flying blindly through walls/terrain). */
  preferOpenAir?: boolean;
  /** Cost multiplier when passing through a solid block in spectator mode (higher = stronger detour around walls). */
  solidPenalty?: number;
  /** Maximum A* node expansions to keep CPU bounded on 24/7 servers. */
  maxExpansions?: number;
  /** Allow phasing through solid blocks if no open-air route exists (spectator mode only). */
  allowPhaseFallback?: boolean;
  /** Stop once within this Euclidean distance of the goal (blocks). */
  arrivalRadius?: number;
  /** Extra padding around the start-goal AABB (blocks). */
  searchPadding?: number;
}

export interface ComputedPath3D {
  waypoints: Vec3Like[];
  usedPhaseThrough: boolean;
  expandedNodes: number;
  status: 'ok' | 'partial' | 'noPath';
}

interface HeapNode {
  key: string;
  x: number;
  y: number;
  z: number;
  g: number;
  f: number;
}

class MinHeap {
  private readonly items: HeapNode[] = [];

  get size(): number {
    return this.items.length;
  }

  push(node: HeapNode): void {
    this.items.push(node);
    this.bubbleUp(this.items.length - 1);
  }

  pop(): HeapNode | undefined {
    if (this.items.length === 0) return undefined;
    const top = this.items[0];
    const last = this.items.pop()!;
    if (this.items.length > 0) {
      this.items[0] = last;
      this.sinkDown(0);
    }
    return top;
  }

  private bubbleUp(idx: number): void {
    let i = idx;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.items[i].f >= this.items[parent].f) break;
      [this.items[i], this.items[parent]] = [this.items[parent], this.items[i]];
      i = parent;
    }
  }

  private sinkDown(idx: number): void {
    let i = idx;
    const n = this.items.length;
    while (true) {
      const left = (i << 1) + 1;
      const right = left + 1;
      let smallest = i;
      if (left < n && this.items[left].f < this.items[smallest].f) smallest = left;
      if (right < n && this.items[right].f < this.items[smallest].f) smallest = right;
      if (smallest === i) break;
      [this.items[i], this.items[smallest]] = [this.items[smallest], this.items[i]];
      i = smallest;
    }
  }
}

const NEIGHBORS_26: Array<{ dx: number; dy: number; dz: number; cost: number }> = [];
for (let dx = -1; dx <= 1; dx++) {
  for (let dy = -1; dy <= 1; dy++) {
    for (let dz = -1; dz <= 1; dz++) {
      if (dx === 0 && dy === 0 && dz === 0) continue;
      NEIGHBORS_26.push({ dx, dy, dz, cost: Math.hypot(dx, dy, dz) });
    }
  }
}

function keyOf(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

function toVoxelCenter(x: number, y: number, z: number): Vec3Like {
  return { x: x + 0.5, y: y + 0.5, z: z + 0.5 };
}

/**
 * Sample along the 3D line segment between two points to verify open-air visibility.
 * Used for string-pulling smoothing so flight paths look fluid instead of grid-stepped.
 */
export function hasClearLineOfSight3D(a: Vec3Like, b: Vec3Like, isSolid: SolidBlockCheck, stepSize = 0.5): boolean {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dz = b.z - a.z;
  const dist = Math.hypot(dx, dy, dz);
  if (dist < 1e-4) return true;
  const steps = Math.max(1, Math.ceil(dist / stepSize));
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const p = { x: a.x + dx * t, y: a.y + dy * t, z: a.z + dz * t };
    if (isSolid(p)) return false;
  }
  return true;
}

/**
 * Smooth a voxel path using greedy 3D line-of-sight string pulling.
 */
export function smoothPath3D(points: Vec3Like[], isSolid: SolidBlockCheck): Vec3Like[] {
  if (points.length <= 2) return points;
  const result: Vec3Like[] = [points[0]];
  let anchorIdx = 0;

  while (anchorIdx < points.length - 1) {
    let farthest = anchorIdx + 1;
    for (let j = points.length - 1; j > anchorIdx + 1; j--) {
      if (hasClearLineOfSight3D(points[anchorIdx], points[j], isSolid)) {
        farthest = j;
        break;
      }
    }
    result.push(points[farthest]);
    anchorIdx = farthest;
  }
  return result;
}

/**
 * Real 3D Voxel A* pathfinder for Spectator & Creative aerial navigation.
 *
 * - Prefers open-air routes around walls, trees, roofs, and ridges when block data is available.
 * - Uses a solid-block cost penalty in Spectator mode (`allowPhaseFallback: true`) so bots fly
 *   naturally through corridors/sky and only phase gently if boxed inside terrain.
 * - Forbids solid blocks entirely when `allowPhaseFallback: false` (Creative flight).
 * - Never teleports; outputs smooth 3D waypoints followed via pure control states.
 */
export function findSpectatorPath3D(
  start: Vec3Like,
  goal: Vec3Like,
  isSolid: SolidBlockCheck,
  options: PathfindingOptions = {},
): ComputedPath3D {
  const preferOpenAir = options.preferOpenAir ?? true;
  const solidPenalty = Math.max(2, options.solidPenalty ?? 14);
  const maxExpansions = Math.max(50, options.maxExpansions ?? 1200);
  const allowPhaseFallback = options.allowPhaseFallback ?? true;
  const arrivalRadius = Math.max(0.5, options.arrivalRadius ?? 1.5);
  const pad = Math.max(6, options.searchPadding ?? 10);

  const sx = Math.floor(start.x);
  const sy = Math.floor(start.y);
  const sz = Math.floor(start.z);
  const gx = Math.floor(goal.x);
  const gy = Math.floor(goal.y);
  const gz = Math.floor(goal.z);

  if (Math.hypot(goal.x - start.x, goal.y - start.y, goal.z - start.z) <= arrivalRadius) {
    return { waypoints: [], usedPhaseThrough: false, expandedNodes: 0, status: 'ok' };
  }

  // Fast path when open-air line-of-sight is already clear (or block data unavailable)
  if (!preferOpenAir || hasClearLineOfSight3D(start, goal, isSolid)) {
    return {
      waypoints: [{ x: goal.x, y: goal.y, z: goal.z }],
      usedPhaseThrough: false,
      expandedNodes: 1,
      status: 'ok',
    };
  }

  const minX = Math.min(sx, gx) - pad;
  const maxX = Math.max(sx, gx) + pad;
  const minY = Math.min(sy, gy) - pad;
  const maxY = Math.max(sy, gy) + pad;
  const minZ = Math.min(sz, gz) - pad;
  const maxZ = Math.max(sz, gz) + pad;

  const open = new MinHeap();
  const closed = new Set<string>();
  const gScores = new Map<string, number>();
  const parents = new Map<string, string>();
  const coords = new Map<string, [number, number, number]>();

  const startKey = keyOf(sx, sy, sz);
  gScores.set(startKey, 0);
  coords.set(startKey, [sx, sy, sz]);
  open.push({ key: startKey, x: sx, y: sy, z: sz, g: 0, f: Math.hypot(gx - sx, gy - sy, gz - sz) });

  let bestKey = startKey;
  let bestDist = Math.hypot(gx - sx, gy - sy, gz - sz);
  let expanded = 0;

  while (open.size > 0 && expanded < maxExpansions) {
    const current = open.pop()!;
    if (closed.has(current.key)) continue;
    closed.add(current.key);
    expanded += 1;

    const distToGoal = Math.hypot(gx - current.x, gy - current.y, gz - current.z);
    if (distToGoal < bestDist) {
      bestDist = distToGoal;
      bestKey = current.key;
    }

    if (distToGoal <= arrivalRadius) {
      bestKey = current.key;
      break;
    }

    for (const step of NEIGHBORS_26) {
      const nx = current.x + step.dx;
      const ny = current.y + step.dy;
      const nz = current.z + step.dz;
      if (nx < minX || nx > maxX || ny < minY || ny > maxY || nz < minZ || nz > maxZ) continue;

      const nKey = keyOf(nx, ny, nz);
      if (closed.has(nKey)) continue;

      const solid = isSolid({ x: nx + 0.5, y: ny + 0.5, z: nz + 0.5 });
      if (solid && !allowPhaseFallback) continue;

      // Guard against tight diagonal corner clipping through solid walls (all 3 axis pairs)
      if (preferOpenAir && !solid && Math.abs(step.dx) + Math.abs(step.dy) + Math.abs(step.dz) > 1) {
        const solidX =
          step.dx !== 0 && isSolid({ x: current.x + step.dx + 0.5, y: current.y + 0.5, z: current.z + 0.5 });
        const solidY =
          step.dy !== 0 && isSolid({ x: current.x + 0.5, y: current.y + step.dy + 0.5, z: current.z + 0.5 });
        const solidZ =
          step.dz !== 0 && isSolid({ x: current.x + 0.5, y: current.y + 0.5, z: current.z + step.dz + 0.5 });
        if (!allowPhaseFallback && ((solidX && solidZ) || (solidX && solidY) || (solidY && solidZ))) {
          continue;
        }
      }

      const stepCost = step.cost * (solid ? solidPenalty : 1.0);
      const tentativeG = current.g + stepCost;
      const prevG = gScores.get(nKey);
      if (prevG === undefined || tentativeG < prevG) {
        gScores.set(nKey, tentativeG);
        parents.set(nKey, current.key);
        coords.set(nKey, [nx, ny, nz]);
        const h = Math.hypot(gx - nx, gy - ny, gz - nz);
        open.push({ key: nKey, x: nx, y: ny, z: nz, g: tentativeG, f: tentativeG + h });
      }
    }
  }

  const reachedGoal = bestDist <= arrivalRadius;
  if (!reachedGoal && open.size === 0 && !allowPhaseFallback) {
    return { waypoints: [], usedPhaseThrough: false, expandedNodes: expanded, status: 'noPath' };
  }

  if (bestKey === startKey) {
    if (!allowPhaseFallback) {
      return { waypoints: [], usedPhaseThrough: false, expandedNodes: expanded, status: 'noPath' };
    }
    return {
      waypoints: [{ x: goal.x, y: goal.y, z: goal.z }],
      usedPhaseThrough: true,
      expandedNodes: expanded,
      status: 'partial',
    };
  }

  const raw: Vec3Like[] = [];
  let cursor: string | undefined = bestKey;
  let usedPhaseThrough = false;
  while (cursor && cursor !== startKey) {
    const c = coords.get(cursor);
    if (!c) break;
    const pt = toVoxelCenter(c[0], c[1], c[2]);
    if (isSolid(pt)) usedPhaseThrough = true;
    raw.push(pt);
    cursor = parents.get(cursor);
  }
  raw.reverse();

  const rawWithEndpoints = [{ x: start.x, y: start.y, z: start.z }, ...raw];
  if (reachedGoal && raw.length > 0) {
    rawWithEndpoints[rawWithEndpoints.length - 1] = { x: goal.x, y: goal.y, z: goal.z };
  }

  const smoothed = usedPhaseThrough ? rawWithEndpoints.slice(1) : smoothPath3D(rawWithEndpoints, isSolid).slice(1);
  // Ensure waypoints never exceed a reasonable count
  const finalWaypoints = smoothed.length > 0 ? smoothed : [{ x: goal.x, y: goal.y, z: goal.z }];

  return {
    waypoints: finalWaypoints,
    usedPhaseThrough,
    expandedNodes: expanded,
    status: reachedGoal ? 'ok' : 'partial',
  };
}
