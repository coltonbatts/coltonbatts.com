export interface WetSpot {
	id: number;
	x: number; // document X
	y: number; // document Y
	radius: number;
	sweepHalfW?: number;
	sweepHalfH?: number;
	peakX?: number;
	peakY?: number;
}

export interface SurfaceGradientSample {
	/** Horizontal slope of 3D cockled paper heightField (positive = sloping up to the right) */
	gx: number;
	/** Vertical slope of 3D cockled paper heightField (positive = sloping up downward) */
	gy: number;
	/** Live water saturation [0..1] */
	wetness: number;
	/** Local cotton-rag fiber noise [0..1] */
	fiber: number;
}

export interface BeadPigmentTint {
	r: number;
	g: number;
	b: number;
}

export interface WaterAssetUrls {
	pour: string;
	wave: string;
	splash: string;
	drops: string[];
}

type SpriteKind = 'pour' | 'wave' | 'splash';

interface SplashSprite {
	kind: SpriteKind;
	delay: number;
	elapsed: number;
	duration: number;
	x: number;
	y: number;
	vx: number;
	vy: number;
	ay: number;
	baseWidth: number;
	scaleStart: number;
	scaleEnd: number;
	scaleYBoost: number;
	rotStart: number;
	rotEnd: number;
	flipX: boolean;
	peakAlpha: number;
	clipY: number;
	knocked: boolean;
}

interface SoakBloom {
	delay: number;
	elapsed: number;
	duration: number;
	cx: number; // viewport client X
	cy: number; // viewport client Y
	maxRadiusX: number;
	maxRadiusY: number;
	strength: number;
	seededBeads: boolean;
}

interface SplashDrop {
	delay: number;
	x: number;
	y: number;
	vx: number;
	vy: number;
	size: number;
	dropIdx: number;
	life: number;
	maxLife: number;
}

interface SurfaceBead {
	x: number; // client X
	y: number; // document Y (scroll-locked to the wet sheet!)
	size: number; // rendered width/height in CSS px
	dropIdx: number;
	rotation: number;
	vy: number; // slow trickling rivulet speed (decays to 0 as bead clings)
	trailY: number; // starting Y of shiny rivulet streak
	alpha: number;
	tintR: number;
	tintG: number;
	tintB: number;
	tintAlpha: number;
	lastProbeY: number;
}

interface DryWisp {
	x: number;
	y: number;
	vx: number;
	vy: number;
	size: number;
	life: number;
	maxLife: number;
}

const GRID_W = 320;
const GRID_H = 216;

function hash2(ix: number, iy: number, seed: number): number {
	let h = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041);
	h = (h ^ (h >>> 13)) | 0;
	h = Math.imul(h, 1274126177);
	return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function smoothstep(t: number): number {
	const c = Math.max(0, Math.min(1, t));
	return c * c * (3 - 2 * c);
}

function easeOutCubic(t: number): number {
	const c = Math.max(0, Math.min(1, t));
	return 1 - Math.pow(1 - c, 3);
}

function valueNoise2(x: number, y: number, seed: number): number {
	const x0 = Math.floor(x);
	const y0 = Math.floor(y);
	const fx = smoothstep(x - x0);
	const fy = smoothstep(y - y0);
	const n00 = hash2(x0, y0, seed);
	const n10 = hash2(x0 + 1, y0, seed);
	const n01 = hash2(x0, y0 + 1, seed);
	const n11 = hash2(x0 + 1, y0 + 1, seed);
	return (n00 + (n10 - n00) * fx) * (1 - fy) + (n01 + (n11 - n01) * fx) * fy;
}

function fbm2(x: number, y: number, seed: number): number {
	return (
		valueNoise2(x, y, seed) * 0.54 +
		valueNoise2(x * 2.13 + 7.1, y * 2.13 - 3.4, seed + 17) * 0.30 +
		valueNoise2(x * 4.35 - 2.2, y * 4.35 + 5.8, seed + 41) * 0.16
	);
}

/**
 * Photorealistic "Wash" water-splash + whole-sheet archival wet-paper & 3D cockle engine.
 *
 * Clicking "Wash" in the top header:
 * 1. Launches a choreographed multi-stage sequence of real high-speed studio-photographed
 *    clear water plates (pouring stream, sweeping diagonal splash waves, breaking crown,
 *    and macro water droplets) directly from beneath "Wash" — zero drawn geometric lines.
 * 2. Organic capillary watercolor soak blooms expand where each liquid splash lands,
 *    darkening museum alabaster with jagged tide-lines and swelling into normal-mapped
 *    3D cockled paper wrinkles while real macro water droplets cling and slowly trickle.
 * 3. Tiny articulated helpers rush out with blotting towels to physically dry every
 *    wet zone and wipe away every clinging water droplet right behind their hands.
 *
 * Sleeps cleanly to 0% idle CPU and hides both canvases when dry.
 */
export class WaterSpillEngine {
	private readonly shadeCanvas: HTMLCanvasElement;
	private readonly sheenCanvas: HTMLCanvasElement;
	private readonly shadeCtx: CanvasRenderingContext2D | null;
	private readonly sheenCtx: CanvasRenderingContext2D | null;
	private readonly onWetChange?: (wetness01: number) => void;
	private readonly onSplashImpact?: (clientX: number, clientY: number, vx: number, vy: number) => void;
	private readonly assetUrls: WaterAssetUrls;
	private beadPigmentProbe: ((pageX: number, pageY: number, vy: number) => BeadPigmentTint | null) | null = null;
	private onMopArea: ((pageX: number, pageY: number, radiusPx: number) => void) | null = null;

	private readonly shadeBuf: HTMLCanvasElement;
	private readonly sheenBuf: HTMLCanvasElement;
	private readonly shadeBufCtx: CanvasRenderingContext2D | null;
	private readonly sheenBufCtx: CanvasRenderingContext2D | null;
	private readonly shadeImg: ImageData | null;
	private readonly sheenImg: ImageData | null;

	private readonly wetness = new Float32Array(GRID_W * GRID_H);
	private readonly moppedMask = new Uint8Array(GRID_W * GRID_H);
	private readonly smoothWetA = new Float32Array(GRID_W * GRID_H);
	private readonly smoothWetB = new Float32Array(GRID_W * GRID_H);
	private readonly cockle = new Float32Array(GRID_W * GRID_H);
	private readonly smoothCockleA = new Float32Array(GRID_W * GRID_H);
	private readonly smoothCockleB = new Float32Array(GRID_W * GRID_H);
	private readonly fiberNoise = new Float32Array(GRID_W * GRID_H);
	private readonly baseRipple = new Float32Array(GRID_W * GRID_H);
	private readonly baseSlopeX = new Float32Array(GRID_W * GRID_H);
	private readonly baseSlopeY = new Float32Array(GRID_W * GRID_H);

	private sprites: SplashSprite[] = [];
	private blooms: SoakBloom[] = [];
	private splashDrops: SplashDrop[] = [];
	private surfaceBeads: SurfaceBead[] = [];
	private dryWisps: DryWisp[] = [];
	private wetSpots: WetSpot[] = [];

	private pourImg: HTMLImageElement | null = null;
	private waveImg: HTMLImageElement | null = null;
	private splashImg: HTMLImageElement | null = null;
	private dropImgs: HTMLImageElement[] = [];
	private assetsRequested = false;

	private nextSpotId = 1;
	private viewW = 0;
	private viewH = 0;
	private dpr = 1;
	private anchorScrollY = 0;
	private rafId: number | null = null;
	private lastTs = 0;
	private active = false;
	private gridDirty = false;
	private lastAvgWet = 0;
	private hadSpotsMopped = false;

	constructor(
		shadeCanvas: HTMLCanvasElement,
		sheenCanvas: HTMLCanvasElement,
		assetUrls: WaterAssetUrls,
		onWetChange?: (wetness01: number) => void,
		onSplashImpact?: (clientX: number, clientY: number, vx: number, vy: number) => void
	) {
		this.shadeCanvas = shadeCanvas;
		this.sheenCanvas = sheenCanvas;
		this.assetUrls = assetUrls;
		this.shadeCtx = shadeCanvas.getContext('2d');
		this.sheenCtx = sheenCanvas.getContext('2d');
		this.onWetChange = onWetChange;
		this.onSplashImpact = onSplashImpact;

		this.shadeBuf = document.createElement('canvas');
		this.shadeBuf.width = GRID_W;
		this.shadeBuf.height = GRID_H;
		this.shadeBufCtx = this.shadeBuf.getContext('2d');
		this.shadeImg = this.shadeBufCtx ? this.shadeBufCtx.createImageData(GRID_W, GRID_H) : null;

		this.sheenBuf = document.createElement('canvas');
		this.sheenBuf.width = GRID_W;
		this.sheenBuf.height = GRID_H;
		this.sheenBufCtx = this.sheenBuf.getContext('2d');
		this.sheenImg = this.sheenBufCtx ? this.sheenBufCtx.createImageData(GRID_W, GRID_H) : null;

		this.precomputePaperFields(1987);
		window.addEventListener('resize', this.handleResize, { passive: true });
		window.addEventListener('scroll', this.handleScroll, { passive: true });
	}

	/** Lazily load & decode the studio-photographed clear water plates (called on hover or Wash click) */
	public preloadAssets(): void {
		if (this.assetsRequested) return;
		this.assetsRequested = true;

		const loadImg = (src: string): HTMLImageElement => {
			const img = new Image();
			img.decoding = 'async';
			img.onload = () => {
				if (this.active) this.renderCanvases();
			};
			img.src = src;
			return img;
		};

		if (this.assetUrls.pour) this.pourImg = loadImg(this.assetUrls.pour);
		if (this.assetUrls.wave) this.waveImg = loadImg(this.assetUrls.wave);
		if (this.assetUrls.splash) this.splashImg = loadImg(this.assetUrls.splash);
		this.dropImgs = this.assetUrls.drops.filter(Boolean).map((url) => loadImg(url));
	}

	private precomputePaperFields(seed: number): void {
		for (let gy = 0; gy < GRID_H; gy++) {
			const v = gy / (GRID_H - 1);
			for (let gx = 0; gx < GRID_W; gx++) {
				const u = gx / (GRID_W - 1);
				const idx = gy * GRID_W + gx;

				this.fiberNoise[idx] = fbm2(u * 6.5, v * 4.8, seed);

				const broad =
					Math.sin(u * 13.5 + v * 5.2 + fbm2(u * 3.0, v * 2.4, seed + 101) * 4.4) * 0.48 +
					Math.cos(v * 11.2 - u * 4.6 + fbm2(u * 2.6, v * 3.1, seed + 211) * 3.9) * 0.34;
				const medium = (fbm2(u * 9.5, v * 6.8, seed + 307) - 0.5) * 1.15;
				const diagonalCrease =
					Math.sin((u * 1.15 + v * 0.85) * 19.0 + fbm2(u * 4.2, v * 4.2, seed + 409) * 3.2) * 0.22;

				this.baseRipple[idx] = broad + medium + diagonalCrease;
			}
		}

		// Precompute smooth analytical 3D wrinkle slopes from baseRipple so normal lighting
		// scales smoothly by blurred cockle without ever generating stair-stepped cliff spikes
		// along caretaker towel-wiped boundaries.
		for (let gy = 0; gy < GRID_H; gy++) {
			const ym = Math.max(0, gy - 2) * GRID_W;
			const yp = Math.min(GRID_H - 1, gy + 2) * GRID_W;
			const row = gy * GRID_W;
			for (let gx = 0; gx < GRID_W; gx++) {
				const xm = Math.max(0, gx - 2);
				const xp = Math.min(GRID_W - 1, gx + 2);
				this.baseSlopeX[row + gx] = (this.baseRipple[row + xp] - this.baseRipple[row + xm]) * 2.35;
				this.baseSlopeY[row + gx] = (this.baseRipple[yp + gx] - this.baseRipple[ym + gx]) * 2.15;
			}
		}
	}

	public hasWater(): boolean {
		return (
			this.active &&
			(this.sprites.length > 0 ||
				this.blooms.length > 0 ||
				this.wetSpots.length > 0 ||
				this.surfaceBeads.length > 0 ||
				this.getMaxWetness() > 0.04)
		);
	}

	public isPouring(): boolean {
		return this.sprites.length > 0 || this.blooms.length > 0;
	}

	public getAverageWetness(): number {
		return this.lastAvgWet;
	}

	/** Register a pigment probe so trickling studio droplets pick up subtle color washes & trigger micro-drips */
	public setBeadPigmentProbe(
		probe: ((pageX: number, pageY: number, vy: number) => BeadPigmentTint | null) | null
	): void {
		this.beadPigmentProbe = probe;
	}

	/** Register a callback invoked whenever a helper blots/dries a wet paper area */
	public setOnMopArea(cb: ((pageX: number, pageY: number, radiusPx: number) => void) | null): void {
		this.onMopArea = cb;
	}

	/** Sample live bilinear water saturation [0..1] at document coordinates (pageX, pageY) */
	public sampleWetness(pageX: number, pageY: number): number {
		if (!this.active || this.viewW <= 0 || this.viewH <= 0) return 0;
		const u = (pageX - window.scrollX) / this.viewW;
		const v = (pageY - this.anchorScrollY) / this.viewH;
		if (u < 0 || u > 1 || v < 0 || v > 1) return 0;
		return this.sampleGridBilinear(this.wetness, u, v);
	}

	/**
	 * Sample the local 3D cockled paper surface slope (gx, gy), live wetness, and cotton-rag
	 * fiber noise at document coordinates (pageX, pageY) so pigment drips physically steer
	 * into the exact wet valleys and creases currently rendered on the sheet.
	 */
	public sampleSurfaceGradient(pageX: number, pageY: number): SurfaceGradientSample {
		if (!this.active || this.viewW <= 0 || this.viewH <= 0) {
			return { gx: 0, gy: 0, wetness: 0, fiber: 0.5 };
		}
		const u = (pageX - window.scrollX) / this.viewW;
		const v = (pageY - this.anchorScrollY) / this.viewH;
		if (u < 0 || u > 1 || v < 0 || v > 1) {
			return { gx: 0, gy: 0, wetness: 0, fiber: 0.5 };
		}

		const wetness = this.sampleGridBilinear(this.wetness, u, v);
		const fiber = this.sampleGridBilinear(this.fiberNoise, u, v);

		const stepU = 3 / (GRID_W - 1);
		const stepV = 3 / (GRID_H - 1);
		const hL = this.sampleEffectiveHeight(Math.max(0, u - stepU), v);
		const hR = this.sampleEffectiveHeight(Math.min(1, u + stepU), v);
		const hU = this.sampleEffectiveHeight(u, Math.max(0, v - stepV));
		const hD = this.sampleEffectiveHeight(u, Math.min(1, v + stepV));

		return {
			gx: (hR - hL) * 0.5,
			gy: (hD - hU) * 0.5,
			wetness,
			fiber,
		};
	}

	private sampleGridBilinear(grid: Float32Array, u: number, v: number): number {
		const fx = Math.max(0, Math.min(GRID_W - 1, u * (GRID_W - 1)));
		const fy = Math.max(0, Math.min(GRID_H - 1, v * (GRID_H - 1)));
		const x0 = Math.floor(fx);
		const y0 = Math.floor(fy);
		const x1 = Math.min(GRID_W - 1, x0 + 1);
		const y1 = Math.min(GRID_H - 1, y0 + 1);
		const tx = fx - x0;
		const ty = fy - y0;

		const i00 = y0 * GRID_W + x0;
		const i10 = y0 * GRID_W + x1;
		const i01 = y1 * GRID_W + x0;
		const i11 = y1 * GRID_W + x1;

		const top = grid[i00] + (grid[i10] - grid[i00]) * tx;
		const bot = grid[i01] + (grid[i11] - grid[i01]) * tx;
		return top + (bot - top) * ty;
	}

	private sampleEffectiveHeight(u: number, v: number): number {
		const fx = Math.max(0, Math.min(GRID_W - 1, u * (GRID_W - 1)));
		const fy = Math.max(0, Math.min(GRID_H - 1, v * (GRID_H - 1)));
		const x0 = Math.floor(fx);
		const y0 = Math.floor(fy);
		const x1 = Math.min(GRID_W - 1, x0 + 1);
		const y1 = Math.min(GRID_H - 1, y0 + 1);
		const tx = fx - x0;
		const ty = fy - y0;

		const evalAt = (idx: number): number => {
			// Use actual 3D cockled heightField, blending a subtle early-wetness crease cue
			// while cellulose fibers are still swelling in the first ~300ms after splash.
			const c = this.cockle[idx];
			const w = this.wetness[idx];
			const eff = Math.max(c, w * 0.34);
			return this.baseRipple[idx] * eff;
		};

		const h00 = evalAt(y0 * GRID_W + x0);
		const h10 = evalAt(y0 * GRID_W + x1);
		const h01 = evalAt(y1 * GRID_W + x0);
		const h11 = evalAt(y1 * GRID_W + x1);

		const top = h00 + (h10 - h00) * tx;
		const bot = h01 + (h11 - h01) * tx;
		return top + (bot - top) * ty;
	}

	public getMaxWetness(): number {
		let m = 0;
		for (let i = 0; i < this.wetness.length; i++) {
			if (this.wetness[i] > m) m = this.wetness[i];
		}
		return m;
	}

	/**
	 * Pour & splash real studio-photographed clear water directly from beneath the top-bar
	 * "Wash" button, blooming organic wet-paper soaking and 3D cotton-rag cockling in its wake.
	 */
	public pourFromTop(originClientX?: number, originClientY?: number, reducedMotion = false): void {
		this.preloadAssets();
		this.configureCanvases();
		const isDeluge = this.active && (this.getMaxWetness() > 0.08 || this.blooms.length > 0);
		if (!this.active) {
			this.anchorScrollY = window.scrollY;
			this.precomputePaperFields((Date.now() ^ 0x5f3759df) >>> 0);
			this.moppedMask.fill(0);
		} else if (isDeluge) {
			this.moppedMask.fill(0);
			// On a Double-Wash deluge, give existing resting beads a playful fresh downward nudge
			for (const b of this.surfaceBeads) {
				if (Math.random() < 0.72) {
					b.vy = Math.max(b.vy, 22 + Math.random() * 34);
				}
			}
		}

		const w = this.viewW || window.innerWidth;
		const h = this.viewH || window.innerHeight;
		const ox =
			originClientX !== undefined && w > 0 ? Math.max(40, Math.min(w - 28, originClientX)) : w * 0.86;
		const oy = originClientY !== undefined ? Math.max(48, Math.min(100, originClientY)) : 72;

		this.active = true;
		this.hadSpotsMopped = false;
		this.shadeCanvas.hidden = false;
		this.sheenCanvas.hidden = false;

		if (reducedMotion) {
			for (let i = 0; i < this.wetness.length; i++) {
				this.wetness[i] = 0.82;
				this.cockle[i] = 0.72;
			}
			this.rebuildWetSpots();
			this.updatePaperBuffers();
			this.renderCanvases();
			this.emitWetLevel();
			return;
		}

		const compact = w <= 768;
		const scaleFactor = compact ? Math.max(0.56, w / 660) : Math.min(1.12, w / 1280);

		// 1. Real studio-photographed pouring stream gushing straight out from beneath "Wash"
		this.sprites.push({
			kind: 'pour',
			delay: 0,
			elapsed: 0,
			duration: 0.86,
			x: ox - 10 * scaleFactor,
			y: oy - 68 * scaleFactor,
			vx: -55 * scaleFactor,
			vy: 170 * scaleFactor,
			ay: 860 * scaleFactor,
			baseWidth: 460 * scaleFactor,
			scaleStart: 0.78,
			scaleEnd: 1.18,
			scaleYBoost: 1.18,
			rotStart: 0.08,
			rotEnd: 0.13,
			flipX: false,
			peakAlpha: 0.96,
			clipY: oy,
			knocked: false,
		});

		// 2. Primary wide sweeping diagonal splash wave bursting down-left across the hero & photo
		this.sprites.push({
			kind: 'wave',
			delay: 0.09,
			elapsed: 0,
			duration: 0.94,
			x: ox - 185 * scaleFactor,
			y: oy + 145 * scaleFactor,
			vx: -340 * scaleFactor,
			vy: 230 * scaleFactor,
			ay: 840 * scaleFactor,
			baseWidth: 860 * scaleFactor,
			scaleStart: 0.46,
			scaleEnd: 1.14,
			scaleYBoost: 1.0,
			rotStart: 0.06,
			rotEnd: -0.09,
			flipX: false,
			peakAlpha: 0.92,
			clipY: oy,
			knocked: false,
		});

		// 3. Secondary counter-wave splashing back toward center/lower-right
		this.sprites.push({
			kind: 'wave',
			delay: 0.21,
			elapsed: 0,
			duration: 0.86,
			x: Math.max(w * 0.28, ox - 420 * scaleFactor),
			y: oy + h * 0.26,
			vx: 150 * scaleFactor,
			vy: 290 * scaleFactor,
			ay: 920 * scaleFactor,
			baseWidth: 680 * scaleFactor,
			scaleStart: 0.42,
			scaleEnd: 1.02,
			scaleYBoost: 1.0,
			rotStart: -0.22,
			rotEnd: -0.05,
			flipX: true,
			peakAlpha: 0.84,
			clipY: oy,
			knocked: false,
		});

		// 4. Breaking crown splash impact across mid-page where the drench hits flat
		this.sprites.push({
			kind: 'splash',
			delay: 0.27,
			elapsed: 0,
			duration: 0.84,
			x: compact ? w * 0.5 : Math.max(w * 0.34, ox - 480 * scaleFactor),
			y: oy + h * 0.34,
			vx: -90 * scaleFactor,
			vy: 220 * scaleFactor,
			ay: 760 * scaleFactor,
			baseWidth: 640 * scaleFactor,
			scaleStart: 0.36,
			scaleEnd: 1.06,
			scaleYBoost: 0.94,
			rotStart: 0.05,
			rotEnd: -0.07,
			flipX: false,
			peakAlpha: 0.86,
			clipY: oy,
			knocked: false,
		});

		// 5. Organic radial capillary soak blooms timed directly to where each splash impacts
		//    (100% curved watercolor paper edges — zero straight geometric lines!)
		const bloomSeeds: Array<{ delay: number; cx: number; cy: number; rx: number; ry: number; s: number }> = compact
			? [
					{ delay: 0.05, cx: ox, cy: oy + 110, rx: w * 0.62, ry: h * 0.34, s: 0.92 },
					{ delay: 0.16, cx: w * 0.42, cy: oy + h * 0.26, rx: w * 0.72, ry: h * 0.38, s: 0.9 },
					{ delay: 0.28, cx: w * 0.56, cy: oy + h * 0.54, rx: w * 0.78, ry: h * 0.42, s: 0.88 },
					{ delay: 0.4, cx: w * 0.32, cy: oy + h * 0.76, rx: w * 0.76, ry: h * 0.38, s: 0.84 },
					{ delay: 0.5, cx: w * 0.76, cy: oy + h * 0.82, rx: w * 0.64, ry: h * 0.36, s: 0.8 },
			  ]
			: [
					{ delay: 0.05, cx: ox - 20, cy: oy + 130, rx: 320, ry: 270, s: 0.94 },
					{ delay: 0.14, cx: ox - 260, cy: oy + 230, rx: 410, ry: 300, s: 0.92 },
					{ delay: 0.24, cx: w * 0.46, cy: oy + h * 0.34, rx: 480, ry: 340, s: 0.90 },
					{ delay: 0.32, cx: w * 0.22, cy: oy + h * 0.44, rx: 420, ry: 330, s: 0.86 },
					{ delay: 0.38, cx: w * 0.78, cy: oy + h * 0.56, rx: 440, ry: 360, s: 0.88 },
					{ delay: 0.46, cx: w * 0.48, cy: oy + h * 0.74, rx: 540, ry: 380, s: 0.86 },
					{ delay: 0.54, cx: w * 0.16, cy: oy + h * 0.78, rx: 420, ry: 340, s: 0.82 },
					{ delay: 0.58, cx: w * 0.84, cy: oy + h * 0.84, rx: 390, ry: 320, s: 0.80 },
			  ];

		for (const bs of bloomSeeds) {
			this.blooms.push({
				delay: bs.delay,
				elapsed: 0,
				duration: 0.78,
				cx: bs.cx + (Math.random() - 0.5) * 44,
				cy: bs.cy + (Math.random() - 0.5) * 32,
				maxRadiusX: bs.rx,
				maxRadiusY: bs.ry,
				strength: bs.s,
				seededBeads: false,
			});
		}

		// 6. Real photographed flying macro droplets spraying outward from the spout & wave crest
		const dropCount = compact ? 18 : 26;
		for (let i = 0; i < dropCount; i++) {
			const wavePhase = i / dropCount;
			const spawnDelay = wavePhase * 0.32;
			const dirBias = -180 - Math.random() * 440;
			this.splashDrops.push({
				delay: spawnDelay,
				x: ox - wavePhase * (compact ? 110 : 340) + (Math.random() - 0.5) * 90,
				y: oy + 12 + wavePhase * 180 + Math.random() * 40,
				vx: (Math.random() < 0.76 ? dirBias : 60 + Math.random() * 240) * scaleFactor,
				vy: (-40 + Math.random() * 340) * scaleFactor,
				size: (12 + Math.random() * 18) * (compact ? 0.85 : 1),
				dropIdx: Math.random() < 0.65 ? (Math.random() < 0.5 ? 1 : 3) : Math.random() < 0.5 ? 0 : 2,
				life: 0.62 + Math.random() * 0.48,
				maxLife: 1.1,
			});
		}

		this.gridDirty = true;
		this.wake();
	}

	public getWetSpots(): WetSpot[] {
		if (this.wetSpots.length === 0) {
			// Rebuild if any substantial wet patch or clinging macro droplet remains!
			const threshold = this.hadSpotsMopped ? 0.24 : 0.08;
			if (this.getMaxWetness() > threshold || this.surfaceBeads.length > 0) {
				this.rebuildWetSpots();
			}
		}
		return this.wetSpots.map((s) => ({ ...s }));
	}

	/** Check whether any visible wet paper (>= 0.14) or clinging droplet remains near (pageX, pageY) */
	public isZoneStillWet(pageX: number, pageY: number, radiusPx = 68): boolean {
		if (!this.active || this.viewW <= 0 || this.viewH <= 0) return false;
		const clientX = pageX - window.scrollX;
		const clientY = pageY - this.anchorScrollY;

		for (const b of this.surfaceBeads) {
			if (Math.hypot(b.x - clientX, b.y - pageY) <= radiusPx) return true;
		}

		const uCenter = clientX / this.viewW;
		const vCenter = clientY / this.viewH;
		const rx = radiusPx / this.viewW;
		const ry = radiusPx / this.viewH;
		const gxMin = Math.max(0, Math.floor((uCenter - rx) * (GRID_W - 1)));
		const gxMax = Math.min(GRID_W - 1, Math.ceil((uCenter + rx) * (GRID_W - 1)));
		const gyMin = Math.max(0, Math.floor((vCenter - ry) * (GRID_H - 1)));
		const gyMax = Math.min(GRID_H - 1, Math.ceil((vCenter + ry) * (GRID_H - 1)));

		for (let gy = gyMin; gy <= gyMax; gy++) {
			for (let gx = gxMin; gx <= gxMax; gx++) {
				if (this.wetness[gy * GRID_W + gx] >= 0.14) return true;
			}
		}
		return false;
	}

	/**
	 * Dynamically locate the nearest remaining un-dried wet patch (>= 0.14) or clinging droplet
	 * not already claimed by another helper, so helpers physically finish drying 100% of the sheet
	 * on Wave 1 without ever leaving stray corner smudges or looping into extra waves!
	 */
	public findNearestRemainingWetPatch(
		fromX: number,
		fromY: number,
		claimedTargets: ReadonlyArray<{ x: number; y: number }>
	): WetSpot | null {
		if (!this.active || this.viewW <= 0 || this.viewH <= 0) return null;
		const sx = window.scrollX;

		const isClaimed = (px: number, py: number): boolean => {
			for (const c of claimedTargets) {
				if (Math.hypot(c.x - px, c.y - py) < 88) return true;
			}
			return false;
		};

		// 1. Check any clinging macro droplets first (guaranteed 100% physical wipe!)
		let bestBead: { x: number; y: number; dist: number } | null = null;
		for (const b of this.surfaceBeads) {
			const bx = sx + b.x;
			const by = b.y;
			if (isClaimed(bx, by)) continue;
			const d = Math.hypot(bx - fromX, by - fromY);
			if (!bestBead || d < bestBead.dist) {
				bestBead = { x: bx, y: by, dist: d };
			}
		}
		if (bestBead) {
			return {
				id: this.nextSpotId++,
				x: bestBead.x,
				y: bestBead.y,
				radius: 74,
				sweepHalfW: 16,
				sweepHalfH: 14,
				peakX: bestBead.x,
				peakY: bestBead.y,
			};
		}

		// 2. Scan coarse 13x9 blocks across the entire wetness grid for ANY remaining pixel >= 0.14
		let bestSpot: { x: number; y: number; score: number } | null = null;
		const stepX = 24;
		const stepY = 24;
		for (let gy0 = 0; gy0 < GRID_H; gy0 += stepY) {
			const gy1 = Math.min(GRID_H, gy0 + stepY);
			for (let gx0 = 0; gx0 < GRID_W; gx0 += stepX) {
				const gx1 = Math.min(GRID_W, gx0 + stepX);
				let maxVal = 0;
				let peakGx = gx0;
				let peakGy = gy0;
				for (let gy = gy0; gy < gy1; gy++) {
					const row = gy * GRID_W;
					for (let gx = gx0; gx < gx1; gx++) {
						const v = this.wetness[row + gx];
						if (v > maxVal) {
							maxVal = v;
							peakGx = gx;
							peakGy = gy;
						}
					}
				}
				if (maxVal < 0.14) continue;
				const docX = sx + (peakGx / (GRID_W - 1)) * this.viewW;
				const docY = this.anchorScrollY + (peakGy / (GRID_H - 1)) * this.viewH;
				if (isClaimed(docX, docY)) continue;
				const dist = Math.hypot(docX - fromX, docY - fromY);
				if (!bestSpot || dist < bestSpot.score) {
					bestSpot = { x: docX, y: docY, score: dist };
				}
			}
		}

		if (!bestSpot) return null;
		return {
			id: this.nextSpotId++,
			x: bestSpot.x,
			y: bestSpot.y,
			radius: 78,
			sweepHalfW: 20,
			sweepHalfH: 18,
			peakX: bestSpot.x,
			peakY: bestSpot.y,
		};
	}

	public removeWetSpot(id: number): void {
		const idx = this.wetSpots.findIndex((s) => s.id === id);
		if (idx !== -1) {
			this.wetSpots.splice(idx, 1);
			this.hadSpotsMopped = true;
		}
		if (this.wetSpots.length === 0 && this.sprites.length === 0 && this.blooms.length === 0) {
			this.checkIfCompletelyDry();
		}
	}

	/**
	 * Physically blot & dry the soaked sheet AND wipe away clinging real water droplets
	 * directly beneath a helper's moving towel (~58-78px radius, matched to the character's cloth).
	 */
	public mopAt(pageX: number, pageY: number, radiusPx = 68): void {
		if (!this.active || this.viewW <= 0 || this.viewH <= 0) return;
		const effectiveRad = Math.max(48, Math.min(82, radiusPx));
		const clientX = pageX - window.scrollX;
		const clientY = pageY - this.anchorScrollY;

		const uCenter = clientX / this.viewW;
		const vCenter = clientY / this.viewH;
		const rx = effectiveRad / this.viewW;
		const ry = effectiveRad / this.viewH;
		const markRx = rx * 1.36;
		const markRy = ry * 1.36;

		const gxMin = Math.max(0, Math.floor((uCenter - markRx) * (GRID_W - 1)));
		const gxMax = Math.min(GRID_W - 1, Math.ceil((uCenter + markRx) * (GRID_W - 1)));
		const gyMin = Math.max(0, Math.floor((vCenter - markRy) * (GRID_H - 1)));
		const gyMax = Math.min(GRID_H - 1, Math.ceil((vCenter + markRy) * (GRID_H - 1)));

		let driedAny = false;
		for (let gy = gyMin; gy <= gyMax; gy++) {
			const dyMark = (gy / (GRID_H - 1) - vCenter) / markRy;
			if (dyMark * dyMark >= 1) continue;
			const dy = (gy / (GRID_H - 1) - vCenter) / ry;
			const dy2 = dy * dy;
			for (let gx = gxMin; gx <= gxMax; gx++) {
				const dxMark = (gx / (GRID_W - 1) - uCenter) / markRx;
				if (dxMark * dxMark + dyMark * dyMark >= 1) continue;
				const idx = gy * GRID_W + gx;
				// Mark nearby damp rim as physically visited by a helper's towel so faint < 0.14 fringes can air-finish
				this.moppedMask[idx] = 1;

				const dx = (gx / (GRID_W - 1) - uCenter) / rx;
				const d2 = dx * dx + dy2;
				if (d2 >= 1.36) continue;
				if (this.wetness[idx] <= 0.001 && this.cockle[idx] <= 0.001) continue;

				const dist01 = Math.sqrt(d2);
				// Soft organic cotton-rag feather prevents stair-stepped pixel circles while
				// keeping the central towel core decisively dry behind the helper's moving cloth.
				const organicDist = dist01 + (this.fiberNoise[idx] - 0.5) * 0.12;
				const falloff = organicDist < 0.66 ? 1.0 : smoothstep((1.12 - organicDist) / 0.46);
				if (falloff <= 0.001) continue;
				this.wetness[idx] = Math.max(0, this.wetness[idx] - falloff * 0.98);
				this.cockle[idx] = Math.max(0, this.cockle[idx] - falloff * 0.9);
				if (this.wetness[idx] < 0.02) this.wetness[idx] = 0;
				driedAny = true;
			}
		}

		// Physically wipe away clinging macro water droplets the EXACT frame a helper's cloth passes over them!
		for (let i = this.surfaceBeads.length - 1; i >= 0; i--) {
			const b = this.surfaceBeads[i];
			const dist = Math.hypot(b.x - clientX, b.y - pageY);
			if (dist < effectiveRad * 0.72) {
				// Direct wipe under the cloth -> cleanly absorbed in one stroke!
				this.surfaceBeads.splice(i, 1);
				driedAny = true;
			} else if (dist < effectiveRad * 0.96) {
				b.alpha -= 0.62;
				b.size *= 0.7;
				if (b.alpha <= 0.08 || b.size < 4) {
					this.surfaceBeads.splice(i, 1);
				}
				driedAny = true;
			}
		}

		if (driedAny) {
			this.onMopArea?.(pageX, pageY, effectiveRad);
			if (this.dryWisps.length < 24 && Math.random() < 0.35) {
				this.dryWisps.push({
					x: clientX + (Math.random() - 0.5) * 18,
					y: clientY + (Math.random() - 0.5) * 14,
					vx: (Math.random() - 0.5) * 12,
					vy: -16 - Math.random() * 14,
					size: 6 + Math.random() * 8,
					life: 0.48,
					maxLife: 0.48,
				});
			}
			this.gridDirty = true;
			this.wake();
		}
	}

	public mopSegment(x0: number, y0: number, x1: number, y1: number, radiusPx = 68): void {
		const dist = Math.hypot(x1 - x0, y1 - y0);
		const steps = Math.max(1, Math.min(8, Math.ceil(dist / 22)));
		for (let i = 1; i <= steps; i++) {
			const t = i / steps;
			this.mopAt(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, radiusPx);
		}
	}

	public clearImmediate(): void {
		this.wetness.fill(0);
		this.moppedMask.fill(0);
		this.cockle.fill(0);
		this.sprites = [];
		this.blooms = [];
		this.splashDrops = [];
		this.surfaceBeads = [];
		this.dryWisps = [];
		this.wetSpots = [];
		this.active = false;
		this.hadSpotsMopped = false;
		this.gridDirty = false;
		this.lastAvgWet = 0;
		if (this.rafId !== null) {
			cancelAnimationFrame(this.rafId);
			this.rafId = null;
		}
		this.shadeCanvas.hidden = true;
		this.sheenCanvas.hidden = true;
		this.onWetChange?.(0);
	}

	public destroy(): void {
		window.removeEventListener('resize', this.handleResize);
		window.removeEventListener('scroll', this.handleScroll);
		this.clearImmediate();
	}

	private rebuildWetSpots(): void {
		this.wetSpots = [];
		// Balanced 4x3 (desktop) / 2x3 (mobile) blotting grid paired with 3-point Z-swipes
		// at physical ~72-78px cloth radius: dries every patch & droplet cleanly on Wave 1!
		const cols = this.viewW <= 768 ? 2 : 4;
		const rows = 3;
		const sx = window.scrollX;

		for (let r = 0; r < rows; r++) {
			const gyStart = Math.floor((r * GRID_H) / rows);
			const gyEnd = Math.floor(((r + 1) * GRID_H) / rows);
			for (let c = 0; c < cols; c++) {
				const gxStart = Math.floor((c * GRID_W) / cols);
				const gxEnd = Math.floor(((c + 1) * GRID_W) / cols);

				let maxLocal = 0;
				let peakX = 0;
				let peakY = 0;
				let weightSum = 0;
				let sumX = 0;
				let sumY = 0;
				let wetMinX = Infinity;
				let wetMaxX = -Infinity;
				let wetMinY = Infinity;
				let wetMaxY = -Infinity;

				for (let gy = gyStart; gy < gyEnd; gy++) {
					for (let gx = gxStart; gx < gxEnd; gx++) {
						const val = this.wetness[gy * GRID_W + gx];
						const wx = (gx / (GRID_W - 1)) * this.viewW;
						const wy = (gy / (GRID_H - 1)) * this.viewH;
						if (val > maxLocal) {
							maxLocal = val;
							peakX = wx;
							peakY = wy;
						}
						if (val > 0.16) {
							weightSum += val;
							sumX += wx * val;
							sumY += wy * val;
							if (wx < wetMinX) wetMinX = wx;
							if (wx > wetMaxX) wetMaxX = wx;
							if (wy < wetMinY) wetMinY = wy;
							if (wy > wetMaxY) wetMaxY = wy;
						}
					}
				}
				const minPeak = this.hadSpotsMopped ? 0.22 : 0.16;
				if (maxLocal > minPeak && weightSum > 0) {
					const avgX = sumX / weightSum;
					const avgY = sumY / weightSum;
					const pDocX = sx + peakX;
					const pDocY = this.anchorScrollY + peakY;
					// On follow-up passes after Wave 1, aim dead-center on the exact wettest pixel so no corner ever escapes!
					const docX = this.hadSpotsMopped ? pDocX : sx + avgX * 0.5 + peakX * 0.5;
					const docY = this.hadSpotsMopped ? pDocY : this.anchorScrollY + avgY * 0.5 + peakY * 0.5;
					const spanW = wetMaxX > wetMinX ? (wetMaxX - wetMinX) * 0.45 : 54;
					const spanH = wetMaxY > wetMinY ? (wetMaxY - wetMinY) * 0.42 : 42;
					this.wetSpots.push({
						id: this.nextSpotId++,
						x: Math.max(8, Math.min(this.viewW - 8, docX)),
						y: Math.max(58, docY),
						radius: 78,
						sweepHalfW: this.hadSpotsMopped ? Math.min(48, Math.max(18, spanW)) : Math.max(32, Math.min(82, spanW)),
						sweepHalfH: this.hadSpotsMopped ? Math.min(36, Math.max(16, spanH)) : Math.max(24, Math.min(54, spanH)),
						peakX: Math.max(6, Math.min(this.viewW - 6, pDocX)),
						peakY: Math.max(58, pDocY),
					});
				}
			}
		}

		// Ensure every clinging macro water droplet is covered by a helper's physical wiping pass!
		for (const b of this.surfaceBeads) {
			const bx = sx + b.x;
			const by = b.y;
			let covered = false;
			for (const s of this.wetSpots) {
				const sw = (s.sweepHalfW ?? 44) + 64;
				const sh = (s.sweepHalfH ?? 34) + 64;
				if (Math.abs(bx - s.x) <= sw && Math.abs(by - s.y) <= sh) {
					covered = true;
					break;
				}
			}
			if (!covered) {
				this.wetSpots.push({
					id: this.nextSpotId++,
					x: Math.max(16, Math.min(this.viewW - 16, bx)),
					y: Math.max(64, by),
					radius: 72,
					sweepHalfW: 16,
					sweepHalfH: 14,
				});
			}
		}
	}

	private checkIfCompletelyDry(): void {
		const maxW = this.getMaxWetness();
		let maxC = 0;
		for (let i = 0; i < this.cockle.length; i++) {
			if (this.cockle[i] > maxC) maxC = this.cockle[i];
		}
		if (maxW < 0.05 && maxC < 0.04 && this.surfaceBeads.length === 0 && this.dryWisps.length === 0) {
			this.clearImmediate();
		} else {
			this.gridDirty = true;
			this.wake();
		}
	}

	private handleScroll = (): void => {
		if (!this.active) return;
		this.renderCanvases();
	};

	private handleResize = (): void => {
		if (!this.active) return;
		this.configureCanvases();
		this.renderCanvases();
	};

	private configureCanvases(): void {
		const w = document.documentElement.clientWidth || window.innerWidth;
		const h = window.innerHeight;
		const dpr = Math.min(window.devicePixelRatio || 1, 2);
		if (w === this.viewW && h === this.viewH && dpr === this.dpr) return;
		this.viewW = w;
		this.viewH = h;
		this.dpr = dpr;

		for (const canvas of [this.shadeCanvas, this.sheenCanvas]) {
			canvas.width = Math.max(1, Math.round(w * dpr));
			canvas.height = Math.max(1, Math.round(h * dpr));
			canvas.style.width = `${w}px`;
			canvas.style.height = `${h}px`;
		}
	}

	private wake(): void {
		if (this.rafId !== null) return;
		this.lastTs = performance.now();
		this.rafId = requestAnimationFrame(this.tick);
	}

	private tick = (ts: number): void => {
		const dt = Math.min(0.032, Math.max(0.004, (ts - this.lastTs) / 1000));
		this.lastTs = ts;

		let stillAnimating = false;

		// 1. Step real studio-photographed pouring & splashing water plates
		if (this.sprites.length > 0) {
			stillAnimating = true;
			for (let i = this.sprites.length - 1; i >= 0; i--) {
				const s = this.sprites[i];
				if (s.delay > 0) {
					s.delay -= dt;
					continue;
				}
				s.elapsed += dt;
				s.vy += s.ay * dt;
				s.x += s.vx * dt;
				s.y += s.vy * dt;

				// Lightly jostle nearby monograph words once as the splashing wave hits them
				if (!s.knocked && this.onSplashImpact && s.elapsed > 0.14) {
					s.knocked = true;
					this.onSplashImpact(
						Math.max(80, Math.min(this.viewW - 80, s.x)),
						Math.max(96, Math.min(340, s.y)),
						s.vx * 0.65,
						Math.min(340, s.vy * 0.55)
					);
				}

				if (s.elapsed >= s.duration) {
					this.sprites.splice(i, 1);
				}
			}
		}

		// 2. Step organic capillary watercolor soak blooms (curved paper-fiber edges, zero straight lines)
		if (this.blooms.length > 0) {
			stillAnimating = true;
			for (let i = this.blooms.length - 1; i >= 0; i--) {
				const b = this.blooms[i];
				if (b.delay > 0) {
					b.delay -= dt;
					continue;
				}
				b.elapsed += dt;
				const prog = easeOutCubic(Math.min(1, b.elapsed / b.duration));
				const rx = Math.max(24, b.maxRadiusX * prog);
				const ry = Math.max(24, b.maxRadiusY * prog);

				const gxMin = Math.max(0, Math.floor(((b.cx - rx * 1.32) / Math.max(1, this.viewW)) * (GRID_W - 1)));
				const gxMax = Math.min(GRID_W - 1, Math.ceil(((b.cx + rx * 1.32) / Math.max(1, this.viewW)) * (GRID_W - 1)));
				const gyMin = Math.max(0, Math.floor(((b.cy - ry * 1.32) / Math.max(1, this.viewH)) * (GRID_H - 1)));
				const gyMax = Math.min(GRID_H - 1, Math.ceil(((b.cy + ry * 1.32) / Math.max(1, this.viewH)) * (GRID_H - 1)));

				for (let gy = gyMin; gy <= gyMax; gy++) {
					const py = (gy / (GRID_H - 1)) * this.viewH;
					const dy = (py - b.cy) / ry;
					for (let gx = gxMin; gx <= gxMax; gx++) {
						const idx = gy * GRID_W + gx;
						// Organic fiber-warped header fade eliminates any horizontal stair-stepping near top edge
						const headerNoise = (this.fiberNoise[idx] - 0.5) * 34;
						const headerFade = smoothstep((py - 56 + headerNoise) / 78);
						if (headerFade <= 0.002) continue;

						const px = (gx / (GRID_W - 1)) * this.viewW;
						const dx = (px - b.cx) / rx;
						const ragWarp = (this.fiberNoise[idx] - 0.5) * 0.56;
						const dist = Math.hypot(dx, dy) + ragWarp;
						if (dist >= 1.08) continue;
						const falloff = smoothstep((1.08 - dist) / 0.48) * headerFade;
						const targetW = b.strength * (0.82 + this.fiberNoise[idx] * 0.18) * falloff;
						if (targetW > this.wetness[idx]) {
							this.wetness[idx] += (targetW - this.wetness[idx]) * Math.min(1, dt * 11);
							if (this.wetness[idx] > 0.14) this.moppedMask[idx] = 0;
						}
					}
				}
				this.gridDirty = true;

				// Deposit a few real photographed clinging droplets inside this newly soaked puddle
				if (!b.seededBeads && prog > 0.42 && this.surfaceBeads.length < 22) {
					b.seededBeads = true;
					const count = 2 + (Math.random() < 0.55 ? 1 : 0);
					for (let k = 0; k < count; k++) {
						const angle = Math.random() * Math.PI * 2;
						const rad = 0.18 + Math.random() * 0.58;
						const bx = Math.max(24, Math.min(this.viewW - 24, b.cx + Math.cos(angle) * b.maxRadiusX * rad * 0.72));
						const by = Math.max(88, Math.min(this.viewH - 42, b.cy + Math.sin(angle) * b.maxRadiusY * rad * 0.72));
						const trickling = Math.random() < 0.46;
						const docY = by + this.anchorScrollY;
						const initialTint = this.beadPigmentProbe?.(bx + window.scrollX, docY, trickling ? 24 : 0) ?? null;
						this.surfaceBeads.push({
							x: bx,
							y: docY,
							size: 13 + Math.random() * 14,
							// Use elongated teardrops (1, 3) for trickling drops and round beads (0, 2) for resting drops
							dropIdx: trickling ? (Math.random() < 0.5 ? 1 : 3) : Math.random() < 0.5 ? 0 : 2,
							rotation: trickling ? (Math.random() - 0.5) * 0.16 : (Math.random() - 0.5) * 1.4,
							vy: trickling ? 18 + Math.random() * 28 : 0,
							trailY: docY,
							alpha: 0.88,
							tintR: initialTint ? initialTint.r : 0,
							tintG: initialTint ? initialTint.g : 0,
							tintB: initialTint ? initialTint.b : 0,
							tintAlpha: initialTint ? 0.28 : 0,
							lastProbeY: docY,
						});
					}
				}

				if (b.elapsed >= b.duration) {
					this.blooms.splice(i, 1);
					if (this.blooms.length === 0) {
						this.rebuildWetSpots();
					}
				}
			}
		}

		// 3. Step flying real macro water droplets under gravity
		if (this.splashDrops.length > 0) {
			stillAnimating = true;
			for (let i = this.splashDrops.length - 1; i >= 0; i--) {
				const d = this.splashDrops[i];
				if (d.delay > 0) {
					d.delay -= dt;
					continue;
				}
				d.life -= dt;
				d.vy += 1450 * dt;
				d.x += d.vx * dt;
				d.y += d.vy * dt;
				if (d.life <= 0 || d.y > this.viewH + 50 || d.x < -50 || d.x > this.viewW + 50) {
					this.splashDrops.splice(i, 1);
				}
			}
		}

		// 4. Step slow trickling clinging droplets on the damp paper
		if (this.surfaceBeads.length > 0) {
			for (let i = this.surfaceBeads.length - 1; i >= 0; i--) {
				const b = this.surfaceBeads[i];
				if (b.vy > 1.2) {
					stillAnimating = true;
					b.y += b.vy * dt;
					b.vy *= Math.pow(0.955, dt * 60);
					const gx = Math.max(0, Math.min(GRID_W - 1, Math.round((b.x / Math.max(1, this.viewW)) * (GRID_W - 1))));
					const gy = Math.max(
						0,
						Math.min(GRID_H - 1, Math.round(((b.y - this.anchorScrollY) / Math.max(1, this.viewH)) * (GRID_H - 1)))
					);
					const idx = gy * GRID_W + gx;
					if (this.wetness[idx] < 0.55) {
						this.wetness[idx] = Math.min(0.65, this.wetness[idx] + dt * 0.35);
						this.gridDirty = true;
					}
					if (this.beadPigmentProbe && Math.abs(b.y - b.lastProbeY) >= 8) {
						b.lastProbeY = b.y;
						const tint = this.beadPigmentProbe(b.x + window.scrollX, b.y, b.vy);
						if (tint) {
							if (b.tintAlpha < 0.02) {
								b.tintR = tint.r;
								b.tintG = tint.g;
								b.tintB = tint.b;
								b.tintAlpha = 0.26;
							} else {
								b.tintR = b.tintR * 0.65 + tint.r * 0.35;
								b.tintG = b.tintG * 0.65 + tint.g * 0.35;
								b.tintB = b.tintB * 0.65 + tint.b * 0.35;
								b.tintAlpha = Math.min(0.42, b.tintAlpha + 0.08);
							}
						}
					}
				} else {
					b.vy = 0;
				}
			}
		}

		// 5. Cellulose fiber cockle swelling & relaxing + STRICT post-towel damp-rim evaporation
		// NEVER evaporate untouched wet zones out from under the helpers!
		let maxDelta = 0;
		let sumWet = 0;
		let maxWet = 0;
		let maxCockle = 0;
		const donePouring = this.sprites.length === 0 && this.blooms.length === 0;
		const allSpotsCleared = donePouring && this.hadSpotsMopped && this.wetSpots.length === 0 && this.surfaceBeads.length === 0;
		for (let gy = 0; gy < GRID_H; gy++) {
			const nearYEdge = gy < 24 || gy > GRID_H - 16;
			const rowOff = gy * GRID_W;
			for (let gx = 0; gx < GRID_W; gx++) {
				const i = rowOff + gx;
				let w = this.wetness[i];
				// Ambient air-evaporation is strictly limited to faint residual damp rims (w < 0.24)
				// AFTER a helper's towel has physically passed nearby (moppedMask === 1), plus faint
				// damp residual slivers (< 0.28) ONLY AFTER every wet spot & clinging droplet has been mopped!
				const nearEdge = nearYEdge || gx < 16 || gx > GRID_W - 16;
				const canEvapResidual =
					donePouring &&
					w > 0 &&
					((this.moppedMask[i] === 1 && w < 0.24) ||
						(allSpotsCleared && (w < 0.28 || (nearEdge && w < 0.36))));
				if (canEvapResidual) {
					const prevW = w;
					w = Math.max(0, w - dt * (allSpotsCleared ? 0.72 : 0.58));
					this.wetness[i] = w;
					const dw = Math.abs(prevW - w);
					if (dw > maxDelta) maxDelta = dw;
				}
				const targetC = w > 0.04 ? smoothstep((w - 0.04) / 0.62) : 0;
				const c = this.cockle[i];
				const rate = targetC > c ? 2.5 : 5.8;
				const nextC = c + (targetC - c) * Math.min(1, dt * rate);
				const diff = Math.abs(nextC - c);
				if (diff > maxDelta) maxDelta = diff;
				this.cockle[i] = nextC < 0.004 && w < 0.01 ? 0 : nextC;

				sumWet += w;
				if (w > maxWet) maxWet = w;
				if (this.cockle[i] > maxCockle) maxCockle = this.cockle[i];
			}
		}

		if (maxDelta > 0.0012) {
			stillAnimating = true;
			this.gridDirty = true;
		}

		// 6. Subtle evaporating wisps behind moving blotter towels
		if (this.dryWisps.length > 0) {
			stillAnimating = true;
			for (let i = this.dryWisps.length - 1; i >= 0; i--) {
				const p = this.dryWisps[i];
				p.life -= dt;
				if (p.life <= 0) {
					this.dryWisps.splice(i, 1);
					continue;
				}
				p.x += p.vx * dt;
				p.y += p.vy * dt;
				p.size += dt * 10;
			}
		}

		if (this.gridDirty) {
			this.updatePaperBuffers();
			this.gridDirty = false;
			this.lastAvgWet = sumWet / this.wetness.length;
			this.emitWetLevel();
		}

		if (stillAnimating || this.gridDirty) {
			this.renderCanvases();
		}

		if (
			!stillAnimating &&
			maxWet < 0.04 &&
			maxCockle < 0.03 &&
			this.surfaceBeads.length === 0 &&
			this.dryWisps.length === 0
		) {
			this.clearImmediate();
			return;
		}

		if (stillAnimating) {
			this.rafId = requestAnimationFrame(this.tick);
		} else {
			this.renderCanvases();
			this.rafId = null;
		}
	};

	private emitWetLevel(): void {
		this.onWetChange?.(Math.min(1, this.lastAvgWet * 1.45));
	}

	private blurField(src: Float32Array, tmp: Float32Array, dst: Float32Array, passes: number): void {
		let input = src;
		for (let pass = 0; pass < passes; pass++) {
			for (let gy = 0; gy < GRID_H; gy++) {
				const row = gy * GRID_W;
				tmp[row] = input[row] * 0.75 + input[row + 1] * 0.25;
				for (let gx = 1; gx < GRID_W - 1; gx++) {
					tmp[row + gx] = input[row + gx - 1] * 0.25 + input[row + gx] * 0.5 + input[row + gx + 1] * 0.25;
				}
				tmp[row + GRID_W - 1] = input[row + GRID_W - 2] * 0.25 + input[row + GRID_W - 1] * 0.75;
			}
			for (let gy = 0; gy < GRID_H; gy++) {
				const ym = (gy > 0 ? gy - 1 : 0) * GRID_W;
				const yc = gy * GRID_W;
				const yp = (gy < GRID_H - 1 ? gy + 1 : GRID_H - 1) * GRID_W;
				for (let gx = 0; gx < GRID_W; gx++) {
					dst[yc + gx] = tmp[ym + gx] * 0.25 + tmp[yc + gx] * 0.5 + tmp[yp + gx] * 0.25;
				}
			}
			input = dst;
		}
	}

	private updatePaperBuffers(): void {
		if (!this.shadeBufCtx || !this.sheenBufCtx || !this.shadeImg || !this.sheenImg) return;

		// Multi-pass separable Gaussian blur on BOTH wetness and cockle eliminates all
		// grid-cell stair-stepping along curved cotton-rag and towel-wiped boundaries!
		this.blurField(this.wetness, this.smoothWetA, this.smoothWetB, 2);
		this.blurField(this.cockle, this.smoothCockleA, this.smoothCockleB, 3);

		const sData = this.shadeImg.data;
		const hData = this.sheenImg.data;

		for (let gy = 0; gy < GRID_H; gy++) {
			// Gentle top-row optical feather so Retina upscaling never shows a hard boundary seam
			const topEdgeFade = gy < 6 ? smoothstep(gy / 6) : 1;
			const row = gy * GRID_W;
			for (let gx = 0; gx < GRID_W; gx++) {
				const idx = row + gx;
				const p = idx * 4;

				const w = this.smoothWetB[idx];
				const c = this.smoothCockleB[idx];
				const maxWC = Math.max(w, c);

				if (maxWC <= 0.004) {
					sData[p] = 255;
					sData[p + 1] = 255;
					sData[p + 2] = 255;
					sData[p + 3] = 0;
					hData[p] = 255;
					hData[p + 1] = 255;
					hData[p + 2] = 255;
					hData[p + 3] = 0;
					continue;
				}

				// Pure analytical paper-wrinkle slope scaled by blurred cockle (zero cliff-derivative pixel spikes!)
				const dhx = this.baseSlopeX[idx] * c;
				const dhy = this.baseSlopeY[idx] * c;
				const lightDot = -(dhx * 0.72 + dhy * 0.56);

				const rag = this.fiberNoise[idx];
				// Darkening ramps smoothly from 0 starting AFTER alpha hits 255 so multiply-blend
				// interpolation NEVER produces premultiplied edge stair-stepping!
				const edgeMask = smoothstep((maxWC - 0.045) / 0.28) * topEdgeFade;
				const dampCore = smoothstep(w / 0.76) * (0.14 + rag * 0.05);
				const tideBand = Math.exp(-Math.pow((w - 0.3) / 0.17, 2)) * (0.092 + rag * 0.045) * smoothstep(w / 0.22);
				const valleyShade = lightDot < 0 ? Math.min(0.28, -lightDot * 0.34) * c : 0;
				const totalDarken = Math.min(0.44, (dampCore + tideBand + valleyShade) * edgeMask);

				sData[p] = Math.round(255 * (1 - totalDarken * 0.94));
				sData[p + 1] = Math.round(255 * (1 - totalDarken * 0.99));
				sData[p + 2] = Math.round(255 * (1 - totalDarken * 1.12));
				sData[p + 3] = Math.round(Math.min(255, smoothstep((maxWC - 0.004) / 0.042) * topEdgeFade * 255));

				const ridgeSpec = lightDot > 0.05 ? Math.min(1, (lightDot - 0.05) * 0.48) * c : 0;
				const glossAlpha =
					Math.min(0.22, ridgeSpec * 0.2 + (w > 0.45 ? Math.max(0, lightDot) * 0.06 : 0)) * edgeMask;

				hData[p] = 255;
				hData[p + 1] = 252;
				hData[p + 2] = 244;
				hData[p + 3] = Math.round(glossAlpha * 255);
			}
		}

		this.shadeBufCtx.putImageData(this.shadeImg, 0, 0);
		this.sheenBufCtx.putImageData(this.sheenImg, 0, 0);
	}

	private getSpriteImage(kind: SpriteKind): HTMLImageElement | null {
		if (kind === 'pour') return this.pourImg;
		if (kind === 'wave') return this.waveImg;
		return this.splashImg;
	}

	private renderCanvases(): void {
		if (!this.shadeCtx || !this.sheenCtx) return;

		const scrollOffset = this.anchorScrollY - window.scrollY;

		// 1. Multiply canvas: soaked cotton-rag darkening + organic tide-lines + 3D wrinkle valleys
		this.shadeCtx.save();
		this.shadeCtx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
		this.shadeCtx.clearRect(0, 0, this.viewW, this.viewH);
		this.shadeCtx.imageSmoothingEnabled = true;
		this.shadeCtx.imageSmoothingQuality = 'high';
		this.shadeCtx.drawImage(this.shadeBuf, 0, scrollOffset, this.viewW, this.viewH);
		this.shadeCtx.restore();

		// 2. Sheen & Real Photographed Liquid canvas
		const ctx = this.sheenCtx;
		ctx.save();
		ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
		ctx.clearRect(0, 0, this.viewW, this.viewH);
		ctx.imageSmoothingEnabled = true;
		ctx.imageSmoothingQuality = 'high';
		ctx.drawImage(this.sheenBuf, 0, scrollOffset, this.viewW, this.viewH);

		// Render lingering real macro water droplets clinging & slowly trickling on the damp paper
		for (const b of this.surfaceBeads) {
			const cy = b.y - window.scrollY;
			if (cy < -36 || cy > this.viewH + 36) continue;
			const startY = b.trailY - window.scrollY;
			if (cy - startY > 5) {
				const trailGrad = ctx.createLinearGradient(b.x, startY, b.x, cy);
				if (b.tintAlpha > 0.03) {
					const tr = Math.round(b.tintR);
					const tg = Math.round(b.tintG);
					const tb = Math.round(b.tintB);
					trailGrad.addColorStop(0, `rgba(${tr}, ${tg}, ${tb}, 0)`);
					trailGrad.addColorStop(1, `rgba(${tr}, ${tg}, ${tb}, ${(0.22 * b.tintAlpha * b.alpha).toFixed(3)})`);
				} else {
					trailGrad.addColorStop(0, 'rgba(255, 255, 255, 0)');
					trailGrad.addColorStop(1, `rgba(255, 255, 255, ${(0.28 * b.alpha).toFixed(3)})`);
				}
				ctx.strokeStyle = trailGrad;
				ctx.lineWidth = Math.max(1.2, b.size * 0.14);
				ctx.lineCap = 'round';
				ctx.beginPath();
				ctx.moveTo(b.x, startY);
				ctx.lineTo(b.x, cy);
				ctx.stroke();
			}
			if (b.tintAlpha > 0.03) {
				const tr = Math.round(b.tintR);
				const tg = Math.round(b.tintG);
				const tb = Math.round(b.tintB);
				const rad = b.size * 0.42;
				const tintGrad = ctx.createRadialGradient(b.x, cy + rad * 0.12, rad * 0.1, b.x, cy, rad);
				tintGrad.addColorStop(0, `rgba(${tr}, ${tg}, ${tb}, ${(b.tintAlpha * b.alpha * 0.85).toFixed(3)})`);
				tintGrad.addColorStop(0.7, `rgba(${tr}, ${tg}, ${tb}, ${(b.tintAlpha * b.alpha * 0.45).toFixed(3)})`);
				tintGrad.addColorStop(1, `rgba(${tr}, ${tg}, ${tb}, 0)`);
				ctx.fillStyle = tintGrad;
				ctx.beginPath();
				ctx.ellipse(b.x, cy, rad * 0.92, rad * 1.05, b.rotation, 0, Math.PI * 2);
				ctx.fill();
			}
			this.drawPhotoDroplet(ctx, b.x, cy, b.size, b.dropIdx, b.rotation, b.alpha);
		}

		// Render active real studio-photographed pouring stream, splash waves & breaking crown
		for (const s of this.sprites) {
			if (s.delay > 0) continue;
			const img = this.getSpriteImage(s.kind);
			if (!img || !img.complete || img.naturalWidth === 0) continue;

			const t = Math.max(0, Math.min(1, s.elapsed / s.duration));
			const ease = easeOutCubic(t);
			const fadeIn = smoothstep(t / 0.11);
			const fadeOut = 1 - smoothstep((t - 0.56) / 0.44);
			const alpha = s.peakAlpha * fadeIn * fadeOut;
			if (alpha <= 0.01) continue;

			const scale = s.scaleStart + (s.scaleEnd - s.scaleStart) * ease;
			const rot = s.rotStart + (s.rotEnd - s.rotStart) * ease;
			const aspect = img.naturalHeight / img.naturalWidth;
			const drawW = s.baseWidth * scale;
			const drawH = drawW * aspect * (1 + (s.scaleYBoost - 1) * ease);

			ctx.save();
			// Clip strictly beneath sticky header so water visibly pours out from under "Wash"
			ctx.beginPath();
			ctx.rect(0, s.clipY, this.viewW, Math.max(0, this.viewH - s.clipY));
			ctx.clip();

			ctx.globalAlpha = alpha;
			ctx.translate(s.x, s.y);
			ctx.rotate(rot);
			if (s.flipX) ctx.scale(-1, 1);

			if (s.kind === 'pour') {
				// Anchor pour plate near top-center spout so the neck pours straight out from under Wash
				ctx.drawImage(img, -drawW * 0.5, -drawH * 0.14, drawW, drawH);
			} else {
				ctx.drawImage(img, -drawW * 0.5, -drawH * 0.5, drawW, drawH);
			}
			ctx.restore();
		}

		// Render flying real photographed water droplets scattering across the page
		for (const d of this.splashDrops) {
			if (d.delay > 0) continue;
			const alpha = Math.min(0.92, (d.life / d.maxLife) * 1.45);
			const angle = Math.atan2(d.vy, d.vx) - Math.PI * 0.5;
			this.drawPhotoDroplet(ctx, d.x, d.y, d.size, d.dropIdx, angle, alpha);
		}

		// Subtle evaporating dry wisps behind moving blotter towels
		for (const p of this.dryWisps) {
			const alpha = Math.max(0, (p.life / p.maxLife) * 0.28);
			const grad = ctx.createRadialGradient(p.x, p.y + scrollOffset, 0, p.x, p.y + scrollOffset, p.size);
			grad.addColorStop(0, `rgba(255, 253, 246, ${alpha.toFixed(3)})`);
			grad.addColorStop(1, 'rgba(255, 253, 246, 0)');
			ctx.fillStyle = grad;
			ctx.beginPath();
			ctx.arc(p.x, p.y + scrollOffset, p.size, 0, Math.PI * 2);
			ctx.fill();
		}

		ctx.restore();
	}

	private drawPhotoDroplet(
		ctx: CanvasRenderingContext2D,
		x: number,
		y: number,
		size: number,
		dropIdx: number,
		rotation: number,
		alpha: number
	): void {
		const a = Math.max(0, Math.min(1, alpha));
		if (a < 0.02 || size < 3) return;
		const img = this.dropImgs.length > 0 ? this.dropImgs[dropIdx % this.dropImgs.length] : null;
		if (!img || !img.complete || img.naturalWidth === 0) return;

		const aspect = img.naturalHeight / img.naturalWidth;
		const drawW = size;
		const drawH = size * aspect;

		ctx.save();
		ctx.globalAlpha = a;
		ctx.translate(x, y);
		ctx.rotate(rotation);
		ctx.drawImage(img, -drawW * 0.5, -drawH * 0.5, drawW, drawH);
		ctx.restore();
	}
}
