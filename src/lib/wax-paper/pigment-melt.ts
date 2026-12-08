import type { RGB, RawPigmentStroke, WaxPaperEngine } from './engine';
import type { BeadPigmentTint, WaterSpillEngine } from './water-spill';

export interface PigmentMeltCallbacks {
	onDripBreakaway?: (intensity: number) => void;
	onDripCoalesce?: (intensity: number) => void;
	onTrickleTick?: () => void;
	onWetStrokeDrip?: () => void;
	onWetSmudge?: (intensity: number) => void;
}

export type DripRole = 'hero' | 'medium' | 'micro';

export interface CleanableDripPath {
	id: number;
	sourceStrokeId: number | null;
	role: DripRole;
	pigment: string;
	points: Array<{ dx: number; y: number }>;
	minY: number;
	maxY: number;
	eraseRadius: number;
}

interface RectBox {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

interface HairlineSeam {
	left: number;
	right: number;
	y: number;
}

type SeamKind = 'photo_top' | 'photo_bottom' | 'hairline';

interface CrossedSeam {
	kind: SeamKind;
	y: number;
	left: number;
	right: number;
}

interface SeamPoolStamp {
	dx: number;
	y: number;
	halfW: number;
	thickness: number;
	r: number;
	g: number;
	b: number;
	isLight: boolean;
	granulation: number;
	kind: SeamKind;
}

interface StrokeMeltNode {
	dx: number;
	y: number;
	weight: number;
	density: number;
	soakProgress: number;
	haloStage: 0 | 1 | 2;
	lateralBleedDone: boolean;
	dripRole: 'none' | DripRole;
	dripSpawned: boolean;
	drainageDone: boolean;
	spawnThreshold: number;
	jitterX: number;
}

interface TrackedStroke {
	id: number;
	stickId: string;
	pigment: string;
	rgb: RGB;
	isLight: boolean;
	granulation: number;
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
	nx0: number;
	ny0: number;
	nx1: number;
	ny1: number;
	width0: number;
	width1: number;
	edgeOffL0: number;
	edgeOffR0: number;
	edgeOffL1: number;
	edgeOffR1: number;
	r: number;
	g: number;
	b: number;
	alpha: number;
	isLight: boolean;
	granulation: number;
}

interface PigmentDrip {
	id: number;
	sourceStrokeId: number | null;
	role: DripRole;
	originX: number;
	originY: number;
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
	granulation: number;
	mass: number;
	initialMass: number;
	targetSwellMass: number;
	pigmentLoad: number;
	waterContent: number;
	radius: number;
	maxRadius: number;
	maxTravelLimit: number;
	state: 'swelling' | 'running' | 'arrested';
	swellTime: number;
	breakawayThreshold: number;
	distanceTraveled: number;
	stickTimer: number;
	stickDuration: number;
	lurchDistRemaining: number;
	meanderBias: number;
	mixPauseTimer: number;
	mixPauseDuration: number;
	drainagePullCount: number;
	prevTrailWidth: number;
	prevEdgeOffL: number;
	prevEdgeOffR: number;
	prevNx: number;
	prevNy: number;
	hasTrailStart: boolean;
	points: Array<{ dx: number; y: number }>;
	segments: DripTrailSegment[];
	minY: number;
	maxY: number;
	lastRecordedX: number;
	lastRecordedY: number;
	lastPaintedX: number;
	lastPaintedY: number;
	lastMixCheckDist: number;
	lastMixedStrokeId: number | null;
	noisePhase: number;
	pooledBeadStamped: boolean;
	pooledBeadRadius: number;
	pooledBeadAngle: number;
	onPhoto: boolean;
	edgeCatchTimer: number;
	edgeCatchDuration: number;
	edgeCatchKind: SeamKind | 'none';
	edgeCatchY: number;
	edgeCatchLeft: number;
	edgeCatchRight: number;
	edgeCatchSpreadDir: number;
	edgeCatchPoolStamped: boolean;
	lastCrossedSeamY: number;
	extraEraseRadius: number;
	seamPools: SeamPoolStamp[];
	isSmudge: boolean;
}

const SOAK_THRESHOLD = 0.22;
const MAX_ACTIVE_DRIPS = 44;
const MAX_TOTAL_DRIPS = 64;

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

function rgbToHsl(r: number, g: number, b: number): { h: number; s: number; l: number } {
	const rn = clamp(r / 255, 0, 1);
	const gn = clamp(g / 255, 0, 1);
	const bn = clamp(b / 255, 0, 1);
	const max = Math.max(rn, gn, bn);
	const min = Math.min(rn, gn, bn);
	const l = (max + min) * 0.5;
	if (max === min) return { h: 0, s: 0, l };
	const d = max - min;
	const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
	let h = 0;
	if (max === rn) {
		h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
	} else if (max === gn) {
		h = ((bn - rn) / d + 2) / 6;
	} else {
		h = ((rn - gn) / d + 4) / 6;
	}
	return { h, s, l };
}

function hslToRgb(h: number, s: number, l: number): RGB {
	const hh = ((h % 1) + 1) % 1;
	const ss = clamp(s, 0, 1);
	const ll = clamp(l, 0, 1);
	if (ss === 0) {
		const v = Math.round(ll * 255);
		return { r: v, g: v, b: v };
	}
	const q = ll < 0.5 ? ll * (1 + ss) : ll + ss - ll * ss;
	const p = 2 * ll - q;
	const hue2rgb = (t: number) => {
		let tt = t;
		if (tt < 0) tt += 1;
		if (tt > 1) tt -= 1;
		if (tt < 1 / 6) return p + (q - p) * 6 * tt;
		if (tt < 1 / 2) return q;
		if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
		return p;
	};
	return {
		r: clamp(hue2rgb(hh + 1 / 3) * 255, 0, 255),
		g: clamp(hue2rgb(hh) * 255, 0, 255),
		b: clamp(hue2rgb(hh - 1 / 3) * 255, 0, 255),
	};
}

/**
 * Chromatic Kubelka-Munk-inspired painterly subtractive pigment mixing so wet-into-wet
 * watercolor runs ALWAYS produce rich, glowing artist hues (NEVER concrete grey!):
 * - Yellow Ochre + Prussian Cobalt -> lush deep teal / verdigris
 * - Safelight Red + Yellow Ochre -> warm glowing burnt sienna / amber
 * - Safelight Red + Prussian Cobalt -> rich bruised wine-plum / violet
 * - 3-way mixtures -> rich painterly russet-plum / deep peacock (protected chroma floor)
 * - Chalk White (high scattering) -> luminous creamy pastel gouache tint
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

	const hsl1 = rgbToHsl(c1.r, c1.g, c1.b);
	const hsl2 = rgbToHsl(c2.r, c2.g, c2.b);
	const balance = 1 - Math.abs(a - b);

	const isReddish = (c: RGB) => c.r > 135 && c.r > c.g + 35 && c.r > c.b + 40;
	const isYellowish = (c: RGB) => c.r > 155 && c.g > 105 && c.b < 95 && c.g > c.b + 38;
	const isBluish = (c: RGB) => c.b > 95 && c.b > c.r + 18;

	// Painterly optical transmittance guides for primary artist pigment pairs
	if ((isYellowish(c1) && isBluish(c2)) || (isYellowish(c2) && isBluish(c1))) {
		// Ochre + Cobalt -> lush deep teal / verdigris
		const pull = clamp(balance * 0.72, 0.18, 0.72);
		r = r * (1 - pull) + 32 * pull;
		g = g * (1 - pull) + 122 * pull;
		bl = bl * (1 - pull) + 106 * pull;
	} else if ((isReddish(c1) && isYellowish(c2)) || (isReddish(c2) && isYellowish(c1))) {
		// Red + Ochre -> warm glowing burnt sienna / amber
		const pull = clamp(balance * 0.68, 0.18, 0.68);
		r = r * (1 - pull) + 212 * pull;
		g = g * (1 - pull) + 96 * pull;
		bl = bl * (1 - pull) + 36 * pull;
	} else if ((isReddish(c1) && isBluish(c2)) || (isReddish(c2) && isBluish(c1))) {
		// Red + Cobalt -> rich bruised wine-plum
		const pull = clamp(balance * 0.74, 0.2, 0.74);
		r = r * (1 - pull) + 126 * pull;
		g = g * (1 - pull) + 36 * pull;
		bl = bl * (1 - pull) + 98 * pull;
	}

	// Preserve artist chroma when chromatic pigments collide (including 3-way mixes!)
	// Never let saturated primaries collapse into dead concrete/silver grey!
	const bothChromatic = hsl1.s > 0.24 && hsl2.s > 0.24 && s1 < 2.0 && s2 < 2.0;
	const oneChromaticOneWhite =
		(hsl1.s > 0.26 && s2 >= 2.0) || (hsl2.s > 0.26 && s1 >= 2.0);

	if (bothChromatic) {
		const outHsl = rgbToHsl(r, g, bl);
		const targetMinSat = clamp(Math.min(hsl1.s, hsl2.s) * 0.86, 0.46, 0.74);
		if (outHsl.s < targetMinSat) {
			// Bias hue gracefully toward the incoming or stronger chromatic pigment so 3-way mixes
			// read as lush warm wine-umber or deep peacock-teal rather than neutral mud.
			const domHsl = b >= a ? hsl2 : hsl1;
			const resolvedHue = outHsl.s < 0.12 ? domHsl.h : outHsl.h;
			const resolvedL = clamp(outHsl.l, 0.24, 0.54);
			const vivid = hslToRgb(resolvedHue, targetMinSat, resolvedL);
			r = vivid.r;
			g = vivid.g;
			bl = vivid.b;
		}
	} else if (oneChromaticOneWhite) {
		const chromaSrc = s1 < 2.0 ? hsl1 : hsl2;
		const outHsl = rgbToHsl(r, g, bl);
		const pastelSat = clamp(Math.max(outHsl.s, chromaSrc.s * 0.54), 0.28, 0.62);
		const pastelL = clamp(Math.max(outHsl.l, 0.62), 0.54, 0.84);
		const pastel = hslToRgb(chromaSrc.h, pastelSat, pastelL);
		r = pastel.r;
		g = pastel.g;
		bl = pastel.b;
	}

	const scattering = s1 * a + s2 * b;
	const lum = (r * 0.299 + g * 0.587 + bl * 0.114) / 255;
	return {
		rgb: { r: clamp(r, 0, 255), g: clamp(g, 0, 255), b: clamp(bl, 0, 255) },
		scattering,
		isLight: lum > 0.74 || scattering > 1.95,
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
	private photoBoxes: RectBox[] = [];
	private hairlineSeams: HairlineSeam[] = [];
	private surfaceCacheDirty = true;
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
	private lastSmudgeAt = 0;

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

	/** Wake the melt simulation when Wash pours water onto the sheet (supports Double-Wash deluge!) */
	public notifyWaterPoured(isDeluge = false): void {
		if (this.reducedMotion) return;
		this.refreshSurfaceGeometry();
		this.syncTrackedStrokes();
		this.syncMarkedPrintElements();

		if (isDeluge) {
			this.applyDoubleWashDeluge();
		}

		if (this.trackedStrokes.size > 0 || this.hasMovingDrips() || this.drips.length > 0) {
			this.wake();
		}
	}

	/**
	 * Refresh live bounding boxes of mounted photographs & hero hairline rule.
	 * Zero resting cost: called lazily only on wash, wet interaction, or resize while active.
	 */
	private refreshSurfaceGeometry(): void {
		const sx = window.scrollX;
		const sy = window.scrollY;
		const photos: RectBox[] = [];
		const printEls = document.querySelectorAll<HTMLElement>('.lux-hero__plate-btn, .lux-print__trigger');
		for (const el of printEls) {
			const r = el.getBoundingClientRect();
			if (r.width <= 0 || r.height <= 0) continue;
			photos.push({
				left: r.left + sx,
				top: r.top + sy,
				right: r.right + sx,
				bottom: r.bottom + sy,
			});
		}
		this.photoBoxes = photos;

		const seams: HairlineSeam[] = [];
		const metaEl = document.querySelector<HTMLElement>('.lux-hero__meta');
		if (metaEl) {
			const r = metaEl.getBoundingClientRect();
			if (r.width > 0) {
				seams.push({
					left: r.left + sx,
					right: r.right + sx,
					y: r.top + sy,
				});
			}
		}
		this.hairlineSeams = seams;
		this.surfaceCacheDirty = false;
	}

	private findPhotoBoxAt(x: number, y: number): RectBox | null {
		for (const box of this.photoBoxes) {
			if (x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) {
				return box;
			}
		}
		return null;
	}

	private findCrossedHorizontalSeam(
		prevX: number,
		prevY: number,
		nextX: number,
		nextY: number,
		lastCrossedSeamY: number
	): CrossedSeam | null {
		if (nextY <= prevY + 0.05) return null;
		const midX = (prevX + nextX) * 0.5;
		let best: CrossedSeam | null = null;

		const consider = (kind: SeamKind, seamY: number, left: number, right: number) => {
			if (Math.abs(seamY - lastCrossedSeamY) < 7) return;
			if (midX < left + 2 || midX > right - 2) return;
			if (prevY < seamY && nextY >= seamY) {
				if (!best || seamY < best.y) {
					best = { kind, y: seamY, left, right };
				}
			}
		};

		for (const h of this.hairlineSeams) {
			consider('hairline', h.y, h.left, h.right);
		}
		for (const box of this.photoBoxes) {
			consider('photo_top', box.top, box.left, box.right);
			consider('photo_bottom', box.bottom, box.left, box.right);
		}
		return best;
	}

	/**
	 * Double-Wash deluge: clicking Wash while wet reactivates arrested drips,
	 * gently dilutes existing pigment stains, injects fresh splash momentum, and
	 * triggers secondary breakaways & dramatic coalescence surges!
	 */
	private applyDoubleWashDeluge(): void {
		const cx = this.waxEngine.getStageCenterX();
		let reactivated = 0;

		for (const d of this.drips) {
			if (d.isSmudge) continue;
			const hA = hashFloat(d.id * 419 + Math.floor(d.y));
			const hB = hashFloat(d.id * 733 + Math.floor(d.x));
			if (d.state === 'arrested') {
				if (reactivated >= 26) continue;
				d.state = 'running';
				d.lastPaintedX = d.x;
				d.lastPaintedY = d.y;
				d.mass = clamp(Math.max(d.mass, 0.25) + 0.36 + hA * 0.34, 0.42, 1.55);
				d.initialMass = Math.max(d.initialMass, d.mass);
				d.waterContent = clamp(d.waterContent + 0.48, 0.58, 1.0);
				d.pigmentLoad = clamp(d.pigmentLoad * 0.88 + 0.14, 0.32, 0.92);
				d.distanceTraveled = Math.max(0, d.distanceTraveled * 0.45);
				// Gravity-true vertical surge on Double-Wash deluge (zero sideways fling)
				d.vx = (hB - 0.5) * 4;
				d.vy = 56 + d.mass * 42 + hB * 22;
				d.pooledBeadStamped = false;
				d.edgeCatchTimer = 0;
				d.edgeCatchKind = 'none';
				d.lastCrossedSeamY = -9999;
				d.onPhoto = this.findPhotoBoxAt(d.x, d.y) !== null;
				reactivated++;
			} else {
				// Boost already-running / swelling drips straight down under gravity
				d.state = 'running';
				d.mass = Math.min(1.8, d.mass + 0.28);
				d.waterContent = Math.min(1.0, d.waterContent + 0.35);
				d.vx *= 0.3;
				d.vy = Math.min(235, d.vy + 46 + hB * 24);
			}
		}

		// Gently dilute soluble pigment in paper valleys (sparing hydrophobic paraffin peaks!)
		// & re-arm a subset of dense nodes for secondary drips
		for (const stroke of this.trackedStrokes.values()) {
			for (let i = 0; i < stroke.nodes.length; i++) {
				const node = stroke.nodes[i];
				const px = cx + node.dx;
				const py = node.y;
				const rad = 10 + node.weight * 2.8;
				this.waxEngine.withTilesInYRange(py - rad - 2, py + rad + 2, false, (ctx, top) => {
					ctx.save();
					ctx.globalCompositeOperation = 'destination-out';
					for (let s = 0; s < 10; s++) {
						const ang = hashFloat(stroke.id * 71 + i * 29 + s * 13) * Math.PI * 2;
						const dist = hashFloat(stroke.id * 97 + i * 41 + s * 19) * rad;
						const gx = px + Math.cos(ang) * dist;
						const gy = py + Math.sin(ang) * dist;
						const tooth = this.waxEngine.samplePaperTooth(gx, gy);
						if (tooth > 0.56) continue; // Preserve paraffin wax peak skeleton!
						const liftA = clamp((0.56 - tooth) * 0.24, 0.04, 0.14);
						ctx.fillStyle = `rgba(0,0,0,${liftA.toFixed(3)})`;
						ctx.beginPath();
						ctx.arc(gx, gy - top, 2.2 + (0.56 - tooth) * 2.6, 0, Math.PI * 2);
						ctx.fill();
					}
					ctx.restore();
				});

				if (node.dripRole !== 'none' && node.dripSpawned && hashFloat(stroke.id * 911 + i * 53) < 0.45) {
					node.dripSpawned = false;
					node.soakProgress = Math.max(0.3, node.spawnThreshold - 0.14);
				}
			}
		}

		if (reactivated > 0) {
			this.callbacks?.onDripCoalesce?.(0.72);
		}
	}

	/**
	 * Interactive live wet cursor smudge: swiping across an active wet drip, pooled bead,
	 * or freshly soaked stroke smears/deflects/splits pigment along the pointer's velocity
	 * vector, paints a painterly smear onto z:2 tiles, and registers it as cleanable geometry.
	 */
	public handlePointerSmudge(
		pageX: number,
		pageY: number,
		vxPxPerSec: number,
		vyPxPerSec: number
	): boolean {
		if (this.reducedMotion) return false;
		if (this.drips.length === 0 && (!this.waterEngine.hasWater() || this.trackedStrokes.size === 0)) {
			return false;
		}
		const speed = Math.hypot(vxPxPerSec, vyPxPerSec);
		if (speed < 75) return false;

		const now = performance.now();
		if (now - this.lastSmudgeAt < 34) return false;

		if (this.surfaceCacheDirty) this.refreshSurfaceGeometry();
		const cx = this.waxEngine.getStageCenterX();
		const wetness = this.waterEngine.sampleWetness(pageX, pageY);

		// 1. Check active or recently wet drips near pointer
		let hitDrip: PigmentDrip | null = null;
		let bestDist = 24;
		for (const d of this.drips) {
			const distHead = Math.hypot(d.x - pageX, d.y - pageY);
			const allowed = d.state !== 'arrested' ? 24 + d.radius : wetness > 0.16 ? 20 + d.radius : 0;
			if (allowed > 0 && distHead < Math.min(bestDist, allowed)) {
				bestDist = distHead;
				hitDrip = d;
			}
		}

		let pigmentRgb: RGB | null = null;
		let pigmentIsLight = false;
		let pigmentScat = 1.0;
		let pigmentGran = 0.25;
		let baseRadius = 3.6;

		if (hitDrip) {
			pigmentRgb = { r: hitDrip.r, g: hitDrip.g, b: hitDrip.b };
			pigmentIsLight = hitDrip.isLight;
			pigmentScat = hitDrip.scattering;
			pigmentGran = hitDrip.granulation;
			baseRadius = clamp(hitDrip.radius * 1.05, 2.8, 6.2);

			// Physically deflect & impart swipe momentum to the wet bead
			if (!hitDrip.isSmudge) {
				hitDrip.edgeCatchTimer = 0;
				hitDrip.edgeCatchKind = 'none';
				hitDrip.vx = clamp(hitDrip.vx + vxPxPerSec * 0.08, -24, 24);
				hitDrip.vy = clamp(hitDrip.vy + Math.max(0, vyPxPerSec * 0.16) + 22, 16, 235);
				if (hitDrip.state !== 'running') {
					hitDrip.state = 'running';
					hitDrip.lastPaintedX = hitDrip.x;
					hitDrip.lastPaintedY = hitDrip.y;
					hitDrip.pooledBeadStamped = false;
					hitDrip.mass = Math.max(hitDrip.mass, 0.34);
					hitDrip.waterContent = Math.max(hitDrip.waterContent, 0.55);
				}

				// Brisk sideways flick across a plump wet bead splits off a tiny daughter drip!
				if (
					speed > 340 &&
					hitDrip.mass > 0.42 &&
					this.drips.length < MAX_TOTAL_DRIPS &&
					this.getMovingDripCount() < MAX_ACTIVE_DRIPS
				) {
					const dirX = vxPxPerSec / speed;
					const dirY = vyPxPerSec / speed;
					const splitX = hitDrip.x + dirX * 12;
					const splitY = hitDrip.y + dirY * 10;
					hitDrip.mass *= 0.68;
					const child = this.createDrip({
						sourceStrokeId: hitDrip.sourceStrokeId,
						x: splitX,
						y: splitY,
						rgb: pigmentRgb,
						isLight: pigmentIsLight,
						granulation: pigmentGran,
						density: 0.72,
						wetness: Math.max(0.45, wetness),
						immediateBreak: true,
					});
					if (child) {
						child.vx = clamp(vxPxPerSec * 0.09, -22, 22);
						child.vy = clamp(Math.max(30, vyPxPerSec * 0.18), 22, 180);
					}
				}
			}
		} else if (wetness > 0.18) {
			// 2. Check freshly soaked crayon stroke under pointer
			const hitStroke = this.findStrokePigmentNear(pageX, pageY, 18, null, cx);
			if (hitStroke) {
				pigmentRgb = hitStroke.rgb;
				pigmentIsLight = hitStroke.isLight;
				pigmentScat = hitStroke.scattering;
				pigmentGran = hitStroke.granulation;
				baseRadius = 4.4;
			}
		}

		if (!pigmentRgb) return false;
		this.lastSmudgeAt = now;

		const dirX = vxPxPerSec / speed;
		const dirY = vyPxPerSec / speed;
		const smearLen = clamp(12 + speed * 0.032, 13, 38);
		const x0 = pageX - dirX * 3;
		const y0 = pageY - dirY * 3;
		const x1 = pageX + dirX * smearLen;
		const y1 = pageY + dirY * smearLen;
		const smearWidth = clamp(baseRadius * 1.45, 4.2, 8.8);
		const alpha = pigmentIsLight ? 0.36 : 0.28;

		this.paintFingerSmudgeOnTiles(x0, y0, x1, y1, smearWidth, pigmentRgb, alpha, pigmentIsLight);

		// Register smeared geometry cleanly so caretakers 100% physically scrub every pixel!
		const midX = (x0 + x1) * 0.5;
		const midY = (y0 + y1) * 0.5;
		const seg: DripTrailSegment = {
			dx0: x0 - cx,
			y0,
			dx1: x1 - cx,
			y1,
			nx0: -dirY,
			ny0: dirX,
			nx1: -dirY,
			ny1: dirX,
			width0: smearWidth,
			width1: smearWidth,
			edgeOffL0: 0,
			edgeOffR0: 0,
			edgeOffL1: 0,
			edgeOffR1: 0,
			r: pigmentRgb.r,
			g: pigmentRgb.g,
			b: pigmentRgb.b,
			alpha,
			isLight: pigmentIsLight,
			granulation: pigmentGran,
		};

		if (hitDrip && hitDrip.points.length < 40) {
			hitDrip.points.push({ dx: midX - cx, y: midY }, { dx: x1 - cx, y: y1 });
			hitDrip.segments.push(seg);
			hitDrip.minY = Math.min(hitDrip.minY, y0, y1);
			hitDrip.maxY = Math.max(hitDrip.maxY, y0, y1);
			hitDrip.extraEraseRadius = Math.max(hitDrip.extraEraseRadius, Math.ceil(smearWidth * 2.1 + 16));
		} else if (this.drips.length < MAX_TOTAL_DRIPS + 14) {
			const id = this.nextDripId++;
			this.drips.push({
				id,
				sourceStrokeId: null,
				role: 'micro',
				originX: x0,
				originY: y0,
				x: x1,
				y: y1,
				prevX: x0,
				prevY: y0,
				vx: 0,
				vy: 0,
				r: pigmentRgb.r,
				g: pigmentRgb.g,
				b: pigmentRgb.b,
				scattering: pigmentScat,
				isLight: pigmentIsLight,
				granulation: pigmentGran,
				mass: 0,
				initialMass: 0.3,
				targetSwellMass: 0.3,
				pigmentLoad: 0.55,
				waterContent: wetness,
				radius: smearWidth * 0.85,
				maxRadius: smearWidth,
				maxTravelLimit: smearLen,
				state: 'arrested',
				swellTime: 0,
				breakawayThreshold: 0,
				distanceTraveled: smearLen,
				stickTimer: 0,
				stickDuration: 0,
				lurchDistRemaining: 0,
				meanderBias: 0,
				mixPauseTimer: 0,
				mixPauseDuration: 0,
				drainagePullCount: 2,
				prevTrailWidth: smearWidth,
				prevEdgeOffL: 0,
				prevEdgeOffR: 0,
				prevNx: -dirY,
				prevNy: dirX,
				hasTrailStart: true,
				points: [
					{ dx: x0 - cx, y: y0 },
					{ dx: midX - cx, y: midY },
					{ dx: x1 - cx, y: y1 },
				],
				segments: [seg],
				minY: Math.min(y0, y1),
				maxY: Math.max(y0, y1),
				lastRecordedX: x1,
				lastRecordedY: y1,
				lastPaintedX: x1,
				lastPaintedY: y1,
				lastMixCheckDist: 0,
				lastMixedStrokeId: null,
				noisePhase: 0,
				pooledBeadStamped: true,
				pooledBeadRadius: smearWidth * 0.7,
				pooledBeadAngle: Math.atan2(dirY, dirX),
				onPhoto: this.findPhotoBoxAt(x1, y1) !== null,
				edgeCatchTimer: 0,
				edgeCatchDuration: 0,
				edgeCatchKind: 'none',
				edgeCatchY: 0,
				edgeCatchLeft: 0,
				edgeCatchRight: 0,
				edgeCatchSpreadDir: 1,
				edgeCatchPoolStamped: false,
				lastCrossedSeamY: -9999,
				extraEraseRadius: Math.ceil(smearWidth * 2.2 + 18),
				seamPools: [],
				isSmudge: true,
			});
		}

		this.callbacks?.onWetSmudge?.(clamp(speed / 950, 0.2, 0.85));
		this.wake();
		return true;
	}

	/**
	 * Apply a single calm static watercolor-softened state under prefers-reduced-motion: reduce
	 * (zero animated dripping loop; helpers still clean everything cleanly).
	 */
	public applyStaticReducedMotionWash(): void {
		this.refreshSurfaceGeometry();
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
					this.stampStrokeDissolutionHalo(px, py, stroke.rgb, stroke.isLight, stroke.granulation, node.weight, 1);
					this.stampStrokeDissolutionHalo(px, py + 2.5, stroke.rgb, stroke.isLight, stroke.granulation, node.weight, 2);
					node.haloStage = 2;
				}
				if (!node.lateralBleedDone) {
					node.lateralBleedDone = true;
					this.tryLateralWetBleed(stroke, node, px, py, wetness, cx);
				}
				// Add calm organic static downward watercolor weeps ONLY on assigned hierarchy nodes
				if (!node.dripSpawned && node.dripRole !== 'none' && this.drips.length < 28) {
					node.dripSpawned = true;
					const role = node.dripRole;
					const len =
						role === 'hero'
							? 28 + node.density * 18 + hashFloat(stroke.id * 31 + i) * 20
							: role === 'medium'
								? 16 + node.density * 10 + hashFloat(stroke.id * 31 + i) * 12
								: 7 + hashFloat(stroke.id * 31 + i) * 6;
					const x0 = px + node.jitterX;
					const y0 = py + 3;
					const x1 = x0 + (hashFloat(stroke.id * 73 + i) - 0.5) * (role === 'hero' ? 12 : 7);
					const y1 = y0 + len;
					const neckW = role === 'hero' ? 2.1 : role === 'medium' ? 1.5 : 1.1;
					const beadRad = role === 'hero' ? 4.4 : role === 'medium' ? 3.1 : 2.3;
					const onPhoto = this.findPhotoBoxAt(x1, y1) !== null;
					const segLen = Math.max(1, Math.hypot(x1 - x0, y1 - y0));
					const snx = -(y1 - y0) / segLen;
					const sny = (x1 - x0) / segLen;
					if (role !== 'micro') {
						this.stampStrokeDrainageNotch(
							px,
							py,
							stroke.rgb,
							stroke.isLight,
							stroke.granulation,
							node.weight,
							role === 'hero' ? 1.0 : 0.65
						);
					}
					const seg: DripTrailSegment = {
						dx0: x0 - cx,
						y0,
						dx1: x1 - cx,
						y1,
						nx0: snx,
						ny0: sny,
						nx1: snx,
						ny1: sny,
						width0: neckW * 1.1,
						width1: neckW * 0.85,
						edgeOffL0: 0,
						edgeOffR0: 0,
						edgeOffL1: 0,
						edgeOffR1: 0,
						r: stroke.rgb.r,
						g: stroke.rgb.g,
						b: stroke.rgb.b,
						alpha: stroke.isLight ? 0.54 : 0.42,
						isLight: stroke.isLight,
						granulation: stroke.granulation,
					};
					this.paintTrailSegmentOnTiles(
						x0,
						y0,
						x1,
						y1,
						snx,
						sny,
						snx,
						sny,
						seg.width0,
						seg.width1,
						0,
						0,
						0,
						0,
						stroke.rgb,
						seg.alpha,
						stroke.isLight,
						stroke.granulation,
						onPhoto
					);
					this.stampPooledTeardropOnTiles(
						x1,
						y1,
						beadRad,
						Math.atan2(y1 - y0, x1 - x0),
						stroke.rgb,
						stroke.isLight,
						stroke.granulation,
						0.78,
						onPhoto
					);
					this.drips.push({
						id: this.nextDripId++,
						sourceStrokeId: stroke.id,
						role,
						originX: x0,
						originY: y0,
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
						granulation: stroke.granulation,
						mass: 0,
						initialMass: 0.6,
						targetSwellMass: 0.6,
						pigmentLoad: 0.65,
						waterContent: 0.5,
						radius: beadRad,
						maxRadius: beadRad * 1.15,
						maxTravelLimit: len,
						state: 'arrested',
						swellTime: 0,
						breakawayThreshold: 0,
						distanceTraveled: len,
						stickTimer: 0,
						stickDuration: 0,
						lurchDistRemaining: 0,
						meanderBias: 0,
						mixPauseTimer: 0,
						mixPauseDuration: 0,
						drainagePullCount: 2,
						prevTrailWidth: neckW,
						prevEdgeOffL: 0,
						prevEdgeOffR: 0,
						prevNx: snx,
						prevNy: sny,
						hasTrailStart: true,
						points: [
							{ dx: x0 - cx, y: y0 },
							{ dx: x1 - cx, y: y1 },
						],
						segments: [seg],
						minY: Math.min(y0, y1),
						maxY: Math.max(y0, y1),
						lastRecordedX: x1,
						lastRecordedY: y1,
						lastPaintedX: x1,
						lastPaintedY: y1,
						lastMixCheckDist: 0,
						lastMixedStrokeId: stroke.id,
						noisePhase: 0,
						pooledBeadStamped: true,
						pooledBeadRadius: beadRad,
						pooledBeadAngle: Math.atan2(y1 - y0, x1 - x0),
						onPhoto,
						edgeCatchTimer: 0,
						edgeCatchDuration: 0,
						edgeCatchKind: 'none',
						edgeCatchY: 0,
						edgeCatchLeft: 0,
						edgeCatchRight: 0,
						edgeCatchSpreadDir: 1,
						edgeCatchPoolStamped: false,
						lastCrossedSeamY: -9999,
						extraEraseRadius: 0,
						seamPools: [],
						isSmudge: false,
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
		if (this.surfaceCacheDirty) this.refreshSurfaceGeometry();

		const stick = this.waxEngine.getStickById(stickId);
		const rgb = this.waxEngine.getRgbById(stickId);
		if (!stick || stick.isEraser || !rgb) return;

		const isLight = Boolean(stick.isLight);
		const granulation = stick.granulation ?? 0.25;
		const now = performance.now();
		const distFromLast = Math.hypot(pageX - this.lastWetTipDripX, pageY - this.lastWetTipDripY);

		// Immediate subtle wet-paper watercolor feather right behind the crayon nib
		if (distFromLast >= 12 || now - this.lastWetTipAt > 90) {
			this.stampStrokeDissolutionHalo(pageX, pageY + 1.5, rgb, isLight, granulation, weight, 1);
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
				granulation,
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
			beadVy > 8 &&
			now - this.lastBeadMicroDripAt > 480 &&
			this.getMovingDripCount() < MAX_ACTIVE_DRIPS &&
			this.drips.length < MAX_TOTAL_DRIPS &&
			!this.hasNearbyDripNucleus(pageX, pageY, 34)
		) {
			this.lastBeadMicroDripAt = now;
			const wetness = Math.max(0.35, this.waterEngine.sampleWetness(pageX, pageY));
			const drip = this.createDrip({
				sourceStrokeId: hit.id,
				x: pageX + (Math.random() - 0.5) * 3,
				y: pageY + 3,
				rgb: hit.rgb,
				isLight: hit.isLight,
				granulation: hit.granulation,
				density: 0.52,
				wetness,
				role: 'micro',
				immediateBreak: true,
			});
			if (drip) {
				drip.vy = Math.max(drip.vy, Math.min(48, beadVy * 0.85));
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
				sourceStrokeId: d.sourceStrokeId,
				role: d.role,
				pigment: rgbToHex(d.r, d.g, d.b),
				points: pts,
				minY: Math.min(d.minY, d.y),
				maxY: Math.max(d.maxY, d.y),
				eraseRadius: Math.max(28, Math.ceil(d.maxRadius * 1.9 + 18), d.extraEraseRadius),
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
		this.syncMarkedPrintElements();
		this.sleepIfClean();
	}

	public onStrokeRemoved(strokeId: number): void {
		this.trackedStrokes.delete(strokeId);
		this.syncMarkedPrintElements();
	}

	/** Replay settled drip trails onto rebuilt z:2 tiles after window resize or undo */
	public replayOnTiles(): void {
		const cx = this.waxEngine.getStageCenterX();
		for (const d of this.drips) {
			for (const seg of d.segments) {
				if (d.isSmudge) {
					this.paintFingerSmudgeOnTiles(
						cx + seg.dx0,
						seg.y0,
						cx + seg.dx1,
						seg.y1,
						seg.width1,
						{ r: seg.r, g: seg.g, b: seg.b },
						seg.alpha,
						seg.isLight
					);
				} else {
					this.paintTrailSegmentOnTiles(
						cx + seg.dx0,
						seg.y0,
						cx + seg.dx1,
						seg.y1,
						seg.nx0,
						seg.ny0,
						seg.nx1,
						seg.ny1,
						seg.width0,
						seg.width1,
						seg.edgeOffL0,
						seg.edgeOffR0,
						seg.edgeOffL1,
						seg.edgeOffR1,
						{ r: seg.r, g: seg.g, b: seg.b },
						seg.alpha,
						seg.isLight,
						seg.granulation,
						d.onPhoto
					);
				}
			}
			for (const pool of d.seamPools) {
				this.stampSeamPoolOnTiles(
					cx + pool.dx,
					pool.y,
					pool.halfW,
					pool.thickness,
					{ r: pool.r, g: pool.g, b: pool.b },
					pool.isLight,
					pool.granulation,
					pool.kind
				);
			}
			if (d.pooledBeadStamped && !d.isSmudge && d.points.length > 0) {
				const end = d.points[d.points.length - 1];
				this.stampPooledTeardropOnTiles(
					cx + end.dx,
					end.y,
					d.pooledBeadRadius,
					d.pooledBeadAngle,
					{ r: d.r, g: d.g, b: d.b },
					d.isLight,
					d.granulation,
					0.78,
					d.onPhoto
				);
			}
		}
	}

	/** Return true if any melted drip point or live head falls within the given document rect (padded) */
	public hasDripsInRect(left: number, top: number, right: number, bottom: number, pad = 12): boolean {
		const cx = this.waxEngine.getStageCenterX();
		for (const d of this.drips) {
			if (d.maxY < top - pad || d.minY > bottom + pad) continue;
			if (d.x >= left - pad && d.x <= right + pad && d.y >= top - pad && d.y <= bottom + pad) {
				return true;
			}
			for (const pt of d.points) {
				const px = cx + pt.dx;
				if (px >= left - pad && px <= right + pad && pt.y >= top - pad && pt.y <= bottom + pad) {
					return true;
				}
			}
		}
		return false;
	}

	/**
	 * Toggle `.has-wax-marks` on mounted photograph triggers so wet-paper 3D buckle rotation
	 * is damped on any print currently holding pigment (zero floating-sticker parallax slip!).
	 */
	public syncMarkedPrintElements(extraPoints?: ReadonlyArray<{ x: number; y: number }>): void {
		const sx = window.scrollX;
		const sy = window.scrollY;
		const printEls = document.querySelectorAll<HTMLElement>('.lux-hero__plate-btn, .lux-print__trigger');
		for (const el of printEls) {
			const r = el.getBoundingClientRect();
			if (r.width <= 0 || r.height <= 0) {
				el.classList.remove('has-wax-marks');
				continue;
			}
			const left = r.left + sx;
			const top = r.top + sy;
			const right = r.right + sx;
			const bottom = r.bottom + sy;
			let marked =
				this.waxEngine.hasMarksInRect(left, top, right, bottom, 14) ||
				this.hasDripsInRect(left, top, right, bottom, 14);
			if (!marked && extraPoints) {
				for (const pt of extraPoints) {
					if (pt.x >= left - 14 && pt.x <= right + 14 && pt.y >= top - 14 && pt.y <= bottom + 14) {
						marked = true;
						break;
					}
				}
			}
			el.classList.toggle('has-wax-marks', marked);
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
		this.syncMarkedPrintElements();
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
				granulation: s.granulation,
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
		const arcPositions: number[] = [];
		let lastX = -99999;
		let lastY = -99999;
		let totalArc = 0;

		for (let i = 0; i < stroke.points.length; i++) {
			const pt = stroke.points[i];
			const px = cx + pt.dx;
			const py = pt.y;
			const stepDist = lastX > -90000 ? Math.hypot(px - lastX, py - lastY) : 0;
			if (i === 0 || i === stroke.points.length - 1 || stepDist >= 16) {
				totalArc += stepDist;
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
				nodes.push({
					dx: pt.dx,
					y: py,
					weight: pt.weight,
					density,
					soakProgress: 0,
					haloStage: 0,
					lateralBleedDone: false,
					dripRole: 'none',
					dripSpawned: true,
					drainageDone: false,
					spawnThreshold: 0.99,
					jitterX: (hashFloat(stroke.id * 317 + i * 71) - 0.5) * 9,
				});
				arcPositions.push(totalArc);
				lastX = px;
				lastY = py;
			}
		}

		if (nodes.length === 0) return nodes;

		// Pixar Law of Variation (Big / Medium / Small visual hierarchy):
		// NEVER spawn evenly spaced clones! Bias mass into:
		//  - 1-2 dramatic HERO runs (deep, heavy, juicy)
		//  - 1-3 shy MEDIUM rivulets that hesitate and stop halfway
		//  - 1-3 barely-weeping MICRO-beads (6-14px sag)
		// Leave long quiet negative-space stretches of softened wet stroke between them!
		const chosenIndices: number[] = [];
		const minArcFromChosen = (idx: number, minGap: number): boolean => {
			const pos = arcPositions[idx];
			for (const cIdx of chosenIndices) {
				if (Math.abs(arcPositions[cIdx] - pos) < minGap) return false;
			}
			return true;
		};

		const interiorStart = nodes.length >= 4 ? 1 : 0;
		const interiorEnd = nodes.length >= 4 ? nodes.length - 2 : nodes.length - 1;

		// 1. Pick 1-2 HERO runs (asymmetric, preferring higher pigment density or natural heavy spots)
		const heroTarget = totalArc >= 230 ? 2 : 1;
		const heroCandidates: Array<{ idx: number; score: number }> = [];
		for (let i = interiorStart; i <= interiorEnd; i++) {
			const u = totalArc > 1 ? arcPositions[i] / totalArc : 0.5;
			// Slightly prefer asymmetric golden-ratio-ish zones (~0.25-0.42 or 0.58-0.78), avoid dead center symmetry
			const asymBias = 1 - Math.abs(u - 0.34) * 0.45 + (u > 0.58 && u < 0.82 ? 0.14 : 0);
			const h = hashFloat(stroke.id * 1009 + i * 53);
			heroCandidates.push({
				idx: i,
				score: nodes[i].density * 0.55 + asymBias * 0.35 + h * 0.55,
			});
		}
		heroCandidates.sort((a, b) => b.score - a.score);

		let heroesAssigned = 0;
		const heroMinGap = Math.max(135, totalArc * 0.4);
		for (const cand of heroCandidates) {
			if (heroesAssigned >= heroTarget) break;
			if (!minArcFromChosen(cand.idx, heroMinGap)) continue;
			const node = nodes[cand.idx];
			const h = hashFloat(stroke.id * 401 + cand.idx * 29);
			node.dripRole = 'hero';
			node.dripSpawned = false;
			// 0.25s-0.45s anticipation soak beat before breakaway
			node.spawnThreshold = clamp(0.32 + h * 0.16, 0.3, 0.5);
			chosenIndices.push(cand.idx);
			heroesAssigned++;
		}

		// 2. Pick 1-3 shy MEDIUM rivulets with generous breathing room & irregular gaps
		const mediumTarget = totalArc < 95 ? 1 : totalArc < 240 ? 2 : 3;
		const medCandidates: Array<{ idx: number; score: number }> = [];
		for (let i = interiorStart; i <= interiorEnd; i++) {
			if (nodes[i].dripRole !== 'none') continue;
			const h = hashFloat(stroke.id * 617 + i * 41);
			medCandidates.push({ idx: i, score: nodes[i].density * 0.3 + h * 0.85 });
		}
		medCandidates.sort((a, b) => b.score - a.score);

		let mediumsAssigned = 0;
		for (const cand of medCandidates) {
			if (mediumsAssigned >= mediumTarget) break;
			const jitterGap = 72 + hashFloat(stroke.id * 733 + cand.idx * 19) * 44;
			if (!minArcFromChosen(cand.idx, jitterGap)) continue;
			const node = nodes[cand.idx];
			const h = hashFloat(stroke.id * 823 + cand.idx * 37);
			node.dripRole = 'medium';
			node.dripSpawned = false;
			node.spawnThreshold = clamp(0.42 + h * 0.24, 0.4, 0.7);
			chosenIndices.push(cand.idx);
			mediumsAssigned++;
		}

		// 3. Pick 1-3 tiny barely-weeping MICRO-beads (6-14px sag) to complete Big/Medium/Small rhythm
		const microTarget = totalArc < 110 ? 1 : totalArc < 260 ? 2 : 3;
		const microCandidates: Array<{ idx: number; score: number }> = [];
		for (let i = 0; i < nodes.length; i++) {
			if (nodes[i].dripRole !== 'none') continue;
			const h = hashFloat(stroke.id * 977 + i * 67);
			microCandidates.push({ idx: i, score: h });
		}
		microCandidates.sort((a, b) => b.score - a.score);

		let microsAssigned = 0;
		for (const cand of microCandidates) {
			if (microsAssigned >= microTarget) break;
			if (!minArcFromChosen(cand.idx, 36)) continue;
			const node = nodes[cand.idx];
			const h = hashFloat(stroke.id * 541 + cand.idx * 23);
			node.dripRole = 'micro';
			node.dripSpawned = false;
			node.spawnThreshold = clamp(0.36 + h * 0.32, 0.34, 0.72);
			chosenIndices.push(cand.idx);
			microsAssigned++;
		}

		return nodes;
	}

	private createDrip(opts: {
		sourceStrokeId: number | null;
		x: number;
		y: number;
		rgb: RGB;
		isLight: boolean;
		granulation?: number;
		density: number;
		wetness: number;
		role?: DripRole;
		immediateBreak?: boolean;
	}): PigmentDrip | null {
		if (this.drips.length >= MAX_TOTAL_DRIPS) return null;
		const cx = this.waxEngine.getStageCenterX();
		const id = this.nextDripId++;
		const randA = hashFloat(id * 131 + Math.floor(opts.x));
		const randB = hashFloat(id * 257 + Math.floor(opts.y));
		const randC = hashFloat(id * 509 + Math.floor(opts.x * 3 + opts.y));

		const role: DripRole =
			opts.role ?? (randC < 0.34 ? 'micro' : randC < 0.76 ? 'medium' : 'hero');
		const onPhoto = this.findPhotoBoxAt(opts.x, opts.y) !== null;

		let targetSwellMass: number;
		let maxTravelLimit: number;
		let breakawayThreshold: number;
		if (role === 'hero') {
			targetSwellMass = clamp(1.12 + opts.density * 0.24 + randA * 0.28, 1.05, 1.68);
			maxTravelLimit = onPhoto ? 310 + randC * 170 : 230 + randC * 185;
			breakawayThreshold = clamp(92 + randB * 36, 86, 138);
		} else if (role === 'medium') {
			targetSwellMass = clamp(0.54 + opts.density * 0.16 + randA * 0.18, 0.48, 0.88);
			maxTravelLimit = onPhoto ? 95 + randC * 95 : 68 + randC * 92;
			breakawayThreshold = clamp(118 + randB * 48, 108, 178);
		} else {
			// Tiny micro-bead: sags 6-14px and holds by surface tension
			targetSwellMass = clamp(0.24 + randA * 0.14, 0.22, 0.38);
			maxTravelLimit = 6.5 + randC * 8.5;
			breakawayThreshold = clamp(104 + randB * 32, 96, 148);
		}

		const initialMass = opts.immediateBreak ? targetSwellMass * 0.92 : targetSwellMass * 0.42;
		const initialRadius =
			role === 'hero'
				? 2.8 + Math.pow(initialMass, 0.68) * 3.1
				: role === 'medium'
					? 2.1 + Math.pow(initialMass, 0.7) * 2.5
					: 1.7 + Math.pow(initialMass, 0.72) * 1.9;
		const initNeckWidth = clamp(initialRadius * 0.46, 0.95, 2.5);

		const drip: PigmentDrip = {
			id,
			sourceStrokeId: opts.sourceStrokeId,
			role,
			originX: opts.x,
			originY: opts.y,
			x: opts.x,
			y: opts.y,
			prevX: opts.x,
			prevY: opts.y,
			vx: 0,
			vy: opts.immediateBreak ? (role === 'micro' ? 18 : 28 + initialMass * 26) : 0,
			r: opts.rgb.r,
			g: opts.rgb.g,
			b: opts.rgb.b,
			scattering: pigmentScattering(opts.rgb, opts.isLight),
			isLight: opts.isLight,
			granulation: opts.granulation ?? 0.25,
			mass: initialMass,
			initialMass: targetSwellMass,
			targetSwellMass,
			pigmentLoad: clamp(
				(role === 'hero' ? 0.82 : role === 'medium' ? 0.7 : 0.64) + opts.density * 0.12,
				0.62,
				1.0
			),
			waterContent: clamp(opts.wetness * 0.82, 0.28, 0.96),
			radius: initialRadius,
			maxRadius: initialRadius,
			maxTravelLimit,
			state: opts.immediateBreak ? 'running' : 'swelling',
			swellTime: 0,
			breakawayThreshold,
			distanceTraveled: 0,
			stickTimer: 0,
			stickDuration: 0,
			lurchDistRemaining: role === 'hero' ? 24 + randA * 20 : 18 + randA * 16,
			meanderBias: (randB - 0.5) * 2.0,
			mixPauseTimer: 0,
			mixPauseDuration: 0,
			drainagePullCount: 0,
			prevTrailWidth: initNeckWidth,
			prevEdgeOffL: 0,
			prevEdgeOffR: 0,
			prevNx: -1,
			prevNy: 0,
			hasTrailStart: false,
			points: [{ dx: opts.x - cx, y: opts.y }],
			segments: [],
			minY: opts.y,
			maxY: opts.y,
			lastRecordedX: opts.x,
			lastRecordedY: opts.y,
			lastPaintedX: opts.x,
			lastPaintedY: opts.y,
			lastMixCheckDist: 0,
			lastMixedStrokeId: opts.sourceStrokeId,
			noisePhase: randB * Math.PI * 2,
			pooledBeadStamped: false,
			pooledBeadRadius: initialRadius,
			pooledBeadAngle: Math.PI * 0.5,
			onPhoto,
			edgeCatchTimer: 0,
			edgeCatchDuration: 0,
			edgeCatchKind: 'none',
			edgeCatchY: 0,
			edgeCatchLeft: 0,
			edgeCatchRight: 0,
			edgeCatchSpreadDir: randA < 0.5 ? -1 : 1,
			edgeCatchPoolStamped: false,
			lastCrossedSeamY: -9999,
			extraEraseRadius: 0,
			seamPools: [],
			isSmudge: false,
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
		const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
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
		this.surfaceCacheDirty = true;
		if (this.rafId !== null || this.hasMovingDrips()) {
			this.refreshSurfaceGeometry();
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
					// Calibrated soak rate for a crisp 0.25s-0.45s soak & swell anticipation beat
					// before any hero drip breaks away!
					const soakRate = (wetness - 0.16) * (1.22 + node.density * 0.32);
					node.soakProgress = Math.min(1.25, node.soakProgress + soakRate * dt);

					// Stage 1 anticipation (~0.15s): visibly wet, darken/saturate wax grain & feather lower edge 2-5px
					if (node.haloStage === 0 && node.soakProgress >= 0.15) {
						node.haloStage = 1;
						this.stampStrokeDissolutionHalo(
							px,
							py,
							stroke.rgb,
							stroke.isLight,
							stroke.granulation,
							node.weight,
							1
						);
					}
					// Lateral wet-into-wet cross-stroke bleeding between nearby different-colored strokes
					if (!node.lateralBleedDone && node.soakProgress >= 0.28) {
						node.lateralBleedDone = true;
						this.tryLateralWetBleed(stroke, node, px, py, wetness, cx);
					}
					// Stage 2 slump (~0.35s): further soften & slump the wet stroke rim downward
					if (node.haloStage === 1 && node.soakProgress >= 0.44) {
						node.haloStage = 2;
						this.stampStrokeDissolutionHalo(
							px,
							py + 2.4,
							stroke.rgb,
							stroke.isLight,
							stroke.granulation,
							node.weight,
							2
						);
					}

					// Spawn hierarchy-assigned drip nucleus AFTER the soak-and-swell anticipation beat
					if (
						!node.dripSpawned &&
						node.dripRole !== 'none' &&
						node.soakProgress >= node.spawnThreshold &&
						movingCount < MAX_ACTIVE_DRIPS &&
						this.drips.length < MAX_TOTAL_DRIPS
					) {
						const role = node.dripRole;
						const minSpacing = role === 'hero' ? 42 : role === 'medium' ? 36 : 24;
						const spawnX = px + node.jitterX;
						const spawnY = py + 3.2 + node.weight * 2.0;
						if (!this.hasNearbyDripNucleus(spawnX, spawnY, minSpacing)) {
							// Visible conservation of mass: dissolve soluble pigment in valleys while leaving waxy peak skeleton
							if (!node.drainageDone && role !== 'micro') {
								node.drainageDone = true;
								this.stampStrokeDrainageNotch(
									spawnX,
									py,
									stroke.rgb,
									stroke.isLight,
									stroke.granulation,
									node.weight,
									role === 'hero' ? 1.0 : 0.62
								);
							}
							const created = this.createDrip({
								sourceStrokeId: stroke.id,
								x: spawnX,
								y: spawnY,
								rgb: stroke.rgb,
								isLight: stroke.isLight,
								granulation: stroke.granulation,
								density: node.density,
								wetness,
								role,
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
		let anyBeadChanged = false;
		let photoCrossingChanged = false;

		for (const d of this.drips) {
			if (d.state === 'arrested') continue;

			const grad = this.waterEngine.sampleSurfaceGradient(d.x, d.y);

			if (d.state === 'swelling') {
				d.swellTime += dt;
				if (grad.wetness < 0.14) {
					// Paper dried out before bead could break away -> dry in place
					this.arrestDrip(d);
					anyBeadChanged = true;
					continue;
				}

				movingDrips++;
				anyBeadChanged = true;
				// Accumulate water & dissolved pigment from soaked mark during anticipation swell
				const swellRate = (0.62 + grad.wetness * 1.15) * dt;
				d.waterContent = Math.min(1, d.waterContent + swellRate * 0.7);
				d.mass = Math.min(d.targetSwellMass * 1.12, d.mass + swellRate * 0.95);
				const roleRadiusScale = d.role === 'hero' ? 3.55 : d.role === 'medium' ? 2.75 : 2.1;
				d.radius = (d.role === 'hero' ? 2.7 : d.role === 'medium' ? 2.1 : 1.7) + Math.pow(d.mass, 0.7) * roleRadiusScale;
				if (d.radius > d.maxRadius) d.maxRadius = d.radius;

				// Subtle downward sag as bead gets heavy
				d.y += dt * (2.2 + d.mass * 2.8);
				d.maxY = Math.max(d.maxY, d.y);

				// Surface tension vs gravity breakaway check
				const gravityForce = d.mass * (188 + d.waterContent * 138);
				const adhesion = d.breakawayThreshold * (1.1 - grad.wetness * 0.5) * (0.85 + grad.fiber * 0.3);
				if (gravityForce > adhesion || d.swellTime > (d.role === 'hero' ? 0.44 : 0.58)) {
					d.state = 'running';
					d.prevX = d.x;
					d.prevY = d.y;
					d.lastPaintedX = d.x;
					d.lastPaintedY = d.y;
					d.vy = d.role === 'micro' ? 20 + d.mass * 16 : 38 + d.mass * 34;
					d.vx = d.meanderBias * 4;
					// Second subtle drainage pull on hero breakaway so the concave notch reads unmistakably!
					if (d.role === 'hero' && d.drainagePullCount < 1) {
						d.drainagePullCount = 1;
						this.stampStrokeDrainageNotch(
							d.originX,
							d.originY - 3,
							{ r: d.r, g: d.g, b: d.b },
							d.isLight,
							d.granulation,
							0.9,
							0.78
						);
					}
					this.callbacks?.onDripBreakaway?.(clamp(d.mass * 0.68, 0.22, 0.95));
				}
				continue;
			}

			// Running drip physics: gravity-true downward run with living stick-slip pulsing,
			// organic cotton-rag micro-meander (4-14px), and 0.18s wet-into-wet mixing impact beats!
			movingDrips++;
			d.prevX = d.x;
			d.prevY = d.y;

			// Handle momentary physical edge catch along a mounted photo border or debossed hairline rule
			if (d.edgeCatchTimer > 0 && d.edgeCatchKind !== 'none') {
				anyBeadChanged = true;
				d.edgeCatchTimer -= dt;
				const catchProgress = 1 - clamp(d.edgeCatchTimer / Math.max(0.05, d.edgeCatchDuration), 0, 1);
				// Stay aligned vertically on the seam while swelling & pooling gently horizontally in place
				d.vx = 0;
				d.y = d.edgeCatchY;
				d.radius = Math.min(d.maxRadius * 1.18, Math.max(d.radius, 2.0 + Math.pow(d.mass, 0.72) * 3.7) + dt * 1.3);
				if (d.radius > d.maxRadius) d.maxRadius = d.radius;

				// Deposit a subtle horizontal capillary pool bead along the seam at mid-pause
				if (!d.edgeCatchPoolStamped && catchProgress >= 0.45) {
					d.edgeCatchPoolStamped = true;
					const poolHalfW =
						d.edgeCatchKind === 'photo_bottom'
							? clamp(3.8 + d.mass * 4.6, 3.8, 8.8)
							: d.edgeCatchKind === 'photo_top'
								? clamp(6.0 + d.mass * 7.2, 6.0, 14.0)
								: clamp(4.4 + d.mass * 5.2, 4.4, 10.4);
					const poolThick = clamp(d.radius * 0.92, 2.2, 5.6);
					this.stampSeamPoolOnTiles(
						d.x,
						d.edgeCatchY,
						poolHalfW,
						poolThick,
						{ r: d.r, g: d.g, b: d.b },
						d.isLight,
						d.granulation,
						d.edgeCatchKind
					);
					d.seamPools.push({
						dx: d.x - cx,
						y: d.edgeCatchY,
						halfW: poolHalfW,
						thickness: poolThick,
						r: d.r,
						g: d.g,
						b: d.b,
						isLight: d.isLight,
						granulation: d.granulation,
						kind: d.edgeCatchKind,
					});
					// Register horizontal edge-pool geometry so caretakers scrub the seam 100% spotless!
					d.points.push(
						{ dx: d.x - poolHalfW * 0.65 - cx, y: d.edgeCatchY },
						{ dx: d.x + poolHalfW * 0.65 - cx, y: d.edgeCatchY },
						{ dx: d.x - cx, y: d.edgeCatchY }
					);
					d.extraEraseRadius = Math.max(d.extraEraseRadius, Math.ceil(poolHalfW + 15));
				}

				if (d.edgeCatchTimer <= 0) {
					const releasedKind = d.edgeCatchKind;
					d.lastCrossedSeamY = d.edgeCatchY;
					d.edgeCatchKind = 'none';
					d.edgeCatchTimer = 0;
					d.edgeCatchPoolStamped = false;
					d.vx = 0;

					if (releasedKind === 'photo_top') {
						// Spill straight down over top border onto glossy satin photograph and accelerate!
						d.y = d.edgeCatchY + 1.8;
						d.onPhoto = true;
						d.vy = Math.max(64, 48 + d.mass * 52);
						this.callbacks?.onDripBreakaway?.(clamp(d.mass * 0.48, 0.22, 0.72));
					} else if (releasedKind === 'photo_bottom') {
						// Detach hanging bead straight down from bottom photo lip onto alabaster cotton rag
						d.y = d.edgeCatchY + 2.0;
						d.onPhoto = false;
						d.vy = Math.max(48, 38 + d.mass * 40);
						this.callbacks?.onDripBreakaway?.(clamp(d.mass * 0.42, 0.2, 0.68));
					} else {
						// Spill straight down across debossed hero hairline rule
						d.y = d.edgeCatchY + 1.5;
						d.vy = Math.max(44, 34 + d.mass * 34);
					}
					d.prevX = d.x;
					d.prevY = d.y;
					d.lastPaintedX = d.x;
					d.lastPaintedY = d.y;
					d.points.push({ dx: d.x - cx, y: d.y });
					d.lastRecordedX = d.x;
					d.lastRecordedY = d.y;
				}
				continue;
			}

			// Detect current material: mounted satin photograph vs alabaster cotton-rag paper
			const prevOnPhoto = d.onPhoto;
			const onPhoto = this.findPhotoBoxAt(d.x, d.y) !== null;
			d.onPhoto = onPhoto;
			if (prevOnPhoto !== onPhoto) {
				photoCrossingChanged = true;
			}

			const localTooth = this.waxEngine.samplePaperTooth(d.x, d.y);
			let isSticking = false;
			let isMixingPause = false;

			// 1. Wet-into-wet 0.18s impact beat: slow down 6-10 frames, swell as it drinks the second pigment, then surge!
			if (d.mixPauseTimer > 0) {
				isMixingPause = true;
				d.mixPauseTimer -= dt;
				d.vy = Math.max(4, d.vy * Math.exp(-11 * dt));
				d.vx *= Math.exp(-10 * dt);
				if (d.mixPauseTimer <= 0) {
					d.mixPauseTimer = 0;
					// Surge downward carrying the lush newly blended chromatic pigment!
					d.vy = Math.min(onPhoto ? 225 : 185, Math.max(d.vy, 66) + 42 + d.mass * 24);
					d.lurchDistRemaining = 26 + hashFloat(d.id * 313 + Math.floor(d.y)) * 19;
				}
			} else if (d.stickTimer > 0) {
				// 2. Stick-slip hesitation on a dry cellulose peak (70-160ms) while belly subtly swells, then SNAP loose!
				isSticking = true;
				d.stickTimer -= dt;
				d.vy = Math.max(2.5, d.vy * Math.exp(-13 * dt));
				d.vx *= Math.exp(-9 * dt);
				if (d.stickTimer <= 0) {
					d.stickTimer = 0;
					const hSnap = hashFloat(d.id * 719 + Math.floor(d.y * 3));
					// Crisp breakaway lurch of 20-45px!
					d.vy = Math.min(onPhoto ? 235 : 184, Math.max(46, d.vy + 42 + d.mass * 38 + hSnap * 24));
					d.lurchDistRemaining = d.role === 'hero' ? 24 + hSnap * 21 : 20 + hSnap * 18;
					// Pick a slight organic crease deflection when snapping past the peak
					d.meanderBias = clamp(d.meanderBias * 0.4 + (hSnap - 0.5) * 2.2, -1.4, 1.4);
				}
			} else {
				// 3. Normal gravity-dominant lurch velocity
				const surfaceGravityBoost = onPhoto ? 1.24 : 1.0;
				const gravityAccel =
					(156 + d.mass * 208) * (0.58 + grad.wetness * 0.78) * surfaceGravityBoost - grad.gy * (onPhoto ? 55 : 92);
				let drag: number;
				if (grad.wetness > 0.5) {
					drag = 1.55 + (1 - grad.wetness) * 1.45;
				} else if (grad.wetness >= 0.2) {
					drag = 2.9 + (0.5 - grad.wetness) * 5.0 + grad.fiber * (onPhoto ? 1.0 : 2.3);
				} else {
					drag = (onPhoto ? 5.2 : 8.0) + (0.2 - grad.wetness) * (onPhoto ? 18 : 30);
				}
				if (onPhoto) drag *= 0.65;

				const maxVy = onPhoto ? 238 : 182;
				d.vy = clamp((d.vy + gravityAccel * dt) * Math.exp(-drag * dt), 0, maxVy);
				if (d.vy > 48) fastRunningDrips++;
			}

			// True organic micro-meander (5-14px gentle S-curve deflection around cotton-rag creases & cockle valleys)
			// Gravity remains unmistakably downward — NEVER shoots sideways across the page!
			const tL = this.waxEngine.samplePaperTooth(d.x - 4.0, d.y);
			const tR = this.waxEngine.samplePaperTooth(d.x + 4.0, d.y);
			const toothGx = (tR - tL) * 0.5;
			const maxOffset = onPhoto ? 10.5 : d.role === 'hero' ? 14.5 : 11.5;
			const lateralOffset = d.x - d.originX;
			// Soft restoring pull only near the outer meander corridor so gravity always dominates
			const corridorPull =
				Math.abs(lateralOffset) > maxOffset * 0.62
					? -Math.sign(lateralOffset) * ((Math.abs(lateralOffset) - maxOffset * 0.62) / (maxOffset * 0.38)) * 110
					: 0;
			const sCurveWave =
				Math.sin(d.noisePhase + d.y * 0.036) * (onPhoto ? 34 : 52) +
				Math.cos(d.noisePhase * 1.45 + d.y * 0.019) * (onPhoto ? 22 : 34);
			const creaseForce =
				-grad.gx * (onPhoto ? 68 : 142) -
				toothGx * (onPhoto ? 42 : 84) +
				sCurveWave +
				d.meanderBias * (onPhoto ? 18 : 28) +
				corridorPull;
			const maxLateral = Math.min(onPhoto ? 26 : 38, Math.max(5, d.vy * 0.38));
			d.vx = clamp((d.vx + creaseForce * dt) * Math.exp(-3.6 * dt), -maxLateral, maxLateral);

			const nextX = clamp(d.x + d.vx * dt, 10, Math.max(20, bounds.width - 10));
			const nextY = d.y + d.vy * dt;

			// Check if this step crosses a mounted photo top border, bottom lip, or hero hairline seam
			const crossedSeam = this.findCrossedHorizontalSeam(d.prevX, d.prevY, nextX, nextY, d.lastCrossedSeamY);
			if (crossedSeam && d.mass > 0.14) {
				anyBeadChanged = true;
				const seamX = clamp(nextX, crossedSeam.left + 4, crossedSeam.right - 4);
				const preDist = Math.hypot(seamX - d.lastPaintedX, crossedSeam.y - d.lastPaintedY);
				if (preDist >= 0.4) {
					const preW = clamp(d.radius * (onPhoto ? 0.38 : 0.44), 0.9, 3.2);
					const preAlpha = clamp(0.28 + d.pigmentLoad * 0.24, 0.22, 0.52);
					const w0 = d.hasTrailStart ? d.prevTrailWidth : preW;
					const segNx = -(crossedSeam.y - d.lastPaintedY) / preDist;
					const segNy = (seamX - d.lastPaintedX) / preDist;
					const nx0 = d.hasTrailStart ? d.prevNx : segNx;
					const ny0 = d.hasTrailStart ? d.prevNy : segNy;
					this.paintTrailSegmentOnTiles(
						d.lastPaintedX,
						d.lastPaintedY,
						seamX,
						crossedSeam.y,
						nx0,
						ny0,
						segNx,
						segNy,
						w0,
						preW,
						d.prevEdgeOffL,
						d.prevEdgeOffR,
						0,
						0,
						{ r: d.r, g: d.g, b: d.b },
						preAlpha,
						d.isLight,
						d.granulation,
						onPhoto
					);
					d.segments.push({
						dx0: d.lastPaintedX - cx,
						y0: d.lastPaintedY,
						dx1: seamX - cx,
						y1: crossedSeam.y,
						nx0,
						ny0,
						nx1: segNx,
						ny1: segNy,
						width0: w0,
						width1: preW,
						edgeOffL0: d.prevEdgeOffL,
						edgeOffR0: d.prevEdgeOffR,
						edgeOffL1: 0,
						edgeOffR1: 0,
						r: d.r,
						g: d.g,
						b: d.b,
						alpha: preAlpha,
						isLight: d.isLight,
						granulation: d.granulation,
					});
					d.prevTrailWidth = preW;
					d.prevEdgeOffL = 0;
					d.prevEdgeOffR = 0;
					d.prevNx = segNx;
					d.prevNy = segNy;
					d.hasTrailStart = true;
					d.lastPaintedX = seamX;
					d.lastPaintedY = crossedSeam.y;
				}
				const hSeam = hashFloat(d.id * 613 + Math.floor(crossedSeam.y));
				d.x = seamX;
				d.y = crossedSeam.y;
				d.minY = Math.min(d.minY, d.y);
				d.maxY = Math.max(d.maxY, d.y);
				d.edgeCatchKind = crossedSeam.kind;
				d.edgeCatchY = crossedSeam.y;
				d.edgeCatchLeft = crossedSeam.left;
				d.edgeCatchRight = crossedSeam.right;
				d.edgeCatchDuration =
					crossedSeam.kind === 'photo_top'
						? 0.16 + hSeam * 0.16
						: crossedSeam.kind === 'photo_bottom'
							? 0.16 + hSeam * 0.14
							: 0.14 + hSeam * 0.12;
				d.edgeCatchTimer = d.edgeCatchDuration;
				d.edgeCatchSpreadDir = Math.abs(d.vx) > 4 ? (d.vx >= 0 ? 1 : -1) : hSeam < 0.5 ? -1 : 1;
				d.edgeCatchPoolStamped = false;
				d.vx *= 0.3;
				d.vy = 0;
				d.points.push({ dx: d.x - cx, y: d.y });
				d.lastRecordedX = d.x;
				d.lastRecordedY = d.y;
				continue;
			}

			const stepDist = Math.hypot(nextX - d.x, nextY - d.y);
			if (stepDist > 0.05 || isSticking || isMixingPause) {
				anyBeadChanged = true;
			}

			d.x = nextX;
			d.y = nextY;
			d.distanceTraveled += stepDist;
			d.minY = Math.min(d.minY, d.y);
			d.maxY = Math.max(d.maxY, d.y);

			// Stick-slip trigger after completing a 20-45px lurch (hesitate on a dry cellulose peak!)
			if (!isSticking && !isMixingPause && d.role !== 'micro') {
				d.lurchDistRemaining -= stepDist;
				if (d.lurchDistRemaining <= 0 && d.distanceTraveled < d.maxTravelLimit - 14) {
					const hStick = hashFloat(d.id * 563 + Math.floor(d.distanceTraveled * 2));
					// Hesitate more often on textured cotton rag, occasionally on satin photo
					const stickChance = onPhoto ? 0.34 : 0.72 + (localTooth > 0.52 ? 0.18 : 0);
					if (hStick < stickChance) {
						d.stickDuration = 0.07 + hashFloat(d.id * 887 + Math.floor(d.y)) * 0.09; // 70-160ms
						d.stickTimer = d.stickDuration;
					} else {
						d.lurchDistRemaining = 22 + hStick * 20;
					}
				}
			}

			// Hydrate from saturated areas; alabaster cotton rag absorbs much faster than satin photo paper
			if (grad.wetness > 0.35) {
				d.waterContent = Math.min(1, d.waterContent + dt * (onPhoto ? 0.5 : 0.42));
			} else {
				const absorbFactor = onPhoto ? 0.58 : 1.0;
				d.waterContent = Math.max(0.08, d.waterContent - dt * (0.62 + (0.35 - grad.wetness) * 2.1) * absorbFactor);
			}

			// Mass conservation: deplete proportionally so hero runs travel deep, mediums stop halfway, micros sag 6-14px
			const dryPenalty = grad.wetness < 0.22 ? (onPhoto ? 1.85 : 2.65) : 1.0;
			const surfaceDeplete = onPhoto ? 0.64 : 1.0;
			const roleDepleteMult = d.role === 'hero' ? 0.78 : d.role === 'medium' ? 1.18 : 2.4;
			const depleteRate =
				(0.0026 + (1 - grad.wetness) * 0.0038) *
				dryPenalty *
				surfaceDeplete *
				roleDepleteMult *
				(1 / Math.max(0.35, d.initialMass));
			d.mass = Math.max(0, d.mass - stepDist * depleteRate);
			d.pigmentLoad = Math.max(0.24, d.pigmentLoad - stepDist * (onPhoto ? 0.00085 : 0.00115));

			// Inverted drip silhouette: HEAVY bulbous leading bottom meniscus belly!
			// (Swells noticeably extra during stick hesitation or wet-into-wet mixing impact pause!)
			const pauseSwell = isMixingPause ? 1.24 : isSticking ? 1.12 : 1.0;
			const roleHeadBase = d.role === 'hero' ? 3.2 : d.role === 'medium' ? 2.4 : 2.0;
			const roleHeadGain = d.role === 'hero' ? (onPhoto ? 3.8 : 4.2) : d.role === 'medium' ? 2.9 : 2.0;
			const headRadius = (roleHeadBase + Math.pow(Math.max(0, d.mass), 0.68) * roleHeadGain) * pauseSwell;
			d.radius = headRadius;
			if (headRadius > d.maxRadius) d.maxRadius = headRadius;

			// Paint CRISP-EDGED STARVED NECK watercolor ribbon onto z:2 wax tiles (ZERO rootFlare carrot cone!)
			// Accumulate to >= 1.8px from lastPaintedX/Y to avoid sub-pixel gradient quad spam (~3x fewer tile draws!)
			const paintDist = Math.hypot(d.x - d.lastPaintedX, d.y - d.lastPaintedY);
			if (paintDist >= 1.8) {
				// Starved neck: narrows quickly out of the eroded stroke notch (~0.34-0.54 of bulbous headRadius)
				// Pinches thinner during fast lurches, swells slightly during stick/mix hesitations!
				const speedStretch = clamp(d.vy / 150, 0, 1);
				const baseNeckRatio = isMixingPause
					? 0.68
					: isSticking
						? 0.56
						: 0.48 - speedStretch * 0.14;
				const topPinch = d.distanceTraveled < 10 ? 1.14 - (d.distanceTraveled / 10) * 0.22 : 1.0;
				const organicPinch =
					0.84 +
					Math.sin(d.noisePhase + d.distanceTraveled * 0.088) * 0.18 +
					Math.cos(d.noisePhase * 1.7 + d.distanceTraveled * 0.038) * 0.12 +
					(0.5 - localTooth) * 0.16;
				const halfWidth = clamp(
					headRadius * baseNeckRatio * topPinch * organicPinch,
					d.role === 'hero' ? 1.15 : 0.85,
					d.role === 'hero' ? 3.45 : 2.35
				);

				// Organic slight left/right boundary jitter so the crisp edge feels genuinely liquid on cotton rag
				const edgeJitterScale = onPhoto ? 0.32 : 0.72;
				const edgeOffL =
					(Math.sin(d.noisePhase * 2.1 + d.distanceTraveled * 0.15) * 0.55 + (localTooth - 0.5) * 0.9) *
					edgeJitterScale;
				const edgeOffR =
					(Math.cos(d.noisePhase * 1.9 + d.distanceTraveled * 0.13) * 0.55 + (0.5 - localTooth) * 0.9) *
					edgeJitterScale;

				const w0 = d.hasTrailStart ? d.prevTrailWidth : halfWidth * 1.06;
				const offL0 = d.hasTrailStart ? d.prevEdgeOffL : edgeOffL;
				const offR0 = d.hasTrailStart ? d.prevEdgeOffR : edgeOffR;

				const segDx = d.x - d.lastPaintedX;
				const segDy = d.y - d.lastPaintedY;
				const segLen = Math.max(0.001, paintDist);
				const rawNx = -segDy / segLen;
				const rawNy = segDx / segLen;
				// Smooth continuous normal transition across curved trail vertices (zero kinks, zero overlap gaps!)
				let nx1 = rawNx;
				let ny1 = rawNy;
				if (d.hasTrailStart) {
					const bx = d.prevNx * 0.35 + rawNx * 0.65;
					const by = d.prevNy * 0.35 + rawNy * 0.65;
					const bLen = Math.hypot(bx, by);
					if (bLen > 0.001) {
						nx1 = bx / bLen;
						ny1 = by / bLen;
					}
				}
				const nx0 = d.hasTrailStart ? d.prevNx : nx1;
				const ny0 = d.hasTrailStart ? d.prevNy : ny1;

				const ribbonAlpha = d.isLight
					? clamp(0.32 + d.pigmentLoad * 0.26, 0.26, 0.58)
					: clamp(0.24 + d.pigmentLoad * 0.26, 0.2, 0.52);

				this.paintTrailSegmentOnTiles(
					d.lastPaintedX,
					d.lastPaintedY,
					d.x,
					d.y,
					nx0,
					ny0,
					nx1,
					ny1,
					w0,
					halfWidth,
					offL0,
					offR0,
					edgeOffL,
					edgeOffR,
					{ r: d.r, g: d.g, b: d.b },
					ribbonAlpha,
					d.isLight,
					d.granulation,
					onPhoto
				);

				d.segments.push({
					dx0: d.lastPaintedX - cx,
					y0: d.lastPaintedY,
					dx1: d.x - cx,
					y1: d.y,
					nx0,
					ny0,
					nx1,
					ny1,
					width0: w0,
					width1: halfWidth,
					edgeOffL0: offL0,
					edgeOffR0: offR0,
					edgeOffL1: edgeOffL,
					edgeOffR1: edgeOffR,
					r: d.r,
					g: d.g,
					b: d.b,
					alpha: ribbonAlpha,
					isLight: d.isLight,
					granulation: d.granulation,
				});

				d.prevTrailWidth = halfWidth;
				d.prevEdgeOffL = edgeOffL;
				d.prevEdgeOffR = edgeOffR;
				d.prevNx = nx1;
				d.prevNy = ny1;
				d.hasTrailStart = true;
				d.lastPaintedX = d.x;
				d.lastPaintedY = d.y;
			}

			// Record cleanable polyline vertex every ~10px for exact caretaker tracing
			if (Math.hypot(d.x - d.lastRecordedX, d.y - d.lastRecordedY) >= 10) {
				d.points.push({ dx: d.x - cx, y: d.y });
				d.lastRecordedX = d.x;
				d.lastRecordedY = d.y;
			}

			// Wet-into-wet mixing when crossing another wet crayon mark (with 0.18s impact beat!)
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
							0.42
						);
						d.r = mixed.rgb.r;
						d.g = mixed.rgb.g;
						d.b = mixed.rgb.b;
						d.scattering = mixed.scattering;
						d.isLight = mixed.isLight;
						const wCurr = Math.max(0.25, d.mass * d.pigmentLoad);
						d.granulation = (d.granulation * wCurr + crossed.granulation * 0.42) / (wCurr + 0.42);
						d.mass = Math.min(1.75, d.mass + 0.18);
						d.pigmentLoad = Math.min(1, d.pigmentLoad + 0.16);
						// Trigger 0.18s wet-into-wet impact beat: pause 6-10 frames, swell, cauliflower bloom, then surge!
						d.mixPauseDuration = 0.17 + hashFloat(d.id * 461 + crossed.id * 37) * 0.04;
						d.mixPauseTimer = d.mixPauseDuration;
						d.stickTimer = 0;
						// Stamp a tooth-broken feathered watercolor cauliflower backrun right at the junction!
						this.stampWetMixBloomOnTiles(d.x, d.y, mixed.rgb, mixed.isLight, d.granulation, d.radius * 2.25);
						d.extraEraseRadius = Math.max(d.extraEraseRadius, Math.ceil(d.radius * 2.4 + 14));
					}
				}
			}

			// Check arrest / drying conditions
			const hitBottom = d.y >= bounds.height - 26;
			const ranOut = d.mass <= 0.075 || d.distanceTraveled >= d.maxTravelLimit;
			const stalledDry = !isSticking && !isMixingPause && d.vy < 4.5 && grad.wetness < 0.18 && d.distanceTraveled > 6;
			const stalledAnywhere = !isSticking && !isMixingPause && d.vy < 2.2 && d.distanceTraveled > 18;
			if (hitBottom || ranOut || stalledDry || stalledAnywhere) {
				this.arrestDrip(d);
			}
		}

		// 3. Drip-to-drip coalescence & wet-into-wet subtractive color mixing
		this.resolveDripCoalescence();

		if (photoCrossingChanged) {
			this.syncMarkedPrintElements();
		}

		// Whisper-quiet trickle foley when multiple drips actively slide
		if (fastRunningDrips >= 2 && ts - this.lastTrickleAudioAt > 560) {
			this.lastTrickleAudioAt = ts;
			this.callbacks?.onTrickleTick?.();
		}

		// 4. Render glistening moving drop heads onto the z:2 transient live canvas (skip if no drips moved)
		const stillMoving = this.hasMovingDrips();
		if (stillMoving) {
			const wasHidden = this.liveCanvas.hidden;
			if (wasHidden) this.liveCanvas.hidden = false;
			if (anyBeadChanged || wasHidden) {
				this.renderLiveBeads();
			}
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
				survivor.granulation = (survivor.granulation * wS + absorbed.granulation * wA) / (wS + wA);
				survivor.role = survivor.role === 'hero' || absorbed.role === 'hero' ? 'hero' : 'medium';
				survivor.mass = Math.min(1.85, survivor.mass + absorbed.mass * 0.85);
				survivor.maxTravelLimit = Math.max(survivor.maxTravelLimit, survivor.distanceTraveled + 140);
				survivor.pigmentLoad = Math.min(1.0, Math.max(survivor.pigmentLoad, absorbed.pigmentLoad) + 0.14);
				survivor.waterContent = Math.min(1.0, Math.max(survivor.waterContent, absorbed.waterContent) + 0.18);
				survivor.state = 'running';
				survivor.mixPauseDuration = 0.18;
				survivor.mixPauseTimer = 0.18;
				survivor.stickTimer = 0;
				survivor.vx = (survivor.vx * wS + absorbed.vx * wA) / (wS + wA);
				survivor.radius = 2.8 + Math.pow(survivor.mass, 0.68) * 4.1;
				if (survivor.radius > survivor.maxRadius) survivor.maxRadius = survivor.radius;

				// Stamp a tooth-broken feathered watercolor cauliflower backrun where the two drops merged
				this.stampWetMixBloomOnTiles(
					survivor.x,
					survivor.y,
					mixed.rgb,
					mixed.isLight,
					survivor.granulation,
					survivor.radius * 2.35
				);
				survivor.extraEraseRadius = Math.max(survivor.extraEraseRadius, Math.ceil(survivor.radius * 2.5 + 14));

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
				d.granulation,
				clamp(0.45 + d.pigmentLoad * 0.45, 0.42, 0.88),
				d.onPhoto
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
	 * Build a smooth closed multi-lobed organic capillary contour ("watercolor cauliflower")
	 * warped by real cotton-rag fiber noise and 256x256 paper-tooth heightmap.
	 * Hard-clamped well inside caretaker eraseRadius so zero edge tint survives scrubbing.
	 */
	private traceOrganicCloudPath(
		ctx: CanvasRenderingContext2D,
		centerX: number,
		centerY: number,
		worldY: number,
		baseRadius: number,
		scaleX: number,
		scaleY: number,
		rotAngle: number,
		seed: number,
		fiber: number,
		onPhoto: boolean,
		maxReach = 18.5
	): Array<{ x: number; y: number }> {
		const lobes = 14;
		const phaseA = hashFloat(seed * 17 + 3) * Math.PI * 2;
		const phaseB = hashFloat(seed * 41 + 11) * Math.PI * 2;
		const phaseC = hashFloat(seed * 89 + 23) * Math.PI * 2;
		const cosR = Math.cos(rotAngle);
		const sinR = Math.sin(rotAngle);
		const ragAmp = onPhoto ? 0.16 : 0.34;
		const pts: Array<{ x: number; y: number }> = [];

		for (let i = 0; i < lobes; i++) {
			const theta = (i / lobes) * Math.PI * 2;
			const cT = Math.cos(theta);
			const sT = Math.sin(theta);
			const sx = centerX + cT * baseRadius * 0.72;
			const sy = worldY + sT * baseRadius * 0.72;
			const localTooth = this.waxEngine.samplePaperTooth(sx, sy);

			// Multi-harmonic organic cauliflower lobes + cotton-fiber warp + subtle downward gravity sag
			const harmonic =
				0.78 +
				Math.sin(theta * 2 + phaseA) * (onPhoto ? 0.11 : 0.19) +
				Math.cos(theta * 3 - phaseB) * (onPhoto ? 0.08 : 0.15) +
				Math.sin(theta * 5 + phaseC) * (onPhoto ? 0.04 : 0.08) +
				(localTooth - 0.5) * ragAmp +
				(fiber - 0.5) * (onPhoto ? 0.08 : 0.18) +
				(sT > 0 ? sT * 0.1 : 0);

			const rad = clamp(baseRadius * harmonic, baseRadius * 0.42, maxReach);
			const lx = cT * rad * scaleX;
			const ly = sT * rad * scaleY;
			pts.push({
				x: centerX + lx * cosR - ly * sinR,
				y: centerY + lx * sinR + ly * cosR,
			});
		}

		ctx.beginPath();
		const last = pts[pts.length - 1];
		const first = pts[0];
		ctx.moveTo((last.x + first.x) * 0.5, (last.y + first.y) * 0.5);
		for (let i = 0; i < pts.length; i++) {
			const curr = pts[i];
			const next = pts[(i + 1) % pts.length];
			ctx.quadraticCurveTo(curr.x, curr.y, (curr.x + next.x) * 0.5, (curr.y + next.y) * 0.5);
		}
		ctx.closePath();
		return pts;
	}

	/**
	 * Paint a broken, paper-tooth-modulated capillary tide-mark along a contour.
	 * NEVER draws a continuous uniform vector stroke — pigment gathers only where
	 * paper fibers wick outward, breaking naturally across hydrophobic ridges.
	 */
	private stampToothBrokenCapillaryRim(
		ctx: CanvasRenderingContext2D,
		pts: ReadonlyArray<{ x: number; y: number }>,
		tileTop: number,
		rimR: number,
		rimG: number,
		rimB: number,
		baseAlpha: number,
		onPhoto: boolean,
		closed: boolean,
		gravityBias = true
	): void {
		const count = closed ? pts.length : pts.length - 1;
		if (count <= 0) return;

		let avgY = 0;
		for (let i = 0; i < pts.length; i++) avgY += pts[i].y;
		avgY /= pts.length;

		for (let i = 0; i < count; i++) {
			const p0 = pts[i];
			const p1 = pts[(i + 1) % pts.length];
			const segLen = Math.hypot(p1.x - p0.x, p1.y - p0.y);
			const steps = Math.max(1, Math.min(6, Math.ceil(segLen / 2.2)));
			for (let s = 0; s < steps; s++) {
				const t = (s + 0.5) / steps;
				const x = p0.x + (p1.x - p0.x) * t;
				const y = p0.y + (p1.y - p0.y) * t;
				const wy = y + tileTop;
				const tooth = this.waxEngine.samplePaperTooth(x, wy);
				// Break rim organically across raised tooth ridges on cotton paper
				const cutoff = onPhoto ? 0.82 : 0.64;
				if (tooth > cutoff) continue;
				const toothFactor = (cutoff - tooth) / cutoff;
				const gravWeight = gravityBias ? (y >= avgY ? 1.18 : 0.72) : 1.0;
				const alpha = clamp(baseAlpha * (0.32 + toothFactor * 1.12) * gravWeight, 0.04, 0.72);
				const dabR = (onPhoto ? 0.52 : 0.68) + toothFactor * (onPhoto ? 0.45 : 1.05);
				ctx.fillStyle = `rgba(${rimR},${rimG},${rimB},${alpha.toFixed(3)})`;
				ctx.beginPath();
				ctx.arc(x, y, dabR, 0, Math.PI * 2);
				ctx.fill();
			}
		}
	}

	/**
	 * Heavy mineral pigment flocculation: settles fine darker mineral micro-grain strictly
	 * into recessed cold-press cotton-rag paper valleys (tooth < 0.48).
	 * Active for Prussian Cobalt, Burnt Umber, Verdigris, and Lamp Charcoal; skipped on glossy photos.
	 */
	private stampMineralGranulation(
		ctx: CanvasRenderingContext2D,
		centerX: number,
		centerY: number,
		tileTop: number,
		rx: number,
		ry: number,
		granR: number,
		granG: number,
		granB: number,
		granulation: number,
		baseAlpha: number,
		seed: number,
		samples: number
	): void {
		if (granulation < 0.36) return;
		const strength = clamp((granulation - 0.32) / 0.6, 0, 1);
		for (let i = 0; i < samples; i++) {
			const ang = hashFloat(seed + i * 37) * Math.PI * 2;
			const dist = Math.sqrt(hashFloat(seed + i * 71 + 11));
			const gx = centerX + Math.cos(ang) * rx * dist;
			const gy = centerY + Math.sin(ang) * ry * dist;
			const tooth = this.waxEngine.samplePaperTooth(gx, gy + tileTop);
			// Flocculate strictly into recessed paper valleys
			if (tooth > 0.47) continue;
			const valleyDepth = (0.47 - tooth) / 0.47;
			const a = clamp(baseAlpha * strength * (0.38 + valleyDepth * 0.95), 0.05, 0.46);
			const gw = 0.75 + valleyDepth * 1.15;
			const gh = 0.65 + valleyDepth * 0.95;
			ctx.fillStyle = `rgba(${granR},${granG},${granB},${a.toFixed(3)})`;
			ctx.fillRect(gx - gw * 0.5, gy - gh * 0.5, gw, gh);
		}
	}

	/**
	 * Dual-layer Crayola / Neocolor Wax-Resist Dissolution:
	 * Water dissolves & bleeds soluble pigment from paper valleys downward while preserving
	 * a hydrophobic waxy tooth ghost clinging to the raised cotton-paper peaks — never
	 * punching clean uniform holes with destination-out!
	 */
	private stampStrokeDissolutionHalo(
		pageX: number,
		pageY: number,
		rgb: RGB,
		isLight: boolean,
		granulation: number,
		weight: number,
		stage: 1 | 2
	): void {
		const onPhoto = this.findPhotoBoxAt(pageX, pageY) !== null;
		const gradSample = this.waterEngine.sampleSurfaceGradient(pageX, pageY);
		const fiber = gradSample.fiber;
		const tooth = this.waxEngine.samplePaperTooth(pageX, pageY);
		const seed = Math.floor(pageX * 13 + pageY * 29 + stage * 101);

		const baseRadius = onPhoto
			? (stage === 1 ? 7.2 : 9.4) + weight * 2.1
			: (stage === 1 ? 8.8 : 11.4) + weight * 2.6;
		const maxReach = onPhoto ? 13.5 : 17.0;
		const r = Math.round(rgb.r);
		const g = Math.round(rgb.g);
		const b = Math.round(rgb.b);
		// Soluble pigment deepens & saturates in chroma when wet
		const wetR = isLight ? Math.min(255, r + 4) : Math.max(0, Math.round(r * 0.86));
		const wetG = isLight ? Math.min(255, g + 4) : Math.max(0, Math.round(g * 0.86));
		const wetB = isLight ? Math.min(255, b + 4) : Math.max(0, Math.round(b * 0.86));
		const edgeR = isLight ? Math.min(255, r + 5) : Math.max(0, Math.round(r * 0.62));
		const edgeG = isLight ? Math.min(255, g + 5) : Math.max(0, Math.round(g * 0.62));
		const edgeB = isLight ? Math.min(255, b + 5) : Math.max(0, Math.round(b * 0.62));
		// Paraffin wax ghost is slightly drier/paler than wet dissolved pigment
		const waxR = isLight ? r : Math.min(255, Math.round(r * 0.92 + 24));
		const waxG = isLight ? g : Math.min(255, Math.round(g * 0.92 + 22));
		const waxB = isLight ? b : Math.min(255, Math.round(b * 0.92 + 19));

		this.waxEngine.withTilesInYRange(pageY - maxReach - 6, pageY + maxReach + 8, true, (ctx, top) => {
			const ly = pageY - top;
			ctx.save();

			// 1. Tooth-selective soluble pigment erosion: dissolve primarily from valleys & mid-slopes,
			//    SPARING raised hydrophobic paraffin wax peaks (tooth >= 0.56) and preserving cohesive
			//    hydrophobic wax body on satin photographs (never breaking diagonal strokes into periodic dots!).
			ctx.globalCompositeOperation = 'destination-out';
			const liftRadius = (onPhoto ? 6.8 : 8.2) + weight * 2.4;
			const liftBase = stage === 1 ? (onPhoto ? 0.14 : 0.3) : onPhoto ? 0.08 : 0.16;
			const microCells = onPhoto ? 12 : 20;
			for (let k = 0; k < microCells; k++) {
				const ang = hashFloat(seed + k * 23) * Math.PI * 2;
				const rad = Math.sqrt(hashFloat(seed + k * 47 + 7)) * liftRadius;
				const gx = pageX + Math.cos(ang) * rad * 1.25;
				const gy = pageY + (stage === 2 ? 1.8 : 0.2) + Math.sin(ang) * rad * 0.85;
				const cellTooth = this.waxEngine.samplePaperTooth(gx, gy);
				// Hydrophobic paraffin resist on raised peaks (both cotton paper & satin photo emulsion!)
				if (cellTooth > (onPhoto ? 0.48 : 0.55)) continue;
				const valleyMask = clamp(((onPhoto ? 0.5 : 0.57) - cellTooth) / 0.4, 0.2, 1.0);
				const cellAlpha = clamp(liftBase * valleyMask * (1 - (rad / (liftRadius + 1)) * 0.45), 0.04, 0.34);
				const cellR = (onPhoto ? 2.2 : 2.0) + valleyMask * 1.9;
				ctx.fillStyle = `rgba(0,0,0,${cellAlpha.toFixed(3)})`;
				ctx.beginPath();
				ctx.arc(gx, gy - top, cellR, 0, Math.PI * 2);
				ctx.fill();
			}
			ctx.globalCompositeOperation = 'source-over';

			// 2. Bleed rich translucent soluble pigment downward below the stroke (wide overlapping wash so
			//    adjacent nodes fuse seamlessly into a continuous softened stroke rather than 16px dots!)
			const shiftX = (hashFloat(seed + 7) - 0.5) * (onPhoto ? 2.4 : 3.6);
			const shiftY = (stage === 2 ? 3.8 : 1.9) + (hashFloat(seed + 19) - 0.5) * 1.4;
			const cloudX = pageX + shiftX;
			const cloudY = ly + shiftY;
			const rot = (hashFloat(seed + 31) - 0.5) * 0.35;
			const sagScaleY = stage === 2 ? 1.18 : 1.04;

			if (isLight) {
				const coreAlpha = (onPhoto ? 0.26 : 0.22) * (stage === 1 ? 1.0 : 0.72) * (0.84 + tooth * 0.24);
				this.traceOrganicCloudPath(
					ctx,
					cloudX,
					cloudY,
					pageY + shiftY,
					baseRadius * 0.94,
					1.12,
					sagScaleY,
					rot,
					seed,
					fiber,
					onPhoto,
					maxReach
				);
				ctx.fillStyle = `rgba(${wetR},${wetG},${wetB},${coreAlpha.toFixed(3)})`;
				ctx.fill();
			} else {
				// Dye-like pigments form smoother, luminous translucent glazes; mineral pigments flocculate into valleys
				const glazeLuma = granulation < 0.35 ? 1.08 : 0.95;
				const coreAlpha =
					(onPhoto ? 0.24 : 0.26) * (stage === 1 ? 1.0 : 0.76) * (0.8 + (1 - tooth) * 0.32) * glazeLuma;
				const rimAlpha = (onPhoto ? 0.16 : 0.26) * (stage === 1 ? 0.88 : 1.0);

				const pts = this.traceOrganicCloudPath(
					ctx,
					cloudX,
					cloudY,
					pageY + shiftY,
					baseRadius * (onPhoto ? 1.06 : 0.96),
					onPhoto ? 1.22 : 1.12,
					sagScaleY,
					rot,
					seed,
					fiber,
					onPhoto,
					maxReach
				);
				const washGrad = ctx.createRadialGradient(
					cloudX,
					cloudY - baseRadius * 0.2,
					baseRadius * 0.12,
					cloudX,
					cloudY + baseRadius * 0.18,
					baseRadius * 1.15
				);
				washGrad.addColorStop(0, `rgba(${wetR},${wetG},${wetB},${(coreAlpha * 0.84).toFixed(3)})`);
				washGrad.addColorStop(0.75, `rgba(${wetR},${wetG},${wetB},${coreAlpha.toFixed(3)})`);
				washGrad.addColorStop(1, `rgba(${edgeR},${edgeG},${edgeB},${(coreAlpha * 1.15).toFixed(3)})`);
				ctx.fillStyle = washGrad;
				ctx.fill();

				// Tooth-broken capillary tide-marks (ZERO uniform 1px vector strokes!)
				this.stampToothBrokenCapillaryRim(ctx, pts, top, edgeR, edgeG, edgeB, rimAlpha, onPhoto, true, true);

				// Heavy mineral flocculation settling into recessed paper valleys
				if (!onPhoto && granulation > 0.42) {
					this.stampMineralGranulation(
						ctx,
						cloudX,
						cloudY,
						top,
						baseRadius * 0.95,
						baseRadius * sagScaleY * 0.9,
						edgeR,
						edgeG,
						edgeB,
						granulation,
						coreAlpha * 0.95,
						seed + 193,
						16
					);
				}
			}

			// 3. Preserve faint hydrophobic waxy tooth ghost clinging to the original stroke's raised paper peaks!
			if (!onPhoto) {
				const ghostCount = stage === 1 ? 14 : 9;
				for (let k = 0; k < ghostCount; k++) {
					const ang = hashFloat(seed + k * 59 + 3) * Math.PI * 2;
					const rad = Math.sqrt(hashFloat(seed + k * 83 + 17)) * (5.2 + weight * 2.2);
					const gx = pageX + Math.cos(ang) * rad * 1.12;
					const gy = pageY + Math.sin(ang) * rad * 0.78;
					const peakTooth = this.waxEngine.samplePaperTooth(gx, gy);
					if (peakTooth < 0.55) continue; // Strictly raised paraffin peaks!
					const peakStrength = (peakTooth - 0.55) / 0.45;
					const waxAlpha = clamp((0.14 + peakStrength * 0.24) * (stage === 1 ? 1.0 : 0.72), 0.08, 0.34);
					const fw = 1.0 + peakStrength * 1.5;
					const fh = 0.85 + peakStrength * 1.25;
					ctx.fillStyle = `rgba(${waxR},${waxG},${waxB},${waxAlpha.toFixed(3)})`;
					ctx.fillRect(gx - fw * 0.5, gy - top - fh * 0.5, fw, fh);
				}
			}

			ctx.restore();
		});
	}

	/**
	 * Visible Conservation of Mass with Wax-Resist Skeleton:
	 * Dissolves soluble pigment from valleys right above hero & medium drip nuclei while leaving
	 * a weathered paraffin wax peak skeleton, and slumps soluble pigment downward into the starved neck.
	 */
	private stampStrokeDrainageNotch(
		pageX: number,
		pageY: number,
		rgb: RGB,
		isLight: boolean,
		granulation: number,
		weight: number,
		intensity: number
	): void {
		const onPhoto = this.findPhotoBoxAt(pageX, pageY) !== null;
		const fiber = this.waterEngine.sampleSurfaceGradient(pageX, pageY).fiber;
		const seed = Math.floor(pageX * 37 + pageY * 61 + intensity * 197);
		const notchRad = clamp((5.4 + weight * 2.2) * (0.72 + intensity * 0.35), 4.8, 10.5);
		const r = Math.round(rgb.r);
		const g = Math.round(rgb.g);
		const b = Math.round(rgb.b);
		const darkR = isLight ? Math.min(255, r + 2) : Math.max(0, Math.round(r * 0.68));
		const darkG = isLight ? Math.min(255, g + 2) : Math.max(0, Math.round(g * 0.68));
		const darkB = isLight ? Math.min(255, b + 2) : Math.max(0, Math.round(b * 0.68));
		const waxR = isLight ? r : Math.min(255, Math.round(r * 0.92 + 24));
		const waxG = isLight ? g : Math.min(255, Math.round(g * 0.92 + 22));
		const waxB = isLight ? b : Math.min(255, Math.round(b * 0.92 + 19));

		this.waxEngine.withTilesInYRange(pageY - notchRad - 4, pageY + notchRad + 14, true, (ctx, top) => {
			const ly = pageY - top;
			ctx.save();

			// 1. Tooth-selective drainage thinning on lower stroke edge (spares raised wax peaks!)
			ctx.globalCompositeOperation = 'destination-out';
			const erodeY = ly + 3.0;
			const erodeBase = isLight
				? clamp(0.24 + intensity * 0.14, 0.2, 0.4)
				: clamp(0.32 + intensity * 0.18, 0.28, 0.5);
			const cells = onPhoto ? 12 : 18;
			for (let k = 0; k < cells; k++) {
				const ang = hashFloat(seed + k * 31) * Math.PI * 2;
				const dist = Math.sqrt(hashFloat(seed + k * 53 + 9)) * notchRad;
				const gx = pageX + Math.cos(ang) * dist * 1.18;
				const gy = pageY + 3.0 + Math.sin(ang) * dist * 0.7;
				const cellTooth = this.waxEngine.samplePaperTooth(gx, gy);
				if (!onPhoto && cellTooth > 0.58) continue;
				const mask = onPhoto ? 1.0 : clamp((0.6 - cellTooth) / 0.45, 0.22, 1.0);
				const a = clamp(erodeBase * mask * (1 - (dist / (notchRad + 1)) * 0.42), 0.06, 0.48);
				ctx.fillStyle = `rgba(0,0,0,${a.toFixed(3)})`;
				ctx.beginPath();
				ctx.arc(gx, gy - top, 1.9 + mask * 1.9, 0, Math.PI * 2);
				ctx.fill();
			}

			// 2. Repaint slumped soluble pigment sag bridging into the starved neck + tooth-broken capillary edge
			ctx.globalCompositeOperation = 'source-over';
			const slumpY = ly + 4.4 + intensity * 1.8;
			const slumpPts = this.traceOrganicCloudPath(
				ctx,
				pageX + (hashFloat(seed + 29) - 0.5) * 1.4,
				slumpY,
				pageY + 5,
				notchRad * 0.62,
				0.72,
				1.04,
				0,
				seed + 41,
				fiber,
				onPhoto,
				notchRad * 0.9
			);
			const slumpAlpha = isLight ? 0.36 : 0.25;
			ctx.fillStyle = `rgba(${r},${g},${b},${slumpAlpha.toFixed(3)})`;
			ctx.fill();
			if (!isLight) {
				this.stampToothBrokenCapillaryRim(
					ctx,
					slumpPts,
					top,
					darkR,
					darkG,
					darkB,
					slumpAlpha * 0.85,
					onPhoto,
					true,
					true
				);
				if (!onPhoto && granulation > 0.42) {
					this.stampMineralGranulation(
						ctx,
						pageX,
						slumpY,
						top,
						notchRad * 0.55,
						notchRad * 0.65,
						darkR,
						darkG,
						darkB,
						granulation,
						slumpAlpha,
						seed + 131,
						8
					);
				}
			}

			// Faint hydrophobic wax-peak skeleton remaining across the eroded notch
			if (!onPhoto) {
				for (let k = 0; k < 8; k++) {
					const ang = hashFloat(seed + k * 67) * Math.PI * 2;
					const dist = Math.sqrt(hashFloat(seed + k * 97)) * notchRad * 0.85;
					const gx = pageX + Math.cos(ang) * dist * 1.1;
					const gy = erodeY + Math.sin(ang) * dist * 0.62;
					const pk = this.waxEngine.samplePaperTooth(gx, gy + top);
					if (pk < 0.56) continue;
					const a = clamp(0.14 + (pk - 0.56) * 0.45, 0.1, 0.3);
					ctx.fillStyle = `rgba(${waxR},${waxG},${waxB},${a.toFixed(3)})`;
					ctx.fillRect(gx - 0.8, gy - 0.7, 1.6, 1.4);
				}
			}

			ctx.restore();
		});
	}

	/**
	 * Lateral wet-into-wet cross-stroke bleeding: when two strokes of different colors sit
	 * within ~28px on wet paper, bleed a Kubelka-Munk subtractively mixed bridge wash
	 * directly between them even before vertical gravity drips break free!
	 */
	private tryLateralWetBleed(
		stroke: TrackedStroke,
		node: StrokeMeltNode,
		px: number,
		py: number,
		wetness: number,
		cx: number
	): void {
		let nearestOther: TrackedStroke | null = null;
		let nearestX = 0;
		let nearestY = 0;
		let nearestWeight = 0.8;
		let bestDist = 28;

		for (const other of this.trackedStrokes.values()) {
			if (other.id === stroke.id || other.stickId === stroke.stickId) continue;
			if (other.maxY < py - 30 || other.minY > py + 30) continue;
			for (const onode of other.nodes) {
				const ox = cx + onode.dx;
				const oy = onode.y;
				const d = Math.hypot(ox - px, oy - py);
				if (d > 2 && d < bestDist) {
					bestDist = d;
					nearestOther = other;
					nearestX = ox;
					nearestY = oy;
					nearestWeight = onode.weight;
				}
			}
		}

		if (!nearestOther) return;

		const mixed = mixPigmentsSubtractive(
			stroke.rgb,
			stroke.scattering,
			Math.max(0.3, node.weight),
			nearestOther.rgb,
			nearestOther.scattering,
			Math.max(0.3, nearestWeight)
		);

		const midX = (px + nearestX) * 0.5;
		const midY = (py + nearestY) * 0.5;
		const bridgeAngle = Math.atan2(nearestY - py, nearestX - px);
		const onPhoto = this.findPhotoBoxAt(midX, midY) !== null;
		const fiber = this.waterEngine.sampleSurfaceGradient(midX, midY).fiber;
		const bridgeRad = clamp(bestDist * 0.42 + 4.2, 6.2, onPhoto ? 10.5 : 13.5);
		const seed = stroke.id * 521 + nearestOther.id * 173 + Math.floor(midX + midY);

		const r = Math.round(mixed.rgb.r);
		const g = Math.round(mixed.rgb.g);
		const b = Math.round(mixed.rgb.b);
		const alpha = clamp((mixed.isLight ? 0.24 : 0.22) * (0.7 + wetness * 0.45), 0.14, 0.34);

		this.waxEngine.withTilesInYRange(midY - bridgeRad - 5, midY + bridgeRad + 5, true, (ctx, top) => {
			const ly = midY - top;
			ctx.save();
			const grad = ctx.createRadialGradient(midX, ly, 0.6, midX, ly, bridgeRad * 1.25);
			grad.addColorStop(0, `rgba(${r},${g},${b},${alpha.toFixed(3)})`);
			grad.addColorStop(0.62, `rgba(${r},${g},${b},${(alpha * 0.56).toFixed(3)})`);
			grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
			ctx.fillStyle = grad;
			this.traceOrganicCloudPath(
				ctx,
				midX,
				ly,
				midY,
				bridgeRad,
				1.24,
				0.82,
				bridgeAngle,
				seed,
				fiber,
				onPhoto,
				14.5
			);
			ctx.fill();
			ctx.restore();
		});
	}

	/** Paint a subtle horizontal capillary pigment pool along a mounted photo border or hairline seam */
	private stampSeamPoolOnTiles(
		pageX: number,
		seamY: number,
		halfW: number,
		thickness: number,
		rgb: RGB,
		isLight: boolean,
		granulation: number,
		kind: SeamKind
	): void {
		const r = Math.round(rgb.r);
		const g = Math.round(rgb.g);
		const b = Math.round(rgb.b);
		const darkR = isLight ? Math.min(255, r + 5) : Math.max(0, Math.round(r * 0.66));
		const darkG = isLight ? Math.min(255, g + 5) : Math.max(0, Math.round(g * 0.66));
		const darkB = isLight ? Math.min(255, b + 5) : Math.max(0, Math.round(b * 0.66));
		const alpha = isLight ? 0.52 : 0.44;
		const pad = thickness + 5;
		const seed = Math.floor(pageX * 19 + seamY * 41);

		this.waxEngine.withTilesInYRange(seamY - pad, seamY + pad, true, (ctx, top) => {
			const ly = seamY - top + (kind === 'photo_bottom' ? 0.8 : -0.6);
			ctx.save();
			const grad = ctx.createRadialGradient(pageX, ly, 0.8, pageX, ly, Math.max(halfW, thickness));
			grad.addColorStop(0, `rgba(${r},${g},${b},${alpha.toFixed(3)})`);
			grad.addColorStop(0.66, `rgba(${darkR},${darkG},${darkB},${(alpha * 0.84).toFixed(3)})`);
			grad.addColorStop(1, `rgba(${darkR},${darkG},${darkB},0)`);
			ctx.fillStyle = grad;
			ctx.beginPath();
			ctx.ellipse(pageX, ly, halfW, Math.max(1.9, thickness * 0.68), 0, 0, Math.PI * 2);
			ctx.fill();

			// Tooth-broken organic meniscus clinging to the physical seam (zero rigid vector line!)
			const steps = Math.max(5, Math.min(14, Math.ceil(halfW * 1.1)));
			for (let s = 0; s < steps; s++) {
				const u = -0.86 + (s / (steps - 1)) * 1.72;
				const sx = pageX + u * halfW;
				const tooth = this.waxEngine.samplePaperTooth(sx, seamY);
				if (kind === 'hairline' && tooth > 0.72) continue;
				const edgeFalloff = 1 - Math.abs(u) * 0.62;
				const dabA = clamp(alpha * (0.42 + (1 - tooth) * 0.55) * edgeFalloff, 0.08, 0.66);
				const dabR = 0.6 + (1 - tooth) * 0.75 * edgeFalloff;
				ctx.fillStyle = `rgba(${darkR},${darkG},${darkB},${dabA.toFixed(3)})`;
				ctx.beginPath();
				ctx.arc(sx, ly + (tooth - 0.5) * 0.55, dabR, 0, Math.PI * 2);
				ctx.fill();
			}

			if (!isLight && kind === 'hairline' && granulation > 0.42) {
				this.stampMineralGranulation(
					ctx,
					pageX,
					ly,
					top,
					halfW * 0.85,
					Math.max(1.8, thickness * 0.65),
					darkR,
					darkG,
					darkB,
					granulation,
					alpha * 0.8,
					seed,
					8
				);
			}
			ctx.restore();
		});
	}

	/** Paint a short painterly directional finger-smudge onto z:2 wax tiles */
	private paintFingerSmudgeOnTiles(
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
		const r = Math.round(rgb.r);
		const g = Math.round(rgb.g);
		const b = Math.round(rgb.b);
		const rimR = isLight ? Math.min(255, r + 5) : Math.max(0, Math.round(r * 0.76));
		const rimG = isLight ? Math.min(255, g + 5) : Math.max(0, Math.round(g * 0.76));
		const rimB = isLight ? Math.min(255, b + 5) : Math.max(0, Math.round(b * 0.76));

		const dx = x1 - x0;
		const dy = y1 - y0;
		const len = Math.max(1, Math.hypot(dx, dy));
		const nx = -dy / len;
		const ny = dx / len;

		this.waxEngine.withTilesInYRange(minY, maxY, true, (ctx, top) => {
			ctx.save();
			ctx.lineCap = 'round';

			// Broad soft tapered wash fading cleanly toward the fingertip release
			const grad = ctx.createLinearGradient(x0, y0 - top, x1, y1 - top);
			grad.addColorStop(0, `rgba(${r},${g},${b},${(alpha * 0.92).toFixed(3)})`);
			grad.addColorStop(0.55, `rgba(${r},${g},${b},${(alpha * 0.56).toFixed(3)})`);
			grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
			ctx.strokeStyle = grad;
			ctx.lineWidth = width * 1.45;
			ctx.beginPath();
			ctx.moveTo(x0, y0 - top);
			ctx.lineTo(x1, y1 - top);
			ctx.stroke();

			// 3 subtle fingertip ridge streaks modulated by paper tooth
			for (let s = -1; s <= 1; s++) {
				const off = s * width * 0.34;
				const mx = (x0 + x1) * 0.5 + nx * off;
				const my = (y0 + y1) * 0.5 + ny * off;
				const tooth = this.waxEngine.samplePaperTooth(mx, my);
				const streakGrad = ctx.createLinearGradient(
					x0 + nx * off,
					y0 + ny * off - top,
					x1 + nx * off,
					y1 + ny * off - top
				);
				const sAlpha = clamp(alpha * (0.52 + (1 - tooth) * 0.45), 0.08, 0.34);
				streakGrad.addColorStop(0, `rgba(${rimR},${rimG},${rimB},${sAlpha.toFixed(3)})`);
				streakGrad.addColorStop(0.7, `rgba(${r},${g},${b},${(sAlpha * 0.35).toFixed(3)})`);
				streakGrad.addColorStop(1, `rgba(${r},${g},${b},0)`);
				ctx.strokeStyle = streakGrad;
				ctx.lineWidth = Math.max(1.1, width * 0.32);
				ctx.beginPath();
				ctx.moveTo(x0 + nx * off, y0 + ny * off - top);
				ctx.lineTo(x1 + nx * off, y1 + ny * off - top);
				ctx.stroke();
			}

			ctx.restore();
		});
	}

	/** Paint a feathered watercolor cauliflower backrun with tooth-broken capillary edge & mineral granulation */
	private stampWetMixBloomOnTiles(
		pageX: number,
		pageY: number,
		rgb: RGB,
		isLight: boolean,
		granulation: number,
		radius: number
	): void {
		const rad = clamp(radius, 6.5, 16.5);
		const onPhoto = this.findPhotoBoxAt(pageX, pageY) !== null;
		const fiber = this.waterEngine.sampleSurfaceGradient(pageX, pageY).fiber;
		const seed = Math.floor(pageX * 43 + pageY * 79 + rad * 13);
		const r = Math.round(rgb.r);
		const g = Math.round(rgb.g);
		const b = Math.round(rgb.b);
		const rimR = isLight ? Math.min(255, r + 6) : Math.max(0, Math.round(r * 0.6));
		const rimG = isLight ? Math.min(255, g + 6) : Math.max(0, Math.round(g * 0.6));
		const rimB = isLight ? Math.min(255, b + 6) : Math.max(0, Math.round(b * 0.6));
		const fillAlpha = isLight ? 0.36 : granulation < 0.35 ? 0.3 : 0.26;
		const rimAlpha = isLight ? 0.28 : 0.4;

		this.waxEngine.withTilesInYRange(pageY - rad - 5, pageY + rad + 5, true, (ctx, top) => {
			const ly = pageY - top;
			ctx.save();
			const pts = this.traceOrganicCloudPath(
				ctx,
				pageX,
				ly,
				pageY,
				rad * 0.92,
				1.08,
				1.04,
				hashFloat(seed) * Math.PI,
				seed,
				fiber,
				onPhoto,
				rad * 1.15
			);
			// Translucent watercolor cauliflower body (luminous inside, concentrated capillary tide-rim!)
			const grad = ctx.createRadialGradient(pageX, ly, rad * 0.12, pageX, ly, rad * 1.02);
			grad.addColorStop(0, `rgba(${r},${g},${b},${(fillAlpha * 0.68).toFixed(3)})`);
			grad.addColorStop(0.76, `rgba(${r},${g},${b},${fillAlpha.toFixed(3)})`);
			grad.addColorStop(1, `rgba(${rimR},${rimG},${rimB},${(fillAlpha * 1.24).toFixed(3)})`);
			ctx.fillStyle = grad;
			ctx.fill();

			// Tooth-broken capillary backrun tide-mark (NEVER a continuous uniform vector outline!)
			this.stampToothBrokenCapillaryRim(ctx, pts, top, rimR, rimG, rimB, rimAlpha, onPhoto, true, true);

			// Heavy mineral pigment flocculation into recessed cotton-rag valleys
			if (!onPhoto && !isLight && granulation > 0.42) {
				this.stampMineralGranulation(
					ctx,
					pageX,
					ly,
					top,
					rad * 0.85,
					rad * 0.85,
					rimR,
					rimG,
					rimB,
					granulation,
					fillAlpha * 1.05,
					seed + 251,
					14
				);
			}
			ctx.restore();
		});
	}

	/**
	 * Paint a seamlessly joined organic watercolor ribbon onto z:2 document tiles.
	 * Uses continuous shared vertex normals (nx0, ny0) -> (nx1, ny1) so curved segments join
	 * vertex-to-vertex with ZERO polygon kinks and ZERO horizontal ladder-rung overlap seams!
	 * Differentiates heavy mineral granulation (cobalt, umber, verdigris, charcoal) from
	 * smooth luminous dye glazes (red, violet, ochre).
	 */
	private paintTrailSegmentOnTiles(
		x0: number,
		y0: number,
		x1: number,
		y1: number,
		nx0: number,
		ny0: number,
		nx1: number,
		ny1: number,
		width0: number,
		width1: number,
		edgeOffL0: number,
		edgeOffR0: number,
		edgeOffL1: number,
		edgeOffR1: number,
		rgb: RGB,
		alpha: number,
		isLight: boolean,
		granulation: number,
		onPhoto = false
	): void {
		const maxW =
			Math.max(width0, width1) +
			Math.max(Math.abs(edgeOffL0), Math.abs(edgeOffR0), Math.abs(edgeOffL1), Math.abs(edgeOffR1));
		const minY = Math.min(y0, y1) - maxW - 4;
		const maxY = Math.max(y0, y1) + maxW + 4;
		const segLen = Math.hypot(x1 - x0, y1 - y0);
		if (segLen < 0.25) return;

		const midX = (x0 + x1) * 0.5;
		const midY = (y0 + y1) * 0.5;
		const midNx = (nx0 + nx1) * 0.5;
		const midNy = (ny0 + ny1) * 0.5;
		const tooth = this.waxEngine.samplePaperTooth(midX, midY);

		const r = Math.round(rgb.r);
		const g = Math.round(rgb.g);
		const b = Math.round(rgb.b);
		const rimR = isLight ? Math.min(255, r + 4) : Math.max(0, Math.round(r * 0.62));
		const rimG = isLight ? Math.min(255, g + 4) : Math.max(0, Math.round(g * 0.62));
		const rimB = isLight ? Math.min(255, b + 3) : Math.max(0, Math.round(b * 0.62));
		// Dye-like pigments glow slightly warmer/brighter inside the translucent wash center
		const coreR = !isLight && granulation < 0.35 ? Math.min(255, Math.round(r * 1.06 + 5)) : r;
		const coreG = !isLight && granulation < 0.35 ? Math.min(255, Math.round(g * 1.05 + 4)) : g;
		const coreB = !isLight && granulation < 0.35 ? Math.min(255, Math.round(b * 1.04 + 3)) : b;

		const wL0 = Math.max(0.65, width0 + edgeOffL0);
		const wR0 = Math.max(0.65, width0 + edgeOffR0);
		const wL1 = Math.max(0.65, width1 + edgeOffL1);
		const wR1 = Math.max(0.65, width1 + edgeOffR1);

		const toothMottle = onPhoto
			? 0.92 + (1 - tooth) * 0.14
			: granulation < 0.35
				? 0.8 + (1 - tooth) * 0.34 // Smooth luminous dye glaze
				: 0.64 + (1 - tooth) * 0.58; // Richer mineral tooth variation
		const fillAlpha = clamp(alpha * 0.78 * toothMottle, 0.1, isLight ? 0.52 : 0.44);
		const edgeAlpha = clamp(fillAlpha * (isLight ? 1.1 : 1.28), 0.13, isLight ? 0.56 : 0.54);

		this.waxEngine.withTilesInYRange(minY, maxY, true, (ctx, top) => {
			// Exact shared-normal quad vertices (zero curve kinks, zero overlap seams!)
			const lx0 = x0 + nx0 * wL0;
			const ly0 = y0 - top + ny0 * wL0;
			const lx1 = x1 + nx1 * wL1;
			const ly1 = y1 - top + ny1 * wL1;
			const rx1 = x1 - nx1 * wR1;
			const ry1 = y1 - top - ny1 * wR1;
			const rx0 = x0 - nx0 * wR0;
			const ry0 = y0 - top - ny0 * wR0;

			ctx.save();

			// 1. Translucent watercolor ribbon with natural cross-width capillary meniscus gradient
			const midW = Math.max(1.0, (wL0 + wR0 + wL1 + wR1) * 0.25);
			const crossGrad = ctx.createLinearGradient(
				midX + midNx * midW,
				midY - top + midNy * midW,
				midX - midNx * midW,
				midY - top - midNy * midW
			);
			crossGrad.addColorStop(0, `rgba(${rimR},${rimG},${rimB},${edgeAlpha.toFixed(3)})`);
			crossGrad.addColorStop(0.24, `rgba(${r},${g},${b},${(fillAlpha * 0.86).toFixed(3)})`);
			crossGrad.addColorStop(0.5, `rgba(${coreR},${coreG},${coreB},${(fillAlpha * 0.72).toFixed(3)})`);
			crossGrad.addColorStop(0.76, `rgba(${r},${g},${b},${(fillAlpha * 0.86).toFixed(3)})`);
			crossGrad.addColorStop(1, `rgba(${rimR},${rimG},${rimB},${edgeAlpha.toFixed(3)})`);

			ctx.beginPath();
			ctx.moveTo(lx0, ly0);
			ctx.lineTo(lx1, ly1);
			ctx.lineTo(rx1, ry1);
			ctx.lineTo(rx0, ry0);
			ctx.closePath();
			ctx.fillStyle = crossGrad;
			ctx.fill();

			// 2. Tooth-broken capillary edge pigment gathers (replaces uniform twin-rail stroked outlines!)
			if (!isLight) {
				const edgeSteps = Math.max(1, Math.min(4, Math.ceil(segLen / 2.6)));
				for (let s = 0; s < edgeSteps; s++) {
					const t = (s + 0.5) / edgeSteps;
					const exL = lx0 + (lx1 - lx0) * t;
					const eyL = ly0 + (ly1 - ly0) * t;
					const toothL = this.waxEngine.samplePaperTooth(exL, eyL + top);
					if (toothL < (onPhoto ? 0.78 : 0.62)) {
						const tf = ((onPhoto ? 0.78 : 0.62) - toothL) / (onPhoto ? 0.78 : 0.62);
						const ea = clamp(fillAlpha * (0.34 + tf * 0.72), 0.05, 0.44);
						ctx.fillStyle = `rgba(${rimR},${rimG},${rimB},${ea.toFixed(3)})`;
						ctx.beginPath();
						ctx.arc(exL, eyL, (onPhoto ? 0.42 : 0.52) + tf * 0.65, 0, Math.PI * 2);
						ctx.fill();
					}

					const exR = rx0 + (rx1 - rx0) * t;
					const eyR = ry0 + (ry1 - ry0) * t;
					const toothR = this.waxEngine.samplePaperTooth(exR, eyR + top);
					if (toothR < (onPhoto ? 0.78 : 0.62)) {
						const tf = ((onPhoto ? 0.78 : 0.62) - toothR) / (onPhoto ? 0.78 : 0.62);
						const ea = clamp(fillAlpha * (0.34 + tf * 0.72), 0.05, 0.44);
						ctx.fillStyle = `rgba(${rimR},${rimG},${rimB},${ea.toFixed(3)})`;
						ctx.beginPath();
						ctx.arc(exR, eyR, (onPhoto ? 0.42 : 0.52) + tf * 0.65, 0, Math.PI * 2);
						ctx.fill();
					}
				}
			}

			// 3. Heavy mineral pigment granulation settling into recessed cotton-rag valleys
			//    (Prussian Cobalt, Burnt Umber, Verdigris, Lamp Charcoal — never on glossy satin photos!)
			if (!onPhoto && !isLight && granulation > 0.42 && midW > 1.05) {
				const granStrength = clamp((granulation - 0.36) / 0.56, 0, 1);
				const granCount = Math.max(1, Math.min(5, Math.ceil(segLen * 0.45 * granStrength)));
				const seed = Math.floor(midX * 31 + midY * 57);
				for (let k = 0; k < granCount; k++) {
					const along = hashFloat(seed + k * 29);
					const across = (hashFloat(seed + k * 61 + 5) - 0.5) * 1.65;
					const cxP = x0 + (x1 - x0) * along;
					const cyP = y0 + (y1 - y0) * along;
					const gx = cxP + midNx * midW * across;
					const gy = cyP + midNy * midW * across;
					const gt = this.waxEngine.samplePaperTooth(gx, gy);
					if (gt > 0.47) continue; // Strictly flocculate into recessed paper valleys
					const depth = (0.47 - gt) / 0.47;
					const ga = clamp(fillAlpha * granStrength * (0.45 + depth * 0.9), 0.06, 0.44);
					const gw = 0.75 + depth * 1.1;
					const gh = 0.65 + depth * 0.95;
					ctx.fillStyle = `rgba(${rimR},${rimG},${rimB},${ga.toFixed(3)})`;
					ctx.fillRect(gx - gw * 0.5, gy - top - gh * 0.5, gw, gh);
				}
			}

			ctx.restore();
		});
	}

	/**
	 * Stamp an ASYMMETRIC, PAPER-TOOTH-WARPED CAPILLARY MENISCUS POOL when a drip arrests/dries.
	 * Permanently bans symmetric Bezier teardrop icons and hard uniform dark vector borders!
	 */
	private stampPooledTeardropOnTiles(
		pageX: number,
		pageY: number,
		radius: number,
		angle: number,
		rgb: RGB,
		isLight: boolean,
		granulation: number,
		strength: number,
		onPhoto = false
	): void {
		const r = Math.round(rgb.r);
		const g = Math.round(rgb.g);
		const b = Math.round(rgb.b);
		const darkR = isLight ? Math.max(0, Math.round(r * 0.9)) : Math.max(0, Math.round(r * 0.56));
		const darkG = isLight ? Math.max(0, Math.round(g * 0.89)) : Math.max(0, Math.round(g * 0.56));
		const darkB = isLight ? Math.max(0, Math.round(b * 0.87)) : Math.max(0, Math.round(b * 0.56));

		const tooth = this.waxEngine.samplePaperTooth(pageX, pageY);
		const bodyAlpha = clamp(strength * (isLight ? 0.7 : 0.6) * (0.84 + (1 - tooth) * 0.26), 0.28, 0.82);
		const rimAlpha = clamp(bodyAlpha * 0.95, 0.28, 0.78);
		const pad = radius * 1.55 + 6;
		const seed = Math.floor(pageX * 47 + pageY * 83 + radius * 19);
		const rot = clamp(angle - Math.PI * 0.5, -0.35, 0.35);
		const cosR = Math.cos(rot);
		const sinR = Math.sin(rot);

		// Build an asymmetric 18-lobe paper-tooth-warped capillary meniscus pool
		const lobes = 18;
		const pA = hashFloat(seed + 7) * Math.PI * 2;
		const pB = hashFloat(seed + 19) * Math.PI * 2;
		const pC = hashFloat(seed + 41) * Math.PI * 2;
		const skewX = (hashFloat(seed + 67) - 0.5) * 0.24;
		const toothAmp = onPhoto ? 0.12 : 0.38;

		this.waxEngine.withTilesInYRange(pageY - pad, pageY + pad, true, (ctx, top) => {
			const ly = pageY - top;
			const pts: Array<{ x: number; y: number }> = [];

			for (let i = 0; i < lobes; i++) {
				const theta = (i / lobes) * Math.PI * 2;
				const cT = Math.cos(theta);
				const sT = Math.sin(theta);
				// Gravity bottom pools fuller & slightly wider; top shoulder tapers softly into the starved neck
				const gravityShape = sT > 0 ? 1.0 + sT * 0.26 : 0.84 + (1 + sT) * 0.16;
				const shoulderPinch = sT < -0.55 ? 0.82 : 1.0;

				const sampleWX = pageX + cT * radius * 0.92;
				const sampleWY = pageY + sT * radius * 1.06;
				const localTooth = this.waxEngine.samplePaperTooth(sampleWX, sampleWY);

				// Irregular cotton-fiber outward capillary wicking at micro-angles
				const microWick =
					0.82 +
					Math.sin(theta * 2 + pA) * (onPhoto ? 0.08 : 0.15) +
					Math.cos(theta * 3 - pB) * (onPhoto ? 0.06 : 0.12) +
					Math.sin(theta * 5 + pC) * (onPhoto ? 0.03 : 0.08) +
					(0.5 - localTooth) * toothAmp;

				const radLocal = clamp(radius * gravityShape * shoulderPinch * microWick, radius * 0.46, radius * 1.42);
				const lx = (cT + skewX * (sT + 0.6)) * radLocal * 0.94;
				const lyRel = sT * radLocal * 1.08;
				pts.push({
					x: pageX + lx * cosR - lyRel * sinR,
					y: ly + lx * sinR + lyRel * cosR,
				});
			}

			ctx.save();
			ctx.beginPath();
			const last = pts[pts.length - 1];
			const first = pts[0];
			ctx.moveTo((last.x + first.x) * 0.5, (last.y + first.y) * 0.5);
			for (let i = 0; i < pts.length; i++) {
				const curr = pts[i];
				const next = pts[(i + 1) % pts.length];
				ctx.quadraticCurveTo(curr.x, curr.y, (curr.x + next.x) * 0.5, (curr.y + next.y) * 0.5);
			}
			ctx.closePath();

			// Translucent watercolor pool deepening smoothly toward the lower gravity front
			const grad = ctx.createRadialGradient(
				pageX - radius * 0.14,
				ly - radius * 0.26,
				radius * 0.12,
				pageX,
				ly + radius * 0.26,
				radius * 1.28
			);
			grad.addColorStop(0, `rgba(${r},${g},${b},${(bodyAlpha * 0.52).toFixed(3)})`);
			grad.addColorStop(0.62, `rgba(${r},${g},${b},${(bodyAlpha * 0.86).toFixed(3)})`);
			grad.addColorStop(1, `rgba(${darkR},${darkG},${darkB},${(bodyAlpha * 1.08).toFixed(3)})`);
			ctx.fillStyle = grad;
			ctx.fill();

			// Tooth-broken capillary pigment rim (ZERO uniform vector stroke outline!)
			this.stampToothBrokenCapillaryRim(ctx, pts, top, darkR, darkG, darkB, rimAlpha, onPhoto, true, true);

			// Heavy mineral pigment flocculation settling inside the dried pool's recessed valleys
			if (!onPhoto && !isLight && granulation > 0.42) {
				this.stampMineralGranulation(
					ctx,
					pageX,
					ly + radius * 0.12,
					top,
					radius * 0.88,
					radius * 0.96,
					darkR,
					darkG,
					darkB,
					granulation,
					bodyAlpha * 0.95,
					seed + 311,
					12
				);
			}

			ctx.restore();
		});
	}

	/**
	 * Render optically grounded 3D liquid pigment droplets sitting ON the vertical gallery wall.
	 * Strictly matches upper-left museum skylight:
	 *  1. Soft directional down-right drop shadow (+1.2px, +1.8px)
	 *  2. Translucent depth-darkened pigment dome (ZERO hard dark vector outline stroke!)
	 *  3. Soft warm bright refracted caustic glowing inside the lower-right meniscus belly
	 *  4. Delicate asymmetric upper-left skylight rim sheen (ZERO comic-book white beans/dots!)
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
			const darkR = d.isLight ? Math.max(0, Math.round(r * 0.84)) : Math.max(0, Math.round(r * 0.5));
			const darkG = d.isLight ? Math.max(0, Math.round(g * 0.83)) : Math.max(0, Math.round(g * 0.5));
			const darkB = d.isLight ? Math.max(0, Math.round(b * 0.8)) : Math.max(0, Math.round(b * 0.5));
			// Refracted warm caustic mixes museum skylight with transmitted pigment color
			const causticR = Math.min(255, Math.round(r * 0.45 + 155));
			const causticG = Math.min(255, Math.round(g * 0.45 + 150));
			const causticB = Math.min(255, Math.round(b * 0.42 + 138));

			const rad = clamp(d.radius, 2.0, 8.0);
			const speed = Math.hypot(d.vx, d.vy);
			const isCaughtOnSeam = d.edgeCatchTimer > 0 && d.edgeCatchKind !== 'none';
			const stretch = isCaughtOnSeam
				? d.edgeCatchKind === 'photo_bottom'
					? 1.22
					: 0.8
				: d.state === 'running'
					? 1.08 + Math.min(0.4, speed * (d.onPhoto ? 0.0028 : 0.0024))
					: 1.04;
			const angle = !isCaughtOnSeam && speed > 5 ? clamp(Math.atan2(d.vy, d.vx) - Math.PI * 0.5, -0.35, 0.35) : 0;
			const alpha = clamp(0.56 + d.pigmentLoad * 0.32, 0.5, 0.88);
			const rx = rad * (isCaughtOnSeam && d.edgeCatchKind !== 'photo_bottom' ? 1.3 : 0.94);
			const ry = rad * stretch;

			// Subtle organic per-bead asymmetry so beads never read like stamped icons
			const asym = Math.sin(d.noisePhase + d.y * 0.025) * 0.1;

			const traceOrganicDome = (ox: number, oy: number, scale: number) => {
				const srx = rx * scale;
				const sry = ry * scale;
				const leftBulge = 1 + asym;
				const rightBulge = 1 - asym;
				ctx.beginPath();
				ctx.moveTo(ox, oy - sry * 1.12);
				ctx.bezierCurveTo(
					ox + srx * 0.52 * rightBulge,
					oy - sry * 0.58,
					ox + srx * 1.14 * rightBulge,
					oy + sry * 0.12,
					ox + srx * 0.92 * rightBulge,
					oy + sry * 0.66
				);
				ctx.bezierCurveTo(
					ox + srx * 0.68,
					oy + sry * 1.04,
					ox - srx * 0.68,
					oy + sry * 1.04,
					ox - srx * 0.92 * leftBulge,
					oy + sry * 0.66
				);
				ctx.bezierCurveTo(
					ox - srx * 1.14 * leftBulge,
					oy + sry * 0.12,
					ox - srx * 0.52 * leftBulge,
					oy - sry * 0.58,
					ox,
					oy - sry * 1.12
				);
				ctx.closePath();
			};

			ctx.save();
			ctx.translate(vx, vy);
			ctx.rotate(angle);

			// 1. Soft directional down-right contact/drop shadow (+1.2px, +1.8px matching upper-left skylight)
			const shScale = clamp(rad / 4.2, 0.72, 1.38);
			const shOffX = 1.2 * shScale;
			const shOffY = 1.8 * shScale;
			const shGrad = ctx.createRadialGradient(
				shOffX,
				shOffY + ry * 0.14,
				rad * 0.15,
				shOffX,
				shOffY + ry * 0.18,
				Math.max(rx, ry) * 1.28
			);
			shGrad.addColorStop(0, `rgba(${Math.round(darkR * 0.35 + 18)},${Math.round(darkG * 0.35 + 16)},${Math.round(darkB * 0.35 + 14)},${(alpha * 0.32).toFixed(3)})`);
			shGrad.addColorStop(0.58, `rgba(28, 25, 22, ${(alpha * 0.16).toFixed(3)})`);
			shGrad.addColorStop(1, 'rgba(28, 25, 22, 0)');
			ctx.fillStyle = shGrad;
			ctx.beginPath();
			ctx.ellipse(shOffX, shOffY + ry * 0.14, rx * 1.18, ry * 1.12, 0, 0, Math.PI * 2);
			ctx.fill();

			// 2. Translucent 3D pigment body with optical depth darkening at the base & total-internal-reflection rim
			//    (NO hard ctx.stroke() vector border!)
			traceOrganicDome(0, 0, 1.0);
			const bodyGrad = ctx.createRadialGradient(-rx * 0.22, -ry * 0.24, rad * 0.12, 0, ry * 0.26, Math.max(rx, ry) * 1.14);
			bodyGrad.addColorStop(0, `rgba(${r},${g},${b},${(alpha * 0.56).toFixed(3)})`);
			bodyGrad.addColorStop(0.58, `rgba(${r},${g},${b},${(alpha * 0.84).toFixed(3)})`);
			bodyGrad.addColorStop(0.86, `rgba(${darkR},${darkG},${darkB},${(alpha * 0.94).toFixed(3)})`);
			bodyGrad.addColorStop(1, `rgba(${darkR},${darkG},${darkB},${(alpha * 0.72).toFixed(3)})`);
			ctx.fillStyle = bodyGrad;
			ctx.fill();

			// Clip internal optical caustics & edge sheen strictly inside the liquid meniscus dome
			ctx.save();
			traceOrganicDome(0, 0, 0.96);
			ctx.clip();

			// 3. Soft bright refracted caustic glowing inside the lower-right meniscus belly
			//    (where upper-left museum skylight focuses through the translucent droplet lens)
			const cX = rx * 0.22;
			const cY = ry * 0.38;
			const cRad = Math.max(1.4, rad * 0.74);
			const causticAlpha = clamp(0.32 + d.waterContent * 0.36 + (d.onPhoto ? 0.14 : 0), 0.28, 0.78);
			const causticGrad = ctx.createRadialGradient(cX, cY, 0.1, cX, cY, cRad);
			causticGrad.addColorStop(0, `rgba(${causticR},${causticG},${causticB},${causticAlpha.toFixed(3)})`);
			causticGrad.addColorStop(0.55, `rgba(${causticR},${causticG},${causticB},${(causticAlpha * 0.38).toFixed(3)})`);
			causticGrad.addColorStop(1, `rgba(${causticR},${causticG},${causticB},0)`);
			ctx.fillStyle = causticGrad;
			ctx.beginPath();
			ctx.ellipse(cX, cY, cRad * 0.96, cRad * 0.78, -0.32, 0, Math.PI * 2);
			ctx.fill();

			// 4. Delicate asymmetric upper-left skylight rim sheen (soft curved gradient, NEVER a cartoon white oval!)
			const rimX = -rx * 0.38;
			const rimY = -ry * 0.26;
			const rimRad = Math.max(1.0, rad * 0.52);
			const sheenAlpha = clamp(0.26 + d.waterContent * 0.32 + (d.onPhoto ? 0.18 : 0.04), 0.24, 0.72);
			const rimGrad = ctx.createRadialGradient(rimX, rimY, 0.08, rimX, rimY, rimRad);
			rimGrad.addColorStop(0, `rgba(255, 253, 246, ${sheenAlpha.toFixed(3)})`);
			rimGrad.addColorStop(0.45, `rgba(255, 252, 244, ${(sheenAlpha * 0.35).toFixed(3)})`);
			rimGrad.addColorStop(1, 'rgba(255, 252, 244, 0)');
			ctx.fillStyle = rimGrad;
			ctx.beginPath();
			ctx.ellipse(rimX, rimY, rimRad * 0.56, rimRad * 1.05, 0.36, 0, Math.PI * 2);
			ctx.fill();

			ctx.restore();
			ctx.restore();
		}

		ctx.restore();
	}
}
