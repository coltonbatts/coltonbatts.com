export interface RopeNode {
	x: number;
	y: number;
	ox: number;
	oy: number;
}

export type NailRigState = 'mounted' | 'pulling' | 'detached' | 'rehanging';

export interface RopeFrame {
	/** Ordered points from nail collar (index 0) to grommet (last index) in local coordinates around wall pinhole (0,0) */
	points: ReadonlyArray<{ x: number; y: number }>;
	/** End grommet position relative to wall pinhole */
	endX: number;
	endY: number;
	/** Box rotation in degrees */
	angleDeg: number;
	/** Dynamic shadow offset (px) based on distance from wall / swing */
	shadowX: number;
	shadowY: number;
	shadowBlur: number;
	/** Current nail rig lifecycle state */
	nailState: NailRigState;
	/** Nail collar position relative to wall pinhole (0, 0) */
	nailX: number;
	nailY: number;
	/** Normalized extraction progress [0 = seated in wall .. 1 = fully extracted] */
	nailPull: number;
	/** Nail rotation in radians (wiggle while loosening, tumble while falling) */
	nailAngleRad: number;
	/** Transient [0..1] pulse during 2-tap hammer re-hang */
	hammerPulse: number;
}

export interface RopeShakeEvent {
	/** Normalized shake intensity [0..1+] */
	intensity: number;
	/** Box grommet position relative to pin */
	endX: number;
	endY: number;
	/** Approximate box velocity (px/frame) */
	vx: number;
	vy: number;
}

export interface RopeCrashEvent {
	endX: number;
	endY: number;
	vx: number;
	vy: number;
}

export interface RopeOptions {
	segments: number;
	length: number;
	gravity?: number;
	damping?: number;
	reducedMotion?: boolean;
	getBounds?: () => { minX: number; maxX: number; floorY: number };
	onFrame: (frame: RopeFrame) => void;
	onShake?: (event: RopeShakeEvent) => void;
	onFloorCrash?: (event: RopeCrashEvent) => void;
	onFallMotion?: (event: { endX: number; endY: number; vx: number; vy: number }) => void;
	onHammerTap?: (tapIndex: 0 | 1) => void;
	onRehangComplete?: () => void;
}

/**
 * Lightweight Verlet rope + weighted hanging box pendulum solver with
 * physical wall-nail extraction, free-fall crash physics, and 2-tap hammer re-hang.
 * Sleeps automatically once kinetic energy drops below threshold (0% idle CPU).
 */
export class HangingStringPhysics {
	private readonly segments: number;
	private length: number;
	private targetLength: number;
	private segLen: number;
	private readonly gravity: number;
	private readonly damping: number;
	private reducedMotion: boolean;
	private readonly getBounds?: () => { minX: number; maxX: number; floorY: number };
	private readonly onFrame: (frame: RopeFrame) => void;
	private readonly onShake?: (event: RopeShakeEvent) => void;
	private readonly onFloorCrash?: (event: RopeCrashEvent) => void;
	private readonly onFallMotion?: (event: { endX: number; endY: number; vx: number; vy: number }) => void;
	private readonly onHammerTap?: (tapIndex: 0 | 1) => void;
	private readonly onRehangComplete?: () => void;

	private nodes: RopeNode[] = [];
	private boxAngle = 0; // radians
	private boxAngVel = 0;
	private pinnedDrag: { x: number; y: number } | null = null;
	private rafId: number | null = null;
	private lastTs = 0;
	private idleFrames = 0;
	private isHeavyDamping = false;
	private lastDragVx = 0;
	private shakeCooldownUntil = 0;
	private shakeAccum = 0;

	// Wall nail extraction, detached crash, and 2-tap hammer re-hang state
	private nailState: NailRigState = 'mounted';
	private nailPull = 0;
	private nailTargetPull = 0;
	private nailPullOffsetX = 0;
	private nailPullOffsetY = 0;
	private nailWiggle = 0;
	private nailWiggleVel = 0;
	private nailAngle = 0;
	private nailAngVel = 0;
	private crashFired = false;
	private rehangElapsed = 0;
	private rehangStartNailX = 0;
	private rehangStartNailY = 0;
	private rehangStartNailAngle = 0;
	private rehangStartBoxX = 0;
	private rehangStartBoxY = 0;
	private rehangStartBoxAngle = 0;
	private hammerTap0Fired = false;
	private hammerTap1Fired = false;
	private hammerPulse = 0;

	constructor(options: RopeOptions) {
		this.segments = Math.max(4, options.segments);
		this.length = options.length;
		this.targetLength = options.length;
		this.segLen = this.length / this.segments;
		this.gravity = options.gravity ?? 1380;
		this.damping = options.damping ?? 0.989;
		this.reducedMotion = Boolean(options.reducedMotion);
		this.getBounds = options.getBounds;
		this.onFrame = options.onFrame;
		this.onShake = options.onShake;
		this.onFloorCrash = options.onFloorCrash;
		this.onFallMotion = options.onFallMotion;
		this.onHammerTap = options.onHammerTap;
		this.onRehangComplete = options.onRehangComplete;

		this.reset(this.reducedMotion ? 0 : 8);
		this.emitFrame();
		if (!this.reducedMotion) {
			this.wake();
		}
	}

	public setReducedMotion(reduced: boolean): void {
		this.reducedMotion = reduced;
	}

	public getNailState(): NailRigState {
		return this.nailState;
	}

	public isDetached(): boolean {
		return this.nailState === 'detached';
	}

	public setLength(newLength: number): void {
		const clamped = Math.max(16, newLength);
		if (Math.abs(clamped - this.targetLength) < 0.5) return;
		this.targetLength = clamped;
		if (this.reducedMotion) {
			this.length = clamped;
			this.segLen = this.length / this.segments;
			if (this.nailState === 'mounted') {
				this.reset(0);
			}
			this.emitFrame();
		} else {
			this.wake();
		}
	}

	public getEndState(): { endX: number; endY: number; angleDeg: number } {
		const end = this.nodes[this.nodes.length - 1];
		return {
			endX: end ? end.x : 0,
			endY: end ? end.y : this.length,
			angleDeg: (this.boxAngle * 180) / Math.PI,
		};
	}

	public setHeavyDamping(heavy: boolean): void {
		this.isHeavyDamping = heavy;
		if (!this.reducedMotion) {
			this.wake();
		}
	}

	/** Subtle metallic rattle when hovering or nudging the mounted wall nail */
	public nudgeNail(intensity = 1): void {
		if (this.nailState !== 'mounted' || this.reducedMotion) return;
		this.nailWiggleVel += (Math.random() > 0.5 ? 1 : -1) * (12 + 8 * intensity);
		this.impulse((Math.random() - 0.5) * 2.4, 0.7, (Math.random() - 0.5) * 0.14);
		this.wake();
	}

	/** Update incremental extraction resistance while visitor pulls the rusted nail */
	public setNailPull(progress01: number, dragDx: number, dragDy: number): void {
		if (this.nailState === 'detached' || this.nailState === 'rehanging') return;
		const clamped = Math.min(1, Math.max(0, progress01));
		this.nailState = clamped > 0.01 ? 'pulling' : 'mounted';
		this.nailTargetPull = clamped;
		// Resisted tug shifts the nail slightly toward the pull direction
		const resist = 0.24 + clamped * 0.28;
		this.nailPullOffsetX = Math.max(-18, Math.min(14, dragDx * resist));
		this.nailPullOffsetY = Math.max(-10, Math.min(22, dragDy * resist));
		this.nailWiggleVel += (Math.random() - 0.5) * (6 + clamped * 16);
		if (this.reducedMotion) {
			this.nailPull = clamped;
			this.nodes[0].x = this.nailPullOffsetX;
			this.nodes[0].y = this.nailPullOffsetY;
			this.emitFrame();
		} else {
			this.wake();
		}
	}

	/** Release a partially pulled nail so it springs snugly back into the plaster */
	public releaseNailPull(): void {
		if (this.nailState !== 'pulling') return;
		this.nailState = 'mounted';
		this.nailTargetPull = 0;
		this.nailPullOffsetX = 0;
		this.nailPullOffsetY = 0;
		this.nailWiggleVel += (Math.random() > 0.5 ? 1 : -1) * 14;
		if (this.reducedMotion) {
			this.nailPull = 0;
			this.nodes[0].x = 0;
			this.nodes[0].y = 0;
			this.emitFrame();
		} else {
			this.wake();
		}
	}

	/** Pop the nail completely free from the wall — entire rig plummets under gravity! */
	public detachNail(releaseVx = -3.5, releaseVy = 2.0): void {
		if (this.nailState === 'detached' || this.nailState === 'rehanging') return;
		this.pinnedDrag = null;
		this.nailState = 'detached';
		this.nailPull = 1;
		this.nailTargetPull = 1;
		this.crashFired = false;

		if (this.reducedMotion) {
			const bounds = this.resolveBounds();
			const endX = Math.max(bounds.minX, Math.min(bounds.maxX, -18));
			const endY = bounds.floorY;
			for (let i = 0; i < this.nodes.length; i++) {
				const t = i / (this.nodes.length - 1);
				const x = endX - (1 - t) * Math.min(130, this.length * 0.55);
				const y = endY + 26 - Math.sin(t * Math.PI) * 10;
				this.nodes[i].x = Math.max(bounds.minX, Math.min(bounds.maxX, x));
				this.nodes[i].y = y;
				this.nodes[i].ox = this.nodes[i].x;
				this.nodes[i].oy = this.nodes[i].y;
			}
			const last = this.nodes[this.nodes.length - 1];
			last.x = endX;
			last.y = endY;
			last.ox = endX;
			last.oy = endY;
			this.boxAngle = -1.25;
			this.nailAngle = 0.72;
			this.emitFrame();
			this.crashFired = true;
			this.onFloorCrash?.({ endX: last.x, endY: last.y, vx: -120, vy: 520 });
			return;
		}

		// Give the popped nail and upper cord a snappy outward pop impulse
		const top = this.nodes[0];
		top.ox = top.x - Math.max(-14, Math.min(10, releaseVx));
		top.oy = top.y - Math.max(-8, Math.min(10, releaseVy));
		this.nailAngVel = (releaseVx <= 0 ? -1 : 1) * (5.5 + Math.random() * 3.5);

		// Give the hanging box a slight startled kick so it tumbles naturally on the way down
		const end = this.nodes[this.nodes.length - 1];
		end.ox = end.x - (releaseVx * 0.45 - 1.8);
		end.oy = end.y - 1.5;
		this.boxAngVel += (Math.random() > 0.5 ? 1 : -1) * 2.4;

		this.wake();
	}

	/** Hoist the fallen nail + red thread + box cleanly back up with a crisp 2-tap hammer animation */
	public rehangNail(): void {
		if (this.nailState !== 'detached') return;
		this.pinnedDrag = null;

		if (this.reducedMotion) {
			this.nailState = 'mounted';
			this.nailPull = 0;
			this.nailTargetPull = 0;
			this.nailAngle = 0;
			this.nailAngVel = 0;
			this.hammerPulse = 0;
			this.reset(0);
			this.onHammerTap?.(0);
			this.onHammerTap?.(1);
			this.emitFrame();
			this.onRehangComplete?.();
			return;
		}

		const top = this.nodes[0];
		const end = this.nodes[this.nodes.length - 1];
		this.nailState = 'rehanging';
		this.rehangElapsed = 0;
		this.rehangStartNailX = top.x;
		this.rehangStartNailY = top.y;
		this.rehangStartNailAngle = this.nailAngle;
		this.rehangStartBoxX = end.x;
		this.rehangStartBoxY = end.y;
		this.rehangStartBoxAngle = this.boxAngle;
		this.hammerTap0Fired = false;
		this.hammerTap1Fired = false;
		this.hammerPulse = 0;
		this.wake();
	}

	/** Apply a gentle impulse to the hanging box (scroll inertia, cursor brush, or recoil) */
	public impulse(vx: number, vy: number, angularKick = 0): void {
		if (this.reducedMotion || this.pinnedDrag || this.nailState !== 'mounted') return;
		const end = this.nodes[this.nodes.length - 1];
		const clampedX = Math.max(-24, Math.min(24, vx));
		const clampedY = Math.max(-16, Math.min(16, vy));
		end.ox -= clampedX;
		end.oy -= clampedY;

		const mid = this.nodes[Math.floor(this.nodes.length * 0.65)];
		mid.ox -= clampedX * 0.35;
		mid.oy -= clampedY * 0.25;

		this.boxAngVel += Math.max(-2.8, Math.min(2.8, angularKick));
		this.wake();
	}

	/** Grab the box grommet directly to drag/swing on its tether */
	public startDrag(localX: number, localY: number): void {
		if (this.reducedMotion || this.nailState !== 'mounted') return;
		this.pinnedDrag = this.clampToReach(localX, localY);
		this.lastDragVx = 0;
		this.shakeAccum = 0;
		this.wake();
	}

	public moveDrag(localX: number, localY: number): void {
		if (!this.pinnedDrag || this.reducedMotion || this.nailState !== 'mounted') return;
		const now = performance.now();

		const next = this.clampToReach(localX, localY);
		const end = this.nodes[this.nodes.length - 1];
		const dx = next.x - this.pinnedDrag.x;
		const dy = next.y - this.pinnedDrag.y;
		this.boxAngVel += dx * 0.014;
		end.ox = end.x - dx * 0.68;
		end.oy = end.y - dy * 0.68;

		const speed = Math.hypot(dx, dy);
		const reversed = this.lastDragVx !== 0 && Math.sign(dx) !== Math.sign(this.lastDragVx) && Math.abs(dx) > 7;
		if (reversed) {
			this.shakeAccum += Math.min(28, Math.abs(dx - this.lastDragVx) * 0.85);
		} else if (speed > 22) {
			this.shakeAccum += (speed - 18) * 0.45;
		} else {
			this.shakeAccum *= 0.88;
		}
		if (Math.abs(dx) > 1.5) this.lastDragVx = dx;

		if (this.onShake && this.shakeAccum > 26 && now > this.shakeCooldownUntil) {
			const intensity = Math.min(1.5, this.shakeAccum / 34);
			this.shakeAccum = 0;
			this.shakeCooldownUntil = now + 260;
			this.onShake({
				intensity,
				endX: next.x,
				endY: next.y,
				vx: dx * 1.15,
				vy: dy * 0.85,
			});
		}

		this.pinnedDrag = next;
		this.wake();
	}

	public endDrag(releaseVx = 0, releaseVy = 0): void {
		if (!this.pinnedDrag) return;
		const now = performance.now();
		const end = this.nodes[this.nodes.length - 1];
		this.pinnedDrag = null;
		const clampedVx = Math.max(-34, Math.min(34, releaseVx));
		const clampedVy = Math.max(-24, Math.min(24, releaseVy));
		end.ox = end.x - clampedVx;
		end.oy = end.y - clampedVy;

		const releaseSpeed = Math.hypot(clampedVx, clampedVy);
		if (this.onShake && releaseSpeed > 15 && now > this.shakeCooldownUntil) {
			this.shakeCooldownUntil = now + 320;
			this.onShake({
				intensity: Math.min(1.6, releaseSpeed / 18),
				endX: end.x,
				endY: end.y,
				vx: clampedVx,
				vy: clampedVy,
			});
		}
		this.wake();
	}

	public destroy(): void {
		if (this.rafId !== null) {
			cancelAnimationFrame(this.rafId);
			this.rafId = null;
		}
	}

	private resolveBounds(): { minX: number; maxX: number; floorY: number } {
		if (this.getBounds) return this.getBounds();
		return {
			minX: -280,
			maxX: 16,
			floorY: Math.max(260, window.innerHeight - 160),
		};
	}

	private clampToReach(x: number, y: number): { x: number; y: number } {
		const maxReach = this.length * 1.04;
		const d = Math.hypot(x, y);
		if (d <= maxReach) return { x, y };
		const scale = maxReach / d;
		return { x: x * scale, y: y * scale };
	}

	private reset(initialOffsetX: number): void {
		this.nodes = [];
		for (let i = 0; i <= this.segments; i++) {
			const frac = i / this.segments;
			const x = initialOffsetX * frac * frac;
			const y = this.segLen * i;
			this.nodes.push({ x, y, ox: x, oy: y });
		}
		this.boxAngle = initialOffsetX * 0.008;
		this.boxAngVel = 0;
	}

	private wake(): void {
		this.idleFrames = 0;
		if (this.rafId !== null) return;
		this.lastTs = performance.now();
		this.rafId = requestAnimationFrame(this.tick);
	}

	private tick = (ts: number): void => {
		const dt = Math.min(0.032, Math.max(0.004, (ts - this.lastTs) / 1000));
		this.lastTs = ts;

		if (this.nailState === 'detached') {
			this.stepDetached(dt);
		} else if (this.nailState === 'rehanging') {
			this.stepRehanging(dt);
		} else {
			this.stepMounted(dt);
		}
		this.emitFrame();

		if (this.nailState !== 'rehanging' && this.nailState !== 'pulling' && !this.pinnedDrag && this.isSettled()) {
			this.idleFrames++;
			if (this.idleFrames > 14) {
				this.rafId = null;
				return;
			}
		} else {
			this.idleFrames = 0;
		}

		this.rafId = requestAnimationFrame(this.tick);
	};

	private stepMounted(dt: number): void {
		if (Math.abs(this.targetLength - this.length) > 0.25) {
			const ease = Math.min(1, dt * 13);
			this.length += (this.targetLength - this.length) * ease;
			if (Math.abs(this.targetLength - this.length) <= 0.25) {
				this.length = this.targetLength;
			}
			this.segLen = this.length / this.segments;
		}

		// Spring-damped nail wiggle & pull easing
		this.nailPull += (this.nailTargetPull - this.nailPull) * Math.min(1, dt * 18);
		this.nailWiggleVel += -this.nailWiggle * 380 * dt;
		this.nailWiggleVel *= Math.pow(0.72, dt * 60);
		this.nailWiggle += this.nailWiggleVel * dt;
		this.nailAngle = this.nailWiggle * 0.035 + this.nailPull * -0.18;
		this.hammerPulse = Math.max(0, this.hammerPulse - dt * 5.2);

		const pinX = this.nailState === 'pulling' ? this.nailPullOffsetX : 0;
		const pinY = this.nailState === 'pulling' ? this.nailPullOffsetY : 0;

		const damp = this.isHeavyDamping ? 0.91 : this.damping;
		const dt2 = dt * dt;
		const count = this.nodes.length;

		for (let i = 1; i < count; i++) {
			const n = this.nodes[i];
			const vx = (n.x - n.ox) * damp;
			const vy = (n.y - n.oy) * damp;
			n.ox = n.x;
			n.oy = n.y;
			const gravScale = i === count - 1 ? 1.48 : 0.82;
			n.x += vx;
			n.y += vy + this.gravity * gravScale * dt2;
		}

		const iterations = 14;
		for (let iter = 0; iter < iterations; iter++) {
			this.nodes[0].x = pinX;
			this.nodes[0].y = pinY;

			if (this.pinnedDrag) {
				const end = this.nodes[count - 1];
				end.x = this.pinnedDrag.x;
				end.y = this.pinnedDrag.y;
			}

			for (let i = 0; i < count - 1; i++) {
				const a = this.nodes[i];
				const b = this.nodes[i + 1];
				const dx = b.x - a.x;
				const dy = b.y - a.y;
				const dist = Math.hypot(dx, dy) || 0.0001;
				const diff = (dist - this.segLen) / dist;

				const aPinned = i === 0;
				const bPinned = Boolean(this.pinnedDrag) && i + 1 === count - 1;

				if (aPinned && !bPinned) {
					b.x -= dx * diff;
					b.y -= dy * diff;
				} else if (!aPinned && bPinned) {
					a.x += dx * diff;
					a.y += dy * diff;
				} else if (!aPinned && !bPinned) {
					const wA = i === count - 2 ? 0.76 : 0.5;
					const wB = 1 - wA;
					a.x += dx * diff * wA;
					a.y += dy * diff * wA;
					b.x -= dx * diff * wB;
					b.y -= dy * diff * wB;
				}
			}
		}

		const prev = this.nodes[count - 2];
		const end = this.nodes[count - 1];
		const cordAngle = Math.atan2(end.x - prev.x, Math.max(4, end.y - prev.y));
		const endVx = end.x - end.ox;
		const targetAngle = this.isHeavyDamping
			? -cordAngle * 0.22
			: -cordAngle * 0.82 - Math.max(-0.38, Math.min(0.38, endVx * 0.014));

		const stiffness = this.isHeavyDamping ? 26 : 19;
		const angDamp = this.isHeavyDamping ? 0.78 : 0.905;
		this.boxAngVel += (targetAngle - this.boxAngle) * stiffness * dt;
		this.boxAngVel *= angDamp;
		this.boxAngle += this.boxAngVel * dt;
		this.boxAngle = Math.max(-0.56, Math.min(0.56, this.boxAngle));
	}

	private stepDetached(dt: number): void {
		const bounds = this.resolveBounds();
		const boxFloorY = bounds.floorY;
		const threadFloorY = bounds.floorY + 34;
		const dt2 = dt * dt;
		const count = this.nodes.length;
		const airDamp = Math.pow(0.992, dt * 60);

		// Integrate EVERY node including the freed iron nail (index 0) and falling box (count - 1)
		for (let i = 0; i < count; i++) {
			const n = this.nodes[i];
			const vx = (n.x - n.ox) * airDamp;
			const vy = (n.y - n.oy) * airDamp;
			n.ox = n.x;
			n.oy = n.y;
			const gravScale = i === count - 1 ? 1.55 : i === 0 ? 1.2 : 1.05;
			n.x += vx;
			n.y += vy + this.gravity * gravScale * dt2;
		}

		// Relax thread segments + floor & horizontal wall constraints
		const iterations = 12;
		for (let iter = 0; iter < iterations; iter++) {
			for (let i = 0; i < count - 1; i++) {
				const a = this.nodes[i];
				const b = this.nodes[i + 1];
				const dx = b.x - a.x;
				const dy = b.y - a.y;
				const dist = Math.hypot(dx, dy) || 0.0001;
				const diff = (dist - this.segLen) / dist;

				const wA = i === count - 2 ? 0.74 : i === 0 ? 0.35 : 0.5;
				const wB = 1 - wA;
				a.x += dx * diff * wA;
				a.y += dy * diff * wA;
				b.x -= dx * diff * wB;
				b.y -= dy * diff * wB;
			}

			for (let i = 0; i < count; i++) {
				const n = this.nodes[i];
				const floorLimit = i === count - 1 ? boxFloorY : threadFloorY;

				if (n.x < bounds.minX) {
					const vx = n.x - n.ox;
					n.x = bounds.minX;
					n.ox = n.x + vx * 0.45;
				} else if (n.x > bounds.maxX) {
					const vx = n.x - n.ox;
					n.x = bounds.maxX;
					n.ox = n.x + vx * 0.45;
				}

				if (n.y > floorLimit) {
					const vx = n.x - n.ox;
					const vy = n.y - n.oy;
					n.y = floorLimit;
					const bounce = i === count - 1 ? 0.34 : i === 0 ? 0.38 : 0.08;
					const friction = i === count - 1 ? 0.82 : 0.78;
					n.oy = n.y + (Math.abs(vy) > 1.2 ? vy * bounce : 0);
					n.ox = n.x - vx * friction;

					if (i === count - 1 && !this.crashFired && vy > 2.2) {
						this.crashFired = true;
						// Tip the fallen box sideways with realistic cardboard clatter
						this.boxAngVel += (vx >= 0 ? 1 : -1) * (4.2 + Math.random() * 2.5);
						this.onFloorCrash?.({
							endX: n.x,
							endY: n.y,
							vx: vx / Math.max(0.008, dt),
							vy: vy / Math.max(0.008, dt),
						});
					}
				}
			}
		}

		// Box rotational tumble and settle onto its side on the floor
		const end = this.nodes[count - 1];
		const endVx = (end.x - end.ox) / Math.max(0.008, dt);
		const endVy = (end.y - end.oy) / Math.max(0.008, dt);

		if (end.y >= boxFloorY - 2) {
			// Tip flat onto side (~+/-74 deg)
			const sideTarget = this.boxAngle >= 0 ? 1.28 : -1.28;
			this.boxAngVel += (sideTarget - this.boxAngle) * 14 * dt;
			this.boxAngVel *= Math.pow(0.82, dt * 60);
		} else {
			this.boxAngVel *= Math.pow(0.985, dt * 60);
		}
		this.boxAngle += this.boxAngVel * dt;
		this.boxAngle = Math.max(-1.55, Math.min(1.55, this.boxAngle));

		// Freed iron nail tumble & settle on the floor
		const top = this.nodes[0];
		if (top.y >= threadFloorY - 2) {
			this.nailAngVel *= Math.pow(0.75, dt * 60);
			const flatNail = this.nailAngle >= 0 ? 0.82 : -0.82;
			this.nailAngle += (flatNail - this.nailAngle) * Math.min(1, dt * 10);
		} else {
			this.nailAngle += this.nailAngVel * dt;
			this.nailAngVel *= Math.pow(0.99, dt * 60);
		}

		// Notify falling box motion so it can knock nearby typography askew on the way down
		const speed = Math.hypot(endVx, endVy);
		if (speed > 95) {
			this.onFallMotion?.({ endX: end.x, endY: end.y, vx: endVx, vy: endVy });
		}
	}

	private stepRehanging(dt: number): void {
		this.rehangElapsed += dt;
		const hoistDur = 0.52;
		const tap1At = 0.56;
		const tap2At = 0.78;
		const totalDur = 0.96;

		this.hammerPulse = Math.max(0, this.hammerPulse - dt * 6.5);

		if (this.rehangElapsed < hoistDur) {
			const raw = Math.min(1, this.rehangElapsed / hoistDur);
			const ease = 1 - Math.pow(1 - raw, 3);
			const arc = Math.sin(raw * Math.PI) * -28;

			const nailX = this.rehangStartNailX * (1 - ease) + arc * 0.45;
			const nailY = this.rehangStartNailY * (1 - ease);
			const targetBoxY = this.targetLength;
			const boxX = this.rehangStartBoxX * (1 - ease) + arc;
			const boxY = this.rehangStartBoxY + (targetBoxY - this.rehangStartBoxY) * ease;

			this.nailPull = 1 - ease * 0.44; // lands at 0.56 protruding ready for 2 hammer taps
			this.nailAngle = this.rehangStartNailAngle * (1 - ease) - 0.14 * ease;
			this.boxAngle = this.rehangStartBoxAngle * (1 - ease) + Math.sin(raw * Math.PI) * 0.12;

			const count = this.nodes.length;
			for (let i = 0; i < count; i++) {
				const f = i / (count - 1);
				const sag = Math.sin(f * Math.PI) * (1 - ease) * 18;
				const nx = nailX + (boxX - nailX) * f + sag;
				const ny = nailY + (boxY - nailY) * f;
				this.nodes[i].x = nx;
				this.nodes[i].y = ny;
				this.nodes[i].ox = nx;
				this.nodes[i].oy = ny;
			}
			return;
		}

		// Pin nail at pinhole and step the hanging string naturally while hammering nail home
		this.nodes[0].x = 0;
		this.nodes[0].y = 0;
		this.nodes[0].ox = 0;
		this.nodes[0].oy = 0;

		if (!this.hammerTap0Fired && this.rehangElapsed >= tap1At) {
			this.hammerTap0Fired = true;
			this.nailTargetPull = 0.26;
			this.nailPull = 0.26;
			this.hammerPulse = 1;
			this.nailWiggleVel = 16;
			// Jolt the hanging box from the wall vibration
			const end = this.nodes[this.nodes.length - 1];
			end.ox -= 4.2;
			end.oy -= 2.2;
			this.boxAngVel += 0.55;
			this.onHammerTap?.(0);
		}

		if (!this.hammerTap1Fired && this.rehangElapsed >= tap2At) {
			this.hammerTap1Fired = true;
			this.nailTargetPull = 0;
			this.nailPull = 0;
			this.hammerPulse = 1;
			this.nailWiggleVel = -10;
			const end = this.nodes[this.nodes.length - 1];
			end.ox += 3.0;
			end.oy -= 1.8;
			this.boxAngVel -= 0.42;
			this.onHammerTap?.(1);
		}

		// Run normal mounted rope physics during the two hammer taps
		this.stepMounted(dt);

		if (this.rehangElapsed >= totalDur) {
			this.nailState = 'mounted';
			this.nailPull = 0;
			this.nailTargetPull = 0;
			this.hammerPulse = 0;
			this.onRehangComplete?.();
		}
	}

	private isSettled(): boolean {
		if (Math.abs(this.targetLength - this.length) > 0.3) return false;
		if (Math.abs(this.nailWiggle) > 0.05 || Math.abs(this.nailWiggleVel) > 0.15) return false;
		if (this.hammerPulse > 0.02) return false;

		let maxMotion = Math.abs(this.boxAngVel) * 4;
		if (this.nailState === 'mounted') {
			maxMotion += Math.abs(this.boxAngle) * 2;
		} else {
			maxMotion += Math.abs(this.nailAngVel) * 3;
		}

		for (let i = 0; i < this.nodes.length; i++) {
			const n = this.nodes[i];
			const v = Math.hypot(n.x - n.ox, n.y - n.oy);
			if (v > maxMotion) maxMotion = v;
		}
		return maxMotion < 0.055;
	}

	private emitFrame(): void {
		const top = this.nodes[0];
		const end = this.nodes[this.nodes.length - 1];
		const displacement =
			this.nailState === 'detached'
				? 42
				: Math.hypot(end.x, end.y - this.length);
		const lift = Math.min(1, displacement / 65);
		const shadowX = 3 + end.x * 0.08 + lift * 6;
		const shadowY = 8 + lift * 10;
		const shadowBlur = 18 + lift * 14;

		this.onFrame({
			points: this.nodes,
			endX: end.x,
			endY: end.y,
			angleDeg: (this.boxAngle * 180) / Math.PI,
			shadowX,
			shadowY,
			shadowBlur,
			nailState: this.nailState,
			nailX: top.x,
			nailY: top.y,
			nailPull: this.nailPull,
			nailAngleRad: this.nailAngle,
			hammerPulse: this.hammerPulse,
		});
	}
}

/** Builds a smooth quadratic SVG path through Verlet rope nodes */
export function buildRopePath(points: ReadonlyArray<{ x: number; y: number }>, offsetX = 0, offsetY = 0): string {
	if (points.length === 0) return '';
	if (points.length === 1) return `M ${(points[0].x + offsetX).toFixed(2)} ${(points[0].y + offsetY).toFixed(2)}`;

	let d = `M ${(points[0].x + offsetX).toFixed(2)} ${(points[0].y + offsetY).toFixed(2)}`;
	for (let i = 1; i < points.length - 1; i++) {
		const mx = (points[i].x + points[i + 1].x) * 0.5 + offsetX;
		const my = (points[i].y + points[i + 1].y) * 0.5 + offsetY;
		d += ` Q ${(points[i].x + offsetX).toFixed(2)} ${(points[i].y + offsetY).toFixed(2)} ${mx.toFixed(2)} ${my.toFixed(2)}`;
	}
	const last = points[points.length - 1];
	d += ` L ${(last.x + offsetX).toFixed(2)} ${(last.y + offsetY).toFixed(2)}`;
	return d;
}
