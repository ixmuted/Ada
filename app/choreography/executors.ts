import { findSpectatorPath3D } from '../world/pathfinder.js';
import type { ControlKey } from '../adapters/types.js';
import { clampPitchRad, lookAtOrientation, OrnsteinUhlenbeck, sampleNaturalDelay, wrapAngleRad } from './math.js';
import type { ChoreographyAction, ExecutionContext } from './types.js';

const DEG_TO_RAD = Math.PI / 180;

function pickRange(range: [number, number], rng: () => number): number {
  return range[0] + (range[1] - range[0]) * rng();
}

export async function steerTowardPoint(
  ctx: ExecutionContext,
  target: { x: number; y: number; z: number },
  durationMs: number,
  stopShortBlocks = 2,
): Promise<boolean> {
  const startPos = ctx.getPosition();
  if (!startPos || !ctx.isAlive()) return false;

  const mode = ctx.getGameMode();
  const pfOpts = ctx.pathfindingOptions;

  // Non-spectator modes: use real mineflayer-pathfinder when available
  if (pfOpts?.enabled !== false && mode !== 'spectator' && mode !== 'unknown' && ctx.navigateGround) {
    const arrived = await ctx.navigateGround(target, Math.max(1, stopShortBlocks), durationMs);
    if (arrived || !ctx.isAlive()) {
      ctx.clearControls();
      return arrived;
    }
  }

  // Spectator / fallback mode: compute a real 3D Voxel A* route preferring open air
  const waypoints: Array<{ x: number; y: number; z: number }> = [];
  if (pfOpts?.enabled !== false && ctx.isBlockSolid) {
    const computed = findSpectatorPath3D(startPos, target, ctx.isBlockSolid, {
      preferOpenAir: pfOpts?.preferOpenAir ?? true,
      solidPenalty: pfOpts?.solidPenalty ?? 14,
      maxExpansions: pfOpts?.maxExpansions ?? 1200,
      allowPhaseFallback: mode === 'spectator' ? (pfOpts?.allowPhaseFallback ?? true) : false,
      arrivalRadius: Math.max(1, stopShortBlocks),
    });
    if (computed.waypoints.length > 0) {
      waypoints.push(...computed.waypoints);
    } else if (computed.status === 'ok') {
      return true;
    }
  }
  if (waypoints.length === 0) {
    waypoints.push(target);
  }

  const deadline = Date.now() + durationMs;
  let wpIdx = 0;
  let lastProgressDist = Infinity;
  let stalledSteps = 0;

  while (Date.now() < deadline && ctx.isAlive() && wpIdx < waypoints.length) {
    const pos = ctx.getPosition();
    if (!pos) return false;
    const goalDist = Math.hypot(target.x - pos.x, target.y - pos.y, target.z - pos.z);
    if (goalDist <= stopShortBlocks) {
      ctx.clearControls();
      return true;
    }

    const wp = waypoints[wpIdx];
    const dx = wp.x - pos.x;
    const dy = wp.y - pos.y;
    const dz = wp.z - pos.z;
    const dist = Math.hypot(dx, dy, dz);

    const wpRadius = wpIdx === waypoints.length - 1 ? stopShortBlocks : 1.75;
    if (dist <= wpRadius) {
      wpIdx += 1;
      stalledSteps = 0;
      lastProgressDist = Infinity;
      continue;
    }

    // Track forward progress to trigger gentle physics unstuck maneuver if snagged
    if (dist < lastProgressDist - 0.15) {
      lastProgressDist = dist;
      stalledSteps = 0;
    } else {
      stalledSteps += 1;
    }

    const desired = lookAtOrientation(pos, wp);
    const pitchClamped = clampPitchRad(desired.pitch, ctx.pitchMinDeg, ctx.pitchMaxDeg);
    await ctx.smoothLookTo(desired.yaw, pitchClamped, 220, 'sine');

    const controls: ControlKey[] = ['forward'];
    if (dy > 1.0) controls.push('jump');
    else if (dy < -1.0) controls.push('sneak');
    if (dist > 14 && mode === 'spectator') controls.push('sprint');
    if (stalledSteps >= 3) {
      controls.push(ctx.rng() < 0.5 ? 'left' : 'right');
      if (mode !== 'spectator') controls.push('jump');
      stalledSteps = 0;
    }
    ctx.setControls(controls, true);

    if (!(await ctx.sleep(200))) break;
    ctx.clearControls();
  }
  ctx.clearControls();
  return ctx.isAlive();
}

/**
 * Execute any catalog action strictly through physics control states and smooth camera curves.
 * Never invokes `/tp` or mutates position directly.
 */
export async function executeChoreographyAction(
  action: ChoreographyAction,
  ctx: ExecutionContext,
  depth = 0,
): Promise<void> {
  if (!ctx.isAlive() || depth > 2) return;
  const p = action.primitive;
  const rng = ctx.rng;
  const breath = new OrnsteinUhlenbeck();

  try {
    switch (p.kind) {
      case 'glide': {
        const dur = sampleNaturalDelay(p.minMs, p.maxMs, rng);
        const startOrient = ctx.getOrientation() ?? { yaw: 0, pitch: 0 };
        if (p.yawSweepDeg || p.pitchTargetDeg) {
          const targetYaw = wrapAngleRad(
            startOrient.yaw + (p.yawSweepDeg ? pickRange(p.yawSweepDeg, rng) : 0) * DEG_TO_RAD,
          );
          const targetPitch = clampPitchRad(
            p.pitchTargetDeg ? pickRange(p.pitchTargetDeg, rng) * DEG_TO_RAD : startOrient.pitch,
            ctx.pitchMinDeg,
            ctx.pitchMaxDeg,
          );
          void ctx.smoothLookTo(targetYaw, targetPitch, Math.min(dur, 1200), p.easing ?? 'quintic');
        }
        if (p.altControls && p.splitRatio) {
          const firstMs = Math.round(dur * p.splitRatio);
          ctx.setControls(p.controls, true);
          if (!(await ctx.sleep(firstMs))) break;
          ctx.clearControls();
          ctx.setControls(p.altControls, true);
          await ctx.sleep(Math.max(100, dur - firstMs));
        } else {
          ctx.setControls(p.controls, true);
          await ctx.sleep(dur);
        }
        break;
      }

      case 'orbit': {
        const dur = sampleNaturalDelay(p.minMs, p.maxMs, rng);
        const end = Date.now() + dur;
        const basePitch = clampPitchRad(
          (p.pitchDeg + (rng() - 0.5) * 8) * DEG_TO_RAD,
          ctx.pitchMinDeg,
          ctx.pitchMaxDeg,
        );
        const dirSign: 1 | -1 = rng() < 0.18 ? ((p.direction * -1) as 1 | -1) : p.direction;
        const phaseOffset = rng() * Math.PI * 2;
        const waveFreq = 0.5 + rng() * 0.9;
        const baseTurn = p.turnDegPerStep * (0.72 + rng() * 0.65);
        const strafeFreq = 0.25 + rng() * 0.55;
        let elapsedRad = phaseOffset;
        const controls: ControlKey[] = p.sprint && rng() < 0.8 ? ['forward', 'sprint'] : ['forward'];
        ctx.setControls(controls, true);
        while (Date.now() < end && ctx.isAlive()) {
          const stepMs = Math.round(p.stepMs * (0.8 + rng() * 0.55));
          const orient = ctx.getOrientation() ?? { yaw: 0, pitch: basePitch };
          // Seeded continuous curve modulation so orbits never repeat identical step angles
          const turnJitter = baseTurn * (0.75 + 0.5 * Math.sin(elapsedRad * 0.7)) + (rng() - 0.5) * 2.2;
          const pitchWave = basePitch + Math.sin(elapsedRad * waveFreq) * 0.08;
          const nextYaw = wrapAngleRad(orient.yaw + dirSign * turnJitter * DEG_TO_RAD);
          await ctx.smoothLookTo(nextYaw, clampPitchRad(pitchWave, ctx.pitchMinDeg, ctx.pitchMaxDeg), stepMs, 'sine');
          if (p.verticalWave === 'bob') {
            const vWave = Math.sin(elapsedRad * waveFreq);
            ctx.setControls(['jump'], vWave > 0.25);
            ctx.setControls(['sneak'], vWave < -0.25);
          } else if (p.verticalWave === 'ascend') {
            ctx.setControls(['jump'], rng() < 0.88);
          } else if (p.verticalWave === 'descend') {
            ctx.setControls(['sneak'], rng() < 0.88);
          }
          if (p.radiusDrift) {
            const drift = Math.sin(elapsedRad * strafeFreq);
            ctx.setControls([dirSign === 1 ? 'right' : 'left'], drift > 0.45);
            ctx.setControls([dirSign === 1 ? 'left' : 'right'], drift < -0.55);
          }
          elapsedRad += 0.32 + rng() * 0.28;
          if (!(await ctx.sleep(stepMs))) break;
        }
        break;
      }

      case 'path': {
        const dur = sampleNaturalDelay(p.minMs, p.maxMs, rng);
        const end = Date.now() + dur;
        const basePitch = clampPitchRad(
          ((p.pitchDeg ?? -6) + (rng() - 0.5) * 9) * DEG_TO_RAD,
          ctx.pitchMinDeg,
          ctx.pitchMaxDeg,
        );
        // Seeded continuous harmonic parameters so every bot flies a completely unique organic trajectory
        const phiA = rng() * Math.PI * 2;
        const phiB = rng() * Math.PI * 2;
        const freqA = 0.28 + rng() * 0.45;
        const freqB = 0.14 + rng() * 0.31;
        const amp = 6 + rng() * 11;
        let t = 0;
        let nextCornerAt = Date.now() + 900 + Math.round(rng() * 1400);
        const spinSign = rng() < 0.5 ? 1 : -1;
        const baseControls: ControlKey[] = p.sprint && rng() < 0.85 ? ['forward', 'sprint'] : ['forward'];
        ctx.setControls(baseControls, true);
        while (Date.now() < end && ctx.isAlive()) {
          const stepMs = 170 + Math.round(rng() * 150);
          const orient = ctx.getOrientation() ?? { yaw: 0, pitch: basePitch };
          let turnDeg = 0;
          switch (p.shape) {
            case 'figure8':
            case 'infinity':
              turnDeg = spinSign * (Math.sin(t * freqA + phiA) * amp + Math.sin(t * freqB + phiB) * 3.5);
              break;
            case 'slalom':
              turnDeg = Math.sin(t * (freqA * 1.3) + phiA) * (amp * 0.9) + (rng() - 0.5) * 3;
              break;
            case 'zigzag': {
              const lateral = Math.sin(t * (freqA * 1.5) + phiA);
              ctx.setControls(['left'], lateral > 0.2);
              ctx.setControls(['right'], lateral < -0.2);
              turnDeg = (rng() - 0.5) * 5;
              break;
            }
            case 'diamond':
            case 'square':
            case 'triangle': {
              // Randomized bank turns instead of rigid fixed modulo angles
              const baseCorner = p.shape === 'triangle' ? 105 : p.shape === 'square' ? 78 : 42;
              if (Date.now() >= nextCornerAt) {
                turnDeg = spinSign * (baseCorner + (rng() - 0.5) * 32);
                nextCornerAt = Date.now() + 950 + Math.round(rng() * 1650);
              } else {
                turnDeg = (rng() - 0.5) * 4.5;
              }
              break;
            }
            case 'trefoil':
              turnDeg = spinSign * (5 + Math.sin(t * freqA + phiA) * 9 + Math.cos(t * freqB + phiB) * 5);
              break;
            case 'spiral_up':
              turnDeg = spinSign * (6 + Math.sin(t * freqB + phiA) * 4.5);
              ctx.setControls(['jump'], rng() < 0.85);
              break;
            case 'spiral_down':
              turnDeg = -spinSign * (6 + Math.cos(t * freqB + phiB) * 4.5);
              ctx.setControls(['sneak'], rng() < 0.85);
              break;
          }
          const pitchDrift = basePitch + Math.sin(t * freqB + phiB) * 0.1;
          await ctx.smoothLookTo(
            wrapAngleRad(orient.yaw + turnDeg * DEG_TO_RAD),
            clampPitchRad(pitchDrift, ctx.pitchMinDeg, ctx.pitchMaxDeg),
            stepMs,
            'sine',
          );
          t += 0.45 + rng() * 0.4;
          if (!(await ctx.sleep(stepMs))) break;
        }
        break;
      }

      case 'gaze': {
        const start = ctx.getOrientation() ?? { yaw: 0, pitch: 0 };
        if (p.nods && p.nods > 0) {
          for (let i = 0; i < p.nods && ctx.isAlive(); i++) {
            await ctx.smoothLookTo(
              start.yaw,
              clampPitchRad(start.pitch - 0.22, ctx.pitchMinDeg, ctx.pitchMaxDeg),
              260,
              'sine',
            );
            await ctx.sleep(100);
            await ctx.smoothLookTo(
              start.yaw,
              clampPitchRad(start.pitch + 0.14, ctx.pitchMinDeg, ctx.pitchMaxDeg),
              260,
              'sine',
            );
            await ctx.sleep(100);
          }
          await ctx.smoothLookTo(start.yaw, start.pitch, 240, 'quintic');
          break;
        }
        if (p.shakes && p.shakes > 0) {
          const amp = pickRange(p.yawDeltaDeg, rng) * DEG_TO_RAD;
          for (let i = 0; i < p.shakes && ctx.isAlive(); i++) {
            await ctx.smoothLookTo(wrapAngleRad(start.yaw + amp), start.pitch, 250, 'sine');
            await ctx.sleep(90);
            await ctx.smoothLookTo(wrapAngleRad(start.yaw - amp), start.pitch, 250, 'sine');
            await ctx.sleep(90);
          }
          await ctx.smoothLookTo(start.yaw, start.pitch, 250, 'quintic');
          break;
        }

        const passes = p.passes ?? 1;
        for (let i = 0; i < passes && ctx.isAlive(); i++) {
          const cur = ctx.getOrientation() ?? start;
          const targetYaw = wrapAngleRad(cur.yaw + pickRange(p.yawDeltaDeg, rng) * DEG_TO_RAD);
          const targetPitch = clampPitchRad(pickRange(p.pitchDeg, rng) * DEG_TO_RAD, ctx.pitchMinDeg, ctx.pitchMaxDeg);
          await ctx.smoothLookTo(
            targetYaw,
            targetPitch,
            sampleNaturalDelay(p.durationMs[0], p.durationMs[1], rng),
            p.easing,
          );
          if (!(await ctx.sleep(sampleNaturalDelay(p.holdMs[0], p.holdMs[1], rng)))) break;
        }
        if (p.returnToStart && ctx.isAlive()) {
          await ctx.smoothLookTo(start.yaw, start.pitch, 650, 'quintic');
        }
        break;
      }

      case 'waypoint': {
        const target = p.selector === 'anchor' ? ctx.getAnchor() : ctx.pickWaypoint(p.selector);
        if (!target) {
          await ctx.sleep(sampleNaturalDelay(800, 1600, rng));
          break;
        }
        const elevated = {
          x: target.x,
          y: target.y + (p.elevationOffset ?? 0),
          z: target.z,
        };
        await steerTowardPoint(ctx, elevated, sampleNaturalDelay(p.minMs, p.maxMs, rng), p.stopShortBlocks ?? 2.5);
        if (p.orbitAtArrival && ctx.isAlive()) {
          ctx.setControls(['forward'], true);
          const end = Date.now() + 1400;
          while (Date.now() < end && ctx.isAlive()) {
            const cur = ctx.getOrientation() ?? { yaw: 0, pitch: -0.1 };
            await ctx.smoothLookTo(wrapAngleRad(cur.yaw + 6 * DEG_TO_RAD), -0.12, 160, 'linear');
            if (!(await ctx.sleep(160))) break;
          }
        }
        break;
      }

      case 'social': {
        const players = ctx.getNearbyPlayers();
        if (players.length === 0) break;
        const primary = [...players].sort((a, b) => (a.distance ?? 999) - (b.distance ?? 999))[0];
        const selfPos = ctx.getPosition();
        if (!primary.position || !selfPos) break;

        if (p.behavior === 'look' || p.behavior === 'glance') {
          const prev = ctx.getOrientation() ?? { yaw: 0, pitch: 0 };
          const orient = lookAtOrientation(selfPos, primary.position);
          await ctx.smoothLookTo(
            orient.yaw,
            clampPitchRad(orient.pitch, ctx.pitchMinDeg, ctx.pitchMaxDeg),
            650,
            'quintic',
          );
          await ctx.sleep(sampleNaturalDelay(p.minMs, p.maxMs, rng));
          if (p.behavior === 'glance' && ctx.isAlive()) {
            await ctx.smoothLookTo(prev.yaw, prev.pitch, 550, 'sine');
          }
        } else if (p.behavior === 'nod') {
          const orient = lookAtOrientation(selfPos, primary.position);
          await ctx.smoothLookTo(
            orient.yaw,
            clampPitchRad(orient.pitch, ctx.pitchMinDeg, ctx.pitchMaxDeg),
            550,
            'quintic',
          );
          for (let i = 0; i < 2 && ctx.isAlive(); i++) {
            await ctx.smoothLookTo(
              orient.yaw,
              clampPitchRad(orient.pitch - 0.2, ctx.pitchMinDeg, ctx.pitchMaxDeg),
              220,
              'sine',
            );
            await ctx.smoothLookTo(
              orient.yaw,
              clampPitchRad(orient.pitch + 0.1, ctx.pitchMinDeg, ctx.pitchMaxDeg),
              220,
              'sine',
            );
          }
        } else if (p.behavior === 'group_center') {
          const withPos = players.filter((pl) => pl.position !== null);
          const avg = withPos.reduce(
            (acc, pl) => ({
              x: acc.x + (pl.position?.x ?? 0),
              y: acc.y + (pl.position?.y ?? 0),
              z: acc.z + (pl.position?.z ?? 0),
            }),
            { x: 0, y: 0, z: 0 },
          );
          const center = { x: avg.x / withPos.length, y: avg.y / withPos.length, z: avg.z / withPos.length };
          const orient = lookAtOrientation(selfPos, center);
          await ctx.smoothLookTo(
            orient.yaw,
            clampPitchRad(orient.pitch, ctx.pitchMinDeg, ctx.pitchMaxDeg),
            800,
            'quintic',
          );
          await ctx.sleep(sampleNaturalDelay(p.minMs, p.maxMs, rng));
        } else if (p.behavior === 'dual_pan' && players.length >= 2) {
          const p2 = players.find((pl) => pl.username !== primary.username && pl.position !== null);
          if (p2?.position) {
            const o1 = lookAtOrientation(selfPos, primary.position);
            const o2 = lookAtOrientation(selfPos, p2.position);
            await ctx.smoothLookTo(o1.yaw, clampPitchRad(o1.pitch, ctx.pitchMinDeg, ctx.pitchMaxDeg), 650, 'quintic');
            await ctx.sleep(600);
            await ctx.smoothLookTo(o2.yaw, clampPitchRad(o2.pitch, ctx.pitchMinDeg, ctx.pitchMaxDeg), 750, 'quintic');
            await ctx.sleep(600);
          }
        } else if (p.behavior === 'orbit') {
          const dir = p.orbitDir ?? 1;
          ctx.setControls([dir === 1 ? 'right' : 'left'], true);
          const end = Date.now() + sampleNaturalDelay(p.minMs, p.maxMs, rng);
          while (Date.now() < end && ctx.isAlive()) {
            const cur = ctx.getPosition();
            if (cur && primary.position) {
              const o = lookAtOrientation(cur, primary.position);
              await ctx.smoothLookTo(o.yaw, clampPitchRad(o.pitch, ctx.pitchMinDeg, ctx.pitchMaxDeg), 200, 'sine');
            }
            if (!(await ctx.sleep(220))) break;
          }
        } else if (p.behavior === 'trail') {
          await steerTowardPoint(ctx, primary.position, sampleNaturalDelay(p.minMs, p.maxMs, rng), 5.0);
        } else if (p.behavior === 'yield') {
          const o = lookAtOrientation(selfPos, primary.position);
          await ctx.smoothLookTo(o.yaw, clampPitchRad(o.pitch, ctx.pitchMinDeg, ctx.pitchMaxDeg), 400, 'sine');
          ctx.setControls(['back'], true);
          await ctx.sleep(sampleNaturalDelay(p.minMs, p.maxMs, rng));
        } else if (p.behavior === 'match_y') {
          const dy = primary.position.y - selfPos.y;
          if (Math.abs(dy) > 0.8) {
            ctx.setControls([dy > 0 ? 'jump' : 'sneak'], true);
            await ctx.sleep(Math.min(1800, sampleNaturalDelay(p.minMs, p.maxMs, rng)));
          }
        }
        break;
      }

      case 'pause': {
        ctx.clearControls();
        if (p.driftControls && p.driftControls.length > 0) {
          ctx.setControls(p.driftControls, true);
          await ctx.sleep(600);
          ctx.clearControls();
        }
        const dur = sampleNaturalDelay(p.minMs, p.maxMs, rng);
        if (p.pitchDeg) {
          const cur = ctx.getOrientation() ?? { yaw: 0, pitch: 0 };
          await ctx.smoothLookTo(
            cur.yaw,
            clampPitchRad(pickRange(p.pitchDeg, rng) * DEG_TO_RAD, ctx.pitchMinDeg, ctx.pitchMaxDeg),
            700,
            'sine',
          );
        }
        if (!p.microBreath) {
          await ctx.sleep(dur);
          break;
        }
        const end = Date.now() + dur;
        while (Date.now() < end && ctx.isAlive()) {
          const cur = ctx.getOrientation();
          if (cur) {
            const dYaw = breath.step(0.45, rng);
            const dPitch = breath.step(0.45, rng) * 0.5;
            await ctx.smoothLookTo(
              wrapAngleRad(cur.yaw + dYaw),
              clampPitchRad(cur.pitch + dPitch, ctx.pitchMinDeg, ctx.pitchMaxDeg),
              300,
              'sine',
            );
          }
          if (!(await ctx.sleep(450))) break;
        }
        break;
      }

      case 'imperfection': {
        const cur = ctx.getOrientation() ?? { yaw: 0, pitch: 0 };
        const dur = sampleNaturalDelay(p.minMs, p.maxMs, rng);
        switch (p.variant) {
          case 'hesitate':
            ctx.setControls(['forward'], true);
            await ctx.sleep(Math.round(dur * 0.3));
            ctx.clearControls();
            await ctx.sleep(Math.round(dur * 0.35));
            ctx.setControls(['forward'], true);
            await ctx.sleep(Math.round(dur * 0.35));
            break;
          case 'overshoot': {
            const target = wrapAngleRad(cur.yaw + (rng() < 0.5 ? 1 : -1) * (35 + rng() * 35) * DEG_TO_RAD);
            await ctx.smoothLookTo(target, cur.pitch, Math.round(dur * 0.6), 'overshoot');
            await ctx.sleep(Math.round(dur * 0.4));
            break;
          }
          case 'mid_turn':
            ctx.setControls(['forward'], true);
            await ctx.sleep(Math.round(dur * 0.45));
            await ctx.smoothLookTo(
              wrapAngleRad(cur.yaw + (rng() < 0.5 ? 50 : -50) * DEG_TO_RAD),
              cur.pitch,
              450,
              'quintic',
            );
            await ctx.sleep(Math.round(dur * 0.55));
            break;
          case 'early_stop':
            ctx.setControls(['forward'], true);
            await ctx.sleep(Math.round(dur * 0.35));
            ctx.clearControls();
            await ctx.sleep(Math.round(dur * 0.65));
            break;
          case 'glance_back':
            await ctx.smoothLookTo(
              wrapAngleRad(cur.yaw + (rng() < 0.5 ? 45 : -45) * DEG_TO_RAD),
              cur.pitch,
              400,
              'cubic',
            );
            await ctx.sleep(Math.round(dur * 0.45));
            await ctx.smoothLookTo(cur.yaw, cur.pitch, 450, 'quintic');
            break;
          case 'speed_wobble':
            ctx.setControls(['forward'], true);
            await ctx.sleep(Math.round(dur * 0.4));
            ctx.setControls(['sprint'], true);
            await ctx.sleep(Math.round(dur * 0.35));
            ctx.setControls(['sprint'], false);
            await ctx.sleep(Math.round(dur * 0.25));
            break;
          case 'alt_dip':
            ctx.setControls(['forward', 'sneak'], true);
            await ctx.sleep(Math.round(dur * 0.45));
            ctx.clearControls();
            ctx.setControls(['forward', 'jump'], true);
            await ctx.sleep(Math.round(dur * 0.55));
            break;
          case 'drift_recover':
            ctx.setControls(['left'], true);
            await ctx.sleep(Math.round(dur * 0.5));
            ctx.clearControls();
            ctx.setControls(['right'], true);
            await ctx.sleep(Math.round(dur * 0.5));
            break;
          case 'double_check':
            await ctx.smoothLookTo(wrapAngleRad(cur.yaw + 0.6), cur.pitch, 420, 'sine');
            await ctx.sleep(260);
            await ctx.smoothLookTo(wrapAngleRad(cur.yaw - 0.5), cur.pitch, 520, 'sine');
            await ctx.sleep(260);
            await ctx.smoothLookTo(cur.yaw, cur.pitch, 420, 'quintic');
            break;
          case 'hover_reset':
            ctx.clearControls();
            await ctx.smoothLookTo(cur.yaw, 0, 600, 'quintic');
            await ctx.sleep(Math.max(300, dur - 600));
            break;
        }
        break;
      }

      case 'cinematic': {
        const cur = ctx.getOrientation() ?? { yaw: 0, pitch: 0 };
        const dur = sampleNaturalDelay(p.minMs, p.maxMs, rng);
        switch (p.shot) {
          case 'dolly_in':
            ctx.setControls(['forward'], true);
            await ctx.smoothLookTo(
              cur.yaw,
              clampPitchRad(cur.pitch - 0.05, ctx.pitchMinDeg, ctx.pitchMaxDeg),
              dur,
              'sine',
            );
            await ctx.sleep(dur);
            break;
          case 'dolly_out':
            ctx.setControls(['back'], true);
            await ctx.smoothLookTo(
              cur.yaw,
              clampPitchRad(cur.pitch + 0.08, ctx.pitchMinDeg, ctx.pitchMaxDeg),
              dur,
              'sine',
            );
            await ctx.sleep(dur);
            break;
          case 'crane_up':
            ctx.setControls(['jump'], true);
            await ctx.smoothLookTo(
              cur.yaw,
              clampPitchRad(-22 * DEG_TO_RAD, ctx.pitchMinDeg, ctx.pitchMaxDeg),
              dur,
              'cubic',
            );
            await ctx.sleep(dur);
            break;
          case 'crane_down':
            ctx.setControls(['sneak'], true);
            await ctx.smoothLookTo(
              cur.yaw,
              clampPitchRad(2 * DEG_TO_RAD, ctx.pitchMinDeg, ctx.pitchMaxDeg),
              dur,
              'cubic',
            );
            await ctx.sleep(dur);
            break;
          case 'establishing':
            ctx.setControls(['left'], true);
            await ctx.smoothLookTo(wrapAngleRad(cur.yaw + 28 * DEG_TO_RAD), -0.08, dur, 'sine');
            await ctx.sleep(dur);
            break;
          case 'tracking_pan':
            ctx.setControls(['right'], true);
            await ctx.smoothLookTo(wrapAngleRad(cur.yaw - 26 * DEG_TO_RAD), -0.08, dur, 'sine');
            await ctx.sleep(dur);
            break;
          case 'low_rise':
            ctx.setControls(['forward', 'jump'], true);
            await ctx.smoothLookTo(
              cur.yaw,
              clampPitchRad(28 * DEG_TO_RAD, ctx.pitchMinDeg, ctx.pitchMaxDeg),
              dur,
              'quintic',
            );
            await ctx.sleep(dur);
            break;
          case 'birds_eye':
            ctx.setControls(['back', 'sneak'], true);
            await ctx.smoothLookTo(
              cur.yaw,
              clampPitchRad(-58 * DEG_TO_RAD, ctx.pitchMinDeg, ctx.pitchMaxDeg),
              dur,
              'quintic',
            );
            await ctx.sleep(dur);
            break;
          case 'parallax':
            ctx.setControls(['left'], true);
            await ctx.sleep(Math.round(dur * 0.5));
            ctx.clearControls();
            ctx.setControls(['right'], true);
            await ctx.sleep(Math.round(dur * 0.5));
            break;
          case 'rack_focus':
            await ctx.sleep(Math.round(dur * 0.35));
            await ctx.smoothLookTo(
              wrapAngleRad(cur.yaw + 42 * DEG_TO_RAD),
              clampPitchRad(cur.pitch - 0.15, ctx.pitchMinDeg, ctx.pitchMaxDeg),
              550,
              'quintic',
            );
            await ctx.sleep(Math.round(dur * 0.45));
            break;
        }
        break;
      }

      case 'sequence': {
        for (const stepId of p.steps) {
          if (!ctx.isAlive()) break;
          await ctx.executeById?.(stepId, depth + 1);
          await ctx.sleep(250);
        }
        break;
      }

      case 'utility': {
        const cur = ctx.getOrientation() ?? { yaw: 0, pitch: 0 };
        switch (p.task) {
          case 'recenter': {
            const anchor = ctx.getAnchor();
            if (anchor) await steerTowardPoint(ctx, anchor, 3200, 4.0);
            break;
          }
          case 'spectator_check':
            ctx.requestSpectatorCheck?.();
            await ctx.sleep(400);
            break;
          case 'horizon_level':
            await ctx.smoothLookTo(cur.yaw, 0, 650, 'quintic');
            break;
          case 'yaw_normalize':
            await ctx.smoothLookTo(
              wrapAngleRad(cur.yaw),
              clampPitchRad(cur.pitch, ctx.pitchMinDeg, ctx.pitchMaxDeg),
              500,
              'sine',
            );
            break;
          case 'perimeter_peek': {
            const anchor = ctx.getAnchor();
            await ctx.smoothLookTo(wrapAngleRad(cur.yaw + Math.PI * 0.5), -0.1, 600, 'quintic');
            await ctx.sleep(650);
            if (anchor) await steerTowardPoint(ctx, anchor, 2000, 5.0);
            break;
          }
          case 'chunk_ring':
            ctx.setControls(['forward'], true);
            for (let i = 0; i < 8 && ctx.isAlive(); i++) {
              const o = ctx.getOrientation() ?? cur;
              await ctx.smoothLookTo(wrapAngleRad(o.yaw + 6 * DEG_TO_RAD), -0.05, 220, 'linear');
              if (!(await ctx.sleep(240))) break;
            }
            break;
        }
        break;
      }

      case 'surface': {
        // Hard safety gate: never fire surface actions in spectator mode
        if (ctx.getGameMode() === 'spectator') break;
        const dur = sampleNaturalDelay(p.minMs, p.maxMs, rng);
        switch (p.action) {
          case 'walk':
            ctx.setControls(['forward'], true);
            await ctx.sleep(dur);
            break;
          case 'sprint':
            ctx.setControls(['forward', 'sprint'], true);
            await ctx.sleep(dur);
            break;
          case 'hop':
            ctx.setControls(['jump'], true);
            await ctx.sleep(Math.min(450, dur));
            break;
          case 'sneak_pause':
            ctx.setControls(['sneak'], true);
            await ctx.sleep(dur);
            break;
          case 'arm_wave':
            ctx.swingArm?.();
            await ctx.sleep(dur);
            break;
          case 'hotbar_cycle':
            ctx.cycleHotbar?.(Math.floor(rng() * 9));
            await ctx.sleep(dur);
            break;
        }
        break;
      }
    }
  } finally {
    ctx.clearControls();
  }
}
