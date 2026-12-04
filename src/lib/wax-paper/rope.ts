export interface RopeNode {
	x: number;
	y: number;
	ox: number;
	oy: number;
}

export interface RopeFrame {
	/** Ordered points from pin (index 0) to grommet (last index) in local coordinates around the pin (0,0) */
	points: ReadonlyArray<{ x: number; y: number }>;
	/** End grommet position relative to pin */
	endX: number;
	endY: number;
	/** Box rotation in degrees */
	angleDeg: number;
	/** Dynamic shadow offset (px) based on distance from wall / swing */
	shadowX: number;
	shadowY: number;
	shadowBlur: number;
}

export interface RopeOptions {
	segments: number;
	length: number;
	gravity?: number;
	damping?: number;
	reducedMotion?: boolean;
	onFrame: (frame: RopeFrame) => void;
}

/**
 * Lightweight Verlet rope + weighted hanging box pendulum solver.
 * Sleeps automatically once kinetic energy drops below threshold (0% idle CPU),
 * and wakes cleanly on scroll inertia, pointer brush, or user drag-and-swing.
 */
export class HangingStringPhysics {
	private readonly segments: number;
	private length: number;
	private segLen: number;
	private readonly gravity: number;
	private readonly damping: number;
	private readonly reducedMotion: boolean;
	private readonly onFrame: (frame: RopeFrame) => void;

	private nodes: RopeNode[] = [];
	private boxAngle = 0; // radians
	private boxAngVel = 0;
	private pinnedDrag: { x: number; y: number } | null = null;
	private rafId: number | null = null;
	private lastTs = 0;
	private idleFrames = 0;
	private isHeavyDamping = false;

	constructor(options: RopeOptions) {
		this.segments = Math.max(4, options.segments);
		this.length = options.length;
		this.segLen = this.length / this.segments;
		this.gravity = options.gravity ?? 1550;
		this.damping = options.damping ?? 0.985;
		this.reducedMotion = Boolean(options.reducedMotion);
		this.onFrame = options.onFrame;

		this.reset(this.reducedMotion ? 0 : 7);
		this.emitFrame();
		if (!this.reducedMotion) {
			this.wake();
		}
	}

	public setLength(newLength: number): void {
		if (Math.abs(newLength - this.length) < 0.5) return;
		this.length = Math.max(16, newLength);
		this.segLen = this.length / this.segments;
		if (this.reducedMotion) {
			this.reset(0);
			this.emitFrame();
		} else {
			this.wake();
		}
	}

	public setHeavyDamping(heavy: boolean): void {
		this.isHeavyDamping = heavy;
		if (!this.reducedMotion) {
			this.wake();
		}
	}

	/** Apply a gentle impulse to the hanging box (scroll inertia or cursor brush) */
	public impulse(vx: number, vy: number, angularKick = 0): void {
		if (this.reducedMotion || this.pinnedDrag) return;
		const end = this.nodes[this.nodes.length - 1];
		const clampedX = Math.max(-22, Math.min(22, vx));
		const clampedY = Math.max(-14, Math.min(14, vy));
		end.ox -= clampedX;
		end.oy -= clampedY;

		// Propagate a subtle fraction up the lower cord for organic whip
		const mid = this.nodes[Math.floor(this.nodes.length * 0.65)];
		mid.ox -= clampedX * 0.35;
		mid.oy -= clampedY * 0.25;

		this.boxAngVel += Math.max(-2.5, Math.min(2.5, angularKick));
		this.wake();
	}

	/** Grab the box grommet directly to drag/swing on its tether */
	public startDrag(localX: number, localY: number): void {
		if (this.reducedMotion) return;
		this.pinnedDrag = this.clampToReach(localX, localY);
		this.wake();
	}

	public moveDrag(localX: number, localY: number): void {
		if (!this.pinnedDrag || this.reducedMotion) return;
		const next = this.clampToReach(localX, localY);
		const end = this.nodes[this.nodes.length - 1];
		const dx = next.x - this.pinnedDrag.x;
		this.boxAngVel += dx * 0.012;
		end.ox = end.x - dx * 0.65;
		end.oy = end.y - (next.y - this.pinnedDrag.y) * 0.65;
		this.pinnedDrag = next;
		this.wake();
	}

	public endDrag(releaseVx = 0, releaseVy = 0): void {
		if (!this.pinnedDrag) return;
		const end = this.nodes[this.nodes.length - 1];
		this.pinnedDrag = null;
		end.ox = end.x - Math.max(-28, Math.min(28, releaseVx));
		end.oy = end.y - Math.max(-20, Math.min(20, releaseVy));
		this.wake();
	}

	public destroy(): void {
		if (this.rafId !== null) {
			cancelAnimationFrame(this.rafId);
			this.rafId = null;
		}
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

		this.step(dt);
		this.emitFrame();

		if (!this.pinnedDrag && this.isSettled()) {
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

	private step(dt: number): void {
		const damp = this.isHeavyDamping ? 0.91 : this.damping;
		const dt2 = dt * dt;
		const count = this.nodes.length;

		// Verlet integration
		for (let i = 1; i < count; i++) {
			const n = this.nodes[i];
			const vx = (n.x - n.ox) * damp;
			const vy = (n.y - n.oy) * damp;
			n.ox = n.x;
			n.oy = n.y;
			// Box weight at final node pulls slightly firmer
			const gravScale = i === count - 1 ? 1.35 : 0.85;
			n.x += vx;
			n.y += vy + this.gravity * gravScale * dt2;
		}

		// Constraint relaxation
		const iterations = 10;
		for (let iter = 0; iter < iterations; iter++) {
			// Pin node 0 at brass wall tack (0, 0)
			this.nodes[0].x = 0;
			this.nodes[0].y = 0;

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
					// End node (weighted crayon box) resists displacement more than string beads
					const wA = i === count - 2 ? 0.72 : 0.5;
					const wB = 1 - wA;
					a.x += dx * diff * wA;
					a.y += dy * diff * wA;
					b.x -= dx * diff * wB;
					b.y -= dy * diff * wB;
				}
			}
		}

		// Weighted box rotational pendulum coupled to cord tension angle
		const prev = this.nodes[count - 2];
		const end = this.nodes[count - 1];
		const cordAngle = Math.atan2(end.x - prev.x, Math.max(4, end.y - prev.y));
		const endVx = end.x - end.ox;
		const targetAngle = this.isHeavyDamping
			? -cordAngle * 0.25
			: -cordAngle * 0.78 - Math.max(-0.35, Math.min(0.35, endVx * 0.015));

		const stiffness = this.isHeavyDamping ? 28 : 22;
		const angDamp = this.isHeavyDamping ? 0.78 : 0.89;
		this.boxAngVel += (targetAngle - this.boxAngle) * stiffness * dt;
		this.boxAngVel *= angDamp;
		this.boxAngle += this.boxAngVel * dt;
		this.boxAngle = Math.max(-0.52, Math.min(0.52, this.boxAngle));
	}

	private isSettled(): boolean {
		let maxMotion = Math.abs(this.boxAngVel) * 4 + Math.abs(this.boxAngle) * 2;
		for (let i = 1; i < this.nodes.length; i++) {
			const n = this.nodes[i];
			const v = Math.hypot(n.x - n.ox, n.y - n.oy);
			if (v > maxMotion) maxMotion = v;
		}
		return maxMotion < 0.045;
	}

	private emitFrame(): void {
		const end = this.nodes[this.nodes.length - 1];
		const displacement = Math.hypot(end.x, end.y - this.length);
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
