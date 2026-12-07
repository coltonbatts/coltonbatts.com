import type { RGB, RawPigmentStroke, WaxPaperEngine } from './engine';
import type { BeadPigmentTint, WaterSpillEngine } from './water-spill';

export interface PigmentMeltCallbacks {
	onDripBreakaway?: (intensity: number) => void;
	onDripCoalesce?: (intensity: number) => void;
	onTrickleTick?: () => void;
	onWetStrokeDrip?: () => void;
	onWetSmudge?: (intensity: number) => void;
}

export interface CleanableDripPath {
	id: number;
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

		// Gently dilute existing wet stroke stains & re-arm a subset of dense nodes for secondary drips
		for (const stroke of this.trackedStrokes.values()) {
			for (let i = 0; i < stroke.nodes.length; i++) {
				const node = stroke.nodes[i];
				const px = cx + node.dx;
				const py = node.y;
				const rad = 11 + node.weight * 3.2;
				this.waxEngine.withTilesInYRange(py - rad - 2, py + rad + 2, false, (ctx, top) => {
					const ly = py - top;
					ctx.save();
					ctx.globalCompositeOperation = 'destination-out';
					const g = ctx.createRadialGradient(px, ly, 1, px, ly, rad);
					g.addColorStop(0, 'rgba(0,0,0,0.11)');
					g.addColorStop(0.7, 'rgba(0,0,0,0.05)');
					g.addColorStop(1, 'rgba(0,0,0,0)');
					ctx.fillStyle = g;
					ctx.beginPath();
					ctx.arc(px, ly, rad, 0, Math.PI * 2);
					ctx.fill();
					ctx.restore();
				});

				if (node.dripSpawned && hashFloat(stroke.id * 911 + i * 53) < 0.32) {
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
		let baseRadius = 3.6;

		if (hitDrip) {
			pigmentRgb = { r: hitDrip.r, g: hitDrip.g, b: hitDrip.b };
			pigmentIsLight = hitDrip.isLight;
			pigmentScat = hitDrip.scattering;
			baseRadius = clamp(hitDrip.radius * 1.05, 2.8, 6.2);

			// Physically deflect & impart swipe momentum to the wet bead
			if (!hitDrip.isSmudge) {
				hitDrip.edgeCatchTimer = 0;
				hitDrip.edgeCatchKind = 'none';
				hitDrip.vx = clamp(hitDrip.vx + vxPxPerSec * 0.08, -24, 24);
				hitDrip.vy = clamp(hitDrip.vy + Math.max(0, vyPxPerSec * 0.16) + 22, 16, 235);
				if (hitDrip.state !== 'running') {
					hitDrip.state = 'running';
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
			width: smearWidth,
			r: pigmentRgb.r,
			g: pigmentRgb.g,
			b: pigmentRgb.b,
			alpha,
			isLight: pigmentIsLight,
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
				mass: 0,
				initialMass: 0.3,
				targetSwellMass: 0.3,
				pigmentLoad: 0.55,
				waterContent: wetness,
				radius: smearWidth * 0.85,
				maxRadius: smearWidth,
				state: 'arrested',
				swellTime: 0,
				breakawayThreshold: 0,
				distanceTraveled: smearLen,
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
					this.stampStrokeDissolutionHalo(px, py, stroke.rgb, stroke.isLight, node.weight, 1);
					this.stampStrokeDissolutionHalo(px, py + 2.5, stroke.rgb, stroke.isLight, node.weight, 2);
					node.haloStage = 2;
				}
				if (!node.lateralBleedDone) {
					node.lateralBleedDone = true;
					this.tryLateralWetBleed(stroke, node, px, py, wetness, cx);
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
					const onPhoto = this.findPhotoBoxAt(x1, y1) !== null;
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
					this.paintTrailSegmentOnTiles(x0, y0, x1, y1, width, stroke.rgb, seg.alpha, stroke.isLight, onPhoto);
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
				eraseRadius: Math.max(28, Math.ceil(d.maxRadius * 1.85 + 17), d.extraEraseRadius),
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
				if (d.isSmudge) {
					this.paintFingerSmudgeOnTiles(
						cx + seg.dx0,
						seg.y0,
						cx + seg.dx1,
						seg.y1,
						seg.width,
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
						seg.width,
						{ r: seg.r, g: seg.g, b: seg.b },
						seg.alpha,
						seg.isLight,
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
					lateralBleedDone: false,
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
			// Strictly obeys gravity: drops break away straight down (zero sideways shooting)
			vx: 0,
			vy: opts.immediateBreak ? 24 + initialMass * 26 : 0,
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
			onPhoto: this.findPhotoBoxAt(opts.x, opts.y) !== null,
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
					const soakRate = (wetness - 0.16) * (1.55 + node.density * 0.48);
					node.soakProgress = Math.min(1.2, node.soakProgress + soakRate * dt);

					// Stage 1 dissolution: soften sharp waxy tooth & bloom multi-lobed capillary cloud
					if (node.haloStage === 0 && node.soakProgress >= 0.18) {
						node.haloStage = 1;
						this.stampStrokeDissolutionHalo(px, py, stroke.rgb, stroke.isLight, node.weight, 1);
					}
					// Lateral wet-into-wet cross-stroke bleeding between nearby different-colored strokes
					if (!node.lateralBleedDone && node.soakProgress >= 0.26) {
						node.lateralBleedDone = true;
						this.tryLateralWetBleed(stroke, node, px, py, wetness, cx);
					}
					// Stage 2 dissolution: wider saturated multi-lobed wash + backrun tide-line
					if (node.haloStage === 1 && node.soakProgress >= 0.56) {
						node.haloStage = 2;
						this.stampStrokeDissolutionHalo(px, py + 2.2, stroke.rgb, stroke.isLight, node.weight, 2);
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
					d.vy = 26 + d.mass * 28;
					d.vx = 0;
					this.callbacks?.onDripBreakaway?.(clamp(d.mass * 0.68, 0.22, 0.95));
				}
				continue;
			}

			// Running drip physics (strictly gravity-true straight vertical liquid fall + subtle seam catch)
			movingDrips++;
			d.prevX = d.x;
			d.prevY = d.y;

			// Handle momentary physical edge catch along a mounted photo border or debossed hairline rule
			if (d.edgeCatchTimer > 0 && d.edgeCatchKind !== 'none') {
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
					d.points.push({ dx: d.x - cx, y: d.y });
					d.lastRecordedX = d.x;
					d.lastRecordedY = d.y;
				}
				continue;
			}

			// Detect current material: mounted satin photograph vs alabaster cotton-rag paper
			const onPhoto = this.findPhotoBoxAt(d.x, d.y) !== null;
			d.onPhoto = onPhoto;

			// Vertical gravity ALWAYS dominates: water falls straight down with only whisper-subtle
			// paper-grain micro-wobble (<= ~5 deg from vertical, ZERO sideways shooting!)
			const surfaceGravityBoost = onPhoto ? 1.26 : 1.0;
			const gravityAccel =
				(142 + d.mass * 195) * (0.56 + grad.wetness * 0.78) * surfaceGravityBoost - grad.gy * (onPhoto ? 60 : 95);
			let drag: number;
			if (grad.wetness > 0.5) {
				drag = 1.65 + (1 - grad.wetness) * 1.5;
			} else if (grad.wetness >= 0.2) {
				drag = 3.1 + (0.5 - grad.wetness) * 5.2 + grad.fiber * (onPhoto ? 1.1 : 2.4);
			} else {
				drag = (onPhoto ? 5.4 : 8.2) + (0.2 - grad.wetness) * (onPhoto ? 20 : 32);
			}
			if (onPhoto) {
				// Satin photographic print surface: smoother slip & higher velocity ceiling
				drag *= 0.64;
			}

			const maxVy = onPhoto ? 235 : 172;
			d.vy = clamp((d.vy + gravityAccel * dt) * Math.exp(-drag * dt), 0, maxVy);
			if (d.vy > 48) fastRunningDrips++;

			// Pure gravity fall: water ALWAYS falls straight down with only a whisper of natural
			// meniscus fluidity (strictly <= ~3.5 deg from vertical — ZERO sideways shooting!)
			const tL = this.waxEngine.samplePaperTooth(d.x - 3.5, d.y);
			const tR = this.waxEngine.samplePaperTooth(d.x + 3.5, d.y);
			const toothGx = (tR - tL) * 0.5;
			const microWobble = -toothGx * (onPhoto ? 8 : 16) + Math.sin(d.noisePhase + d.y * 0.055) * (onPhoto ? 3.5 : 6.5);
			const maxLateral = Math.min(onPhoto ? 4.0 : 6.5, d.vy * 0.055);
			d.vx = clamp((d.vx + microWobble * dt) * Math.exp(-9.5 * dt), -maxLateral, maxLateral);

			const nextX = clamp(d.x + d.vx * dt, 10, Math.max(20, bounds.width - 10));
			const nextY = d.y + d.vy * dt;

			// Check if this step crosses a mounted photo top border, bottom lip, or hero hairline seam
			const crossedSeam = this.findCrossedHorizontalSeam(d.prevX, d.prevY, nextX, nextY, d.lastCrossedSeamY);
			if (crossedSeam && d.mass > 0.14) {
				const seamX = clamp(nextX, crossedSeam.left + 4, crossedSeam.right - 4);
				const preDist = Math.hypot(seamX - d.prevX, crossedSeam.y - d.prevY);
				if (preDist >= 0.4) {
					const preW = d.radius * (onPhoto ? 0.46 : 0.56);
					const preAlpha = clamp(0.18 + d.pigmentLoad * 0.22, 0.15, 0.38);
					this.paintTrailSegmentOnTiles(
						d.prevX,
						d.prevY,
						seamX,
						crossedSeam.y,
						preW,
						{ r: d.r, g: d.g, b: d.b },
						preAlpha,
						d.isLight,
						onPhoto
					);
					d.segments.push({
						dx0: d.prevX - cx,
						y0: d.prevY,
						dx1: seamX - cx,
						y1: crossedSeam.y,
						width: preW,
						r: d.r,
						g: d.g,
						b: d.b,
						alpha: preAlpha,
						isLight: d.isLight,
					});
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

			d.x = nextX;
			d.y = nextY;
			d.distanceTraveled += stepDist;
			d.minY = Math.min(d.minY, d.y);
			d.maxY = Math.max(d.maxY, d.y);

			// Hydrate from saturated areas; alabaster cotton rag absorbs much faster than satin photo paper
			if (grad.wetness > 0.35) {
				d.waterContent = Math.min(1, d.waterContent + dt * (onPhoto ? 0.52 : 0.45));
			} else {
				const absorbFactor = onPhoto ? 0.58 : 1.0;
				d.waterContent = Math.max(0.08, d.waterContent - dt * (0.65 + (0.35 - grad.wetness) * 2.2) * absorbFactor);
			}

			// Mass conservation: deplete slower on satin photo prints than porous cotton rag
			const dryPenalty = grad.wetness < 0.22 ? (onPhoto ? 1.85 : 2.7) : 1.0;
			const surfaceDeplete = onPhoto ? 0.64 : 1.0;
			const depleteRate =
				(0.0031 + (1 - grad.wetness) * 0.0044) * dryPenalty * surfaceDeplete * (1 / Math.max(0.35, d.initialMass));
			d.mass = Math.max(0, d.mass - stepDist * depleteRate);
			d.pigmentLoad = Math.max(0.18, d.pigmentLoad - stepDist * (onPhoto ? 0.001 : 0.0014));

			// Plump liquid teardrop head & lush variable-width watercolor wash column (NOT thin strings!)
			const headRadius = 2.6 + Math.pow(Math.max(0, d.mass), 0.7) * (onPhoto ? 4.4 : 4.8);
			d.radius = headRadius;
			if (headRadius > d.maxRadius) d.maxRadius = headRadius;

			// Paint distance-normalized translucent liquid watercolor wash onto z:2 wax tiles
			if (stepDist >= 0.45) {
				// Lush wide watery meniscus shoulder pulling downward out of the wet stroke
				const rootFlare = d.distanceTraveled < 36 ? 1 + Math.pow(1 - d.distanceTraveled / 36, 1.5) * 0.95 : 1.0;
				// Organic liquid beading wave so runs naturally swell into watery droplets & narrow between beads
				const beadWave = 0.78 + Math.sin(d.noisePhase + d.distanceTraveled * 0.075) * 0.24 + Math.cos(d.noisePhase * 1.6 + d.distanceTraveled * 0.032) * 0.14;
				const poolMod = (onPhoto ? 0.95 + grad.wetness * 0.28 : 1.05 + grad.wetness * 0.4 + (1 - grad.fiber) * 0.18) * beadWave * rootFlare;
				const neckWidth = headRadius * (0.72 + 0.32 * Math.min(1, d.waterContent)) * poolMod;
				const overlapFactor = clamp(stepDist / Math.max(2.8, neckWidth * 1.1), 0.18, 0.85);
				const baseAlpha =
					(d.isLight
						? clamp(0.19 + d.pigmentLoad * 0.26, 0.16, 0.44)
						: clamp(0.11 + d.pigmentLoad * 0.22, 0.09, 0.34)) * overlapFactor;

				this.paintTrailSegmentOnTiles(
					d.prevX,
					d.prevY,
					d.x,
					d.y,
					neckWidth,
					{ r: d.r, g: d.g, b: d.b },
					baseAlpha,
					d.isLight,
					onPhoto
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
			const maxTravel = d.onPhoto ? 520 : 420;
			const ranOut = d.mass <= 0.075 || d.distanceTraveled >= maxTravel;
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
	 * Soften the crisp waxy grain of a soaked crayon stroke segment and bloom an
	 * irregular multi-lobed capillary watercolor cloud warped by cotton-rag fiber noise
	 * & paper tooth (zero pearl-necklace circles; silky creamy gouache for Chalk White!).
	 */
	private stampStrokeDissolutionHalo(
		pageX: number,
		pageY: number,
		rgb: RGB,
		isLight: boolean,
		weight: number,
		stage: 1 | 2
	): void {
		const onPhoto = this.findPhotoBoxAt(pageX, pageY) !== null;
		const gradSample = this.waterEngine.sampleSurfaceGradient(pageX, pageY);
		const fiber = gradSample.fiber;
		const tooth = this.waxEngine.samplePaperTooth(pageX, pageY);
		const seed = Math.floor(pageX * 13 + pageY * 29 + stage * 101);

		const baseRadius = onPhoto
			? (stage === 1 ? 7.4 : 10.2) + weight * 2.1
			: (stage === 1 ? 9.6 : 13.0) + weight * 2.9;
		const maxReach = onPhoto ? 14.5 : 18.5;
		const r = Math.round(rgb.r);
		const g = Math.round(rgb.g);
		const b = Math.round(rgb.b);
		const edgeR = isLight ? Math.min(255, r + 5) : Math.max(0, Math.round(r * 0.72));
		const edgeG = isLight ? Math.min(255, g + 5) : Math.max(0, Math.round(g * 0.72));
		const edgeB = isLight ? Math.min(255, b + 5) : Math.max(0, Math.round(b * 0.72));

		this.waxEngine.withTilesInYRange(pageY - maxReach - 5, pageY + maxReach + 5, true, (ctx, top) => {
			const ly = pageY - top;
			ctx.save();

			// 1. Gently dissolve/wash out the crisp waxy tooth right on the stroke core
			if (stage === 1) {
				ctx.globalCompositeOperation = 'destination-out';
				const liftRadius = (onPhoto ? 5.6 : 7.0) + weight * 2.6;
				const liftGrad = ctx.createRadialGradient(pageX, ly, 0.5, pageX, ly, liftRadius);
				liftGrad.addColorStop(0, onPhoto ? 'rgba(0,0,0,0.24)' : 'rgba(0,0,0,0.34)');
				liftGrad.addColorStop(0.65, 'rgba(0,0,0,0.16)');
				liftGrad.addColorStop(1, 'rgba(0,0,0,0)');
				ctx.fillStyle = liftGrad;
				ctx.beginPath();
				ctx.arc(pageX, ly, liftRadius, 0, Math.PI * 2);
				ctx.fill();
				ctx.globalCompositeOperation = 'source-over';
			}

			// 2. Organic multi-lobed capillary watercolor cloud (fiber + tooth warped, gentle gravity sag in stage 2)
			const shiftX = (hashFloat(seed + 7) - 0.5) * (onPhoto ? 2.2 : 4.2);
			const shiftY = (stage === 2 ? 4.8 : 0.8) + (hashFloat(seed + 19) - 0.5) * 2.4;
			const cloudX = pageX + shiftX;
			const cloudY = ly + shiftY;
			const rot = (hashFloat(seed + 31) - 0.5) * 0.45;
			const sagScaleY = stage === 2 ? 1.26 : 0.96;

			if (isLight) {
				// Chalk White / luminous gouache: velvety layered milky cloud with zero scalloped rings
				const coreAlpha = (onPhoto ? 0.16 : 0.13) * (stage === 1 ? 1.0 : 0.76) * (0.82 + tooth * 0.26);
				const gMilk = ctx.createRadialGradient(cloudX, cloudY, 0.5, cloudX, cloudY, baseRadius * 1.15);
				gMilk.addColorStop(0, `rgba(${r},${g},${b},${coreAlpha.toFixed(3)})`);
				gMilk.addColorStop(0.52, `rgba(${r},${g},${b},${(coreAlpha * 0.58).toFixed(3)})`);
				gMilk.addColorStop(0.84, `rgba(${r},${g},${b},${(coreAlpha * 0.2).toFixed(3)})`);
				gMilk.addColorStop(1, `rgba(${r},${g},${b},0)`);
				ctx.fillStyle = gMilk;
				this.traceOrganicCloudPath(
					ctx,
					cloudX,
					cloudY,
					pageY + shiftY,
					baseRadius,
					1.08,
					sagScaleY,
					rot,
					seed,
					fiber,
					onPhoto,
					maxReach
				);
				ctx.fill();

				// Secondary soft offset feather lobe so consecutive stroke nodes blend seamlessly
				const offX = cloudX + (hashFloat(seed + 53) - 0.5) * 6;
				const offY = cloudY + (hashFloat(seed + 67) - 0.5) * 5;
				const gSoft = ctx.createRadialGradient(offX, offY, 0.5, offX, offY, baseRadius * 0.92);
				gSoft.addColorStop(0, `rgba(${r},${g},${b},${(coreAlpha * 0.62).toFixed(3)})`);
				gSoft.addColorStop(0.7, `rgba(${r},${g},${b},${(coreAlpha * 0.22).toFixed(3)})`);
				gSoft.addColorStop(1, `rgba(${r},${g},${b},0)`);
				ctx.fillStyle = gSoft;
				this.traceOrganicCloudPath(
					ctx,
					offX,
					offY,
					pageY + shiftY,
					baseRadius * 0.84,
					0.92,
					1.08,
					rot + 0.9,
					seed + 13,
					fiber,
					onPhoto,
					maxReach - 1.5
				);
				ctx.fill();
			} else {
				const coreAlpha = (onPhoto ? 0.15 : 0.19) * (stage === 1 ? 1.0 : 0.8) * (0.78 + (1 - tooth) * 0.36);
				const rimAlpha = (onPhoto ? 0.11 : 0.17) * (stage === 1 ? 0.86 : 1.0);

				const grad = ctx.createRadialGradient(cloudX, cloudY, 0.8, cloudX, cloudY, baseRadius * 1.15);
				grad.addColorStop(0, `rgba(${r},${g},${b},${(coreAlpha * 0.82).toFixed(3)})`);
				grad.addColorStop(0.55, `rgba(${r},${g},${b},${(coreAlpha * 0.62).toFixed(3)})`);
				grad.addColorStop(0.84, `rgba(${edgeR},${edgeG},${edgeB},${rimAlpha.toFixed(3)})`);
				grad.addColorStop(1, `rgba(${edgeR},${edgeG},${edgeB},0)`);

				ctx.fillStyle = grad;
				const pts = this.traceOrganicCloudPath(
					ctx,
					cloudX,
					cloudY,
					pageY + shiftY,
					baseRadius,
					1.02,
					sagScaleY,
					rot,
					seed,
					fiber,
					onPhoto,
					maxReach
				);
				ctx.fill();

				// Delicate darkened watercolor backrun tide-lines along 2-3 broken outer contour arcs
				if (stage === 2 || (!onPhoto && tooth > 0.44)) {
					ctx.strokeStyle = `rgba(${edgeR},${edgeG},${edgeB},${(rimAlpha * 0.88).toFixed(3)})`;
					ctx.lineWidth = onPhoto ? 0.7 : 0.95;
					ctx.lineCap = 'round';
					for (let k = 0; k < 3; k++) {
						const startIdx = Math.floor(hashFloat(seed + k * 29) * pts.length);
						const span = 2 + (k % 2);
						ctx.beginPath();
						for (let j = 0; j < span; j++) {
							const p0 = pts[(startIdx + j) % pts.length];
							const p1 = pts[(startIdx + j + 1) % pts.length];
							const mx = (p0.x + p1.x) * 0.5;
							const my = (p0.y + p1.y) * 0.5;
							if (j === 0) ctx.moveTo(p0.x, p0.y);
							ctx.quadraticCurveTo(p0.x, p0.y, mx, my);
						}
						ctx.stroke();
					}
				}

				// Feathered cotton-rag capillary tendrils on alabaster paper (skipped on satin photo prints)
				if (!onPhoto && stage === 2) {
					const tendrilCount = 2 + (fiber > 0.55 ? 1 : 0);
					for (let t = 0; t < tendrilCount; t++) {
						const pIdx = Math.floor(hashFloat(seed + t * 47 + 5) * pts.length);
						const p = pts[pIdx];
						const vx = p.x - cloudX;
						const vy = p.y - cloudY;
						const d = Math.max(1, Math.hypot(vx, vy));
						const reach = Math.min(maxReach - d, 2.2 + hashFloat(seed + t * 83) * 2.8);
						if (reach < 0.8) continue;
						const tx = p.x + (vx / d) * reach;
						const ty = p.y + (vy / d) * reach;
						ctx.strokeStyle = `rgba(${r},${g},${b},${(coreAlpha * 0.55).toFixed(3)})`;
						ctx.lineWidth = 1.15;
						ctx.beginPath();
						ctx.moveTo(p.x, p.y);
						ctx.lineTo(tx, ty);
						ctx.stroke();
					}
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

	/** Paint a subtle horizontal capillary pigment pool bead along a mounted photo border or hairline seam */
	private stampSeamPoolOnTiles(
		pageX: number,
		seamY: number,
		halfW: number,
		thickness: number,
		rgb: RGB,
		isLight: boolean,
		kind: SeamKind
	): void {
		const r = Math.round(rgb.r);
		const g = Math.round(rgb.g);
		const b = Math.round(rgb.b);
		const darkR = isLight ? Math.min(255, r + 5) : Math.max(0, Math.round(r * 0.7));
		const darkG = isLight ? Math.min(255, g + 5) : Math.max(0, Math.round(g * 0.7));
		const darkB = isLight ? Math.min(255, b + 5) : Math.max(0, Math.round(b * 0.7));
		const alpha = isLight ? 0.52 : 0.46;
		const pad = thickness + 5;

		this.waxEngine.withTilesInYRange(seamY - pad, seamY + pad, true, (ctx, top) => {
			const ly = seamY - top + (kind === 'photo_bottom' ? 0.8 : -0.6);
			ctx.save();
			const grad = ctx.createRadialGradient(pageX, ly, 0.8, pageX, ly, Math.max(halfW, thickness));
			grad.addColorStop(0, `rgba(${r},${g},${b},${alpha.toFixed(3)})`);
			grad.addColorStop(0.66, `rgba(${darkR},${darkG},${darkB},${(alpha * 0.86).toFixed(3)})`);
			grad.addColorStop(1, `rgba(${darkR},${darkG},${darkB},0)`);
			ctx.fillStyle = grad;
			ctx.beginPath();
			ctx.ellipse(pageX, ly, halfW, Math.max(1.9, thickness * 0.68), 0, 0, Math.PI * 2);
			ctx.fill();

			// Crisp thin meniscus line clinging directly to the physical seam edge
			ctx.strokeStyle = `rgba(${darkR},${darkG},${darkB},${(alpha * 0.82).toFixed(3)})`;
			ctx.lineWidth = 1.05;
			ctx.lineCap = 'round';
			ctx.beginPath();
			ctx.moveTo(pageX - halfW * 0.82, ly);
			ctx.lineTo(pageX + halfW * 0.82, ly);
			ctx.stroke();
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
	 * Paint a lush, translucent liquid watercolor rivulet segment onto z:2 document tiles.
	 * Uses feathered watery wash layers (lighter translucent liquid core + soft capillary bloom
	 * skirt + organic paper-tooth granulation) with ZERO hard twin-rail wireframe outlines so runs
	 * read as genuine wet liquid rather than colored strings!
	 */
	private paintTrailSegmentOnTiles(
		x0: number,
		y0: number,
		x1: number,
		y1: number,
		width: number,
		rgb: RGB,
		alpha: number,
		isLight: boolean,
		onPhoto = false
	): void {
		const minY = Math.min(y0, y1) - width * 2 - 4;
		const maxY = Math.max(y0, y1) + width * 2 + 4;
		const midX = (x0 + x1) * 0.5;
		const midY = (y0 + y1) * 0.5;
		const tooth = this.waxEngine.samplePaperTooth(midX, midY);

		const r = Math.round(rgb.r);
		const g = Math.round(rgb.g);
		const b = Math.round(rgb.b);
		// Slightly lighter luminous interior to evoke light transmitting through clear tinted water
		const lightR = isLight ? 255 : Math.min(255, Math.round(r + (255 - r) * 0.22));
		const lightG = isLight ? 255 : Math.min(255, Math.round(g + (255 - g) * 0.22));
		const lightB = isLight ? 255 : Math.min(255, Math.round(b + (255 - b) * 0.22));
		// Soft darker capillary tide tone for outer watercolor edge
		const rimR = isLight ? Math.min(255, r + 4) : Math.max(0, Math.round(r * 0.78));
		const rimG = isLight ? Math.min(255, g + 4) : Math.max(0, Math.round(g * 0.78));
		const rimB = isLight ? Math.min(255, b + 4) : Math.max(0, Math.round(b * 0.78));

		const valleyMod = onPhoto ? 0.9 + (1 - tooth) * 0.18 : 0.74 + (1 - tooth) * 0.48;
		const coreAlpha = clamp(alpha * valleyMod * (onPhoto ? 1.05 : 1.0), 0.04, isLight ? 0.42 : 0.3);
		const skirtAlpha = clamp(coreAlpha * (onPhoto ? 0.3 : 0.46), 0.02, 0.16);
		const sheenCoreAlpha = clamp(coreAlpha * (onPhoto ? 0.42 : 0.28), 0.02, 0.16);

		this.waxEngine.withTilesInYRange(minY, maxY, true, (ctx, top) => {
			ctx.save();
			ctx.lineCap = 'round';
			ctx.lineJoin = 'round';

			// 1. Soft wide translucent water-wash bleed (creates true watery translucency, never hard thread)
			const radOuter = Math.max(2.6, width * (onPhoto ? 1.15 : 1.48));
			const washGrad = ctx.createRadialGradient(midX, midY - top, radOuter * 0.12, midX, midY - top, radOuter);
			washGrad.addColorStop(0, `rgba(${lightR},${lightG},${lightB},${(coreAlpha * 0.52).toFixed(3)})`);
			washGrad.addColorStop(0.55, `rgba(${r},${g},${b},${(coreAlpha * 0.64).toFixed(3)})`);
			washGrad.addColorStop(0.84, `rgba(${rimR},${rimG},${rimB},${(skirtAlpha * 1.15).toFixed(3)})`);
			washGrad.addColorStop(1, `rgba(${r},${g},${b},0)`);
			ctx.fillStyle = washGrad;
			ctx.beginPath();
			ctx.ellipse(
				midX,
				midY - top,
				radOuter * (onPhoto ? 0.88 : 1.05),
				Math.max(radOuter * 0.95, Math.hypot(x1 - x0, y1 - y0) * 0.8 + radOuter * 0.45),
				0,
				0,
				Math.PI * 2
			);
			ctx.fill();

			// 2. Smooth translucent liquid channel core bridging frames seamlessly
			ctx.strokeStyle = `rgba(${r},${g},${b},${(coreAlpha * 0.58).toFixed(3)})`;
			ctx.lineWidth = Math.max(2.2, width * (onPhoto ? 1.18 : 1.28));
			ctx.beginPath();
			ctx.moveTo(x0, y0 - top);
			ctx.lineTo(x1, y1 - top);
			ctx.stroke();

			// 3. Luminous wet-liquid center reflection strip
			ctx.strokeStyle = `rgba(${lightR},${lightG},${lightB},${(sheenCoreAlpha * 1.1).toFixed(3)})`;
			ctx.lineWidth = Math.max(1.2, width * 0.58);
			ctx.beginPath();
			ctx.moveTo(x0 - width * 0.14, y0 - top);
			ctx.lineTo(x1 - width * 0.14, y1 - top);
			ctx.stroke();

			// 4. Organic soft pigment granulation settled in cotton-rag valleys (alabaster only)
			if (!onPhoto && tooth < 0.56) {
				const grainAlpha = clamp(coreAlpha * 0.5, 0.04, 0.18);
				const gRad = Math.max(1.2, width * 0.42);
				const gx = midX + (tooth - 0.28) * width * 1.3;
				const gy = midY - top;
				const gGrad = ctx.createRadialGradient(gx, gy, 0.2, gx, gy, gRad);
				gGrad.addColorStop(0, `rgba(${rimR},${rimG},${rimB},${grainAlpha.toFixed(3)})`);
				gGrad.addColorStop(1, `rgba(${rimR},${rimG},${rimB},0)`);
				ctx.fillStyle = gGrad;
				ctx.beginPath();
				ctx.arc(gx, gy, gRad, 0, Math.PI * 2);
				ctx.fill();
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

			const rad = clamp(d.radius, 1.9, 7.2);
			const speed = Math.hypot(d.vx, d.vy);
			const isCaughtOnSeam = d.edgeCatchTimer > 0 && d.edgeCatchKind !== 'none';
			const stretch = isCaughtOnSeam
				? d.edgeCatchKind === 'photo_bottom'
					? 1.24
					: 0.82
				: d.state === 'running'
					? 1.08 + Math.min(0.48, speed * (d.onPhoto ? 0.0036 : 0.003))
					: 1.02;
			const angle = !isCaughtOnSeam && speed > 4 ? Math.atan2(d.vy, d.vx) - Math.PI * 0.5 : 0;
			const alpha = clamp(0.56 + d.pigmentLoad * 0.34, 0.5, 0.92);

			ctx.save();
			ctx.translate(vx, vy);
			ctx.rotate(angle);

			// Glistening wet trailing meniscus streak directly behind the falling liquid head
			if (d.state === 'running' && !isCaughtOnSeam && d.distanceTraveled > 6) {
				const tailLen = Math.min(d.distanceTraveled * 0.75, 16 + speed * 0.16);
				const tailGrad = ctx.createLinearGradient(0, -tailLen, 0, 0);
				tailGrad.addColorStop(0, `rgba(${r},${g},${b},0)`);
				tailGrad.addColorStop(0.65, `rgba(${r},${g},${b},${(alpha * 0.28).toFixed(3)})`);
				tailGrad.addColorStop(1, `rgba(${r},${g},${b},${(alpha * 0.58).toFixed(3)})`);
				ctx.strokeStyle = tailGrad;
				ctx.lineWidth = Math.max(1.8, rad * 0.85);
				ctx.lineCap = 'round';
				ctx.beginPath();
				ctx.moveTo(0, -tailLen);
				ctx.lineTo(0, 0);
				ctx.stroke();

				// Delicate wet light gleam along the liquid neck
				const gleamGrad = ctx.createLinearGradient(-rad * 0.22, -tailLen * 0.85, -rad * 0.22, 0);
				gleamGrad.addColorStop(0, 'rgba(255,253,248,0)');
				gleamGrad.addColorStop(1, `rgba(255,253,248,${(d.onPhoto ? 0.42 : 0.24).toFixed(3)})`);
				ctx.strokeStyle = gleamGrad;
				ctx.lineWidth = Math.max(0.75, rad * 0.24);
				ctx.beginPath();
				ctx.moveTo(-rad * 0.22, -tailLen * 0.85);
				ctx.lineTo(-rad * 0.22, -rad * 0.2);
				ctx.stroke();
			}

			// Bulbous leading liquid droplet body (flattens horizontally when caught on a top seam!)
			const rx = rad * (isCaughtOnSeam && d.edgeCatchKind !== 'photo_bottom' ? 1.32 : 0.94);
			const ry = rad * stretch;
			const bodyGrad = ctx.createRadialGradient(-rx * 0.2, -ry * 0.24, rad * 0.1, 0, ry * 0.16, ry * 1.12);
			bodyGrad.addColorStop(0, `rgba(${r},${g},${b},${(alpha * 0.52).toFixed(3)})`);
			bodyGrad.addColorStop(0.58, `rgba(${r},${g},${b},${(alpha * 0.86).toFixed(3)})`);
			bodyGrad.addColorStop(0.9, `rgba(${darkR},${darkG},${darkB},${(alpha * 0.95).toFixed(3)})`);
			bodyGrad.addColorStop(1, `rgba(${darkR},${darkG},${darkB},0)`);

			ctx.fillStyle = bodyGrad;
			ctx.beginPath();
			ctx.moveTo(0, -ry * 1.32);
			ctx.bezierCurveTo(rx * 0.96, -ry * 0.36, rx * 1.14, ry * 0.72, 0, ry);
			ctx.bezierCurveTo(-rx * 1.14, ry * 0.72, -rx * 0.96, -ry * 0.36, 0, -ry * 1.32);
			ctx.closePath();
			ctx.fill();

			// Lower-edge refracted dark liquid belly shadow + subtle light caustics
			ctx.strokeStyle = `rgba(${darkR},${darkG},${darkB},${(alpha * 0.58).toFixed(3)})`;
			ctx.lineWidth = Math.max(0.8, rad * 0.22);
			ctx.beginPath();
			ctx.arc(0, ry * 0.14, rx * 0.78, Math.PI * 0.16, Math.PI * 0.84);
			ctx.stroke();

			// Wet glossy liquid specular highlight (brighter & crisper on satin photographic prints!)
			const sheenBoost = d.onPhoto ? 0.26 : 0.06;
			const sheenAlpha = clamp(0.32 + d.waterContent * 0.34 + sheenBoost, 0.28, 0.88);
			ctx.fillStyle = `rgba(255, 253, 248, ${sheenAlpha.toFixed(3)})`;
			ctx.beginPath();
			ctx.ellipse(-rx * 0.28, -ry * 0.12, Math.max(0.85, rx * 0.3), Math.max(1.05, ry * 0.38), -0.2, 0, Math.PI * 2);
			ctx.fill();

			if (d.onPhoto) {
				// Secondary crisp specular highlight glint on glossy satin photo print
				ctx.fillStyle = `rgba(255, 255, 255, ${(sheenAlpha * 0.78).toFixed(3)})`;
				ctx.beginPath();
				ctx.arc(-rx * 0.32, -ry * 0.28, Math.max(0.65, rad * 0.18), 0, Math.PI * 2);
				ctx.fill();
			}

			ctx.restore();
		}

		ctx.restore();
	}
}
