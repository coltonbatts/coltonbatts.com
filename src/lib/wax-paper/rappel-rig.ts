import type { WorldAnchor } from './world-gravity';

export type RappelLifecycleState =
	| 'anchoring'
	| 'rappelling'
	| 'ascending'
	| 'recoiling'
	| 'done';

export interface RappelNode {
	x: number;
	y: number;
	px: number;
	py: number;
}

export interface RappelRigOptions {
	anchor: WorldAnchor;
	startX: number;
	startY: number;
	facing: -1 | 1;
	nodeCount?: number;
}

export interface RappelStepResult {
	harnessX: number;
	harnessY: number;
	swingAngle: number;
	swingSpeed: number;
	payoutSpeed: number;
	reelSpeed: number;
	state: RappelLifecycleState;
}

const ANCHOR_DURATION = 0.14;
const RECOIL_DURATION = 0.24;
const ROPE_GRAVITY = 1220;
const ROPE_DAMPING = 0.988;
const HARNESS_DAMPING = 0.962;
const CONSTRAINT_ITERS = 8;

/**
 * Real-physics multi-segment Verlet climbing line & pendulum rig for Phase 3
 * gallery-wall rappelling.
 *
 * Encapsulates:
 * - 12-node Verlet rope from `anchor` down to the caretaker's waist harness
 * - Variable paid-out `ropeLength` (smooth payout on descent, lock on work, reel on jumar ascent)
 * - Genuine pendulum arc dynamics with wall push-offs, scrubbing reaction sway, and external
 *   water-splash impulses
 * - Crisp lifecycle states: `'anchoring'` (0.14s) -> `'rappelling'` / `'ascending'` -> `'recoiling'` (0.24s) -> `'done'`
 */
export class RappelRig {
	public anchor: WorldAnchor;
	public state: RappelLifecycleState = 'anchoring';
	public stateTime = 0;
	public ropeLength: number;
	public targetLength: number;
	public readonly nodes: RappelNode[];
	public facing: -1 | 1;

	public swingAngle = 0;
	public swingSpeed = 0;
	public lastPayoutSpeed = 0;
	public lastReelSpeed = 0;
	public splashBraceTimer = 0;

	private recoilTargetX = 0;
	private recoilTargetY = 0;

	constructor(options: RappelRigOptions) {
		this.anchor = { ...options.anchor };
		this.facing = options.facing;
		const count = Math.max(10, Math.min(14, options.nodeCount ?? 12));

		const initDist = Math.max(14, Math.hypot(options.startX - this.anchor.x, options.startY - this.anchor.y));
		this.ropeLength = initDist;
		this.targetLength = initDist;

		this.nodes = [];
		for (let i = 0; i < count; i++) {
			const t = i / (count - 1);
			const x = this.anchor.x + (options.startX - this.anchor.x) * t;
			const y = this.anchor.y + (options.startY - this.anchor.y) * t;
			this.nodes.push({ x, y, px: x, py: y });
		}
	}

	public get harnessNode(): RappelNode {
		return this.nodes[this.nodes.length - 1];
	}

	/** Keep dynamic anchors (sticky header lip / wall nail) synced during scroll */
	public updateAnchorPosition(x: number, y: number): void {
		const dx = x - this.anchor.x;
		const dy = y - this.anchor.y;
		if (Math.abs(dx) < 0.05 && Math.abs(dy) < 0.05) return;
		this.anchor.x = x;
		this.anchor.y = y;
		if (this.state !== 'recoiling' && this.state !== 'done') {
			// Shift upper rope smoothly with the moving anchor so scrolling never snaps the cord
			const n = this.nodes.length;
			for (let i = 0; i < n; i++) {
				const w = 1 - i / (n - 1);
				this.nodes[i].x += dx * w;
				this.nodes[i].y += dy * w;
				this.nodes[i].px += dx * w;
				this.nodes[i].py += dy * w;
			}
		}
	}

	/** Inject an external physical impulse (e.g., Wash water cascade splash or scrubbing kick) */
	public applyImpulse(dvx: number, dvy: number, fromWaterSplash = false): void {
		if (this.state === 'recoiling' || this.state === 'done') return;
		const dtRef = 1 / 60;
		const h = this.harnessNode;
		// Verlet velocity is (x - px) / dt -> to add dv, subtract dv * dt from previous position
		h.px -= dvx * dtRef;
		h.py -= dvy * dtRef;

		// Also ripple a subtle wave into the lower-mid rope segments so the cord visibly bows!
		const n = this.nodes.length;
		for (let i = Math.floor(n * 0.35); i < n - 1; i++) {
			const w = (i / (n - 1)) * 0.62;
			this.nodes[i].px -= dvx * dtRef * w;
			this.nodes[i].py -= dvy * dtRef * w * 0.35;
		}

		if (fromWaterSplash) {
			this.splashBraceTimer = Math.max(this.splashBraceTimer, 0.42);
		}
	}

	/** Switch to jumar / reel-in ascent back toward the anchor ledge */
	public beginAscend(): void {
		if (this.state === 'recoiling' || this.state === 'done') return;
		this.state = 'ascending';
		this.stateTime = 0;
	}

	/** Snap the piton/hitch free and whip-recoil the braided climbing line cleanly away */
	public beginRecoil(towardX: number, towardY: number): void {
		if (this.state === 'recoiling' || this.state === 'done') return;
		this.state = 'recoiling';
		this.stateTime = 0;
		this.recoilTargetX = towardX;
		this.recoilTargetY = towardY;

		// Crisp downward whip impulse at the released top end
		const whipDir = this.facing * -1;
		for (let i = 0; i < this.nodes.length - 1; i++) {
			const t = 1 - i / (this.nodes.length - 1);
			const wave = Math.sin(t * Math.PI * 1.6) * 210 * whipDir;
			this.nodes[i].px -= wave * (1 / 60);
			this.nodes[i].py -= (360 * t + 110) * (1 / 60);
		}
	}

	/**
	 * Step the Verlet climbing line & suspended caretaker pendulum dynamics.
	 * In `'anchoring'`, plants hardware and settles initial slack.
	 * In `'rappelling'` / `'ascending'`, adjusts `ropeLength` and steers pendulum laterally.
	 * In `'recoiling'`, whips the released line down & coils it toward the caretaker.
	 */
	public step(
		dt: number,
		targetHarnessX: number,
		targetHarnessY: number,
		moveSpeed: number
	): RappelStepResult {
		const safeDt = Math.min(0.032, Math.max(0.004, dt));
		const dtSq = safeDt * safeDt;
		this.stateTime += safeDt;
		this.lastPayoutSpeed = 0;
		this.lastReelSpeed = 0;
		if (this.splashBraceTimer > 0) {
			this.splashBraceTimer = Math.max(0, this.splashBraceTimer - safeDt);
		}

		const n = this.nodes.length;
		const harness = this.nodes[n - 1];

		if (this.state === 'done') {
			return {
				harnessX: harness.x,
				harnessY: harness.y,
				swingAngle: 0,
				swingSpeed: 0,
				payoutSpeed: 0,
				reelSpeed: 0,
				state: 'done',
			};
		}

		if (this.state === 'recoiling') {
			const p = Math.min(1, this.stateTime / RECOIL_DURATION);
			const segLen = Math.max(2, (this.ropeLength * (1 - p * 0.72)) / (n - 1));

			// Integrate all nodes freely under gravity + rapid coil pull toward lower hand/hip
			for (let i = 0; i < n; i++) {
				const node = this.nodes[i];
				const vx = (node.x - node.px) * 0.92;
				const vy = (node.y - node.py) * 0.92;
				node.px = node.x;
				node.py = node.y;

				const pull = (0.14 + p * 0.34) * (1 + (i / (n - 1)) * 0.6);
				const dx = this.recoilTargetX - node.x;
				const dy = this.recoilTargetY - node.y;
				node.x += vx + dx * pull;
				node.y += vy + dy * pull + ROPE_GRAVITY * 0.45 * dtSq;
			}

			// Pin bottom end to caretaker's waist coil while top end whips free
			harness.x = this.recoilTargetX;
			harness.y = this.recoilTargetY;

			for (let iter = 0; iter < 4; iter++) {
				for (let i = 0; i < n - 1; i++) {
					const a = this.nodes[i];
					const b = this.nodes[i + 1];
					const dx = b.x - a.x;
					const dy = b.y - a.y;
					const d = Math.hypot(dx, dy) || 0.0001;
					if (d > segLen) {
						const diff = (d - segLen) / d;
						if (i === n - 2) {
							a.x += dx * diff;
							a.y += dy * diff;
						} else {
							a.x += dx * diff * 0.5;
							a.y += dy * diff * 0.5;
							b.x -= dx * diff * 0.5;
							b.y -= dy * diff * 0.5;
						}
					}
				}
			}

			if (this.stateTime >= RECOIL_DURATION) {
				this.state = 'done';
			}

			return {
				harnessX: harness.x,
				harnessY: harness.y,
				swingAngle: 0,
				swingSpeed: 0,
				payoutSpeed: 0,
				reelSpeed: 0,
				state: this.state,
			};
		}

		// Transition out of 0.14s anchoring phase into live rappelling
		if (this.state === 'anchoring') {
			const p = Math.min(1, this.stateTime / ANCHOR_DURATION);
			// Gently ease harness slightly below anchor lip as caretaker leans back into harness
			const anchorDrop = 10 + p * 8;
			this.ropeLength = Math.max(12, anchorDrop);
			this.targetLength = this.ropeLength;
			const targetX = this.anchor.x + this.facing * -2.5 * p;
			const targetY = this.anchor.y + anchorDrop;
			harness.px = harness.x;
			harness.py = harness.y;
			harness.x += (targetX - harness.x) * Math.min(1, safeDt * 18);
			harness.y += (targetY - harness.y) * Math.min(1, safeDt * 18);

			for (let i = 1; i < n - 1; i++) {
				const t = i / (n - 1);
				const bow = Math.sin(t * Math.PI) * (1 - p) * 5.5 * -this.facing;
				this.nodes[i].x = this.anchor.x + (harness.x - this.anchor.x) * t + bow;
				this.nodes[i].y = this.anchor.y + (harness.y - this.anchor.y) * t;
				this.nodes[i].px = this.nodes[i].x;
				this.nodes[i].py = this.nodes[i].y;
			}
			this.nodes[0].x = this.anchor.x;
			this.nodes[0].y = this.anchor.y;
			this.nodes[0].px = this.anchor.x;
			this.nodes[0].py = this.anchor.y;

			if (this.stateTime >= ANCHOR_DURATION) {
				this.state = 'rappelling';
				this.stateTime = 0;
			}

			this.swingAngle = Math.atan2(harness.x - this.anchor.x, Math.max(10, harness.y - this.anchor.y));
			this.swingSpeed = 0;

			return {
				harnessX: harness.x,
				harnessY: harness.y,
				swingAngle: this.swingAngle,
				swingSpeed: 0,
				payoutSpeed: 0,
				reelSpeed: 0,
				state: this.state,
			};
		}

		// Active 'rappelling' or 'ascending' physics
		const desiredDx = targetHarnessX - this.anchor.x;
		const desiredDy = Math.max(10, targetHarnessY - this.anchor.y);
		const desiredDist = Math.max(12, Math.hypot(desiredDx, desiredDy));
		this.targetLength = this.state === 'ascending' ? 12 : desiredDist;

		// Smoothly pay out or reel in climbing line
		const lengthDelta = this.targetLength - this.ropeLength;
		const maxPayoutRate = Math.max(215, moveSpeed * 1.02);
		const maxReelRate = Math.max(195, moveSpeed * 0.92);

		if (lengthDelta > 0.5) {
			const payout = Math.min(lengthDelta, maxPayoutRate * safeDt);
			this.ropeLength += payout;
			this.lastPayoutSpeed = payout / safeDt;
		} else if (lengthDelta < -0.5) {
			const reel = Math.min(-lengthDelta, maxReelRate * safeDt);
			this.ropeLength = Math.max(12, this.ropeLength - reel);
			this.lastReelSpeed = reel / safeDt;
		}

		// 1. Integrate interior rope nodes (1 .. n-2) under real gravity + air damping
		for (let i = 1; i < n - 1; i++) {
			const node = this.nodes[i];
			const vx = (node.x - node.px) * ROPE_DAMPING;
			const vy = (node.y - node.py) * ROPE_DAMPING;
			node.px = node.x;
			node.py = node.y;
			node.x += vx;
			node.y += vy + ROPE_GRAVITY * dtSq;
		}

		// 2. Integrate caretaker harness node (n-1) with real gravity + lateral wall-kick steering
		const hvx = (harness.x - harness.px) * HARNESS_DAMPING;
		const hvy = (harness.y - harness.py) * HARNESS_DAMPING;
		harness.px = harness.x;
		harness.py = harness.y;

		// Lateral steering acceleration: caretaker kicks off the wall to pendulum-swing toward targetHarnessX
		const errX = targetHarnessX - harness.x;
		const braceScale = this.splashBraceTimer > 0 ? 0.28 : 1.0; // Water splash momentarily overpowers steering!
		const steerAccelX =
			Math.max(-980, Math.min(980, errX * 14.5 - (hvx / safeDt) * 2.8)) * braceScale;

		harness.x += hvx + steerAccelX * dtSq;
		harness.y += hvy + ROPE_GRAVITY * dtSq;

		// 3. Solve inextensible braided-cord Verlet distance constraints
		const segLen = Math.max(1.5, this.ropeLength / (n - 1));
		for (let iter = 0; iter < CONSTRAINT_ITERS; iter++) {
			this.nodes[0].x = this.anchor.x;
			this.nodes[0].y = this.anchor.y;

			for (let i = 0; i < n - 1; i++) {
				const a = this.nodes[i];
				const b = this.nodes[i + 1];
				const dx = b.x - a.x;
				const dy = b.y - a.y;
				const d = Math.hypot(dx, dy) || 0.0001;
				const diff = (d - segLen) / d;

				if (i === 0) {
					b.x -= dx * diff;
					b.y -= dy * diff;
				} else if (i === n - 2) {
					// Caretaker's body carries real mass relative to the cord
					a.x += dx * diff * 0.82;
					a.y += dy * diff * 0.82;
					b.x -= dx * diff * 0.18;
					b.y -= dy * diff * 0.18;
				} else {
					a.x += dx * diff * 0.5;
					a.y += dy * diff * 0.5;
					b.x -= dx * diff * 0.5;
					b.y -= dy * diff * 0.5;
				}
			}

			// Enforce true circular pendulum arc radius at the harness so the cord never rubber-stretches
			const rdx = harness.x - this.anchor.x;
			const rdy = harness.y - this.anchor.y;
			const rDist = Math.hypot(rdx, rdy) || 0.0001;
			if (rDist > this.ropeLength) {
				const scale = this.ropeLength / rDist;
				harness.x = this.anchor.x + rdx * scale;
				harness.y = this.anchor.y + rdy * scale;
			}
			// Keep harness safely below the anchor point
			if (harness.y < this.anchor.y + 8) {
				harness.y = this.anchor.y + 8;
			}
		}

		// Re-pin anchor cleanly
		this.nodes[0].x = this.anchor.x;
		this.nodes[0].y = this.anchor.y;
		this.nodes[0].px = this.anchor.x;
		this.nodes[0].py = this.anchor.y;

		this.swingAngle = Math.atan2(harness.x - this.anchor.x, Math.max(10, harness.y - this.anchor.y));
		this.swingSpeed = Math.abs(harness.x - harness.px) / safeDt;

		return {
			harnessX: harness.x,
			harnessY: harness.y,
			swingAngle: this.swingAngle,
			swingSpeed: this.swingSpeed,
			payoutSpeed: this.lastPayoutSpeed,
			reelSpeed: this.lastReelSpeed,
			state: this.state,
		};
	}
}

/* ============================================================================
 * PHOTOREAL HIGH-DPI BRAIDED ROPE, SHADOW, ANCHOR HARDWARE & HARNESS RENDERER
 * ============================================================================ */

interface RopeCurveSample {
	x: number;
	y: number;
	tx: number;
	ty: number;
	nx: number;
	ny: number;
	s: number;
}

function sampleRopeCurve(nodes: readonly RappelNode[], sx: number, sy: number): RopeCurveSample[] {
	const raw: Array<{ x: number; y: number }> = [];
	const n = nodes.length;
	if (n < 2) return [];

	let p0 = { x: nodes[0].x - sx, y: nodes[0].y - sy };
	raw.push(p0);

	for (let i = 1; i < n - 1; i++) {
		const ctrl = { x: nodes[i].x - sx, y: nodes[i].y - sy };
		const next = nodes[i + 1];
		const p2 =
			i === n - 2
				? { x: next.x - sx, y: next.y - sy }
				: { x: (nodes[i].x + next.x) * 0.5 - sx, y: (nodes[i].y + next.y) * 0.5 - sy };

		const segDist = Math.hypot(ctrl.x - p0.x, ctrl.y - p0.y) + Math.hypot(p2.x - ctrl.x, p2.y - ctrl.y);
		const steps = Math.max(2, Math.min(18, Math.ceil(segDist / 3.0)));
		for (let k = 1; k <= steps; k++) {
			const t = k / steps;
			const inv = 1 - t;
			raw.push({
				x: inv * inv * p0.x + 2 * inv * t * ctrl.x + t * t * p2.x,
				y: inv * inv * p0.y + 2 * inv * t * ctrl.y + t * t * p2.y,
			});
		}
		p0 = p2;
	}

	const samples: RopeCurveSample[] = [];
	let accum = 0;
	for (let i = 0; i < raw.length; i++) {
		const cur = raw[i];
		if (i > 0) {
			accum += Math.hypot(cur.x - raw[i - 1].x, cur.y - raw[i - 1].y);
		}
		const prev = raw[Math.max(0, i - 1)];
		const next = raw[Math.min(raw.length - 1, i + 1)];
		const dx = next.x - prev.x;
		const dy = next.y - prev.y;
		const len = Math.hypot(dx, dy) || 1;
		const tx = dx / len;
		const ty = dy / len;
		samples.push({ x: cur.x, y: cur.y, tx, ty, nx: -ty, ny: tx, s: accum });
	}
	return samples;
}

/**
 * Render a live or recoiling RappelRig in viewport coordinates (matching `thread-renderer.ts` quality):
 * 1. Height-aware detached cast shadow on the alabaster wall (0px at anchor -> +5.5..8px at harness)
 * 2. Warm hemp / matte slate-charcoal braided climbing cord (~1.4px core + diagonal skylight twist highlights)
 * 3. Anchor hardware (brushed-steel piton/carabiner with glint, or clove-hitch wrap on `[data-wax-nail]`)
 * 4. Short hanging brake-line tail below the caretaker's descender
 */
export function renderRappelRig(
	ctx: CanvasRenderingContext2D,
	rig: RappelRig,
	sx: number,
	sy: number,
	scale = 1
): void {
	if (rig.state === 'done' || rig.nodes.length < 2) return;

	const samples = sampleRopeCurve(rig.nodes, sx, sy);
	if (samples.length < 2) return;

	const totalLen = samples[samples.length - 1].s || 1;
	const isRecoiling = rig.state === 'recoiling';
	const recoilFade = isRecoiling ? Math.max(0, 1 - rig.stateTime / RECOIL_DURATION) : 1;
	const anchorAlpha =
		rig.state === 'anchoring'
			? Math.min(1, rig.stateTime / (ANCHOR_DURATION * 0.65))
			: recoilFade;

	if (recoilFade <= 0.02) return;

	ctx.save();
	ctx.globalAlpha = recoilFade * 0.85;

	// 1. Height-aware detached rope cast shadow on the alabaster wall
	//    Starts at 0px offset right at the wall anchor (u=0) and widens smoothly to +6px down-right at harness (u=1)
	const maxOffX = (isRecoiling ? 4.0 : 5.8) * scale;
	const maxOffY = (isRecoiling ? 4.8 : 6.8) * scale;

	const shadowPasses = [
		{ width: 2.8 * scale, alpha: 0.038 * recoilFade, mult: 1.06 },
		{ width: 1.55 * scale, alpha: 0.07 * recoilFade, mult: 0.98 },
	];

	ctx.lineCap = 'round';
	ctx.lineJoin = 'round';
	for (const pass of shadowPasses) {
		ctx.beginPath();
		for (let i = 0; i < samples.length; i++) {
			const pt = samples[i];
			const u = pt.s / totalLen;
			const lift = isRecoiling ? 0.35 + u * 0.45 : Math.pow(u, 0.82);
			const ox = pt.x + maxOffX * lift * pass.mult;
			const oy = pt.y + maxOffY * lift * pass.mult;
			if (i === 0) ctx.moveTo(ox, oy);
			else ctx.lineTo(ox, oy);
		}
		ctx.strokeStyle = `rgba(20, 17, 14, ${pass.alpha.toFixed(3)})`;
		ctx.lineWidth = pass.width;
		ctx.stroke();
	}

	// 2. Braided climbing line core (warm hemp / matte slate-charcoal, delicate ~1.22px core)
	const coreW = 1.22 * scale;

	// Base dark shadow underside of cord
	ctx.beginPath();
	for (let i = 0; i < samples.length; i++) {
		const pt = samples[i];
		if (i === 0) ctx.moveTo(pt.x + 0.18 * scale, pt.y + 0.18 * scale);
		else ctx.lineTo(pt.x + 0.18 * scale, pt.y + 0.18 * scale);
	}
	ctx.strokeStyle = '#332E28';
	ctx.lineWidth = coreW + 0.25 * scale;
	ctx.stroke();

	// Main matte hemp-charcoal cord body
	ctx.beginPath();
	for (let i = 0; i < samples.length; i++) {
		const pt = samples[i];
		if (i === 0) ctx.moveTo(pt.x, pt.y);
		else ctx.lineTo(pt.x, pt.y);
	}
	ctx.strokeStyle = '#534B41';
	ctx.lineWidth = coreW;
	ctx.stroke();

	// Upper-left museum skylight edge highlight along the cord
	ctx.beginPath();
	for (let i = 0; i < samples.length; i++) {
		const pt = samples[i];
		if (i === 0) ctx.moveTo(pt.x - 0.28 * scale, pt.y - 0.25 * scale);
		else ctx.lineTo(pt.x - 0.28 * scale, pt.y - 0.25 * scale);
	}
	ctx.strokeStyle = 'rgba(174, 162, 144, 0.48)';
	ctx.lineWidth = 0.55 * scale;
	ctx.stroke();

	// Diagonal braided-twist highlights every ~3.4px along arc length
	const twistStep = 3.4 * scale;
	let nextTwistS = 2.0 * scale;
	ctx.strokeStyle = 'rgba(218, 208, 190, 0.52)';
	ctx.lineWidth = 0.52 * scale;
	ctx.beginPath();
	for (let i = 1; i < samples.length - 1; i++) {
		const pt = samples[i];
		if (pt.s >= nextTwistS) {
			nextTwistS = pt.s + twistStep;
			const r = coreW * 0.42;
			// Diagonal strand crossing across the cord body
			ctx.moveTo(pt.x - pt.nx * r - pt.tx * 0.7 * scale, pt.y - pt.ny * r - pt.ty * 0.7 * scale);
			ctx.lineTo(pt.x + pt.nx * r + pt.tx * 0.7 * scale, pt.y + pt.ny * r + pt.ty * 0.7 * scale);
		}
	}
	ctx.stroke();

	// 3. Short trailing brake-line tail hanging softly beneath the descender when active
	if (!isRecoiling) {
		const last = samples[samples.length - 1];
		const tailLen = 9.5 * scale;
		const tailCurveX = last.x - rig.facing * 2.8 * scale + Math.sin(rig.swingAngle) * 4 * scale;
		const tailEndX = last.x - rig.facing * 1.6 * scale + Math.sin(rig.swingAngle) * 7 * scale;
		const tailEndY = last.y + tailLen;

		// Soft tail shadow
		ctx.beginPath();
		ctx.moveTo(last.x + maxOffX * 0.95, last.y + maxOffY * 0.95);
		ctx.quadraticCurveTo(
			tailCurveX + maxOffX * 0.98,
			last.y + tailLen * 0.52 + maxOffY * 0.98,
			tailEndX + maxOffX,
			tailEndY + maxOffY
		);
		ctx.strokeStyle = 'rgba(20, 17, 14, 0.08)';
		ctx.lineWidth = 1.6 * scale;
		ctx.stroke();

		// Hanging tail cord
		ctx.beginPath();
		ctx.moveTo(last.x, last.y);
		ctx.quadraticCurveTo(tailCurveX, last.y + tailLen * 0.52, tailEndX, tailEndY);
		ctx.strokeStyle = '#4B443B';
		ctx.lineWidth = 1.15 * scale;
		ctx.stroke();
	}

	// 4. Anchor hardware at the wall/ledge point (hidden once snapped free in 'recoiling')
	if (!isRecoiling && anchorAlpha > 0.05) {
		const ax = rig.anchor.x - sx;
		const ay = rig.anchor.y - sy;
		drawAnchorHardware(ctx, ax, ay, rig.anchor.kind === 'wall_nail', scale, anchorAlpha, rig.state === 'anchoring');
	}

	ctx.restore();
}

function drawAnchorHardware(
	ctx: CanvasRenderingContext2D,
	ax: number,
	ay: number,
	isWallNail: boolean,
	scale: number,
	alpha: number,
	isAnchoring: boolean
): void {
	ctx.save();
	ctx.translate(ax, ay);
	ctx.scale(scale, scale);
	ctx.globalAlpha *= alpha;

	if (isWallNail) {
		// Clean clove-hitch hemp wrap snug around the rusted steel wall nail
		ctx.fillStyle = 'rgba(18, 15, 12, 0.24)';
		ctx.beginPath();
		ctx.ellipse(1.1, 1.3, 3.2, 2.2, 0.25, 0, Math.PI * 2);
		ctx.fill();

		ctx.lineCap = 'round';
		ctx.strokeStyle = '#38322B';
		ctx.lineWidth = 2.0;
		ctx.beginPath();
		ctx.moveTo(-2.3, -1.6);
		ctx.lineTo(2.2, 1.8);
		ctx.moveTo(2.1, -1.5);
		ctx.lineTo(-2.1, 1.9);
		ctx.stroke();

		ctx.strokeStyle = '#746B5D';
		ctx.lineWidth = 1.15;
		ctx.beginPath();
		ctx.moveTo(-2.1, -1.5);
		ctx.lineTo(1.9, 1.5);
		ctx.stroke();

		// Tiny upper-left fiber glint
		ctx.fillStyle = 'rgba(235, 226, 208, 0.65)';
		ctx.beginPath();
		ctx.arc(-0.8, -0.9, 0.55, 0, Math.PI * 2);
		ctx.fill();
	} else {
		// Tiny brushed-steel piton & carabiner seated cleanly on the ledge lip
		// Micro contact shadow on the ledge lip
		ctx.fillStyle = 'rgba(18, 15, 12, 0.26)';
		ctx.beginPath();
		ctx.ellipse(0.9, 1.2, 3.1, 1.2, 0, 0, Math.PI * 2);
		ctx.fill();

		// Dark steel piton head seated into the lip
		ctx.fillStyle = '#3D3A36';
		ctx.beginPath();
		ctx.roundRect(-2.1, -1.4, 4.2, 2.1, 0.65);
		ctx.fill();

		// Brushed aluminum carabiner eye hanging cleanly from piton
		ctx.strokeStyle = '#7D7971';
		ctx.lineWidth = 1.05;
		ctx.beginPath();
		ctx.ellipse(0, 1.55, 1.65, 2.25, 0, 0, Math.PI * 2);
		ctx.stroke();

		// Crisp upper-left skylight metallic glint
		ctx.fillStyle = isAnchoring ? 'rgba(255, 252, 244, 0.95)' : 'rgba(244, 240, 230, 0.85)';
		ctx.beginPath();
		ctx.ellipse(-0.95, -0.75, 0.9, 0.42, -0.25, 0, Math.PI * 2);
		ctx.fill();

		ctx.fillStyle = 'rgba(242, 238, 228, 0.78)';
		ctx.beginPath();
		ctx.arc(-0.8, 0.8, 0.42, 0, Math.PI * 2);
		ctx.fill();
	}

	ctx.restore();
}

/**
 * Render the caretaker's matte webbing waist harness & tiny metallic figure-8/belay descender
 * right over their waist in local scaled figure space (called inside `drawMiniaturePerson`).
 */
export function drawRappelHarness(
	ctx: CanvasRenderingContext2D,
	hipX: number,
	hipY: number,
	torsoAngle: number,
	facing: -1 | 1
): void {
	ctx.save();
	ctx.translate(hipX, hipY);
	ctx.rotate(torsoAngle);

	// Matte slate-charcoal webbing waist belt wrapping snugly around coat waist
	ctx.fillStyle = '#262421';
	ctx.beginPath();
	ctx.roundRect(-3.65, -2.15, 7.3, 1.55, 0.45);
	ctx.fill();

	// Subtle upper-left skylight bevel on webbing strap
	ctx.fillStyle = 'rgba(138, 130, 118, 0.45)';
	ctx.fillRect(-3.4, -2.05, 6.8, 0.42);

	// Subtle thigh-loop webbing hints
	ctx.strokeStyle = 'rgba(34, 31, 28, 0.78)';
	ctx.lineWidth = 0.85;
	ctx.beginPath();
	ctx.moveTo(-2.1, -0.8);
	ctx.lineTo(-1.7, 1.6);
	ctx.moveTo(2.1, -0.8);
	ctx.lineTo(1.7, 1.6);
	ctx.stroke();

	// Tiny brushed-steel figure-8 / belay descender glint at the front waist tie-in
	const dx = facing * 2.55;
	const dy = -1.45;
	ctx.strokeStyle = '#8F8A82';
	ctx.lineWidth = 0.82;
	ctx.beginPath();
	ctx.arc(dx, dy, 1.05, 0, Math.PI * 2);
	ctx.stroke();

	ctx.fillStyle = 'rgba(250, 246, 236, 0.9)';
	ctx.beginPath();
	ctx.arc(dx - 0.35, dy - 0.35, 0.38, 0, Math.PI * 2);
	ctx.fill();

	ctx.restore();
}
