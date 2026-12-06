import type { RGB, RawPigmentStroke, WaxPaperEngine } from './engine';
import type { BeadPigmentTint, WaterSpillEngine } from './water-spill';

export interface PigmentMeltCallbacks {
	onDripBreakaway?: (intensity: number) => void;
	onDripCoalesce?: (intensity: number) => void;
	onTrickleTick?: () => void;
	onWetStrokeDrip?: () => void;
}

export interface CleanableDripPath {
	id: number;
	pigment: string;
	points: Array<{ dx: number; y: number }>;
	minY: number;
	maxY: number;
	eraseRadius: number;
}

interface StrokeMeltNode {
	dx: number;
	y: number;
	weight: number;
	density: number;
	soakProgress: number;
	haloStage: 0 | 1 | 2;
	dripSpawned: boolean;
	spawnThreshold: number;
	jitterX: number;
}

interface TrackedStroke {
	id: number;
	stickId: string;
	pigment: string;
	rgb: RGB;
	isLight: boolean;
	scattering: number;
	minY: number;
	maxY: number;
	nodes: StrokeMeltNode[];
}

interface DripTrailSegment {
	dx0: number;
	y0: number;
	dx1: number;
	y1: number;
	width: number;
	r: number;
	g: number;
	b: number;
	alpha: number;
	isLight: boolean;
}

interface PigmentDrip {
	id: number;
	sourceStrokeId: number | null;
	x: number;
	y: number;
	prevX: number;
	prevY: number;
	vx: number;
	vy: number;
	r: number;
	g: number;
	b: number;
	scattering: number;
	isLight: boolean;
	mass: number;
	initialMass: number;
	targetSwellMass: number;
	pigmentLoad: number;
	waterContent: number;
	radius: number;
	maxRadius: number;
	state: 'swelling' | 'running' | 'arrested';
	swellTime: number;
	breakawayThreshold: number;
	distanceTraveled: number;
	points: Array<{ dx: number; y: number }>;
	segments: DripTrailSegment[];
	minY: number;
	maxY: number;
	lastRecordedX: number;
	lastRecordedY: number;
	lastMixCheckDist: number;
	lastMixedStrokeId: number | null;
	noisePhase: number;
	pooledBeadStamped: boolean;
	pooledBeadRadius: number;
	pooledBeadAngle: number;
}

const SOAK_THRESHOLD = 0.22;
const MAX_ACTIVE_DRIPS = 42;
const MAX_TOTAL_DRIPS = 56;

function clamp(v: number, lo: number, hi: number): number {
	return v < lo ? lo : v > hi ? hi : v;
}

function rgbToHex(r: number, g: number, b: number): string {
	const hr = clamp(Math.round(r), 0, 255).toString(16).padStart(2, '0');
	const hg = clamp(Math.round(g), 0, 255).toString(16).padStart(2, '0');
	const hb = clamp(Math.round(b), 0, 255).toString(16).padStart(2, '0');
	return `#${hr}${hg}${hb}`;
}

function hashFloat(seed: number): number {
	let h = (seed ^ 0x9e3779b9) | 0;
	h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
	h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
	return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function pigmentScattering(rgb: RGB, isLight: boolean): number {
	if (isLight) return 2.65;
	const lum = (rgb.r * 0.299 + rgb.g * 0.587 + rgb.b * 0.114) / 255;
	if (lum > 0.55) return 1.32;
	if (lum < 0.22) return 0.86;
	return 1.0;
}

/**
 * Kubelka-Munk-inspired subtractive pigment mixing so wet-into-wet watercolor runs
 * produce authentic artist blends:
 * - Yellow Ochre + Prussian Cobalt -> earthy verdigris green
 * - Safelight Red + Prussian Cobalt -> deep bruised violet
 * - Safelight Red + Yellow Ochre -> warm burnt orange
 * - Chalk White (high scattering) -> luminous milky pastel tint
 */
function mixPigmentsSubtractive(
	c1: RGB,
	s1: number,
	w1: number,
	c2: RGB,
	s2: number,
	w2: number
): { rgb: RGB; scattering: number; isLight: boolean } {
	const total = Math.max(0.0001, w1 + w2);
	const a = w1 / total;
	const b = w2 / total;

	const mixChannel = (v1: number, v2: number): number => {
		const r1 = Math.pow(clamp(v1 / 255, 0.028, 0.985), 2.15);
		const r2 = Math.pow(clamp(v2 / 255, 0.028, 0.985), 2.15);
		const ks1 = ((1 - r1) * (1 - r1)) / (2 * r1);
		const ks2 = ((1 - r2) * (1 - r2)) / (2 * r2);

		const kMix = ks1 * s1 * a + ks2 * s2 * b;
		const sMix = s1 * a + s2 * b;
		const ks = kMix / Math.max(0.1, sMix);
		const ref = 1 + ks - Math.sqrt(ks * ks + 2 * ks);
		return clamp(Math.pow(clamp(ref, 0, 1), 1 / 2.15) * 255, 0, 255);
	};

	let r = mixChannel(c1.r, c2.r);
	let g = mixChannel(c1.g, c2.g);
	let bl = mixChannel(c1.b, c2.b);

	// Preserve violet transmittance when strong red & strong blue meet (prevents 3-band K-M from over-darkening to gray)
	const oneRedOtherBlue =
		(c1.r > c1.b + 55 && c2.b > c2.r + 35) || (c2.r > c2.b + 55 && c1.b > c1.r + 35);
	if (oneRedOtherBlue) {
		const balance = 1 - Math.abs(a - b);
		r = clamp(r + balance * 32, 0, 255);
		bl = clamp(bl + balance * 36, 0, 255);
		g = clamp(g * (1 - balance * 0.14), 0, 255);
	}

	const scattering = s1 * a + s2 * b;
	const lum = (r * 0.299 + g * 0.587 + bl * 0.114) / 255;
	return {
		rgb: { r, g, b: bl },
		scattering,
		isLight: lum > 0.72 || scattering > 1.85,
	};
}

/**
 * Real-physics watercolor-on-cockled-paper melt, gravity drip, and wet-into-wet
 * pigment mixing engine.
 *
 * - Strictly z:2: permanent trails, softened stroke halos, and final pooled teardrop
 *   beads paint directly into WaxPaperEngine's Retina document tiles; transient glossy
 *   swelling/sliding drop heads render on a lightweight canvas mounted inside `.wax-stage`.
 * - Live coupling: reads real-time wetness, 3D cockle heightField slopes, and cotton-rag
 *   fiber noise from WaterSpillEngine so strokes melt progressively as splash puddles
 *   reach them and drips snake down the exact buckled paper valleys on screen.
 * - 100% physically cleanable: every melted drip registers its center-relative polyline
 *   for GalleryCaretakers to physically scrub away. Sleeps cleanly to 0% idle CPU.
 */
export class PigmentMeltEngine {
	private readonly waxEngine: WaxPaperEngine;
	private readonly waterEngine: WaterSpillEngine;
	private readonly callbacks?: PigmentMeltCallbacks;
	private readonly liveCanvas: HTMLCanvasElement;
	private readonly liveCtx: CanvasRenderingContext2D | null;

	private readonly trackedStrokes = new Map<number, TrackedStroke>();
	private readonly drips: PigmentDrip[] = [];
	private nextDripId = 1;
	private rafId: number | null = null;
	private lastTs = 0;
	private viewW = 0;
	private viewH = 0;
	private dpr = 1;
	private reducedMotion = false;
	private lastWetTipDripX = -9999;
	private lastWetTipDripY = -9999;
	private lastWetTipAt = 0;
	private lastBeadMicroDripAt = 0;
	private lastTrickleAudioAt = 0;

	constructor(
		waxEngine: WaxPaperEngine,
		waterEngine: WaterSpillEngine,
		reducedMotion: boolean,
		callbacks?: PigmentMeltCallbacks
	) {
		this.waxEngine = waxEngine;
		this.waterEngine = waterEngine;
		this.reducedMotion = reducedMotion;
		this.callbacks = callbacks;

		// Lightweight transient live-bead canvas mounted strictly INSIDE `.wax-stage` (z: 2)
		// so glistening moving drip heads stay over photographs (z: 1) and under typography (z: 4).
		this.liveCanvas = document.createElement('canvas');
		this.liveCanvas.className = 'wax-melt-live';
		this.liveCanvas.hidden = true;
		this.liveCanvas.setAttribute('aria-hidden', 'true');
		this.liveCanvas.style.position = 'fixed';
		this.liveCanvas.style.inset = '0';
		this.liveCanvas.style.width = '100%';
		this.liveCanvas.style.height = '100%';
		this.liveCanvas.style.pointerEvents = 'none';
		this.liveCtx = this.liveCanvas.getContext('2d');
		this.waxEngine.getStageElement().appendChild(this.liveCanvas);

		window.addEventListener('resize', this.handleResize, { passive: true });
		window.addEventListener('scroll', this.handleScroll, { passive: true });
	}

	public setReducedMotion(reduced: boolean): void {
		this.reducedMotion = reduced;
		if (reduced) {
			this.arrestAllActiveDrips();
		}
	}

	/** Wake the melt simulation when Wash pours water onto the sheet */
	public notifyWaterPoured(): void {
		if (this.reducedMotion) return;
		this.syncTrackedStrokes();
		if (this.trackedStrokes.size > 0 || this.hasMovingDrips()) {
			this.wake();
		}
	}

	/**
	 * Apply a single calm static watercolor-softened state under prefers-reduced-motion: reduce
	 * (zero animated dripping loop; helpers still clean everything cleanly).
	 */
	public applyStaticReducedMotionWash(): void {
		this.syncTrackedStrokes();
		const cx = this.waxEngine.getStageCenterX();
		for (const stroke of this.trackedStrokes.values()) {
			for (let i = 0; i < stroke.nodes.length; i++) {
				const node = stroke.nodes[i];
				const px = cx + node.dx;
				const py = node.y;
				const wetness = this.waterEngine.sampleWetness(px, py);
				if (wetness <= SOAK_THRESHOLD) continue;

				if (node.haloStage < 2) {
					this.stampStrokeDissolutionHalo(px, py, stroke.rgb, stroke.isLight, node.weight, 1);
					this.stampStrokeDissolutionHalo(px, py + 2.5, stroke.rgb, stroke.isLight, node.weight, 2);
					node.haloStage = 2;
				}
				// Add a calm short static downward watercolor weep on every few nodes
				if (!node.dripSpawned && i % 3 === 0 && this.drips.length < 36) {
					node.dripSpawned = true;
					const len = 14 + node.density * 14 + hashFloat(stroke.id * 31 + i) * 14;
					const x0 = px + node.jitterX;
					const y0 = py + 3;
					const x1 = x0 + (hashFloat(stroke.id * 73 + i) - 0.5) * 9;
					const y1 = y0 + len;
					const width = 2.0 + node.weight * 1.6;
					const seg: DripTrailSegment = {
						dx0: x0 - cx,
						y0,
						dx1: x1 - cx,
						y1,
						width,
						r: stroke.rgb.r,
						g: stroke.rgb.g,
						b: stroke.rgb.b,
						alpha: stroke.isLight ? 0.44 : 0.34,
						isLight: stroke.isLight,
					};
					this.paintTrailSegmentOnTiles(x0, y0, x1, y1, width, stroke.rgb, seg.alpha, stroke.isLight);
					this.stampPooledTeardropOnTiles(x1, y1, width * 1.18, Math.atan2(y1 - y0, x1 - x0), stroke.rgb, stroke.isLight, 0.72);
					this.drips.push({
						id: this.nextDripId++,
						sourceStrokeId: stroke.id,
						x: x1,
						y: y1,
						prevX: x0,
						prevY: y0,
						vx: 0,
						vy: 0,
						r: stroke.rgb.r,
						g: stroke.rgb.g,
						b: stroke.rgb.b,
						scattering: stroke.scattering,
						isLight: stroke.isLight,
						mass: 0,
						initialMass: 0.6,
						targetSwellMass: 0.6,
						pigmentLoad: 0.6,
						waterContent: 0.5,
						radius: width * 1.18,
						maxRadius: width * 1.35,
						state: 'arrested',
						swellTime: 0,
						breakawayThreshold: 0,
						distanceTraveled: len,
						points: [
							{ dx: x0 - cx, y: y0 },
							{ dx: x1 - cx, y: y1 },
						],
						segments: [seg],
						minY: Math.min(y0, y1),
						maxY: Math.max(y0, y1),
						lastRecordedX: x1,
						lastRecordedY: y1,
						lastMixCheckDist: 0,
						lastMixedStrokeId: stroke.id,
						noisePhase: 0,
						pooledBeadStamped: true,
						pooledBeadRadius: width * 1.18,
						pooledBeadAngle: Math.atan2(y1 - y0, x1 - x0),
					});
				}
			}
		}
	}

	/**
	 * Drawing with a crayon while the sheet is still wet immediately feathers/blooms
	 * the stroke slightly and starts dripping right off the crayon tip!
	 */
	public onWetStrokePoint(stickId: string, pageX: number, pageY: number, weight = 0.82): void {
		const wetness = this.waterEngine.sampleWetness(pageX, pageY);
		if (wetness <= 0.2) return;

		const stick = this.waxEngine.getStickById(stickId);
		const rgb = this.waxEngine.getRgbById(stickId);
		if (!stick || stick.isEraser || !rgb) return;

		const isLight = Boolean(stick.isLight);
		const now = performance.now();
		const distFromLast = Math.hypot(pageX - this.lastWetTipDripX, pageY - this.lastWetTipDripY);

		// Immediate subtle wet-paper watercolor feather right behind the crayon nib
		if (distFromLast >= 12 || now - this.lastWetTipAt > 90) {
			this.stampStrokeDissolutionHalo(pageX, pageY + 1.5, rgb, isLight, weight, 1);
		}

		if (this.reducedMotion) return;

		// Spawn a live drip straight off the wet crayon tip every ~34px
		if (distFromLast >= 34 && now - this.lastWetTipAt > 110 && this.getMovingDripCount() < MAX_ACTIVE_DRIPS) {
			this.lastWetTipDripX = pageX;
			this.lastWetTipDripY = pageY;
			this.lastWetTipAt = now;

			const drip = this.createDrip({
				sourceStrokeId: null,
				x: pageX + (Math.random() - 0.5) * 4,
				y: pageY + 4,
				rgb,
				isLight,
				density: 0.9 + weight * 0.45,
				wetness,
				immediateBreak: wetness > 0.42,
			});
			if (drip) {
				this.callbacks?.onWetStrokeDrip?.();
				this.wake();
			}
		}
	}

	/**
	 * Called by WaterSpillEngine when a clinging/trickling studio water droplet passes over
	 * the sheet. If it touches a colored crayon mark or drip, returns the pigment RGB to tint
	 * the droplet AND triggers a delicate tinted micro-drip!
	 */
	public probePigmentAt(pageX: number, pageY: number, beadVy: number): BeadPigmentTint | null {
		const cx = this.waxEngine.getStageCenterX();
		const hit = this.findStrokePigmentNear(pageX, pageY, 18, null, cx);
		if (!hit) return null;

		const now = performance.now();
		if (
			!this.reducedMotion &&
			beadVy > 4 &&
			now - this.lastBeadMicroDripAt > 160 &&
			this.getMovingDripCount() < MAX_ACTIVE_DRIPS &&
			this.drips.length < MAX_TOTAL_DRIPS
		) {
			this.lastBeadMicroDripAt = now;
			const wetness = Math.max(0.35, this.waterEngine.sampleWetness(pageX, pageY));
			const drip = this.createDrip({
				sourceStrokeId: hit.id,
				x: pageX + (Math.random() - 0.5) * 3,
				y: pageY + 3,
				rgb: hit.rgb,
				isLight: hit.isLight,
				density: 0.58,
				wetness,
				immediateBreak: true,
			});
			if (drip) {
				drip.vy = Math.max(drip.vy, Math.min(62, beadVy * 0.95));
				this.wake();
			}
		}

		return { r: hit.rgb.r, g: hit.rgb.g, b: hit.rgb.b };
	}

	/** Scroll-inertia coupling: rapid scrolling imparts gentle vertical jiggle to active wet beads */
	public applyScrollImpulse(scrollVelPxPerMs: number): void {
		if (this.reducedMotion || !this.hasMovingDrips()) return;
		const impulseY = clamp(scrollVelPxPerMs * 42, -48, 72);
		const wobbleX = clamp(scrollVelPxPerMs * 10, -18, 18);
		for (const d of this.drips) {
			if (d.state === 'running') {
				d.vy = Math.max(0, d.vy + impulseY * (0.45 + d.waterContent * 0.45));
				d.vx += (Math.random() - 0.5) * Math.abs(wobbleX);
			} else if (d.state === 'swelling' && impulseY > 28 && d.mass > d.targetSwellMass * 0.55) {
				d.mass += 0.08;
			}
		}
		this.wake();
	}

	/** Called when a caretaker blots/dries a wet zone so active drips in that zone arrest in place */
	public notifyMoppedArea(pageX: number, pageY: number, radiusPx: number): void {
		let changed = false;
		for (const d of this.drips) {
			if (d.state === 'arrested') continue;
			if (Math.hypot(d.x - pageX, d.y - pageY) <= radiusPx + 18) {
				const w = this.waterEngine.sampleWetness(d.x, d.y);
				if (w < 0.16) {
					this.arrestDrip(d);
					changed = true;
				} else {
					d.vy *= 0.45;
					d.waterContent *= 0.55;
				}
			}
		}
		if (changed) {
			this.renderLiveBeads();
		}
	}

	/** Called while a helper physically scrubs a spot: absorbs/stops any live drip right under their hand */
	public absorbAt(pageX: number, pageY: number, radiusPx: number): void {
		let changed = false;
		for (const d of this.drips) {
			if (d.state === 'arrested') continue;
			if (Math.hypot(d.x - pageX, d.y - pageY) <= radiusPx + d.radius + 4) {
				d.state = 'arrested';
				d.vx = 0;
				d.vy = 0;
				d.pooledBeadStamped = true; // Absorbed directly into helper's cloth — do NOT re-stamp!
				changed = true;
			}
		}
		if (changed) {
			this.renderLiveBeads();
		}
	}

	/** Return every melted drip's center-relative cleanable polyline for GalleryCaretakers */
	public getCleanableDripPaths(): CleanableDripPath[] {
		const out: CleanableDripPath[] = [];
		for (const d of this.drips) {
			if (d.points.length === 0) continue;
			// Ensure current live tip is included
			const cx = this.waxEngine.getStageCenterX();
			const pts = d.points.map((p) => ({ ...p }));
			const last = pts[pts.length - 1];
			if (!last || Math.hypot(cx + last.dx - d.x, last.y - d.y) > 4) {
				pts.push({ dx: d.x - cx, y: d.y });
			}
			out.push({
				id: d.id,
				pigment: rgbToHex(d.r, d.g, d.b),
				points: pts,
				minY: Math.min(d.minY, d.y),
				maxY: Math.max(d.maxY, d.y),
				eraseRadius: Math.max(26, Math.ceil(d.maxRadius * 1.7 + 16)),
			});
		}
		return out;
	}

	/** Fetch up-to-date center-relative points for a drip (in case it crept slightly before a helper arrived) */
	public getDripPoints(dripId: number): Array<{ dx: number; y: number }> | null {
		const d = this.drips.find((item) => item.id === dripId);
		if (!d) return null;
		const cx = this.waxEngine.getStageCenterX();
		const pts = d.points.map((p) => ({ ...p }));
		const last = pts[pts.length - 1];
		if (!last || Math.hypot(cx + last.dx - d.x, last.y - d.y) > 4) {
			pts.push({ dx: d.x - cx, y: d.y });
		}
		return pts;
	}

	/** Remove a drip record ONLY after a helper has physically traced and scrubbed it off the canvas */
	public removeDripRecord(dripId: number): void {
		const idx = this.drips.findIndex((d) => d.id === dripId);
		if (idx !== -1) {
			this.drips.splice(idx, 1);
		}
		this.sleepIfClean();
	}

	public onStrokeRemoved(strokeId: number): void {
		this.trackedStrokes.delete(strokeId);
	}

	/** Replay settled drip trails onto rebuilt z:2 tiles after window resize or undo */
	public replayOnTiles(): void {
		const cx = this.waxEngine.getStageCenterX();
		for (const d of this.drips) {
			for (const seg of d.segments) {
				this.paintTrailSegmentOnTiles(
					cx + seg.dx0,
					seg.y0,
					cx + seg.dx1,
					seg.y1,
					seg.width,
					{ r: seg.r, g: seg.g, b: seg.b },
					seg.alpha,
					seg.isLight
				);
			}
			if (d.pooledBeadStamped && d.points.length > 0) {
				const end = d.points[d.points.length - 1];
				this.stampPooledTeardropOnTiles(
					cx + end.dx,
					end.y,
					d.pooledBeadRadius,
					d.pooledBeadAngle,
					{ r: d.r, g: d.g, b: d.b },
					d.isLight,
					0.78
				);
			}
		}
	}

	public getUncleanedCount(): number {
		return this.drips.length;
	}

	public hasMovingDrips(): boolean {
		return this.drips.some((d) => d.state !== 'arrested');
	}

	private getMovingDripCount(): number {
		let count = 0;
		for (const d of this.drips) {
			if (d.state !== 'arrested') count++;
		}
		return count;
	}

	public sleepIfClean(): void {
		if (!this.hasMovingDrips() && !this.waterEngine.hasWater()) {
			this.stopLoop();
			this.liveCanvas.hidden = true;
		}
	}

	/** Immediate clear (strictly for prefers-reduced-motion finishImmediately or engine.clear()) */
	public clearImmediate(): void {
		this.trackedStrokes.clear();
		this.drips.length = 0;
		this.stopLoop();
		this.liveCanvas.hidden = true;
	}

	public destroy(): void {
		window.removeEventListener('resize', this.handleResize);
		window.removeEventListener('scroll', this.handleScroll);
		this.clearImmediate();
		this.liveCanvas.remove();
	}

	private arrestAllActiveDrips(): void {
		for (const d of this.drips) {
			if (d.state !== 'arrested') {
				this.arrestDrip(d);
			}
		}
		this.stopLoop();
		this.liveCanvas.hidden = true;
	}

	private syncTrackedStrokes(): void {
		const rawStrokes = this.waxEngine.getRawPigmentStrokes();
		const activeIds = new Set<number>();
		const cx = this.waxEngine.getStageCenterX();

		for (const s of rawStrokes) {
			activeIds.add(s.id);
			if (this.trackedStrokes.has(s.id)) continue;

			const sampled = this.buildStrokeNodes(s, rawStrokes, cx);
			this.trackedStrokes.set(s.id, {
				id: s.id,
				stickId: s.stickId,
				pigment: s.pigment,
				rgb: s.rgb,
				isLight: s.isLight,
				scattering: pigmentScattering(s.rgb, s.isLight),
				minY: s.minY,
				maxY: s.maxY,
				nodes: sampled,
			});
		}

		for (const id of this.trackedStrokes.keys()) {
			if (!activeIds.has(id)) {
				this.trackedStrokes.delete(id);
			}
		}
	}

	private buildStrokeNodes(
		stroke: RawPigmentStroke,
		allStrokes: RawPigmentStroke[],
		cx: number
	): StrokeMeltNode[] {
		const nodes: StrokeMeltNode[] = [];
		let lastX = -99999;
		let lastY = -99999;

		for (let i = 0; i < stroke.points.length; i++) {
			const pt = stroke.points[i];
			const px = cx + pt.dx;
			const py = pt.y;
			if (i === 0 || i === stroke.points.length - 1 || Math.hypot(px - lastX, py - lastY) >= 16) {
				// Compute local stroke density so heavily scribbled/overlapping regions melt into richer runs
				let nearby = 0;
				for (const other of allStrokes) {
					if (other.maxY < py - 30 || other.minY > py + 30) continue;
					const step = Math.max(1, Math.floor(other.points.length / 40));
					for (let k = 0; k < other.points.length; k += step) {
						const op = other.points[k];
						if (Math.hypot(cx + op.dx - px, op.y - py) <= 30) {
							nearby += op.weight;
						}
					}
				}
				const density = clamp(0.42 + nearby * 0.14 + pt.weight * 0.28, 0.42, 1.9);
				const h = hashFloat(stroke.id * 1009 + i * 37);
				const hCluster = hashFloat(stroke.id * 233 + Math.floor(px / 52) * 19);
				// Organic non-uniform clustering: some spots weep immediately, others stay quiet halos
				const spawnThreshold = clamp(
					0.22 + (1 - Math.min(1, density * 0.56)) * 0.36 + h * 0.34 + (hCluster > 0.62 ? 0.26 : 0),
					0.2,
					0.98
				);

				nodes.push({
					dx: pt.dx,
					y: py,
					weight: pt.weight,
					density,
					soakProgress: 0,
					haloStage: 0,
					// Leave organic gaps (~38% of light nodes soften into bleeding halos without spawning a long drip)
					dripSpawned: h > clamp(0.56 + density * 0.22, 0.52, 0.9),
					spawnThreshold,
					jitterX: (hashFloat(stroke.id * 317 + i * 71) - 0.5) * 12,
				});
				lastX = px;
				lastY = py;
			}
		}

		return nodes;
	}

	private createDrip(opts: {
		sourceStrokeId: number | null;
		x: number;
		y: number;
		rgb: RGB;
		isLight: boolean;
		density: number;
		wetness: number;
		immediateBreak?: boolean;
	}): PigmentDrip | null {
		if (this.drips.length >= MAX_TOTAL_DRIPS) return null;
		const cx = this.waxEngine.getStageCenterX();
		const id = this.nextDripId++;
		const randA = hashFloat(id * 131 + Math.floor(opts.x));
		const randB = hashFloat(id * 257 + Math.floor(opts.y));
		const randTier = hashFloat(id * 509 + Math.floor(opts.x * 3 + opts.y));

		// Natural organic power-law variety:
		// ~42% delicate short weeping tendrils, ~36% medium winding rivulets, ~22% juicy dramatic long runs
		const tierBoost = randTier < 0.42 ? 0.54 : randTier < 0.78 ? 0.96 : 1.44;
		const targetSwellMass = clamp((0.36 + opts.density * 0.46 + randA * 0.22) * tierBoost, 0.28, 1.65);
		const initialMass = opts.immediateBreak ? targetSwellMass * 0.9 : targetSwellMass * 0.34;
		const initialRadius = 1.55 + Math.pow(initialMass, 0.72) * 2.85;
		const breakawayThreshold = clamp(102 + (1.6 - opts.density) * 48 + randB * 52, 92, 235);

		const drip: PigmentDrip = {
			id,
			sourceStrokeId: opts.sourceStrokeId,
			x: opts.x,
			y: opts.y,
			prevX: opts.x,
			prevY: opts.y,
			// Slight initial down-left bias echoing the water splash direction from top-right Wash
			vx: -10 - randA * 18 + (randB - 0.5) * 24,
			vy: opts.immediateBreak ? 16 + initialMass * 22 : 0,
			r: opts.rgb.r,
			g: opts.rgb.g,
			b: opts.rgb.b,
			scattering: pigmentScattering(opts.rgb, opts.isLight),
			isLight: opts.isLight,
			mass: initialMass,
			initialMass: targetSwellMass,
			targetSwellMass,
			pigmentLoad: clamp(0.68 + opts.density * 0.18 + (randTier > 0.78 ? 0.1 : 0), 0.62, 1.0),
			waterContent: clamp(opts.wetness * 0.78, 0.25, 0.96),
			radius: initialRadius,
			maxRadius: initialRadius,
			state: opts.immediateBreak ? 'running' : 'swelling',
			swellTime: 0,
			breakawayThreshold,
			distanceTraveled: 0,
			points: [{ dx: opts.x - cx, y: opts.y }],
			segments: [],
			minY: opts.y,
			maxY: opts.y,
			lastRecordedX: opts.x,
			lastRecordedY: opts.y,
			lastMixCheckDist: 0,
			lastMixedStrokeId: opts.sourceStrokeId,
			noisePhase: randB * Math.PI * 2,
			pooledBeadStamped: false,
			pooledBeadRadius: initialRadius,
			pooledBeadAngle: Math.PI * 0.5,
		};

		this.drips.push(drip);
		if (opts.immediateBreak) {
			this.callbacks?.onDripBreakaway?.(clamp(targetSwellMass * 0.65, 0.25, 0.9));
		}
		return drip;
	}

	private hasNearbyDripNucleus(x: number, y: number, minDist: number): boolean {
		for (const d of this.drips) {
			if (Math.hypot(d.x - x, d.y - y) < minDist) return true;
			if (d.points.length > 0) {
				const cx = this.waxEngine.getStageCenterX();
				const p0 = d.points[0];
				if (Math.hypot(cx + p0.dx - x, p0.y - y) < minDist) return true;
			}
		}
		return false;
	}

	private wake(): void {
		if (this.rafId !== null) return;
		this.configureLiveCanvas();
		this.lastTs = performance.now();
		this.rafId = requestAnimationFrame(this.tick);
	}

	private stopLoop(): void {
		if (this.rafId !== null) {
			cancelAnimationFrame(this.rafId);
			this.rafId = null;
		}
		if (this.liveCtx) {
			this.liveCtx.setTransform(1, 0, 0, 1, 0, 0);
			this.liveCtx.clearRect(0, 0, this.liveCanvas.width, this.liveCanvas.height);
		}
	}

	private configureLiveCanvas(): void {
		const w = document.documentElement.clientWidth || window.innerWidth;
		const h = window.innerHeight;
		const dpr = Math.min(window.devicePixelRatio || 1, 2);
		if (w === this.viewW && h === this.viewH && dpr === this.dpr) return;
		this.viewW = w;
		this.viewH = h;
		this.dpr = dpr;
		this.liveCanvas.width = Math.max(1, Math.round(w * dpr));
		this.liveCanvas.height = Math.max(1, Math.round(h * dpr));
		this.liveCanvas.style.width = `${w}px`;
		this.liveCanvas.style.height = `${h}px`;
	}

	private handleResize = (): void => {
		if (this.rafId !== null || this.hasMovingDrips()) {
			this.configureLiveCanvas();
			this.renderLiveBeads();
		}
	};

	private handleScroll = (): void => {
		if (this.hasMovingDrips()) {
			this.renderLiveBeads();
		}
	};

	private tick = (ts: number): void => {
		const dt = Math.min(0.032, Math.max(0.004, (ts - this.lastTs) / 1000));
		this.lastTs = ts;

		const waterPresent = this.waterEngine.hasWater();
		if (waterPresent) {
			this.syncTrackedStrokes();
		}

		const bounds = this.waxEngine.getStageBounds();
		const cx = bounds.centerX;
		let anyNodeStillDissolving = false;

		// 1. Progressive wetness arrival & original wax stroke dissolution + drip spawning
		if (waterPresent && this.trackedStrokes.size > 0) {
			let movingCount = this.getMovingDripCount();

			for (const stroke of this.trackedStrokes.values()) {
				for (const node of stroke.nodes) {
					if (node.haloStage === 2 && node.dripSpawned) continue;

					const px = cx + node.dx;
					const py = node.y;
					const wetness = this.waterEngine.sampleWetness(px, py);
					if (wetness <= SOAK_THRESHOLD) {
						if (this.waterEngine.isPouring()) {
							anyNodeStillDissolving = true;
						}
						continue;
					}

					anyNodeStillDissolving = true;
					const soakRate = (wetness - 0.16) * (1.55 + node.density * 0.48);
					node.soakProgress = Math.min(1.2, node.soakProgress + soakRate * dt);

					// Stage 1 dissolution: soften sharp waxy tooth & bloom translucent capillary halo
					if (node.haloStage === 0 && node.soakProgress >= 0.18) {
						node.haloStage = 1;
						this.stampStrokeDissolutionHalo(px, py, stroke.rgb, stroke.isLight, node.weight, 1);
					}
					// Stage 2 dissolution: wider saturated wash + subtle downward pigment pooling edge
					if (node.haloStage === 1 && node.soakProgress >= 0.56) {
						node.haloStage = 2;
						this.stampStrokeDissolutionHalo(px, py + 2.5, stroke.rgb, stroke.isLight, node.weight, 2);
					}

					// Spawn swelling drip nucleus at the lower edge of the soaked mark
					if (
						!node.dripSpawned &&
						node.soakProgress >= node.spawnThreshold &&
						movingCount < MAX_ACTIVE_DRIPS &&
						this.drips.length < MAX_TOTAL_DRIPS
					) {
						const randGap = hashFloat(stroke.id * 97 + Math.floor(px));
						const minSpacing = clamp(44 - node.density * 14 + randGap * 22, 18, 56);
						const spawnX = px + node.jitterX;
						const spawnY = py + 3.5 + node.weight * 2.5;
						if (!this.hasNearbyDripNucleus(spawnX, spawnY, minSpacing)) {
							const created = this.createDrip({
								sourceStrokeId: stroke.id,
								x: spawnX,
								y: spawnY,
								rgb: stroke.rgb,
								isLight: stroke.isLight,
								density: node.density,
								wetness,
							});
							if (created) {
								movingCount++;
							}
						}
						node.dripSpawned = true;
					}
				}
			}
		}

		// 2. Step all active drips (swelling -> gravity breakaway -> cockled valley run -> arrest)
		let movingDrips = 0;
		let fastRunningDrips = 0;

		for (const d of this.drips) {
			if (d.state === 'arrested') continue;

			const grad = this.waterEngine.sampleSurfaceGradient(d.x, d.y);

			if (d.state === 'swelling') {
				d.swellTime += dt;
				if (grad.wetness < 0.14) {
					// Paper dried out before bead could break away -> dry in place
					this.arrestDrip(d);
					continue;
				}

				movingDrips++;
				// Accumulate water & dissolved pigment from soaked mark
				const swellRate = (0.55 + grad.wetness * 1.15) * dt;
				d.waterContent = Math.min(1, d.waterContent + swellRate * 0.7);
				d.mass = Math.min(d.targetSwellMass * 1.15, d.mass + swellRate * 0.95);
				d.radius = 1.75 + Math.pow(d.mass, 0.72) * 3.15;
				if (d.radius > d.maxRadius) d.maxRadius = d.radius;

				// Subtle downward sag as bead gets heavy
				d.y += dt * (1.8 + d.mass * 2.2);
				d.maxY = Math.max(d.maxY, d.y);

				// Surface tension vs gravity breakaway check
				const gravityForce = d.mass * (185 + d.waterContent * 135);
				const adhesion = d.breakawayThreshold * (1.12 - grad.wetness * 0.52) * (0.85 + grad.fiber * 0.3);
				if (gravityForce > adhesion || d.swellTime > 0.72) {
					d.state = 'running';
					d.prevX = d.x;
					d.prevY = d.y;
					d.vy = 18 + d.mass * 24;
					d.vx = -grad.gx * 65 + (Math.random() - 0.5) * 14;
					this.callbacks?.onDripBreakaway?.(clamp(d.mass * 0.68, 0.22, 0.95));
				}
				continue;
			}

			// Running drip physics
			movingDrips++;
			d.prevX = d.x;
			d.prevY = d.y;

			// Sample fine 256x256 paper-tooth slope for micro cellulose deflection
			const tL = this.waxEngine.samplePaperTooth(d.x - 3.5, d.y);
			const tR = this.waxEngine.samplePaperTooth(d.x + 3.5, d.y);
			const toothGx = (tR - tL) * 0.5;

			// Strong organic horizontal steering: real 3D cockled-paper valleys (-grad.gx)
			// + paper-tooth micro-creases + low-frequency cellulose fiber S-meander (ZERO straight robotic lines!)
			const valleySteer = -grad.gx * 2150;
			const toothSteer = -toothGx * 210;
			const fiberWander =
				Math.sin(d.noisePhase + d.y * 0.028 + grad.fiber * 4.4) * (44 + grad.fiber * 58) +
				Math.cos(d.noisePhase * 1.7 + d.y * 0.062) * 26;
			const ax = valleySteer + toothSteer + fiberWander;
			d.vx = clamp((d.vx + ax * dt) * Math.exp(-2.35 * dt), -145, 145);

			// Vertical gravity vs local wetness & cockle slope
			const gravityAccel = (102 + d.mass * 165) * (0.52 + grad.wetness * 0.88) - grad.gy * 260;
			let drag: number;
			if (grad.wetness > 0.5) {
				// Glossy saturated sheet -> glides briskly
				drag = 1.65 + (1 - grad.wetness) * 1.6;
			} else if (grad.wetness >= 0.2) {
				// Damp cellulose -> drags and hesitates organically
				drag = 3.2 + (0.5 - grad.wetness) * 5.6 + grad.fiber * 2.9;
			} else {
				// Dry alabaster -> rapid capillary braking & absorption
				drag = 8.4 + (0.2 - grad.wetness) * 34;
			}

			d.vy = Math.max(0, (d.vy + gravityAccel * dt) * Math.exp(-drag * dt));
			if (d.vy > 48) fastRunningDrips++;

			const nextX = clamp(d.x + d.vx * dt, 10, Math.max(20, bounds.width - 10));
			const nextY = d.y + d.vy * dt;
			const stepDist = Math.hypot(nextX - d.x, nextY - d.y);

			d.x = nextX;
			d.y = nextY;
			d.distanceTraveled += stepDist;
			d.minY = Math.min(d.minY, d.y);
			d.maxY = Math.max(d.maxY, d.y);

			// Hydrate from saturated areas, absorb quickly into dry alabaster
			if (grad.wetness > 0.35) {
				d.waterContent = Math.min(1, d.waterContent + dt * 0.45);
			} else {
				d.waterContent = Math.max(0.08, d.waterContent - dt * (0.65 + (0.35 - grad.wetness) * 2.2));
			}

			// Mass conservation: deplete pigment/fluid smoothly with distance traveled
			const dryPenalty = grad.wetness < 0.22 ? 2.7 : 1.0;
			const depleteRate =
				(0.0031 + (1 - grad.wetness) * 0.0044) * dryPenalty * (1 / Math.max(0.35, d.initialMass));
			d.mass = Math.max(0, d.mass - stepDist * depleteRate);
			d.pigmentLoad = Math.max(0.18, d.pigmentLoad - stepDist * 0.0014);

			// Bulbous leading head vs tapered watercolor neck (widens in glossy pools, narrows on ridges)
			const headRadius = 1.45 + Math.pow(Math.max(0, d.mass), 0.76) * 3.5;
			d.radius = headRadius;
			if (headRadius > d.maxRadius) d.maxRadius = headRadius;

			// Paint distance-normalized translucent watercolor wash onto z:2 wax tiles (prevents solid opaque overdraw!)
			if (stepDist >= 0.45) {
				const poolMod = 0.8 + grad.wetness * 0.38 + (1 - grad.fiber) * 0.16;
				const neckWidth = headRadius * (0.42 + 0.26 * Math.min(1, d.waterContent)) * poolMod;
				// Scale alpha by stepDist/width so overlapping 60fps steps build into authentic translucent watercolor!
				const overlapFactor = clamp(stepDist / Math.max(2.2, neckWidth * 1.45), 0.22, 1.0);
				const baseAlpha =
					(d.isLight
						? clamp(0.24 + d.pigmentLoad * 0.32, 0.2, 0.56)
						: clamp(0.16 + d.pigmentLoad * 0.26, 0.13, 0.42)) * overlapFactor;

				this.paintTrailSegmentOnTiles(
					d.prevX,
					d.prevY,
					d.x,
					d.y,
					neckWidth,
					{ r: d.r, g: d.g, b: d.b },
					baseAlpha,
					d.isLight
				);

				d.segments.push({
					dx0: d.prevX - cx,
					y0: d.prevY,
					dx1: d.x - cx,
					y1: d.y,
					width: neckWidth,
					r: d.r,
					g: d.g,
					b: d.b,
					alpha: baseAlpha,
					isLight: d.isLight,
				});
			}

			// Record cleanable polyline vertex every ~10px for exact caretaker tracing
			if (Math.hypot(d.x - d.lastRecordedX, d.y - d.lastRecordedY) >= 10) {
				d.points.push({ dx: d.x - cx, y: d.y });
				d.lastRecordedX = d.x;
				d.lastRecordedY = d.y;
			}

			// Wet-into-wet mixing when crossing another wet crayon mark
			if (d.distanceTraveled - d.lastMixCheckDist >= 9) {
				d.lastMixCheckDist = d.distanceTraveled;
				if (grad.wetness > 0.18) {
					const crossed = this.findStrokePigmentNear(d.x, d.y, 13 + d.radius, d.lastMixedStrokeId, cx);
					if (crossed) {
						d.lastMixedStrokeId = crossed.id;
						const mixed = mixPigmentsSubtractive(
							{ r: d.r, g: d.g, b: d.b },
							d.scattering,
							Math.max(0.25, d.mass * d.pigmentLoad),
							crossed.rgb,
							crossed.scattering,
							0.34
						);
						d.r = mixed.rgb.r;
						d.g = mixed.rgb.g;
						d.b = mixed.rgb.b;
						d.scattering = mixed.scattering;
						d.isLight = mixed.isLight;
						d.mass = Math.min(1.65, d.mass + 0.09);
						d.pigmentLoad = Math.min(1, d.pigmentLoad + 0.12);
						// Stamp a visible wet-into-wet blended watercolor bloom right at the crossing!
						this.stampWetMixBloomOnTiles(d.x, d.y, mixed.rgb, mixed.isLight, d.radius * 2.1);
					}
				}
			}

			// Check arrest / drying conditions
			const hitBottom = d.y >= bounds.height - 26;
			const ranOut = d.mass <= 0.075 || d.distanceTraveled >= 410;
			const stalledDry = d.vy < 4.5 && grad.wetness < 0.18 && d.distanceTraveled > 6;
			const stalledAnywhere = d.vy < 2.2 && d.distanceTraveled > 18;
			if (hitBottom || ranOut || stalledDry || stalledAnywhere) {
				this.arrestDrip(d);
			}
		}

		// 3. Drip-to-drip coalescence & wet-into-wet subtractive color mixing
		this.resolveDripCoalescence();

		// Whisper-quiet trickle foley when multiple drips actively slide
		if (fastRunningDrips >= 2 && ts - this.lastTrickleAudioAt > 560) {
			this.lastTrickleAudioAt = ts;
			this.callbacks?.onTrickleTick?.();
		}

		// 4. Render glistening moving drop heads onto the z:2 transient live canvas
		const stillMoving = this.hasMovingDrips();
		if (stillMoving) {
			this.liveCanvas.hidden = false;
			this.renderLiveBeads();
		} else {
			if (!this.liveCanvas.hidden) {
				if (this.liveCtx) {
					this.liveCtx.setTransform(1, 0, 0, 1, 0, 0);
					this.liveCtx.clearRect(0, 0, this.liveCanvas.width, this.liveCanvas.height);
				}
				this.liveCanvas.hidden = true;
			}
		}

		if (stillMoving || anyNodeStillDissolving || (waterPresent && this.waterEngine.isPouring())) {
			this.rafId = requestAnimationFrame(this.tick);
		} else {
			this.rafId = null;
		}
	};

	private resolveDripCoalescence(): void {
		const len = this.drips.length;
		for (let i = 0; i < len; i++) {
			const a = this.drips[i];
			if (a.state === 'arrested') continue;
			for (let j = i + 1; j < len; j++) {
				const b = this.drips[j];
				if (b.state === 'arrested') continue;
				// Require at least one drip to be running before merging
				if (a.state === 'swelling' && b.state === 'swelling') continue;

				const mergeDist = (a.radius + b.radius) * 1.18 + 2.5;
				const dist = Math.hypot(a.x - b.x, a.y - b.y);
				if (dist > mergeDist) continue;

				// Lower (or heavier) drop absorbs the upper drop and surges downward!
				const survivor = a.y >= b.y ? a : b;
				const absorbed = survivor === a ? b : a;

				const wS = Math.max(0.15, survivor.mass * survivor.pigmentLoad);
				const wA = Math.max(0.15, absorbed.mass * absorbed.pigmentLoad);
				const mixed = mixPigmentsSubtractive(
					{ r: survivor.r, g: survivor.g, b: survivor.b },
					survivor.scattering,
					wS,
					{ r: absorbed.r, g: absorbed.g, b: absorbed.b },
					absorbed.scattering,
					wA
				);

				survivor.r = mixed.rgb.r;
				survivor.g = mixed.rgb.g;
				survivor.b = mixed.rgb.b;
				survivor.scattering = mixed.scattering;
				survivor.isLight = mixed.isLight;
				survivor.mass = Math.min(1.85, survivor.mass + absorbed.mass * 0.82);
				survivor.pigmentLoad = Math.min(1.0, Math.max(survivor.pigmentLoad, absorbed.pigmentLoad) + 0.12);
				survivor.waterContent = Math.min(1.0, Math.max(survivor.waterContent, absorbed.waterContent) + 0.15);
				survivor.state = 'running';
				survivor.vy = Math.min(210, Math.max(survivor.vy, absorbed.vy) + 34);
				survivor.vx = (survivor.vx * wS + absorbed.vx * wA) / (wS + wA);
				survivor.radius = 1.65 + Math.pow(survivor.mass, 0.72) * 3.45;
				if (survivor.radius > survivor.maxRadius) survivor.maxRadius = survivor.radius;

				// Stamp a soft wet coalescence bloom where the two drops merged
				this.stampWetMixBloomOnTiles(survivor.x, survivor.y, mixed.rgb, mixed.isLight, survivor.radius * 2.2);

				// Keep absorbed drip's upper trail polyline intact for helpers, arrest it cleanly without extra bead
				const cx = this.waxEngine.getStageCenterX();
				absorbed.points.push({ dx: survivor.x - cx, y: survivor.y });
				absorbed.state = 'arrested';
				absorbed.vx = 0;
				absorbed.vy = 0;
				absorbed.pooledBeadStamped = true;

				this.callbacks?.onDripCoalesce?.(clamp(survivor.mass * 0.62, 0.3, 0.95));
			}
		}
	}

	private arrestDrip(d: PigmentDrip): void {
		if (d.state === 'arrested') return;
		const cx = this.waxEngine.getStageCenterX();
		d.state = 'arrested';
		const angle = Math.hypot(d.vx, d.vy) > 2 ? Math.atan2(d.vy, d.vx) : Math.PI * 0.5;
		d.vx = 0;
		d.vy = 0;

		const last = d.points[d.points.length - 1];
		if (!last || Math.hypot(cx + last.dx - d.x, last.y - d.y) > 2.5) {
			d.points.push({ dx: d.x - cx, y: d.y });
		}
		d.minY = Math.min(d.minY, d.y);
		d.maxY = Math.max(d.maxY, d.y);

		if (!d.pooledBeadStamped) {
			d.pooledBeadStamped = true;
			const beadRadius = clamp(d.radius * 1.18, 2.6, 6.8);
			d.pooledBeadRadius = beadRadius;
			d.pooledBeadAngle = angle;
			if (beadRadius > d.maxRadius) d.maxRadius = beadRadius;

			this.stampPooledTeardropOnTiles(
				d.x,
				d.y,
				beadRadius,
				angle,
				{ r: d.r, g: d.g, b: d.b },
				d.isLight,
				clamp(0.45 + d.pigmentLoad * 0.45, 0.42, 0.88)
			);
		}
	}

	private findStrokePigmentNear(
		pageX: number,
		pageY: number,
		radius: number,
		excludeStrokeId: number | null,
		cx: number
	): TrackedStroke | null {
		for (const stroke of this.trackedStrokes.values()) {
			if (stroke.id === excludeStrokeId) continue;
			if (stroke.maxY < pageY - radius || stroke.minY > pageY + radius) continue;
			for (const node of stroke.nodes) {
				if (Math.hypot(cx + node.dx - pageX, node.y - pageY) <= radius) {
					return stroke;
				}
			}
		}
		return null;
	}

	/**
	 * Soften the crisp waxy grain of a soaked crayon stroke segment and bloom a
	 * delicate translucent capillary watercolor halo + tide rim directly onto z:2 tiles.
	 */
	private stampStrokeDissolutionHalo(
		pageX: number,
		pageY: number,
		rgb: RGB,
		isLight: boolean,
		weight: number,
		stage: 1 | 2
	): void {
		const haloRadius = (stage === 1 ? 9.5 : 13.5) + weight * 3.5;
		const r = Math.round(rgb.r);
		const g = Math.round(rgb.g);
		const b = Math.round(rgb.b);
		const edgeR = isLight ? Math.min(255, r + 6) : Math.max(0, Math.round(r * 0.78));
		const edgeG = isLight ? Math.min(255, g + 6) : Math.max(0, Math.round(g * 0.78));
		const edgeB = isLight ? Math.min(255, b + 6) : Math.max(0, Math.round(b * 0.78));

		this.waxEngine.withTilesInYRange(pageY - haloRadius - 4, pageY + haloRadius + 4, true, (ctx, top) => {
			const ly = pageY - top;
			ctx.save();

			// 1. Gently dissolve/wash out the crisp waxy tooth right on the stroke core
			if (stage === 1) {
				ctx.globalCompositeOperation = 'destination-out';
				const liftRadius = 6.8 + weight * 3.0;
				const liftGrad = ctx.createRadialGradient(pageX, ly, 0.5, pageX, ly, liftRadius);
				liftGrad.addColorStop(0, 'rgba(0,0,0,0.34)');
				liftGrad.addColorStop(0.65, 'rgba(0,0,0,0.18)');
				liftGrad.addColorStop(1, 'rgba(0,0,0,0)');
				ctx.fillStyle = liftGrad;
				ctx.beginPath();
				ctx.arc(pageX, ly, liftRadius, 0, Math.PI * 2);
				ctx.fill();
				ctx.globalCompositeOperation = 'source-over';
			}

			// 2. Translucent capillary watercolor wash + subtle outer pigment back-run tide line
			const tooth = this.waxEngine.samplePaperTooth(pageX, pageY);
			const coreAlpha = (isLight ? 0.19 : 0.21) * (stage === 1 ? 1.0 : 0.82) * (0.78 + tooth * 0.38);
			const rimAlpha = (isLight ? 0.06 : 0.16) * (stage === 1 ? 0.92 : 1.0);

			const grad = ctx.createRadialGradient(pageX, ly, 1, pageX, ly, haloRadius);
			grad.addColorStop(0, `rgba(${r},${g},${b},${coreAlpha.toFixed(3)})`);
			grad.addColorStop(0.58, `rgba(${r},${g},${b},${(coreAlpha * (isLight ? 0.42 : 0.55)).toFixed(3)})`);
			grad.addColorStop(0.86, `rgba(${edgeR},${edgeG},${edgeB},${rimAlpha.toFixed(3)})`);
			grad.addColorStop(1, `rgba(${edgeR},${edgeG},${edgeB},0)`);

			ctx.fillStyle = grad;
			ctx.beginPath();
			ctx.ellipse(
				pageX,
				ly + (stage === 2 ? 1.6 : 0.4),
				haloRadius * (0.94 + tooth * 0.16),
				haloRadius * (0.86 + (1 - tooth) * 0.24),
				(tooth - 0.5) * 0.9,
				0,
				Math.PI * 2
			);
			ctx.fill();
			ctx.restore();
		});
	}

	/** Paint a soft wet-into-wet pigment mixing bloom where colors cross or drips coalesce */
	private stampWetMixBloomOnTiles(
		pageX: number,
		pageY: number,
		rgb: RGB,
		isLight: boolean,
		radius: number
	): void {
		const rad = clamp(radius, 6, 16);
		const r = Math.round(rgb.r);
		const g = Math.round(rgb.g);
		const b = Math.round(rgb.b);
		const alpha = isLight ? 0.32 : 0.24;

		this.waxEngine.withTilesInYRange(pageY - rad - 3, pageY + rad + 3, true, (ctx, top) => {
			const ly = pageY - top;
			ctx.save();
			const grad = ctx.createRadialGradient(pageX, ly, 0.6, pageX, ly, rad);
			grad.addColorStop(0, `rgba(${r},${g},${b},${alpha.toFixed(3)})`);
			grad.addColorStop(0.65, `rgba(${r},${g},${b},${(alpha * 0.52).toFixed(3)})`);
			grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
			ctx.fillStyle = grad;
			ctx.beginPath();
			ctx.arc(pageX, ly, rad, 0, Math.PI * 2);
			ctx.fill();
			ctx.restore();
		});
	}

	/**
	 * Paint a continuous, paper-tooth-modulated watercolor/gouache drip trail segment
	 * directly onto WaxPaperEngine's Retina z:2 document tiles.
	 */
	private paintTrailSegmentOnTiles(
		x0: number,
		y0: number,
		x1: number,
		y1: number,
		width: number,
		rgb: RGB,
		alpha: number,
		isLight: boolean
	): void {
		const minY = Math.min(y0, y1) - width - 4;
		const maxY = Math.max(y0, y1) + width + 4;
		const midX = (x0 + x1) * 0.5;
		const midY = (y0 + y1) * 0.5;
		const tooth = this.waxEngine.samplePaperTooth(midX, midY);

		const r = Math.round(rgb.r);
		const g = Math.round(rgb.g);
		const b = Math.round(rgb.b);
		// Capillary watercolor edges slightly deeper than center wash
		const rimR = isLight ? Math.min(255, r + 4) : Math.max(0, Math.round(r * 0.78));
		const rimG = isLight ? Math.min(255, g + 4) : Math.max(0, Math.round(g * 0.78));
		const rimB = isLight ? Math.min(255, b + 4) : Math.max(0, Math.round(b * 0.78));

		// Pigment settles more richly in recessed cotton-rag valleys (1 - tooth)
		const valleyMod = 0.72 + (1 - tooth) * 0.52;
		const coreAlpha = clamp(alpha * valleyMod, 0.05, isLight ? 0.44 : 0.34);
		const outerAlpha = clamp(coreAlpha * 0.38, 0.03, 0.18);
		const edgeAlpha = clamp(coreAlpha * 0.56, 0.05, 0.24);

		const dx = x1 - x0;
		const dy = y1 - y0;
		const segLen = Math.max(0.001, Math.hypot(dx, dy));
		const nx = -dy / segLen;
		const ny = dx / segLen;
		const halfW = Math.max(0.9, width * 0.78);

		this.waxEngine.withTilesInYRange(minY, maxY, true, (ctx, top) => {
			ctx.save();
			ctx.lineCap = 'round';
			ctx.lineJoin = 'round';

			// 1. Soft misty capillary bleed skirt on wet paper
			ctx.strokeStyle = `rgba(${r},${g},${b},${outerAlpha.toFixed(3)})`;
			ctx.lineWidth = Math.max(2.4, width * 2.55);
			ctx.beginPath();
			ctx.moveTo(x0, y0 - top);
			ctx.lineTo(x1, y1 - top);
			ctx.stroke();

			// 2. Translucent watercolor channel body
			ctx.strokeStyle = `rgba(${r},${g},${b},${coreAlpha.toFixed(3)})`;
			ctx.lineWidth = Math.max(1.1, width * 1.32);
			ctx.beginPath();
			ctx.moveTo(x0, y0 - top);
			ctx.lineTo(x1, y1 - top);
			ctx.stroke();

			// 3. Delicate twin capillary edge tide-lines (real watercolor pools slightly darker at its borders)
			ctx.strokeStyle = `rgba(${rimR},${rimG},${rimB},${edgeAlpha.toFixed(3)})`;
			ctx.lineWidth = 0.85;
			ctx.beginPath();
			ctx.moveTo(x0 + nx * halfW, y0 + ny * halfW - top);
			ctx.lineTo(x1 + nx * halfW, y1 + ny * halfW - top);
			ctx.moveTo(x0 - nx * halfW, y0 - ny * halfW - top);
			ctx.lineTo(x1 - nx * halfW, y1 - ny * halfW - top);
			ctx.stroke();

			// 4. Fine granulated pigment settled in paper valleys
			if (tooth < 0.54) {
				const grainAlpha = clamp(coreAlpha * 0.75, 0.06, 0.26);
				ctx.fillStyle = `rgba(${rimR},${rimG},${rimB},${grainAlpha.toFixed(3)})`;
				const jitter = (tooth - 0.27) * width * 1.7;
				ctx.fillRect(midX + jitter - 0.9, midY - top - 0.9, 1.8, 1.8);
			}

			ctx.restore();
		});
	}

	/**
	 * Stamp the final arrested bulbous teardrop bead with realistic watercolor
	 * capillary edge darkening onto the z:2 document tiles.
	 */
	private stampPooledTeardropOnTiles(
		pageX: number,
		pageY: number,
		radius: number,
		angle: number,
		rgb: RGB,
		isLight: boolean,
		strength: number
	): void {
		const r = Math.round(rgb.r);
		const g = Math.round(rgb.g);
		const b = Math.round(rgb.b);
		const darkR = isLight ? Math.min(255, r + 6) : Math.max(0, Math.round(r * 0.68));
		const darkG = isLight ? Math.min(255, g + 6) : Math.max(0, Math.round(g * 0.68));
		const darkB = isLight ? Math.min(255, b + 6) : Math.max(0, Math.round(b * 0.68));

		const tooth = this.waxEngine.samplePaperTooth(pageX, pageY);
		const bodyAlpha = clamp(strength * (isLight ? 0.72 : 0.62) * (0.85 + (1 - tooth) * 0.25), 0.28, 0.84);
		const rimAlpha = clamp(bodyAlpha * 1.15, 0.34, 0.88);
		const pad = radius + 4;

		this.waxEngine.withTilesInYRange(pageY - pad, pageY + pad, true, (ctx, top) => {
			const ly = pageY - top;
			ctx.save();
			ctx.translate(pageX, ly);
			ctx.rotate(angle - Math.PI * 0.5);

			// Plump teardrop silhouette: slightly tapered upper neck, rounded heavy lower belly
			const rx = radius * 0.88;
			const ry = radius * 1.14;
			const grad = ctx.createRadialGradient(0, -ry * 0.16, radius * 0.12, 0, ry * 0.14, ry * 1.05);
			grad.addColorStop(0, `rgba(${r},${g},${b},${(bodyAlpha * 0.64).toFixed(3)})`);
			grad.addColorStop(0.62, `rgba(${r},${g},${b},${bodyAlpha.toFixed(3)})`);
			grad.addColorStop(0.9, `rgba(${darkR},${darkG},${darkB},${rimAlpha.toFixed(3)})`);
			grad.addColorStop(1, `rgba(${darkR},${darkG},${darkB},0)`);

			ctx.fillStyle = grad;
			ctx.beginPath();
			ctx.moveTo(0, -ry * 1.18);
			ctx.bezierCurveTo(rx * 0.95, -ry * 0.4, rx * 1.12, ry * 0.68, 0, ry);
			ctx.bezierCurveTo(-rx * 1.12, ry * 0.68, -rx * 0.95, -ry * 0.4, 0, -ry * 1.18);
			ctx.closePath();
			ctx.fill();

			// Authentic lower-edge capillary pigment ring where suspended pigment pooled on drying
			ctx.strokeStyle = `rgba(${darkR},${darkG},${darkB},${(rimAlpha * 0.75).toFixed(3)})`;
			ctx.lineWidth = Math.max(0.85, radius * 0.22);
			ctx.lineCap = 'round';
			ctx.beginPath();
			ctx.arc(0, ry * 0.12, rx * 0.78, Math.PI * 0.14, Math.PI * 0.86);
			ctx.stroke();

			ctx.restore();
		});
	}

	/**
	 * Render glistening swelling & actively sliding liquid pigment heads on the
	 * transient z:2 canvas inside `.wax-stage` (hidden immediately once drips settle).
	 */
	private renderLiveBeads(): void {
		const ctx = this.liveCtx;
		if (!ctx) return;

		ctx.save();
		ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
		ctx.clearRect(0, 0, this.viewW, this.viewH);

		const sx = window.scrollX;
		const sy = window.scrollY;

		for (const d of this.drips) {
			if (d.state === 'arrested') continue;
			const vx = d.x - sx;
			const vy = d.y - sy;
			if (vx < -24 || vx > this.viewW + 24 || vy < -24 || vy > this.viewH + 24) continue;

			const r = Math.round(d.r);
			const g = Math.round(d.g);
			const b = Math.round(d.b);
			const darkR = d.isLight ? Math.min(255, r + 6) : Math.max(0, Math.round(r * 0.66));
			const darkG = d.isLight ? Math.min(255, g + 6) : Math.max(0, Math.round(g * 0.66));
			const darkB = d.isLight ? Math.min(255, b + 6) : Math.max(0, Math.round(b * 0.66));

			const rad = clamp(d.radius, 1.9, 6.8);
			const speed = Math.hypot(d.vx, d.vy);
			const stretch = d.state === 'running' ? 1.08 + Math.min(0.45, speed * 0.0032) : 1.02;
			const angle = speed > 4 ? Math.atan2(d.vy, d.vx) - Math.PI * 0.5 : 0;
			const alpha = clamp(0.56 + d.pigmentLoad * 0.34, 0.5, 0.9);

			ctx.save();
			ctx.translate(vx, vy);
			ctx.rotate(angle);

			// Bulbous leading pigment droplet body
			const rx = rad * 0.92;
			const ry = rad * stretch;
			const bodyGrad = ctx.createRadialGradient(-rx * 0.18, -ry * 0.22, rad * 0.1, 0, ry * 0.15, ry * 1.05);
			bodyGrad.addColorStop(0, `rgba(${r},${g},${b},${(alpha * 0.72).toFixed(3)})`);
			bodyGrad.addColorStop(0.65, `rgba(${r},${g},${b},${alpha.toFixed(3)})`);
			bodyGrad.addColorStop(1, `rgba(${darkR},${darkG},${darkB},${(alpha * 0.92).toFixed(3)})`);

			ctx.fillStyle = bodyGrad;
			ctx.beginPath();
			ctx.moveTo(0, -ry * 1.25);
			ctx.bezierCurveTo(rx * 0.92, -ry * 0.38, rx * 1.1, ry * 0.72, 0, ry);
			ctx.bezierCurveTo(-rx * 1.1, ry * 0.72, -rx * 0.92, -ry * 0.38, 0, -ry * 1.25);
			ctx.closePath();
			ctx.fill();

			// Lower-edge pooled capillary meniscus
			ctx.strokeStyle = `rgba(${darkR},${darkG},${darkB},${(alpha * 0.68).toFixed(3)})`;
			ctx.lineWidth = Math.max(0.75, rad * 0.2);
			ctx.beginPath();
			ctx.arc(0, ry * 0.14, rx * 0.78, Math.PI * 0.16, Math.PI * 0.84);
			ctx.stroke();

			// Delicate specular wet sheen on active fluid meniscus
			const sheenAlpha = clamp(0.28 + d.waterContent * 0.34, 0.24, 0.62);
			ctx.fillStyle = `rgba(255, 253, 248, ${sheenAlpha.toFixed(3)})`;
			ctx.beginPath();
			ctx.ellipse(-rx * 0.28, -ry * 0.12, Math.max(0.7, rx * 0.28), Math.max(0.9, ry * 0.34), -0.22, 0, Math.PI * 2);
			ctx.fill();

			ctx.restore();
		}

		ctx.restore();
	}
}
