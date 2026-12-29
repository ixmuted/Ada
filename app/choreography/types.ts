import type { ControlKey, GameMode, PlayerSnapshot, Vec3Like } from '../adapters/types.js';
import type { ChoreographyCategory } from '../config/schema.js';
import type { Waypoint } from '../config/schema.js';
import type { EasingName } from './math.js';

export type EnergyPhase = 'active' | 'cruise' | 'observe' | 'rest';
export type ActionModeGate = 'spectator' | 'any' | 'surface';

export type MotionPrimitive =
  | {
      kind: 'glide';
      controls: ControlKey[];
      minMs: number;
      maxMs: number;
      yawSweepDeg?: [number, number];
      pitchTargetDeg?: [number, number];
      easing?: EasingName;
      pulseVertical?: boolean;
      altControls?: ControlKey[];
      splitRatio?: number;
    }
  | {
      kind: 'orbit';
      direction: 1 | -1;
      turnDegPerStep: number;
      stepMs: number;
      minMs: number;
      maxMs: number;
      pitchDeg: number;
      verticalWave?: 'none' | 'bob' | 'ascend' | 'descend';
      radiusDrift?: boolean;
      sprint?: boolean;
    }
  | {
      kind: 'path';
      shape:
        | 'figure8'
        | 'diamond'
        | 'square'
        | 'triangle'
        | 'slalom'
        | 'zigzag'
        | 'trefoil'
        | 'infinity'
        | 'spiral_up'
        | 'spiral_down';
      minMs: number;
      maxMs: number;
      sprint?: boolean;
      pitchDeg?: number;
    }
  | {
      kind: 'gaze';
      yawDeltaDeg: [number, number];
      pitchDeg: [number, number];
      easing: EasingName;
      durationMs: [number, number];
      holdMs: [number, number];
      passes?: number;
      returnToStart?: boolean;
      nods?: number;
      shakes?: number;
    }
  | {
      kind: 'waypoint';
      selector: 'next' | 'random' | 'nearest' | 'anchor';
      minMs: number;
      maxMs: number;
      orbitAtArrival?: boolean;
      elevationOffset?: number;
      stopShortBlocks?: number;
    }
  | {
      kind: 'social';
      behavior: 'look' | 'orbit' | 'trail' | 'yield' | 'group_center' | 'dual_pan' | 'match_y' | 'nod' | 'glance';
      minMs: number;
      maxMs: number;
      orbitDir?: 1 | -1;
    }
  | {
      kind: 'pause';
      minMs: number;
      maxMs: number;
      microBreath?: boolean;
      driftControls?: ControlKey[];
      pitchDeg?: [number, number];
    }
  | {
      kind: 'imperfection';
      variant:
        | 'hesitate'
        | 'overshoot'
        | 'mid_turn'
        | 'early_stop'
        | 'glance_back'
        | 'speed_wobble'
        | 'alt_dip'
        | 'drift_recover'
        | 'double_check'
        | 'hover_reset';
      minMs: number;
      maxMs: number;
    }
  | {
      kind: 'cinematic';
      shot:
        | 'dolly_in'
        | 'dolly_out'
        | 'crane_up'
        | 'crane_down'
        | 'establishing'
        | 'tracking_pan'
        | 'low_rise'
        | 'birds_eye'
        | 'parallax'
        | 'rack_focus';
      minMs: number;
      maxMs: number;
    }
  | {
      kind: 'sequence';
      steps: string[]; // References other action IDs in the catalog
    }
  | {
      kind: 'utility';
      task: 'recenter' | 'spectator_check' | 'horizon_level' | 'yaw_normalize' | 'perimeter_peek' | 'chunk_ring';
    }
  | {
      kind: 'surface';
      action: 'walk' | 'sprint' | 'hop' | 'sneak_pause' | 'arm_wave' | 'hotbar_cycle';
      minMs: number;
      maxMs: number;
    };

export interface ChoreographyAction {
  id: string;
  label: string;
  category: ChoreographyCategory;
  mode: ActionModeGate;
  weight: number;
  description: string;
  requiresPlayers?: boolean;
  primitive: MotionPrimitive;
}

export interface FormationDirective {
  mode: 'together' | 'apart' | 'rendezvous';
  target: Vec3Like;
  stopRadius: number;
  label: string;
}

export interface ExecutionContext {
  rng: () => number;
  isAlive: () => boolean;
  getPosition: () => Vec3Like | null;
  getOrientation: () => { yaw: number; pitch: number } | null;
  getGameMode: () => GameMode;
  getNearbyPlayers: () => PlayerSnapshot[];
  getAnchor: () => Vec3Like | null;
  pickWaypoint: (selector: 'next' | 'random' | 'nearest') => Waypoint | null;
  setControls: (controls: ControlKey[], active: boolean) => void;
  clearControls: () => void;
  smoothLookTo: (targetYaw: number, targetPitch: number, durationMs: number, easing?: EasingName) => Promise<void>;
  sleep: (ms: number) => Promise<boolean>;
  isBlockSolid?: (pos: Vec3Like) => boolean;
  navigateGround?: (target: Vec3Like, range: number, timeoutMs: number) => Promise<boolean>;
  stopNavigation?: () => void;
  setSpeedMultiplier?: (multiplier: number) => void;
  pathfindingOptions?: {
    enabled: boolean;
    preferOpenAir: boolean;
    solidPenalty: number;
    maxExpansions: number;
    allowPhaseFallback: boolean;
    arrivalRadius: number;
  };
  swingArm?: () => void;
  cycleHotbar?: (slot: number) => void;
  requestSpectatorCheck?: () => void;
  executeById?: (id: string, depth: number) => Promise<void>;
  pitchMinDeg: number;
  pitchMaxDeg: number;
  mouseSensitivity: number;
}
