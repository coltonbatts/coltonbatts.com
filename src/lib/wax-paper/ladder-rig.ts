export type LadderLifecycleState = 'planting' | 'propped' | 'folding' | 'done';

export interface LadderRigOptions {
	baseX: number;
	baseY: number;
	topY: number;
	leanDir: -1 | 1;
	baseLedgeId?: string | null;
	targetLedgeId?: string | null;
	scale?: number;
}

export interface LadderPoint {
	x: number;
	y: number;
	frac: number;
}

export interface LadderRungPosition {
	index: number;
	x: number;
	y: number;
	leftX: number;
	leftY: number;
	rightX: number;
	rightY: number;
	frac: number;
}

export const LADDER_RAIL_SPACING = 8.4;
export const LADDER_RAIL_THICKNESS = 1.9;
export const LADDER_RUNG_SPACING = 9.5;
export const LADDER_MIN_LENGTH = 52;
export const LADDER_MAX_LENGTH = 245;
export const LADDER_FOLDED_LENGTH = 22;

const PLANT_DURATION = 0.22;
const FOLD_DURATION = 0.2;
// Realistic ~77.5° studio extension ladder lean angle, capping horizontal run on tall extensions
// so multi-section studio ladders stay sleek and gallery-proportioned.
const LEAN_RAD = (77.5 * Math.PI) / 180;
const LEAN_COS = Math.cos(LEAN_RAD);
const LEAN_SIN = Math.sin(LEAN_RAD);
const MAX_LEAN_RUN = 30;

const FLEX_STIFFNESS = 195;
const FLEX_DAMPING = 13.8;
const MAX_FLEX_OFFSET = 4.2;

/**
 * Physical Miniature Archival Beechwood Studio Extension Ladder (`LadderRig`)
 * for Phase 4 upward wall climbing.
 *
 * Encapsulates:
 * - Smooth telescoping extension (`currentLength` -> `targetLength`, 54px..310px)
 * - Realistic 77.5° lean geometry with discrete horizontal rungs every 9.5px
 * - Damped wood flex/sway spring (`flexOffset`, `flexVel`) that shudders when climbed,
 *   scrubbed on, or hit by a Wash water cascade
 * - Crisp lifecycle states: `'planting'` (0.22s) -> `'propped'` -> `'folding'` (0.20s) -> `'done'`
 */
export class LadderRig {
	public baseX: number;
	public baseY: number;
	public leanDir: -1 | 1;
	public baseLedgeId: string | null;
	public targetLedgeId: string | null;
	public scale: number;

	public state: LadderLifecycleState = 'planting';
	public stateTime = 0;
	public currentLength = LADDER_FOLDED_LENGTH;
	public targetLength: number;

	public flexOffset = 0;
	public flexVel = 0;
	public splashBraceTimer = 0;

	/** Whether folding retracts down to base ledge or pulls up to upper ledge */
	public foldAnchor: 'base' | 'top' = 'base';
	private foldStartLength = LADDER_MIN_LENGTH;
	private foldFixedTopX = 0;
	private foldFixedTopY = 0;

	constructor(options: LadderRigOptions) {
		this.baseX = options.baseX;
		this.baseY = options.baseY;
		this.leanDir = options.leanDir;
		this.baseLedgeId = options.baseLedgeId ?? null;
		this.targetLedgeId = options.targetLedgeId ?? null;
		this.scale = options.scale ?? 1;

		const desiredRise = Math.max(40, options.baseY - options.topY);
		this.targetLength = Math.max(
			LADDER_MIN_LENGTH,
			Math.min(LADDER_MAX_LENGTH, desiredRise / LEAN_SIN)
		);
		this.currentLength = LADDER_FOLDED_LENGTH;
	}

	/** Horizontal displacement from base to top at full `currentLength` */
	private computeLeanRun(len: number): number {
		return Math.min(MAX_LEAN_RUN, len * LEAN_COS);
	}

	/** Vertical rise from base to top at full `currentLength` */
	private computeRise(len: number): number {
		const run = this.computeLeanRun(len);
		return Math.sqrt(Math.max(16, len * len - run * run));
	}

	/** Horizontal displacement from base to top at full `currentLength` */
	public get topX(): number {
		if (this.state === 'folding' && this.foldAnchor === 'top') {
			return this.foldFixedTopX;
		}
		return this.baseX + this.leanDir * this.computeLeanRun(this.currentLength);
	}

	/** Vertical document Y of the top rail tips */
	public get topY(): number {
		if (this.state === 'folding' && this.foldAnchor === 'top') {
			return this.foldFixedTopY;
		}
		return this.baseY - this.computeRise(this.currentLength);
	}

	/** Live effective base X (moves upward when pulling ladder up onto an upper ledge) */
	public get effectiveBaseX(): number {
		if (this.state === 'folding' && this.foldAnchor === 'top') {
			return this.foldFixedTopX - this.leanDir * this.computeLeanRun(this.currentLength);
		}
		return this.baseX;
	}

	/** Live effective base Y (moves upward when pulling ladder up onto an upper ledge) */
	public get effectiveBaseY(): number {
		if (this.state === 'folding' && this.foldAnchor === 'top') {
			return this.foldFixedTopY + this.computeRise(this.currentLength);
		}
		return this.baseY;
	}

	/** Keep base synced when scrolling moves dynamic ledges (`viewport_floor` / `header_lip`) */
	public updateBasePosition(baseX: number, baseY: number): void {
		if (this.state === 'folding' || this.state === 'done') return;
		this.baseX = baseX;
		this.baseY = baseY;
	}

	/** Smoothly telescope the ladder taller/shorter if mid-wall work shifts vertically */
	public setTargetTopY(desiredTopY: number): void {
		if (this.state === 'folding' || this.state === 'done') return;
		const desiredRise = Math.max(40, this.baseY - desiredTopY);
		this.targetLength = Math.max(
			LADDER_MIN_LENGTH,
			Math.min(LADDER_MAX_LENGTH, desiredRise / LEAN_SIN)
		);
	}

	/** Inject damped wood flex impulse (climbing step, scrubbing push, or Wash water cascade) */
	public applyFlexImpulse(impulse: number, fromWaterSplash = false): void {
		if (this.state === 'done') return;
		this.flexVel = Math.max(-75, Math.min(75, this.flexVel + impulse));
		if (fromWaterSplash) {
			this.splashBraceTimer = Math.max(this.splashBraceTimer, 0.36);
		}
	}

	/** Begin crisp 0.20s retraction & fold onto the caretaker's shoulder */
	public beginFolding(anchor: 'base' | 'top' = 'base'): void {
		if (this.state === 'folding' || this.state === 'done') return;
		this.foldAnchor = anchor;
		this.foldStartLength = this.currentLength;
		this.foldFixedTopX = this.baseX + this.leanDir * this.computeLeanRun(this.currentLength);
		this.foldFixedTopY = this.baseY - this.computeRise(this.currentLength);
		this.state = 'folding';
		this.stateTime = 0;
	}

	/** Number of discrete horizontal rungs currently visible along the rails */
	public getRungCount(): number {
		return Math.max(2, Math.floor((this.currentLength - 6) / LADDER_RUNG_SPACING));
	}

	/** Map a desired document Y along the ladder to a normalized height fraction `[0, 1]` */
	public getHeightFracForY(docY: number): number {
		const rise = Math.max(10, this.computeRise(this.currentLength));
		return Math.max(0, Math.min(1, (this.effectiveBaseY - docY) / rise));
	}

	/**
	 * World point along the centerline of the ladder at `heightFrac` (`0` = base feet, `1` = top tips),
	 * including the live physical bow (`flexOffset * sin(pi * u)`).
	 */
	public getPointAlongLadder(heightFrac: number): LadderPoint {
		const u = Math.max(0, Math.min(1, heightFrac));
		const bx = this.effectiveBaseX;
		const by = this.effectiveBaseY;
		const tx = this.topX;
		const ty = this.topY;
		const bow = Math.sin(u * Math.PI) * this.flexOffset;
		// Perpendicular to ladder axis (leans horizontally as wood bows)
		const nx = LEAN_SIN;
		const ny = this.leanDir * LEAN_COS * 0.25;
		return {
			x: bx + (tx - bx) * u + nx * bow,
			y: by + (ty - by) * u + ny * bow,
			frac: u,
		};
	}

	/** Exact world coordinates of rung `rungIndex` (0-based from bottom) and both rail joints */
	public getRungPosition(rungIndex: number): LadderRungPosition {
		const count = this.getRungCount();
		const idx = Math.max(0, Math.min(count - 1, rungIndex));
		const distFromBase = 7.5 + idx * LADDER_RUNG_SPACING;
		const frac = Math.max(0.05, Math.min(0.95, distFromBase / Math.max(12, this.currentLength)));
		const center = this.getPointAlongLadder(frac);
		const halfSpan = (LADDER_RAIL_SPACING * 0.5) * this.scale;
		return {
			index: idx,
			x: center.x,
			y: center.y,
			leftX: center.x - halfSpan,
			leftY: center.y,
			rightX: center.x + halfSpan,
			rightY: center.y,
			frac,
		};
	}

	/** Advance ladder lifecycle, telescoping extension, and damped flex spring */
	public step(dt: number): LadderLifecycleState {
		const safeDt = Math.min(0.032, Math.max(0.004, dt));
		this.stateTime += safeDt;

		if (this.splashBraceTimer > 0) {
			this.splashBraceTimer = Math.max(0, this.splashBraceTimer - safeDt);
		}

		// Step damped physical wood-flex spring
		const accel = -FLEX_STIFFNESS * this.flexOffset - FLEX_DAMPING * this.flexVel;
		this.flexVel += accel * safeDt;
		this.flexOffset += this.flexVel * safeDt;
		if (Math.abs(this.flexOffset) > MAX_FLEX_OFFSET) {
			this.flexOffset = Math.sign(this.flexOffset) * MAX_FLEX_OFFSET;
			this.flexVel *= -0.35;
		}
		if (Math.abs(this.flexOffset) < 0.008 && Math.abs(this.flexVel) < 0.05) {
			this.flexOffset = 0;
			this.flexVel = 0;
		}

		if (this.state === 'done') return 'done';

		if (this.state === 'planting') {
			const p = Math.min(1, this.stateTime / PLANT_DURATION);
			// Crisp cubic ease-out telescoping extension onto the gallery wall
			const eased = 1 - Math.pow(1 - p, 3);
			this.currentLength =
				LADDER_FOLDED_LENGTH + (this.targetLength - LADDER_FOLDED_LENGTH) * eased;
			if (p >= 1) {
				this.currentLength = this.targetLength;
				this.state = 'propped';
				this.stateTime = 0;
				// Subtle settling shudder when top tips kiss the alabaster wall!
				this.applyFlexImpulse(this.leanDir * 14, false);
			}
			return this.state;
		}

		if (this.state === 'propped') {
			// Smoothly telescope if targetLength changed mid-climb
			const diff = this.targetLength - this.currentLength;
			if (Math.abs(diff) > 0.4) {
				this.currentLength += diff * Math.min(1, safeDt * 12);
			} else {
				this.currentLength = this.targetLength;
			}
			return 'propped';
		}

		if (this.state === 'folding') {
			const p = Math.min(1, this.stateTime / FOLD_DURATION);
			const eased = p * p * (3 - 2 * p);
			this.currentLength =
				this.foldStartLength + (LADDER_FOLDED_LENGTH - this.foldStartLength) * eased;
			if (p >= 1) {
				this.currentLength = LADDER_FOLDED_LENGTH;
				this.state = 'done';
			}
			return this.state;
		}

		return this.state;
	}
}

/* ============================================================================
 * HIGH-DPI ARCHIVAL BEECHWOOD LADDER & 3D RAKING SKYLIGHT SHADOW RENDERER
 * Zero per-frame CanvasGradient allocations — pure precomputed wood & shadow
 * RGB strokes/fills for microseconds-per-frame 60fps performance.
 * ============================================================================ */

const WOOD_OUTLINE = '#5A3E22';
const WOOD_SHADE = '#7D5A34';
const WOOD_LIT = '#B88852';
const WOOD_HIGHLIGHT = '#E6CBA2';
const RUNG_TOP = '#AD804B';
const RUNG_UNDERSIDE = '#5E4224';
const RUBBER_FOOT = '#1F1C19';
const BRASS_RIVET = '#D4AF5A';
const BRASS_GLINT = '#F2DC9B';

/**
 * Render a live planting, propped, or folding `LadderRig` in viewport coordinates:
 * 1. Perspective-accurate 3D raking skylight shadow onto the alabaster wall
 *    (0px offset at wall-touching top -> +10..12px down-right at base, with individual rung shadows)
 * 2. Tight dark rubber-foot contact AO where the ladder meets the base ledge/floor
 * 3. Oiled archival beechwood rails, discrete rungs, brass rung-pin rivets, and rubber end-caps
 */
export function renderLadderRig(
	ctx: CanvasRenderingContext2D,
	rig: LadderRig,
	sx: number,
	sy: number
): void {
	if (rig.state === 'done') return;

	const s = rig.scale;
	const isPlanting = rig.state === 'planting';
	const isFolding = rig.state === 'folding';
	const plantP = isPlanting ? Math.min(1, rig.stateTime / PLANT_DURATION) : 1;
	const foldFade = isFolding ? Math.max(0, 1 - rig.stateTime / FOLD_DURATION) : 1;
	if (foldFade <= 0.02) return;

	const bx = rig.effectiveBaseX - sx;
	const by = rig.effectiveBaseY - sy;
	const tx = rig.topX - sx;
	const ty = rig.topY - sy;

	// Quick viewport cull
	const viewW = ctx.canvas.width;
	const viewH = ctx.canvas.height;
	const minX = Math.min(bx, tx) - 28;
	const maxX = Math.max(bx, tx) + 28;
	const minY = Math.min(by, ty) - 28;
	const maxY = Math.max(by, ty) + 28;
	if (maxX < 0 || minX > viewW || maxY < 0 || minY > viewH) return;

	const halfRail = (LADDER_RAIL_SPACING * 0.5) * s;
	const railW = LADDER_RAIL_THICKNESS * s;

	// Midpoint bow for quadratic curve of each rail
	const midPt = rig.getPointAlongLadder(0.5);
	const mx = midPt.x - sx;
	const my = midPt.y - sy;
	// Control point so quadratic Bezier passes through (mx, my) at t=0.5
	const ctrlX = 2 * mx - 0.5 * (bx + tx);
	const ctrlY = 2 * my - 0.5 * (by + ty);

	// 1. Perspective-accurate 3D raking skylight shadow onto the alabaster wall
	//    Top rests flush on wall (offset -> ~0px); base stands off wall (offset -> +10.5px X, +12.2px Y)
	const baseShadowX = (10.5 + (1 - plantP) * 2.0) * s;
	const baseShadowY = (12.0 + (1 - plantP) * 2.0) * s;
	const topShadowX = 0.35 * s;
	const topShadowY = 0.45 * s;

	const rungCount = rig.getRungCount();

	ctx.save();
	ctx.globalAlpha = foldFade * 0.9;
	ctx.lineCap = 'round';
	ctx.lineJoin = 'round';

	// Penumbra + core shadow passes for both rails (subtle so ladders sit quietly in the gallery space)
	const shadowPasses = [
		{ extraW: 2.0 * s, alpha: 0.05 * foldFade, shift: 1.06 },
		{ extraW: 0.55 * s, alpha: 0.1 * foldFade, shift: 0.98 },
	];

	for (const pass of shadowPasses) {
		const pBx = bx + baseShadowX * pass.shift;
		const pBy = by + baseShadowY * pass.shift;
		const pTx = tx + topShadowX * pass.shift;
		const pTy = ty + topShadowY * pass.shift;
		const pCx = ctrlX + (baseShadowX + topShadowX) * 0.5 * pass.shift;
		const pCy = ctrlY + (baseShadowY + topShadowY) * 0.5 * pass.shift;

		ctx.strokeStyle = `rgba(22, 18, 14, ${pass.alpha.toFixed(3)})`;
		ctx.lineWidth = railW + pass.extraW;
		ctx.beginPath();
		// Left rail shadow
		ctx.moveTo(pBx - halfRail, pBy);
		ctx.quadraticCurveTo(pCx - halfRail, pCy, pTx - halfRail, pTy);
		// Right rail shadow
		ctx.moveTo(pBx + halfRail, pBy);
		ctx.quadraticCurveTo(pCx + halfRail, pCy, pTx + halfRail, pTy);
		ctx.stroke();
	}

	// Individual diagonal rung shadows projected across the alabaster wall between shadowed rails
	ctx.strokeStyle = `rgba(22, 18, 14, ${(0.09 * foldFade).toFixed(3)})`;
	ctx.lineWidth = 1.55 * s;
	ctx.beginPath();
	for (let i = 0; i < rungCount; i++) {
		const r = rig.getRungPosition(i);
		const offScale = 1 - r.frac; // 1 at base -> 0 at top
		const rox = topShadowX + (baseShadowX - topShadowX) * offScale;
		const roy = topShadowY + (baseShadowY - topShadowY) * offScale;
		const rxL = r.leftX - sx + rox;
		const ryL = r.leftY - sy + roy;
		const rxR = r.rightX - sx + rox;
		const ryR = r.rightY - sy + roy;
		ctx.moveTo(rxL, ryL);
		ctx.lineTo(rxR, ryR);
	}
	ctx.stroke();

	// 2. Tight dark rubber-foot contact AO where the ladder meets the base ledge/floor
	if (!(isFolding && rig.foldAnchor === 'top')) {
		const aoAlpha = 0.38 * plantP * foldFade;
		ctx.fillStyle = `rgba(18, 15, 12, ${aoAlpha.toFixed(3)})`;
		ctx.beginPath();
		ctx.ellipse(bx - halfRail + 0.5 * s, by + 0.6 * s, 2.6 * s, 1.0 * s, 0, 0, Math.PI * 2);
		ctx.ellipse(bx + halfRail + 0.5 * s, by + 0.6 * s, 2.6 * s, 1.0 * s, 0, 0, Math.PI * 2);
		ctx.fill();
	}

	// 3. Discrete horizontal beechwood rungs (shaded underside + warm lit top face)
	// Underside shade pass
	ctx.strokeStyle = RUNG_UNDERSIDE;
	ctx.lineWidth = 1.95 * s;
	ctx.beginPath();
	for (let i = 0; i < rungCount; i++) {
		const r = rig.getRungPosition(i);
		const rxL = r.leftX - sx;
		const rxR = r.rightX - sx;
		const ry = r.y - sy + 0.42 * s;
		ctx.moveTo(rxL, ry);
		ctx.lineTo(rxR, ry);
	}
	ctx.stroke();

	// Warm oiled beechwood rung top face
	ctx.strokeStyle = RUNG_TOP;
	ctx.lineWidth = 1.35 * s;
	ctx.beginPath();
	for (let i = 0; i < rungCount; i++) {
		const r = rig.getRungPosition(i);
		const rxL = r.leftX - sx;
		const rxR = r.rightX - sx;
		const ry = r.y - sy - 0.1 * s;
		ctx.moveTo(rxL, ry);
		ctx.lineTo(rxR, ry);
	}
	ctx.stroke();

	// 4. Parallel archival beechwood side rails (deep edge -> shaded flank -> lit face -> skylight rim)
	// Crisp dark timber outer edge for instant silhouette clarity on light alabaster paper
	ctx.strokeStyle = WOOD_OUTLINE;
	ctx.lineWidth = railW + 0.85 * s;
	ctx.beginPath();
	ctx.moveTo(bx - halfRail + 0.25 * s, by + 0.2 * s);
	ctx.quadraticCurveTo(ctrlX - halfRail + 0.25 * s, ctrlY + 0.2 * s, tx - halfRail + 0.25 * s, ty + 0.2 * s);
	ctx.moveTo(bx + halfRail + 0.25 * s, by + 0.2 * s);
	ctx.quadraticCurveTo(ctrlX + halfRail + 0.25 * s, ctrlY + 0.2 * s, tx + halfRail + 0.25 * s, ty + 0.2 * s);
	ctx.stroke();

	// Shaded flank (down-right)
	ctx.strokeStyle = WOOD_SHADE;
	ctx.lineWidth = railW + 0.32 * s;
	ctx.beginPath();
	ctx.moveTo(bx - halfRail + 0.18 * s, by + 0.14 * s);
	ctx.quadraticCurveTo(ctrlX - halfRail + 0.18 * s, ctrlY + 0.14 * s, tx - halfRail + 0.18 * s, ty + 0.14 * s);
	ctx.moveTo(bx + halfRail + 0.18 * s, by + 0.14 * s);
	ctx.quadraticCurveTo(ctrlX + halfRail + 0.18 * s, ctrlY + 0.14 * s, tx + halfRail + 0.18 * s, ty + 0.14 * s);
	ctx.stroke();

	// Lit beechwood body
	ctx.strokeStyle = WOOD_LIT;
	ctx.lineWidth = railW;
	ctx.beginPath();
	ctx.moveTo(bx - halfRail, by);
	ctx.quadraticCurveTo(ctrlX - halfRail, ctrlY, tx - halfRail, ty);
	ctx.moveTo(bx + halfRail, by);
	ctx.quadraticCurveTo(ctrlX + halfRail, ctrlY, tx + halfRail, ty);
	ctx.stroke();

	// Crisp upper-left skylight wood bevel highlight
	ctx.strokeStyle = WOOD_HIGHLIGHT;
	ctx.lineWidth = 0.65 * s;
	ctx.beginPath();
	ctx.moveTo(bx - halfRail - 0.52 * s, by - 0.22 * s);
	ctx.quadraticCurveTo(ctrlX - halfRail - 0.52 * s, ctrlY - 0.22 * s, tx - halfRail - 0.52 * s, ty - 0.22 * s);
	ctx.moveTo(bx + halfRail - 0.52 * s, by - 0.22 * s);
	ctx.quadraticCurveTo(ctrlX + halfRail - 0.52 * s, ctrlY - 0.22 * s, tx + halfRail - 0.52 * s, ty - 0.22 * s);
	ctx.stroke();

	// 5. Tiny brass rung-pin rivets along both side rails
	ctx.fillStyle = BRASS_RIVET;
	const rivetR = 0.46 * s;
	ctx.beginPath();
	for (let i = 0; i < rungCount; i++) {
		const r = rig.getRungPosition(i);
		const ry = r.y - sy;
		ctx.moveTo(r.leftX - sx + rivetR, ry);
		ctx.arc(r.leftX - sx, ry, rivetR, 0, Math.PI * 2);
		ctx.moveTo(r.rightX - sx + rivetR, ry);
		ctx.arc(r.rightX - sx, ry, rivetR, 0, Math.PI * 2);
	}
	ctx.fill();

	// Subtle brass telescoping latch collars when extended beyond 95px
	if (rig.currentLength > 95) {
		const latchPt = rig.getPointAlongLadder(0.52);
		const lx = latchPt.x - sx;
		const ly = latchPt.y - sy;
		ctx.fillStyle = BRASS_RIVET;
		ctx.fillRect(lx - halfRail - 0.9 * s, ly - 1.1 * s, 1.8 * s, 2.2 * s);
		ctx.fillRect(lx + halfRail - 0.9 * s, ly - 1.1 * s, 1.8 * s, 2.2 * s);
		ctx.fillStyle = BRASS_GLINT;
		ctx.fillRect(lx - halfRail - 0.7 * s, ly - 0.9 * s, 0.7 * s, 0.8 * s);
		ctx.fillRect(lx + halfRail - 0.7 * s, ly - 0.9 * s, 0.7 * s, 0.8 * s);
	}

	// 6. Subtle dark rubber feet at the base & felt/rubber wall bumpers at top tips
	ctx.fillStyle = RUBBER_FOOT;
	ctx.beginPath();
	ctx.roundRect(bx - halfRail - 1.05 * s, by - 1.8 * s, 2.1 * s, 2.2 * s, 0.5 * s);
	ctx.roundRect(bx + halfRail - 1.05 * s, by - 1.8 * s, 2.1 * s, 2.2 * s, 0.5 * s);
	// Top protective wall bumpers
	ctx.roundRect(tx - halfRail - 0.85 * s, ty - 0.6 * s, 1.7 * s, 1.45 * s, 0.45 * s);
	ctx.roundRect(tx + halfRail - 0.85 * s, ty - 0.6 * s, 1.7 * s, 1.45 * s, 0.45 * s);
	ctx.fill();

	ctx.restore();
}

/**
 * Render the compact folded wooden extension ladder (~22px long) resting diagonally
 * across a caretaker's back shoulder when walking to set up a ladder or carrying it away.
 * Called in local scaled figure space inside `drawMiniaturePerson`.
 */
export function drawCarriedLadder(
	ctx: CanvasRenderingContext2D,
	shoulderX: number,
	shoulderY: number,
	torsoAngle: number,
	facing: -1 | 1
): void {
	ctx.save();
	ctx.translate(shoulderX - facing * 1.1, shoulderY + 0.6);
	// Rest diagonally over the back shoulder (~38° tilt)
	ctx.rotate(torsoAngle - facing * 0.66);

	const halfLen = LADDER_FOLDED_LENGTH * 0.5;
	const railOff = 1.65;

	// Subtle cast shadow across the caretaker's coat back & shoulder
	ctx.strokeStyle = 'rgba(22, 18, 14, 0.22)';
	ctx.lineWidth = 4.6;
	ctx.lineCap = 'round';
	ctx.beginPath();
	ctx.moveTo(0.8, -halfLen + 1.1);
	ctx.lineTo(0.8, halfLen + 1.1);
	ctx.stroke();

	// Compact tucked horizontal rungs
	ctx.strokeStyle = RUNG_UNDERSIDE;
	ctx.lineWidth = 1.05;
	ctx.beginPath();
	for (let y = -halfLen + 3.2; y <= halfLen - 2.6; y += 4.2) {
		ctx.moveTo(-railOff, y);
		ctx.lineTo(railOff, y);
	}
	ctx.stroke();

	// Two slim folded archival beechwood side rails
	ctx.strokeStyle = WOOD_SHADE;
	ctx.lineWidth = 1.35;
	ctx.beginPath();
	ctx.moveTo(-railOff + 0.2, -halfLen);
	ctx.lineTo(-railOff + 0.2, halfLen);
	ctx.moveTo(railOff + 0.2, -halfLen);
	ctx.lineTo(railOff + 0.2, halfLen);
	ctx.stroke();

	ctx.strokeStyle = WOOD_LIT;
	ctx.lineWidth = 1.05;
	ctx.beginPath();
	ctx.moveTo(-railOff, -halfLen);
	ctx.lineTo(-railOff, halfLen);
	ctx.moveTo(railOff, -halfLen);
	ctx.lineTo(railOff, halfLen);
	ctx.stroke();

	// Upper-left skylight glint along front rail
	ctx.strokeStyle = WOOD_HIGHLIGHT;
	ctx.lineWidth = 0.38;
	ctx.beginPath();
	ctx.moveTo(-railOff - 0.3, -halfLen + 0.5);
	ctx.lineTo(-railOff - 0.3, halfLen - 0.5);
	ctx.stroke();

	// Tiny brass rung rivets
	ctx.fillStyle = BRASS_RIVET;
	for (let y = -halfLen + 3.2; y <= halfLen - 2.6; y += 4.2) {
		ctx.fillRect(-railOff - 0.3, y - 0.3, 0.6, 0.6);
		ctx.fillRect(railOff - 0.3, y - 0.3, 0.6, 0.6);
	}

	// Dark rubber end-caps at both ends of the folded ladder
	ctx.fillStyle = RUBBER_FOOT;
	ctx.fillRect(-railOff - 0.65, -halfLen - 0.5, 1.3, 1.35);
	ctx.fillRect(railOff - 0.65, -halfLen - 0.5, 1.3, 1.35);
	ctx.fillRect(-railOff - 0.65, halfLen - 0.85, 1.3, 1.35);
	ctx.fillRect(railOff - 0.65, halfLen - 0.85, 1.3, 1.35);

	ctx.restore();
}
