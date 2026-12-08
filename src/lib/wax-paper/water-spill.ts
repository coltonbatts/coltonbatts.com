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

export interface WaxSurfaceProbe {
	sampleDensity: (pageX: number, pageY: number) => number;
	getRidgeSamples: (maxSamples?: number) => Array<{ x: number; y: number; weight: number }>;
}

export interface WaterAssetUrls {
	pour: string;
	wave?: string;
}

interface PhotoBox {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

interface OpticalPlatePair {
	darkCanvas: HTMLCanvasElement;
	specCanvas: HTMLCanvasElement;
	width: number;
	height: number;
}

interface PourSheetSprite {
	kind: 'pour' | 'wave';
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
	darkPeakAlpha: number;
	specPeakAlpha: number;
	clipY: number;
	knocked: boolean;
}

interface LiquidTongue {
	delay: number;
	elapsed: number;
	duration: number;
	x: number;
	y: number;
	vx: number;
	vy: number;
	ay: number;
	width: number;
	clipY: number;
	phase: number;
	trail: Array<{ x: number; y: number; w: number }>;
	knocked: boolean;
}

interface VerticalRivulet {
	delay: number;
	elapsed: number;
	duration: number;
	x: number;
	y: number;
	vx: number;
	vy: number;
	ay: number;
	width: number;
	clipY: number;
	phase: number;
	trail: Array<{ x: number; y: number }>;
}

interface MistSpeck {
	delay: number;
	x: number;
	y: number;
	vx: number;
	vy: number;
	radius: number; // strictly sub-2px (0.65..1.85px)
	life: number;
	maxLife: number;
	brightness: number;
}

interface SoakBloom {
	delay: number;
	elapsed: number;
	duration: number;
	cx: number; // viewport client X
	cy: number; // viewport client Y
	driftVy: number; // subtle gravity downward capillary bias
	maxRadiusX: number;
	maxRadiusY: number;
	strength: number;
	seededBeads: boolean;
}

/**
 * Purely optical 2-5px hydrophobic refractive micro-bead.
 * Forms ONLY on mounted satin photographs or thick wax crayon ridges — NEVER on bare cotton-rag paper.
 */
interface MicroBead {
	x: number; // document X
	y: number; // document Y
	radius: number; // 1.0..2.45px (2-5px diameter)
	vy: number;
	vx: number;
	surface: 'photo' | 'wax' | 'absorbing';
	photoBox: PhotoBox | null;
	lipCatchTimer: number;
	caughtOnLip: boolean;
	alpha: number;
	tintR: number;
	tintG: number;
	tintB: number;
	tintAlpha: number;
	lastProbeY: number;
	seed: number;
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

const GRID_W = 220;
const GRID_H = 148;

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

function clamp(v: number, lo: number, hi: number): number {
	return v < lo ? lo : v > hi ? hi : v;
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
		valueNoise2(x, y, seed) * 0.52 +
		valueNoise2(x * 2.13 + 7.1, y * 2.13 - 3.4, seed + 17) * 0.30 +
		valueNoise2(x * 4.37 - 2.2, y * 4.37 + 5.8, seed + 41) * 0.18
	);
}

/**
 * Decompose a high-contrast studio water photograph into two strictly physical optical passes:
 *  1. darkCanvas (for multiply shadeCanvas): translucent refractive edge darkening & shadow absorption
 *  2. specCanvas (for screen sheenCanvas): crisp upper-left museum skylight specular glints
 * Eliminates flat gray normal-blended sticker cutouts forever.
 */
function decomposeWaterPlate(img: HTMLImageElement): OpticalPlatePair | null {
	const w = img.naturalWidth;
	const h = img.naturalHeight;
	if (w <= 0 || h <= 0) return null;

	// Cap processing dimensions for instant decode & crisp upscaling
	const maxDim = 480;
	const scale = Math.min(1, maxDim / Math.max(w, h));
	const cw = Math.max(1, Math.round(w * scale));
	const ch = Math.max(1, Math.round(h * scale));

	const srcCanvas = document.createElement('canvas');
	srcCanvas.width = cw;
	srcCanvas.height = ch;
	const srcCtx = srcCanvas.getContext('2d', { willReadFrequently: true });
	if (!srcCtx) return null;
	srcCtx.drawImage(img, 0, 0, cw, ch);

	let srcData: ImageData;
	try {
		srcData = srcCtx.getImageData(0, 0, cw, ch);
	} catch {
		return null;
	}

	const darkCanvas = document.createElement('canvas');
	darkCanvas.width = cw;
	darkCanvas.height = ch;
	const darkCtx = darkCanvas.getContext('2d');

	const specCanvas = document.createElement('canvas');
	specCanvas.width = cw;
	specCanvas.height = ch;
	const specCtx = specCanvas.getContext('2d');
	if (!darkCtx || !specCtx) return null;

	const darkImg = darkCtx.createImageData(cw, ch);
	const specImg = specCtx.createImageData(cw, ch);
	const src = srcData.data;
	const dOut = darkImg.data;
	const sOut = specImg.data;

	for (let i = 0; i < src.length; i += 4) {
		const a = src[i + 3] / 255;
		if (a < 0.03) {
			dOut[i] = 255;
			dOut[i + 1] = 255;
			dOut[i + 2] = 255;
			dOut[i + 3] = 0;
			sOut[i] = 0;
			sOut[i + 1] = 0;
			sOut[i + 2] = 0;
			sOut[i + 3] = 0;
			continue;
		}

		const lum = (src[i] * 0.299 + src[i + 1] * 0.587 + src[i + 2] * 0.114) / 255;

		// Pass 1 (Multiply): subtle cool-warm refractive darkening only from dark total-internal-reflection bands
		const darkBand = Math.pow(Math.max(0, 1 - lum * 1.18), 1.65) * a;
		const bodyTint = 0.025 * a;
		const dStrength = Math.min(0.32, darkBand * 0.3 + bodyTint);
		dOut[i] = Math.round(255 * (1 - dStrength * 0.86));
		dOut[i + 1] = Math.round(255 * (1 - dStrength * 0.85));
		dOut[i + 2] = Math.round(255 * (1 - dStrength * 0.82));
		dOut[i + 3] = Math.round(clamp(a * 0.82, 0, 1) * 255);

		// Pass 2 (Screen): strictly high-threshold crisp Fresnel skylight glints (NEVER milky x-ray fill!)
		const specCore = Math.pow(Math.max(0, (lum - 0.8) / 0.2), 1.8) * a;
		const rimGlint = lum > 0.9 ? ((lum - 0.9) / 0.1) * 0.32 * a : 0;
		const sStrength = clamp(specCore * 0.58 + rimGlint, 0, 0.72);
		sOut[i] = 255;
		sOut[i + 1] = 252;
		sOut[i + 2] = 244;
		sOut[i + 3] = Math.round(sStrength * 255);
	}

	darkCtx.putImageData(darkImg, 0, 0);
	specCtx.putImageData(specImg, 0, 0);
	return { darkCanvas, specCanvas, width: cw, height: ch };
}

/**
 * Gallery-grade vertical-wall water cascade, material-separated wet cotton-rag paper,
 * 3D cockling, and hydrophobic optical micro-bead engine.
 *
 * Lighting contract: upper-left museum skylight (matching studio-photographed wall nail & crayon box).
 * Two-pass optical rendering:
 *  - shadeCanvas (`mix-blend-mode: multiply`): subsurface wet-cellulose translucency darkening,
 *    anisotropic capillary fiber fronts, 3D cockle valley shadows, refractive liquid shadows,
 *    and micro-bead contact shadows.
 *  - sheenCanvas (`mix-blend-mode: screen`): thin-film grazing meniscus sheen inside saturated
 *    3D cockle valleys, skylight glints on pouring sheets/rivulets/mist, and lower-right
 *    refracted caustics + upper-left pinpoints on 2-5px photo/wax hydrophobic micro-beads.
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
	private waxSurfaceProbe: WaxSurfaceProbe | null = null;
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
	private readonly fiberFine = new Float32Array(GRID_W * GRID_H);
	private readonly baseRipple = new Float32Array(GRID_W * GRID_H);
	private readonly baseSlopeX = new Float32Array(GRID_W * GRID_H);
	private readonly baseSlopeY = new Float32Array(GRID_W * GRID_H);
	private readonly edgeMask = new Float32Array(GRID_W * GRID_H);

	private sprites: PourSheetSprite[] = [];
	private tongues: LiquidTongue[] = [];
	private rivulets: VerticalRivulet[] = [];
	private mistSpecks: MistSpeck[] = [];
	private blooms: SoakBloom[] = [];
	private microBeads: MicroBead[] = [];
	private dryWisps: DryWisp[] = [];
	private wetSpots: WetSpot[] = [];
	private photoBoxes: PhotoBox[] = [];

	private pourPlate: OpticalPlatePair | null = null;
	private wavePlate: OpticalPlatePair | null = null;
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
	private lastEmittedWet = 0;
	private lastWetEmitAt = 0;
	private lastBufferUpdateAt = 0;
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

	/** Lazily load & optically decompose the studio pour sheet into multiply-shadow + screen-specular passes */
	public preloadAssets(): void {
		if (this.assetsRequested) return;
		this.assetsRequested = true;

		const loadAndDecompose = (src: string, onDone: (pair: OpticalPlatePair) => void): void => {
			if (!src) return;
			const img = new Image();
			img.decoding = 'async';
			img.onload = () => {
				const pair = decomposeWaterPlate(img);
				if (pair) {
					onDone(pair);
					if (this.active) this.renderCanvases();
				}
			};
			img.src = src;
		};

		if (this.assetUrls.pour) {
			loadAndDecompose(this.assetUrls.pour, (pair) => {
				this.pourPlate = pair;
			});
		}
		if (this.assetUrls.wave) {
			loadAndDecompose(this.assetUrls.wave, (pair) => {
				this.wavePlate = pair;
			});
		}
	}

	private precomputePaperFields(seed: number): void {
		for (let gy = 0; gy < GRID_H; gy++) {
			const v = gy / (GRID_H - 1);
			for (let gx = 0; gx < GRID_W; gx++) {
				const u = gx / (GRID_W - 1);
				const idx = gy * GRID_W + gx;

				// Medium-scale cotton rag density for capillary wicking front warp
				const ragCoarse = fbm2(u * 7.2, v * 5.2, seed);
				this.fiberNoise[idx] = ragCoarse;

				// High-frequency anisotropic cold-press 300gsm cotton-rag fiber weave & micro-tooth
				const hWeave = valueNoise2(u * 34.0, v * 15.0, seed + 53);
				const vWeave = valueNoise2(u * 16.0, v * 32.0, seed + 89);
				const microTooth = valueNoise2(u * 68.0, v * 46.0, seed + 137);
				const fiberGrain = hWeave * 0.34 + vWeave * 0.32 + microTooth * 0.34;
				this.fiberFine[idx] = fiberGrain;

				// Organic fiber-warped 4-edge viewport feather so scrolling NEVER reveals a hard rectangle edge
				const edgeNoise = (ragCoarse - 0.5) * 0.045 + (fiberGrain - 0.5) * 0.018;
				const fTop = smoothstep((v - 0.015 + edgeNoise) / 0.075);
				const fBot = smoothstep((0.985 - v + edgeNoise) / 0.095);
				const fLeft = smoothstep((u - 0.004 + edgeNoise * 0.6) / 0.038);
				const fRight = smoothstep((0.996 - u + edgeNoise * 0.6) / 0.038);
				this.edgeMask[idx] = fTop * fBot * fLeft * fRight;

				// 3D cotton-rag cockle buckling field (broad paper hills & concave valleys)
				const broad =
					Math.sin(u * 13.0 + v * 5.0 + fbm2(u * 2.9, v * 2.3, seed + 101) * 4.2) * 0.48 +
					Math.cos(v * 11.0 - u * 4.4 + fbm2(u * 2.5, v * 3.0, seed + 211) * 3.8) * 0.34;
				const medium = (fbm2(u * 9.2, v * 6.6, seed + 307) - 0.5) * 1.12;
				const diagonalCrease =
					Math.sin((u * 1.12 + v * 0.88) * 18.5 + fbm2(u * 4.0, v * 4.0, seed + 409) * 3.1) * 0.22;

				this.baseRipple[idx] = broad + medium + diagonalCrease;
			}
		}

		// Precompute smooth analytical 3D wrinkle slopes from baseRipple
		for (let gy = 0; gy < GRID_H; gy++) {
			const ym = Math.max(0, gy - 1) * GRID_W;
			const yp = Math.min(GRID_H - 1, gy + 1) * GRID_W;
			const row = gy * GRID_W;
			for (let gx = 0; gx < GRID_W; gx++) {
				const xm = Math.max(0, gx - 1);
				const xp = Math.min(GRID_W - 1, gx + 1);
				this.baseSlopeX[row + gx] = (this.baseRipple[row + xp] - this.baseRipple[row + xm]) * 2.95;
				this.baseSlopeY[row + gx] = (this.baseRipple[yp + gx] - this.baseRipple[ym + gx]) * 2.75;
			}
		}
	}

	private refreshPhotoBoxes(): void {
		const sx = window.scrollX;
		const sy = window.scrollY;
		const boxes: PhotoBox[] = [];
		const els = document.querySelectorAll<HTMLElement>('.lux-hero__plate-btn, .lux-print__trigger');
		for (const el of els) {
			const r = el.getBoundingClientRect();
			if (r.width <= 0 || r.height <= 0) continue;
			boxes.push({
				left: r.left + sx,
				top: r.top + sy,
				right: r.right + sx,
				bottom: r.bottom + sy,
			});
		}
		this.photoBoxes = boxes;
	}

	private findPhotoBoxAt(pageX: number, pageY: number): PhotoBox | null {
		for (const box of this.photoBoxes) {
			if (pageX >= box.left + 2 && pageX <= box.right - 2 && pageY >= box.top + 2 && pageY <= box.bottom - 1) {
				return box;
			}
		}
		return null;
	}

	public hasWater(): boolean {
		return (
			this.active &&
			(this.sprites.length > 0 ||
				this.tongues.length > 0 ||
				this.rivulets.length > 0 ||
				this.blooms.length > 0 ||
				this.wetSpots.length > 0 ||
				this.microBeads.length > 0 ||
				this.getMaxWetness() > 0.04)
		);
	}

	public isPouring(): boolean {
		return (
			this.sprites.length > 0 ||
			this.tongues.length > 0 ||
			this.rivulets.length > 0 ||
			this.blooms.length > 0
		);
	}

	public getAverageWetness(): number {
		return this.lastAvgWet;
	}

	/** Register a pigment probe so sliding hydrophobic micro-beads pick up subtle color washes & trigger micro-drips */
	public setBeadPigmentProbe(
		probe: ((pageX: number, pageY: number, vy: number) => BeadPigmentTint | null) | null
	): void {
		this.beadPigmentProbe = probe;
	}

	/** Register a wax-ridge surface probe so hydrophobic micro-beads also form on thick crayon ridges */
	public setWaxSurfaceProbe(probe: WaxSurfaceProbe | null): void {
		this.waxSurfaceProbe = probe;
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

		const stepU = 2 / (GRID_W - 1);
		const stepV = 2 / (GRID_H - 1);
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
	 * Pour a gravity-true vertical-wall sheet cascade straight down from beneath the top-bar
	 * "Wash" button: organic shearing liquid tongues, thin vertical rivulets, fine sub-2px mist,
	 * anisotropic cotton-rag soaking, and 2-5px hydrophobic micro-beads strictly on photos & wax.
	 */
	public pourFromTop(originClientX?: number, originClientY?: number, reducedMotion = false): void {
		this.preloadAssets();
		this.configureCanvases();
		this.refreshPhotoBoxes();

		const isDeluge = this.active && (this.getMaxWetness() > 0.08 || this.blooms.length > 0);
		if (!this.active) {
			this.anchorScrollY = window.scrollY;
			this.moppedMask.fill(0);
		} else if (isDeluge) {
			this.moppedMask.fill(0);
			// On a Double-Wash deluge, dislodge lingering hydrophobic photo/wax micro-beads downward
			for (const b of this.microBeads) {
				if (b.surface === 'photo') {
					b.caughtOnLip = false;
					b.lipCatchTimer = 0;
					b.vy = Math.max(b.vy, 34 + Math.random() * 44);
				} else if (b.surface === 'wax') {
					b.vy = Math.max(b.vy, 10 + Math.random() * 14);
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
			for (let gy = 0; gy < GRID_H; gy++) {
				const row = gy * GRID_W;
				for (let gx = 0; gx < GRID_W; gx++) {
					const idx = row + gx;
					const em = this.edgeMask[idx];
					this.wetness[idx] = 0.78 * em;
					this.cockle[idx] = 0.68 * em;
				}
			}
			this.seedHydrophobicMicroBeads(w, h, 14);
			this.rebuildWetSpots();
			this.updatePaperBuffers();
			this.renderCanvases();
			this.emitWetLevel(true);
			return;
		}

		const compact = w <= 768;
		const scaleFactor = compact ? Math.max(0.58, w / 660) : Math.min(1.12, w / 1280);

		// 1. Single primary decomposed vertical pouring sheet straight down from beneath "Wash"
		//    (NEVER duplicate/mirror side-by-side — eliminates bilateral Rorschach symmetry!)
		this.sprites.push({
			kind: 'pour',
			delay: 0,
			elapsed: 0,
			duration: 0.74,
			x: ox - 10 * scaleFactor,
			y: oy - 36 * scaleFactor,
			vx: -28 * scaleFactor,
			vy: 260 * scaleFactor,
			ay: 1320 * scaleFactor,
			baseWidth: 320 * scaleFactor,
			scaleStart: 0.72,
			scaleEnd: 1.16,
			scaleYBoost: 1.5,
			rotStart: 0.03,
			rotEnd: 0.07,
			flipX: false,
			darkPeakAlpha: 0.36,
			specPeakAlpha: 0.46,
			clipY: oy,
			knocked: false,
		});

		// 2. Procedural vertical-wall shearing liquid tongues descending organically under gravity
		const tongueCount = compact ? 5 : 8;
		for (let i = 0; i < tongueCount; i++) {
			const frac = i / Math.max(1, tongueCount - 1);
			// Fan organically downward & slightly leftward from beneath the Wash spigot
			const spreadX = (frac - 0.08) * (compact ? -w * 0.62 : -Math.min(w * 0.66, 760));
			const startX = clamp(ox + spreadX * 0.22 + (Math.random() - 0.5) * 38, 28, w - 28);
			const startY = oy + 4 + frac * 22;
			this.tongues.push({
				delay: frac * 0.22 + Math.random() * 0.06,
				elapsed: 0,
				duration: 0.62 + Math.random() * 0.3,
				x: startX,
				y: startY,
				vx: spreadX * (0.44 + Math.random() * 0.26),
				vy: (220 + Math.random() * 190) * scaleFactor,
				ay: (1240 + Math.random() * 440) * scaleFactor,
				width: (14 + Math.random() * 20) * (compact ? 0.78 : 1),
				clipY: oy,
				phase: Math.random() * Math.PI * 2,
				trail: [{ x: startX, y: startY, w: 8 }],
				knocked: false,
			});
		}

		// 3. Organic meandering vertical rivulets shearing off the sheet down the wall
		const rivCount = compact ? 7 : 11;
		for (let i = 0; i < rivCount; i++) {
			const frac = i / Math.max(1, rivCount - 1);
			const rx = clamp(
				ox - frac * (compact ? w * 0.78 : w * 0.74) + (Math.random() - 0.5) * 80,
				22,
				w - 22
			);
			const ry = oy + 12 + frac * (h * 0.18) + Math.random() * 30;
			this.rivulets.push({
				delay: 0.08 + frac * 0.32 + Math.random() * 0.08,
				elapsed: 0,
				duration: 0.66 + Math.random() * 0.38,
				x: rx,
				y: ry,
				vx: (-24 - Math.random() * 72) * scaleFactor * (1 - frac * 0.55),
				vy: (170 + Math.random() * 200) * scaleFactor,
				ay: (1080 + Math.random() * 360) * scaleFactor,
				width: 1.0 + Math.random() * 1.4,
				clipY: oy,
				phase: Math.random() * Math.PI * 2,
				trail: [{ x: rx, y: ry }],
			});
		}

		// 4. Fine sub-2px ballistic mist/spray glints atomizing off the vertical cascade (ZERO teardrops!)
		const mistCount = compact ? 28 : 44;
		for (let i = 0; i < mistCount; i++) {
			const frac = i / mistCount;
			this.mistSpecks.push({
				delay: frac * 0.3 + Math.random() * 0.06,
				x: ox - frac * (compact ? w * 0.45 : 420 * scaleFactor) + (Math.random() - 0.5) * 90,
				y: oy + 6 + frac * 160 + Math.random() * 32,
				vx: (-260 + Math.random() * 340) * scaleFactor,
				vy: (40 + Math.random() * 320) * scaleFactor,
				radius: 0.65 + Math.random() * 1.15, // strictly sub-2px
				life: 0.36 + Math.random() * 0.38,
				maxLife: 0.74,
				brightness: 0.45 + Math.random() * 0.5,
			});
		}

		// 5. Anisotropic cotton-fiber capillary soak blooms timed directly to the vertical sheet cascade
		const bloomSeeds: Array<{ delay: number; cx: number; cy: number; rx: number; ry: number; s: number }> = compact
			? [
					{ delay: 0.05, cx: ox - 12, cy: oy + 100, rx: w * 0.58, ry: h * 0.34, s: 0.92 },
					{ delay: 0.15, cx: w * 0.46, cy: oy + h * 0.25, rx: w * 0.70, ry: h * 0.38, s: 0.90 },
					{ delay: 0.27, cx: w * 0.54, cy: oy + h * 0.52, rx: w * 0.76, ry: h * 0.42, s: 0.88 },
					{ delay: 0.39, cx: w * 0.34, cy: oy + h * 0.74, rx: w * 0.72, ry: h * 0.36, s: 0.84 },
					{ delay: 0.49, cx: w * 0.74, cy: oy + h * 0.80, rx: w * 0.62, ry: h * 0.34, s: 0.80 },
			  ]
			: [
					{ delay: 0.04, cx: ox - 18, cy: oy + 120, rx: 310, ry: 280, s: 0.94 },
					{ delay: 0.13, cx: ox - 250, cy: oy + 220, rx: 400, ry: 310, s: 0.92 },
					{ delay: 0.22, cx: w * 0.48, cy: oy + h * 0.33, rx: 470, ry: 350, s: 0.90 },
					{ delay: 0.31, cx: w * 0.22, cy: oy + h * 0.44, rx: 410, ry: 330, s: 0.86 },
					{ delay: 0.36, cx: w * 0.78, cy: oy + h * 0.55, rx: 430, ry: 355, s: 0.88 },
					{ delay: 0.45, cx: w * 0.48, cy: oy + h * 0.72, rx: 520, ry: 370, s: 0.85 },
					{ delay: 0.53, cx: w * 0.18, cy: oy + h * 0.76, rx: 400, ry: 330, s: 0.81 },
					{ delay: 0.57, cx: w * 0.82, cy: oy + h * 0.80, rx: 380, ry: 310, s: 0.79 },
			  ];

		for (const bs of bloomSeeds) {
			this.blooms.push({
				delay: bs.delay,
				elapsed: 0,
				duration: 0.82,
				cx: bs.cx + (Math.random() - 0.5) * 40,
				cy: bs.cy + (Math.random() - 0.5) * 28,
				driftVy: 34 + Math.random() * 28, // downward gravity capillary bias
				maxRadiusX: bs.rx,
				maxRadiusY: bs.ry,
				strength: bs.s,
				seededBeads: false,
			});
		}

		this.gridDirty = true;
		this.wake();
	}

	/**
	 * Seed purely optical 2-5px hydrophobic refractive micro-beads STRICTLY on:
	 *  - mounted satin photographs (.lux-hero__plate-btn, .lux-print__trigger)
	 *  - thick wax crayon ridges (via waxSurfaceProbe)
	 * NEVER on bare uncoated 300gsm cotton-rag paper!
	 */
	private seedHydrophobicMicroBeads(
		viewW: number,
		viewH: number,
		maxToAdd: number,
		nearClientX?: number,
		nearClientY?: number,
		nearRadX?: number,
		nearRadY?: number
	): void {
		const maxTotal = viewW <= 768 ? 16 : 26;
		if (this.microBeads.length >= maxTotal) return;

		const sx = window.scrollX;
		const sy = this.anchorScrollY;
		let added = 0;

		const withinNear = (docX: number, docY: number): boolean => {
			if (nearClientX === undefined || nearClientY === undefined || !nearRadX || !nearRadY) return true;
			const cx = docX - sx;
			const cy = docY - sy;
			const dx = (cx - nearClientX) / (nearRadX * 0.95);
			const dy = (cy - nearClientY) / (nearRadY * 0.95);
			return dx * dx + dy * dy <= 1.05;
		};

		const tooCloseToExisting = (docX: number, docY: number, minGap: number): boolean => {
			for (const b of this.microBeads) {
				if (Math.hypot(b.x - docX, b.y - docY) < minGap) return true;
			}
			return false;
		};

		// 1. Mounted satin photographs (glossy hydrophobic emulsion)
		for (const box of this.photoBoxes) {
			if (added >= maxToAdd || this.microBeads.length >= maxTotal) break;
			// Only seed beads inside the currently visible vertical span
			const visTop = Math.max(box.top + 8, sy + 72);
			const visBot = Math.min(box.bottom - 10, sy + viewH - 28);
			if (visBot <= visTop + 12) continue;

			const attempts = 5;
			for (let k = 0; k < attempts; k++) {
				if (added >= maxToAdd || this.microBeads.length >= maxTotal) break;
				const px = box.left + 12 + Math.random() * Math.max(8, box.right - box.left - 24);
				const py = visTop + Math.random() * (visBot - visTop);
				if (!withinNear(px, py)) continue;
				if (tooCloseToExisting(px, py, 24)) continue;

				const sliding = Math.random() < 0.58;
				const initVy = sliding ? 16 + Math.random() * 28 : 0;
				const tint = this.beadPigmentProbe?.(px, py, initVy) ?? null;
				this.microBeads.push({
					x: px,
					y: py,
					radius: 1.15 + Math.random() * 1.25, // 2.3-4.8px diameter
					vx: 0,
					vy: initVy,
					surface: 'photo',
					photoBox: box,
					lipCatchTimer: 0,
					caughtOnLip: false,
					alpha: 0.84 + Math.random() * 0.14,
					tintR: tint ? tint.r : 0,
					tintG: tint ? tint.g : 0,
					tintB: tint ? tint.b : 0,
					tintAlpha: tint ? 0.24 : 0,
					lastProbeY: py,
					seed: Math.random() * 1000,
				});
				added++;
			}
		}

		// 2. Thick wax crayon ridges (hydrophobic paraffin peaks)
		if (this.waxSurfaceProbe && added < maxToAdd && this.microBeads.length < maxTotal) {
			const ridges = this.waxSurfaceProbe.getRidgeSamples(26);
			for (const ridge of ridges) {
				if (added >= maxToAdd || this.microBeads.length >= maxTotal) break;
				if (ridge.y < sy + 70 || ridge.y > sy + viewH - 24) continue;
				if (!withinNear(ridge.x, ridge.y)) continue;
				if (Math.random() > 0.42) continue;
				const jx = ridge.x + (Math.random() - 0.5) * 4;
				const jy = ridge.y + (Math.random() - 0.5) * 4;
				if (tooCloseToExisting(jx, jy, 18)) continue;
				// If ridge also sits on a photo, treat as photo for faster sliding
				const onPhoto = this.findPhotoBoxAt(jx, jy);
				const initVy = onPhoto ? 14 + Math.random() * 20 : 3 + Math.random() * 7;
				const tint = this.beadPigmentProbe?.(jx, jy, initVy) ?? null;
				this.microBeads.push({
					x: jx,
					y: jy,
					radius: 1.0 + Math.random() * 1.15, // 2.0-4.3px diameter
					vx: 0,
					vy: initVy,
					surface: onPhoto ? 'photo' : 'wax',
					photoBox: onPhoto,
					lipCatchTimer: 0,
					caughtOnLip: false,
					alpha: 0.8 + Math.random() * 0.16,
					tintR: tint ? tint.r : 0,
					tintG: tint ? tint.g : 0,
					tintB: tint ? tint.b : 0,
					tintAlpha: tint ? 0.26 : 0,
					lastProbeY: jy,
					seed: Math.random() * 1000,
				});
				added++;
			}
		}
	}

	public getWetSpots(): WetSpot[] {
		if (this.wetSpots.length === 0) {
			const threshold = this.hadSpotsMopped ? 0.24 : 0.08;
			if (this.getMaxWetness() > threshold || this.microBeads.length > 0) {
				this.rebuildWetSpots();
			}
		}
		return this.wetSpots.map((s) => ({ ...s }));
	}

	/** Check whether any visible wet paper (>= 0.14) or hydrophobic micro-bead remains near (pageX, pageY) */
	public isZoneStillWet(pageX: number, pageY: number, radiusPx = 68): boolean {
		if (!this.active || this.viewW <= 0 || this.viewH <= 0) return false;
		const clientX = pageX - window.scrollX;
		const clientY = pageY - this.anchorScrollY;

		for (const b of this.microBeads) {
			if (Math.hypot(b.x - pageX, b.y - pageY) <= radiusPx) return true;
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
	 * Dynamically locate the nearest remaining un-dried wet patch (>= 0.14) or hydrophobic micro-bead
	 * not already claimed by another helper, so helpers physically finish drying 100% of the sheet.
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

		// 1. Check any lingering hydrophobic photo/wax micro-beads first
		let bestBead: { x: number; y: number; dist: number } | null = null;
		for (const b of this.microBeads) {
			if (isClaimed(b.x, b.y)) continue;
			const d = Math.hypot(b.x - fromX, b.y - fromY);
			if (!bestBead || d < bestBead.dist) {
				bestBead = { x: b.x, y: b.y, dist: d };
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

		// 2. Scan coarse blocks across the entire wetness grid for ANY remaining pixel >= 0.14
		let bestSpot: { x: number; y: number; score: number } | null = null;
		const stepX = 16;
		const stepY = 16;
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
		if (this.wetSpots.length === 0 && !this.isPouring()) {
			this.checkIfCompletelyDry();
		}
	}

	/**
	 * Physically blot & dry the soaked sheet AND wipe away hydrophobic photo/wax micro-beads
	 * directly beneath a helper's moving towel.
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
		const markRx = rx * 1.38;
		const markRy = ry * 1.38;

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
				this.moppedMask[idx] = 1;

				const dx = (gx / (GRID_W - 1) - uCenter) / rx;
				const d2 = dx * dx + dy2;
				if (d2 >= 1.38) continue;
				if (this.wetness[idx] <= 0.001 && this.cockle[idx] <= 0.001) continue;

				const dist01 = Math.sqrt(d2);
				// Organic cotton-rag fiber feather eliminates stair-stepped circular wipe rings
				const organicDist =
					dist01 + (this.fiberNoise[idx] - 0.5) * 0.14 + (this.fiberFine[idx] - 0.5) * 0.08;
				const falloff = organicDist < 0.65 ? 1.0 : smoothstep((1.14 - organicDist) / 0.49);
				if (falloff <= 0.001) continue;
				this.wetness[idx] = Math.max(0, this.wetness[idx] - falloff * 0.98);
				this.cockle[idx] = Math.max(0, this.cockle[idx] - falloff * 0.92);
				if (this.wetness[idx] < 0.02) this.wetness[idx] = 0;
				driedAny = true;
			}
		}

		// Vanish hydrophobic photo/wax micro-beads cleanly the instant a helper's towel passes over them
		for (let i = this.microBeads.length - 1; i >= 0; i--) {
			const b = this.microBeads[i];
			const dist = Math.hypot(b.x - pageX, b.y - pageY);
			if (dist < effectiveRad * 0.82) {
				this.microBeads.splice(i, 1);
				driedAny = true;
			} else if (dist < effectiveRad * 1.04) {
				b.alpha -= 0.7;
				b.radius *= 0.65;
				if (b.alpha <= 0.1 || b.radius < 0.75) {
					this.microBeads.splice(i, 1);
				}
				driedAny = true;
			}
		}

		if (driedAny) {
			this.onMopArea?.(pageX, pageY, effectiveRad);
			if (this.dryWisps.length < 20 && Math.random() < 0.32) {
				this.dryWisps.push({
					x: clientX + (Math.random() - 0.5) * 16,
					y: clientY + (Math.random() - 0.5) * 12,
					vx: (Math.random() - 0.5) * 10,
					vy: -15 - Math.random() * 12,
					size: 5 + Math.random() * 7,
					life: 0.42,
					maxLife: 0.42,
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
		this.tongues = [];
		this.rivulets = [];
		this.mistSpecks = [];
		this.blooms = [];
		this.microBeads = [];
		this.dryWisps = [];
		this.wetSpots = [];
		this.active = false;
		this.hadSpotsMopped = false;
		this.gridDirty = false;
		this.lastAvgWet = 0;
		this.lastEmittedWet = 0;
		this.lastWetEmitAt = 0;
		this.lastBufferUpdateAt = 0;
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
					const docX = this.hadSpotsMopped ? pDocX : sx + avgX * 0.5 + peakX * 0.5;
					const docY = this.hadSpotsMopped ? pDocY : this.anchorScrollY + avgY * 0.5 + peakY * 0.5;
					const spanW = wetMaxX > wetMinX ? (wetMaxX - wetMinX) * 0.45 : 54;
					const spanH = wetMaxY > wetMinY ? (wetMaxY - wetMinY) * 0.42 : 42;
					this.wetSpots.push({
						id: this.nextSpotId++,
						x: Math.max(8, Math.min(this.viewW - 8, docX)),
						y: Math.max(58, docY),
						radius: 78,
						sweepHalfW: this.hadSpotsMopped
							? Math.min(48, Math.max(18, spanW))
							: Math.max(32, Math.min(82, spanW)),
						sweepHalfH: this.hadSpotsMopped
							? Math.min(36, Math.max(16, spanH))
							: Math.max(24, Math.min(54, spanH)),
						peakX: Math.max(6, Math.min(this.viewW - 6, pDocX)),
						peakY: Math.max(58, pDocY),
					});
				}
			}
		}

		// Ensure every hydrophobic micro-bead on a photo or wax ridge is covered by a helper wipe pass
		for (const b of this.microBeads) {
			let covered = false;
			for (const s of this.wetSpots) {
				const sw = (s.sweepHalfW ?? 44) + 64;
				const sh = (s.sweepHalfH ?? 34) + 64;
				if (Math.abs(b.x - s.x) <= sw && Math.abs(b.y - s.y) <= sh) {
					covered = true;
					break;
				}
			}
			if (!covered) {
				this.wetSpots.push({
					id: this.nextSpotId++,
					x: Math.max(16, Math.min(this.viewW - 16, b.x)),
					y: Math.max(64, b.y),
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
		if (
			maxW < 0.05 &&
			maxC < 0.04 &&
			this.microBeads.length === 0 &&
			this.dryWisps.length === 0 &&
			this.mistSpecks.length === 0
		) {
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
		this.refreshPhotoBoxes();
		this.renderCanvases();
	};

	private configureCanvases(): void {
		const w = document.documentElement.clientWidth || window.innerWidth;
		const h = window.innerHeight;
		// Soft multiply/screen paper washes & glints need only 1.0 DPR — cuts GPU fill-rate by 4x on 2x Retina
		const dpr = 1;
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
		let overlayChanged =
			this.sprites.length > 0 ||
			this.tongues.length > 0 ||
			this.rivulets.length > 0 ||
			this.mistSpecks.length > 0 ||
			this.dryWisps.length > 0;

		// 1. Step decomposed vertical pouring water sheets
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

				if (!s.knocked && this.onSplashImpact && s.elapsed > 0.14) {
					s.knocked = true;
					this.onSplashImpact(
						clamp(s.x, 80, this.viewW - 80),
						clamp(s.y, 96, 340),
						s.vx * 0.45,
						Math.min(340, s.vy * 0.55)
					);
				}

				if (s.elapsed >= s.duration) {
					this.sprites.splice(i, 1);
				}
			}
		}

		// 2. Step procedural vertical-wall shearing liquid tongues
		if (this.tongues.length > 0) {
			stillAnimating = true;
			for (let i = this.tongues.length - 1; i >= 0; i--) {
				const t = this.tongues[i];
				if (t.delay > 0) {
					t.delay -= dt;
					continue;
				}
				t.elapsed += dt;
				t.vy += t.ay * dt;
				// Gentle horizontal damping + organic multi-harmonic wave shear down the vertical wall
				t.vx *= Math.exp(-2.6 * dt);
				const shearWobble =
					Math.sin(t.phase + t.elapsed * 14.0) * 42 +
					Math.cos(t.phase * 1.7 + t.y * 0.028) * 28;
				t.x += (t.vx + shearWobble) * dt;
				t.y += t.vy * dt;

				const prog = clamp(t.elapsed / t.duration, 0, 1);
				const headW = t.width * (0.55 + Math.sin(prog * Math.PI) * 0.65);
				t.trail.push({ x: t.x, y: t.y, w: headW });
				if (t.trail.length > 14) t.trail.shift();

				if (!t.knocked && this.onSplashImpact && t.y > 120 && t.y < 360) {
					t.knocked = true;
					this.onSplashImpact(clamp(t.x, 60, this.viewW - 60), t.y, t.vx * 0.35, Math.min(280, t.vy * 0.42));
				}

				if (t.elapsed >= t.duration || t.y > this.viewH + 140) {
					this.tongues.splice(i, 1);
				}
			}
		}

		// 3. Step thin vertical rivulets shearing down the wall
		if (this.rivulets.length > 0) {
			stillAnimating = true;
			for (let i = this.rivulets.length - 1; i >= 0; i--) {
				const rv = this.rivulets[i];
				if (rv.delay > 0) {
					rv.delay -= dt;
					continue;
				}
				rv.elapsed += dt;
				rv.vy += rv.ay * dt;
				rv.vx *= Math.exp(-3.1 * dt);
				const microCurve =
					Math.sin(rv.phase + rv.y * 0.038) * 58 +
					Math.cos(rv.phase * 1.9 + rv.y * 0.019) * 34;
				rv.x += (rv.vx + microCurve) * dt;
				rv.y += rv.vy * dt;
				rv.trail.push({ x: rv.x, y: rv.y });
				if (rv.trail.length > 16) rv.trail.shift();

				if (rv.elapsed >= rv.duration || rv.y > this.viewH + 100) {
					this.rivulets.splice(i, 1);
				}
			}
		}

		// 4. Step sub-2px ballistic mist/spray glints
		if (this.mistSpecks.length > 0) {
			stillAnimating = true;
			for (let i = this.mistSpecks.length - 1; i >= 0; i--) {
				const m = this.mistSpecks[i];
				if (m.delay > 0) {
					m.delay -= dt;
					continue;
				}
				m.life -= dt;
				m.vy += 1520 * dt;
				m.vx *= Math.exp(-1.6 * dt);
				m.x += m.vx * dt;
				m.y += m.vy * dt;
				if (m.life <= 0 || m.y > this.viewH + 30 || m.x < -30 || m.x > this.viewW + 30) {
					this.mistSpecks.splice(i, 1);
				}
			}
		}

		// 5. Step anisotropic cotton-fiber capillary soak blooms
		if (this.blooms.length > 0) {
			stillAnimating = true;
			for (let i = this.blooms.length - 1; i >= 0; i--) {
				const b = this.blooms[i];
				if (b.delay > 0) {
					b.delay -= dt;
					continue;
				}
				b.elapsed += dt;
				b.cy += b.driftVy * dt;
				const prog = easeOutCubic(Math.min(1, b.elapsed / b.duration));
				const rx = Math.max(22, b.maxRadiusX * prog);
				const ry = Math.max(24, b.maxRadiusY * prog);

				const gxMin = Math.max(0, Math.floor(((b.cx - rx * 1.36) / Math.max(1, this.viewW)) * (GRID_W - 1)));
				const gxMax = Math.min(
					GRID_W - 1,
					Math.ceil(((b.cx + rx * 1.36) / Math.max(1, this.viewW)) * (GRID_W - 1))
				);
				const gyMin = Math.max(0, Math.floor(((b.cy - ry * 1.36) / Math.max(1, this.viewH)) * (GRID_H - 1)));
				const gyMax = Math.min(
					GRID_H - 1,
					Math.ceil(((b.cy + ry * 1.36) / Math.max(1, this.viewH)) * (GRID_H - 1))
				);

				for (let gy = gyMin; gy <= gyMax; gy++) {
					const py = (gy / (GRID_H - 1)) * this.viewH;
					const dy = (py - b.cy) / ry;
					// Slight vertical capillary gravity elongation below the impact center
					const gravDy = dy > 0 ? dy * 0.88 : dy * 1.08;
					for (let gx = gxMin; gx <= gxMax; gx++) {
						const idx = gy * GRID_W + gx;
						const em = this.edgeMask[idx];
						if (em <= 0.002) continue;

						const headerNoise = (this.fiberNoise[idx] - 0.5) * 32 + (this.fiberFine[idx] - 0.5) * 14;
						const headerFade = smoothstep((py - 56 + headerNoise) / 72);
						if (headerFade <= 0.002) continue;

						const px = (gx / (GRID_W - 1)) * this.viewW;
						const dx = (px - b.cx) / rx;
						const d2 = dx * dx + gravDy * gravDy;
						if (d2 >= 2.25) continue;
						// Anisotropic cotton-fiber capillary creep modulation (coarse rag + high-freq cellulose fiber)
						const ragWarp =
							(this.fiberNoise[idx] - 0.5) * 0.54 + (this.fiberFine[idx] - 0.5) * 0.28;
						const dist = Math.sqrt(d2) + ragWarp;
						if (dist >= 1.06) continue;
						// Sharper advancing front than a blurry radial blob
						const falloff = smoothstep((1.06 - dist) / 0.34) * headerFade * em;
						const targetW =
							b.strength * (0.8 + this.fiberNoise[idx] * 0.14 + this.fiberFine[idx] * 0.08) * falloff;
						if (targetW > this.wetness[idx]) {
							this.wetness[idx] += (targetW - this.wetness[idx]) * Math.min(1, dt * 11.5);
							if (this.wetness[idx] > 0.14) this.moppedMask[idx] = 0;
						}
					}
				}
				this.gridDirty = true;

				// Seed 2-5px hydrophobic optical micro-beads ONLY if this bloom crosses a satin photo or thick wax ridge
				if (!b.seededBeads && prog > 0.38) {
					b.seededBeads = true;
					this.seedHydrophobicMicroBeads(this.viewW, this.viewH, 4, b.cx, b.cy, b.maxRadiusX, b.maxRadiusY);
				}

				if (b.elapsed >= b.duration) {
					this.blooms.splice(i, 1);
					if (this.blooms.length === 0) {
						this.rebuildWetSpots();
					}
				}
			}
		}

		// 6. Step hydrophobic optical micro-beads (ONLY on mounted satin photos & thick wax ridges)
		if (this.microBeads.length > 0) {
			for (let i = this.microBeads.length - 1; i >= 0; i--) {
				const b = this.microBeads[i];

				if (b.surface === 'absorbing') {
					// Bare uncoated cotton paper immediately wicks away any bead that leaves a photo/wax surface
					stillAnimating = true;
					overlayChanged = true;
					b.alpha -= dt * 4.2;
					b.radius = Math.max(0.4, b.radius - dt * 2.8);
					if (b.alpha <= 0.04) {
						this.microBeads.splice(i, 1);
					}
					continue;
				}

				if (b.caughtOnLip) {
					b.lipCatchTimer -= dt;
					if (b.lipCatchTimer > 0) {
						stillAnimating = true;
						continue;
					}
					// Heavy lip beads either settle quietly on the bottom lip or detach and wick into cotton paper
					b.caughtOnLip = false;
					if (b.radius > 1.85 && Math.random() < 0.55) {
						b.vy = 22;
						b.surface = 'absorbing';
						stillAnimating = true;
						overlayChanged = true;
					} else {
						b.vy = 0;
					}
					continue;
				}

				if (b.vy > 0.9) {
					stillAnimating = true;
					overlayChanged = true;
					if (b.surface === 'photo') {
						// Faster, slicker slide down glossy satin photograph emulsion
						b.vy = clamp((b.vy + 78 * dt) * Math.exp(-1.15 * dt), 0, 148);
						b.x += Math.sin(b.seed + b.y * 0.05) * 4.5 * dt;
						b.y += b.vy * dt;

						// Catch physically on the bottom lip of the mounted photograph!
						if (b.photoBox && b.y >= b.photoBox.bottom - 1.5) {
							b.y = b.photoBox.bottom - 1.2;
							b.vy = 0;
							b.caughtOnLip = true;
							b.lipCatchTimer = 0.45 + Math.random() * 0.55;
							b.radius = Math.min(2.5, b.radius * 1.12);
						}
					} else {
						// Hydrophobic wax ridge: slows rapidly and clings; wicks away if it leaves wax
						b.vy *= Math.exp(-4.2 * dt);
						b.y += b.vy * dt;
						const waxDensity = this.waxSurfaceProbe?.sampleDensity(b.x, b.y) ?? 0;
						const ontoPhoto = this.findPhotoBoxAt(b.x, b.y);
						if (ontoPhoto) {
							b.surface = 'photo';
							b.photoBox = ontoPhoto;
						} else if (waxDensity < 0.14) {
							b.surface = 'absorbing';
						}
					}

					// Probe dissolved pigment along sliding path
					if (this.beadPigmentProbe && Math.abs(b.y - b.lastProbeY) >= 8) {
						b.lastProbeY = b.y;
						const tint = this.beadPigmentProbe(b.x, b.y, b.vy);
						if (tint) {
							if (b.tintAlpha < 0.02) {
								b.tintR = tint.r;
								b.tintG = tint.g;
								b.tintB = tint.b;
								b.tintAlpha = 0.24;
							} else {
								b.tintR = b.tintR * 0.65 + tint.r * 0.35;
								b.tintG = b.tintG * 0.65 + tint.g * 0.35;
								b.tintB = b.tintB * 0.65 + tint.b * 0.35;
								b.tintAlpha = Math.min(0.4, b.tintAlpha + 0.07);
							}
						}
					}
				} else {
					b.vy = 0;
				}
			}
		}

		// 7. Cellulose fiber cockle swelling & relaxing + strict post-towel damp-rim evaporation
		let maxDelta = 0;
		let sumWet = 0;
		let maxWet = 0;
		let maxCockle = 0;
		const donePouring = !this.isPouring();
		const allSpotsCleared =
			donePouring && this.hadSpotsMopped && this.wetSpots.length === 0 && this.microBeads.length === 0;

		for (let gy = 0; gy < GRID_H; gy++) {
			const nearYEdge = gy < 16 || gy > GRID_H - 11;
			const rowOff = gy * GRID_W;
			for (let gx = 0; gx < GRID_W; gx++) {
				const i = rowOff + gx;
				let w = this.wetness[i];
				const nearEdge = nearYEdge || gx < 11 || gx > GRID_W - 11;
				const canEvapResidual =
					donePouring &&
					w > 0 &&
					((this.moppedMask[i] === 1 && w < 0.24) ||
						(allSpotsCleared && (w < 0.28 || (nearEdge && w < 0.36))));
				if (canEvapResidual) {
					const prevW = w;
					w = Math.max(0, w - dt * (allSpotsCleared ? 0.74 : 0.6));
					this.wetness[i] = w;
					const dw = Math.abs(prevW - w);
					if (dw > maxDelta) maxDelta = dw;
				}
				const targetC = w > 0.04 ? smoothstep((w - 0.04) / 0.6) : 0;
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

		// 8. Subtle evaporating wisps behind moving blotter towels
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
				p.size += dt * 9;
			}
		}

		let buffersUpdated = false;
		if (this.gridDirty && (!stillAnimating || ts - this.lastBufferUpdateAt >= 32)) {
			this.updatePaperBuffers();
			this.lastBufferUpdateAt = ts;
			this.gridDirty = false;
			buffersUpdated = true;
			this.lastAvgWet = sumWet / this.wetness.length;
			this.emitWetLevel(!stillAnimating);
		}

		if (buffersUpdated || overlayChanged) {
			this.renderCanvases();
		}

		if (
			!stillAnimating &&
			maxWet < 0.04 &&
			maxCockle < 0.03 &&
			this.microBeads.length === 0 &&
			this.dryWisps.length === 0 &&
			this.mistSpecks.length === 0
		) {
			this.clearImmediate();
			return;
		}

		if (stillAnimating) {
			this.rafId = requestAnimationFrame(this.tick);
		} else {
			if (!buffersUpdated && !overlayChanged) {
				this.renderCanvases();
			}
			this.rafId = null;
		}
	};

	private emitWetLevel(force = false): void {
		const nextWet = Math.min(1, this.lastAvgWet * 1.45);
		const now = performance.now();
		const crossedZero =
			(nextWet <= 0.01 && this.lastEmittedWet > 0.01) || (nextWet > 0.01 && this.lastEmittedWet <= 0.01);
		if (!force && !crossedZero) {
			if (Math.abs(nextWet - this.lastEmittedWet) < 0.04) return;
			if (now - this.lastWetEmitAt < 120) return;
		}
		this.lastEmittedWet = nextWet <= 0.01 ? 0 : nextWet;
		this.lastWetEmitAt = now;
		this.onWetChange?.(this.lastEmittedWet);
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

		// Light blur on wetness preserves razor-crisp fiber-broken front while removing grid stair-stepping;
		// wider blur on cockle keeps 3D paper hills organically broad and smooth (2 passes at 220x148 == 3 passes at 360x240).
		this.blurField(this.wetness, this.smoothWetA, this.smoothWetB, 1);
		this.blurField(this.cockle, this.smoothCockleA, this.smoothCockleB, 2);

		const sData = this.shadeImg.data;
		const hData = this.sheenImg.data;

		for (let gy = 0; gy < GRID_H; gy++) {
			const row = gy * GRID_W;
			for (let gx = 0; gx < GRID_W; gx++) {
				const idx = row + gx;
				const p = idx * 4;

				const em = this.edgeMask[idx];
				const w = this.smoothWetB[idx] * em;
				const c = this.smoothCockleB[idx] * em;
				const maxWC = Math.max(w, c);

				if (maxWC <= 0.005) {
					sData[p] = 255;
					sData[p + 1] = 255;
					sData[p + 2] = 255;
					sData[p + 3] = 0;
					hData[p] = 0;
					hData[p + 1] = 0;
					hData[p + 2] = 0;
					hData[p + 3] = 0;
					continue;
				}

				const ragCoarse = this.fiberNoise[idx];
				const ragFine = this.fiberFine[idx];

				// Razor-crisp jagged cotton-fiber advancing capillary front (never a mushy circular blur!)
				const capillaryField =
					w +
					(ragFine - 0.5) * 0.21 * smoothstep(w / 0.14) +
					(ragCoarse - 0.5) * 0.14 * smoothstep(w / 0.16);
				const wetFront = smoothstep((capillaryField - 0.095) / 0.115);

				// Upper-left museum skylight grazing 3D cockled paper normals
				const dhx = this.baseSlopeX[idx] * c;
				const dhy = this.baseSlopeY[idx] * c;
				const lightDot = -(dhx * 0.76 + dhy * 0.62);

				// Genuine subsurface paper translucency darkening:
				// Wet cellulose absorbs more light (refined archival stone shift) and increases micro-tooth contrast!
				const satCore = smoothstep(w / 0.74);
				const subsurfaceDark = (0.092 + satCore * 0.056 + ragCoarse * 0.026) * wetFront;
				const microToothContrast = (0.5 - ragFine) * 0.078 * wetFront * (0.55 + satCore * 0.45);
				// Fiber-broken subtle capillary tide-edge right inside the advancing boundary (fast rational Gaussian)
				const tideU = (capillaryField - 0.19) * 13.8889;
				const tideU2 = tideU * tideU;
				const tideEdge =
					(1 / (1 + tideU2 * (1 + 0.5 * tideU2))) *
					(0.046 + (1 - ragFine) * 0.052) *
					smoothstep(w * 8.3333);
				// 3D cockle valley shadow away from upper-left skylight
				const valleyShade = lightDot < 0 ? Math.min(0.21, -lightDot * 0.28) * c : 0;

				const totalDarken = clamp(subsurfaceDark + microToothContrast + tideEdge + valleyShade, 0, 0.35);

				// Warm-cool translucent wet cotton rag shift (slightly deeper blue channel so wet cellulose
				// reads like real damp 300gsm archival cotton rather than flat gray!)
				sData[p] = Math.round(255 * (1 - totalDarken * 0.92));
				sData[p + 1] = Math.round(255 * (1 - totalDarken * 0.97));
				sData[p + 2] = Math.round(255 * (1 - totalDarken * 1.11));
				sData[p + 3] = Math.round(
					clamp(Math.max(wetFront, smoothstep((c - 0.01) / 0.08)) * 255, 0, 255)
				);

				// Thin-film standing meniscus sheen inside saturated 3D cockle valleys (screen blend):
				// Visible ONLY where cockled surface normal catches upper-left grazing skylight & paper is saturated.
				const valleyDepth = smoothstep((-this.baseRipple[idx] + 0.35) / 1.45);
				const gRaw = lightDot > 0.08 ? clamp((lightDot - 0.08) * 0.62, 0, 1) : 0;
				const grazingCatch = gRaw > 0 ? gRaw * Math.sqrt(gRaw) : 0;
				const standingWater = smoothstep((w - 0.28) / 0.46);
				const ridgeCatch = lightDot > 0.14 ? clamp((lightDot - 0.14) * 0.32, 0, 0.22) * c : 0;
				const meniscusSheen =
					clamp(grazingCatch * standingWater * (0.14 + valleyDepth * 0.26) + ridgeCatch * 0.45, 0, 0.32) *
					wetFront *
					(0.75 + ragFine * 0.35);

				hData[p] = 255;
				hData[p + 1] = 253;
				hData[p + 2] = 245;
				hData[p + 3] = Math.round(meniscusSheen * 255);
			}
		}

		this.shadeBufCtx.putImageData(this.shadeImg, 0, 0);
		this.sheenBufCtx.putImageData(this.sheenImg, 0, 0);
	}

	private renderCanvases(): void {
		if (!this.shadeCtx || !this.sheenCtx) return;

		const scrollX = window.scrollX;
		const scrollY = window.scrollY;
		const scrollOffset = this.anchorScrollY - scrollY;

		// =========================================================================
		// PASS 1: shadeCanvas (mix-blend-mode: multiply)
		// Subsurface wet cotton darkening + 3D valley shadows + refractive liquid shadows + bead contact shadows
		// =========================================================================
		const sCtx = this.shadeCtx;
		sCtx.save();
		sCtx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
		sCtx.clearRect(0, 0, this.viewW, this.viewH);
		sCtx.imageSmoothingEnabled = true;
		sCtx.imageSmoothingQuality = 'medium';
		sCtx.drawImage(this.shadeBuf, 0, scrollOffset, this.viewW, this.viewH);

		// 1a. Decomposed vertical pour plates — refractive shadow / caustic absorption pass
		for (const s of this.sprites) {
			if (s.delay > 0) continue;
			const plate = s.kind === 'pour' ? this.pourPlate : this.wavePlate;
			if (!plate) continue;
			this.drawPlatePass(sCtx, s, plate.darkCanvas, plate.width, plate.height, s.darkPeakAlpha, 2.2, 3.2);
		}

		// 1b. Procedural vertical-wall shearing liquid tongues — multiply shadow & refractive edge
		for (const t of this.tongues) {
			if (t.delay > 0 || t.trail.length < 2) continue;
			this.drawTongueShade(sCtx, t);
		}

		// 1c. Thin vertical rivulets — delicate down-right refractive shadow
		for (const rv of this.rivulets) {
			if (rv.delay > 0 || rv.trail.length < 2) continue;
			this.drawRivuletShade(sCtx, rv);
		}

		// 1d. Fine sub-2px mist — whisper shadow specks
		for (const m of this.mistSpecks) {
			if (m.delay > 0) continue;
			const a = clamp((m.life / m.maxLife) * 0.16, 0, 0.16);
			if (a < 0.02) continue;
			sCtx.fillStyle = `rgba(115, 118, 122, ${a.toFixed(3)})`;
			sCtx.beginPath();
			sCtx.arc(m.x + 1.0, m.y + 1.4, m.radius * 0.9, 0, Math.PI * 2);
			sCtx.fill();
		}

		// 1e. Hydrophobic 2-5px micro-beads (ONLY on mounted satin photos & thick wax ridges)
		//     Multiply pass: soft +1px/+1.5px down-right contact shadow + delicate lens rim absorption
		for (const b of this.microBeads) {
			const vx = b.x - scrollX;
			const vy = b.y - scrollY;
			if (vx < -14 || vx > this.viewW + 14 || vy < -14 || vy > this.viewH + 14) continue;
			this.drawMicroBeadShade(sCtx, b, vx, vy);
		}

		sCtx.restore();

		// =========================================================================
		// PASS 2: sheenCanvas (mix-blend-mode: screen)
		// Thin-film valley meniscus sheen + upper-left skylight glints + focused lower-right bead caustics
		// =========================================================================
		const hCtx = this.sheenCtx;
		hCtx.save();
		hCtx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
		hCtx.clearRect(0, 0, this.viewW, this.viewH);
		hCtx.imageSmoothingEnabled = true;
		hCtx.imageSmoothingQuality = 'medium';
		hCtx.drawImage(this.sheenBuf, 0, scrollOffset, this.viewW, this.viewH);

		// 2a. Decomposed vertical pour plates — upper-left skylight specular glints
		for (const s of this.sprites) {
			if (s.delay > 0) continue;
			const plate = s.kind === 'pour' ? this.pourPlate : this.wavePlate;
			if (!plate) continue;
			this.drawPlatePass(hCtx, s, plate.specCanvas, plate.width, plate.height, s.specPeakAlpha, 0, 0);
		}

		// 2b. Procedural vertical-wall liquid tongues — upper-left skylight specular crest + lower-right caustic
		for (const t of this.tongues) {
			if (t.delay > 0 || t.trail.length < 2) continue;
			this.drawTongueSheen(hCtx, t);
		}

		// 2c. Thin vertical rivulets — delicate grazing skylight filament
		for (const rv of this.rivulets) {
			if (rv.delay > 0 || rv.trail.length < 2) continue;
			this.drawRivuletSheen(hCtx, rv);
		}

		// 2d. Fine sub-2px mist/spray specular pinpoints
		for (const m of this.mistSpecks) {
			if (m.delay > 0) continue;
			const a = clamp((m.life / m.maxLife) * m.brightness * 0.82, 0, 0.85);
			if (a < 0.03) continue;
			hCtx.fillStyle = `rgba(255, 253, 245, ${a.toFixed(3)})`;
			hCtx.beginPath();
			hCtx.arc(m.x, m.y, m.radius, 0, Math.PI * 2);
			hCtx.fill();
		}

		// 2e. Hydrophobic 2-5px micro-beads — warm refracted lower-right caustic + 1px upper-left skylight pinpoint
		for (const b of this.microBeads) {
			const vx = b.x - scrollX;
			const vy = b.y - scrollY;
			if (vx < -14 || vx > this.viewW + 14 || vy < -14 || vy > this.viewH + 14) continue;
			this.drawMicroBeadSheen(hCtx, b, vx, vy);
		}

		// 2f. Subtle evaporating dry wisps behind moving blotter towels
		for (const p of this.dryWisps) {
			const alpha = Math.max(0, (p.life / p.maxLife) * 0.24);
			const grad = hCtx.createRadialGradient(p.x, p.y + scrollOffset, 0, p.x, p.y + scrollOffset, p.size);
			grad.addColorStop(0, `rgba(255, 253, 246, ${alpha.toFixed(3)})`);
			grad.addColorStop(1, 'rgba(255, 253, 246, 0)');
			hCtx.fillStyle = grad;
			hCtx.beginPath();
			hCtx.arc(p.x, p.y + scrollOffset, p.size, 0, Math.PI * 2);
			hCtx.fill();
		}

		hCtx.restore();
	}

	private drawPlatePass(
		ctx: CanvasRenderingContext2D,
		s: PourSheetSprite,
		canvas: HTMLCanvasElement,
		natW: number,
		natH: number,
		peakAlpha: number,
		offsetX: number,
		offsetY: number
	): void {
		const t = clamp(s.elapsed / s.duration, 0, 1);
		const ease = easeOutCubic(t);
		const fadeIn = smoothstep(t / 0.1);
		const fadeOut = 1 - smoothstep((t - 0.52) / 0.48);
		const alpha = peakAlpha * fadeIn * fadeOut;
		if (alpha <= 0.01) return;

		const scale = s.scaleStart + (s.scaleEnd - s.scaleStart) * ease;
		const rot = s.rotStart + (s.rotEnd - s.rotStart) * ease;
		const aspect = natH / natW;
		const drawW = s.baseWidth * scale;
		const drawH = drawW * aspect * (1 + (s.scaleYBoost - 1) * ease);

		ctx.save();
		ctx.beginPath();
		ctx.rect(0, s.clipY, this.viewW, Math.max(0, this.viewH - s.clipY));
		ctx.clip();

		ctx.globalAlpha = alpha;
		ctx.translate(s.x + offsetX, s.y + offsetY);
		ctx.rotate(rot);
		if (s.flipX) ctx.scale(-1, 1);
		ctx.drawImage(canvas, -drawW * 0.5, -drawH * 0.14, drawW, drawH);
		ctx.restore();
	}

	private drawTongueShade(ctx: CanvasRenderingContext2D, t: LiquidTongue): void {
		const prog = clamp(t.elapsed / t.duration, 0, 1);
		const env = smoothstep(prog / 0.14) * (1 - smoothstep((prog - 0.58) / 0.42));
		if (env <= 0.02) return;

		ctx.save();
		ctx.beginPath();
		ctx.rect(0, t.clipY, this.viewW, Math.max(0, this.viewH - t.clipY));
		ctx.clip();

		const pts = t.trail;
		const head = pts[pts.length - 1];
		const tail = pts[0];

		// Soft down-right refractive shadow ribbon
		const grad = ctx.createLinearGradient(tail.x, tail.y, head.x, head.y);
		grad.addColorStop(0, 'rgba(130, 134, 138, 0)');
		grad.addColorStop(0.55, `rgba(128, 132, 136, ${(0.12 * env).toFixed(3)})`);
		grad.addColorStop(1, `rgba(116, 120, 126, ${(0.22 * env).toFixed(3)})`);

		ctx.strokeStyle = grad;
		ctx.lineCap = 'round';
		ctx.lineJoin = 'round';
		ctx.lineWidth = Math.max(3, head.w * 0.95);
		ctx.beginPath();
		ctx.moveTo(pts[0].x + 2.2, pts[0].y + 2.8);
		for (let i = 1; i < pts.length; i++) {
			ctx.lineTo(pts[i].x + 2.2, pts[i].y + 2.8);
		}
		ctx.stroke();

		// Subtle leading liquid tongue meniscus absorption
		const headR = Math.max(3.5, head.w * 0.65);
		const headGrad = ctx.createRadialGradient(head.x + 1.5, head.y + 2.0, 0.5, head.x + 1.5, head.y + 2.0, headR);
		headGrad.addColorStop(0, `rgba(148, 152, 156, ${(0.08 * env).toFixed(3)})`);
		headGrad.addColorStop(0.7, `rgba(118, 122, 128, ${(0.2 * env).toFixed(3)})`);
		headGrad.addColorStop(1, 'rgba(118, 122, 128, 0)');
		ctx.fillStyle = headGrad;
		ctx.beginPath();
		ctx.ellipse(head.x + 1.5, head.y + 2.0, headR * 0.85, headR * 1.35, 0, 0, Math.PI * 2);
		ctx.fill();

		ctx.restore();
	}

	private drawTongueSheen(ctx: CanvasRenderingContext2D, t: LiquidTongue): void {
		const prog = clamp(t.elapsed / t.duration, 0, 1);
		const env = smoothstep(prog / 0.14) * (1 - smoothstep((prog - 0.56) / 0.44));
		if (env <= 0.02) return;

		ctx.save();
		ctx.beginPath();
		ctx.rect(0, t.clipY, this.viewW, Math.max(0, this.viewH - t.clipY));
		ctx.clip();

		const pts = t.trail;
		const head = pts[pts.length - 1];
		const tail = pts[0];

		// Upper-left grazing skylight highlight ribbon running subtly along the left crest (never a bright white stripe!)
		const specGrad = ctx.createLinearGradient(tail.x, tail.y, head.x, head.y);
		specGrad.addColorStop(0, 'rgba(255, 253, 246, 0)');
		specGrad.addColorStop(0.55, `rgba(255, 253, 246, ${(0.14 * env).toFixed(3)})`);
		specGrad.addColorStop(1, `rgba(255, 254, 248, ${(0.28 * env).toFixed(3)})`);

		ctx.strokeStyle = specGrad;
		ctx.lineCap = 'round';
		ctx.lineJoin = 'round';
		ctx.lineWidth = Math.max(1.2, head.w * 0.22);
		ctx.beginPath();
		ctx.moveTo(pts[0].x - head.w * 0.24, pts[0].y - 1.0);
		for (let i = 1; i < pts.length; i++) {
			const prev = pts[i - 1];
			const curr = pts[i];
			const mx = (prev.x + curr.x) * 0.5 - curr.w * 0.24;
			const my = (prev.y + curr.y) * 0.5 - 1.0;
			ctx.quadraticCurveTo(prev.x - prev.w * 0.24, prev.y - 1.0, mx, my);
		}
		ctx.stroke();

		// Focused warm refracted caustic inside lower-right of the shearing liquid tongue front
		const causticR = Math.max(2.4, head.w * 0.46);
		const cGrad = ctx.createRadialGradient(
			head.x + head.w * 0.18,
			head.y + head.w * 0.22,
			0.3,
			head.x + head.w * 0.18,
			head.y + head.w * 0.22,
			causticR
		);
		cGrad.addColorStop(0, `rgba(255, 252, 240, ${(0.34 * env).toFixed(3)})`);
		cGrad.addColorStop(1, 'rgba(255, 252, 240, 0)');
		ctx.fillStyle = cGrad;
		ctx.beginPath();
		ctx.arc(head.x + head.w * 0.18, head.y + head.w * 0.22, causticR, 0, Math.PI * 2);
		ctx.fill();

		ctx.restore();
	}

	private drawRivuletShade(ctx: CanvasRenderingContext2D, rv: VerticalRivulet): void {
		const prog = clamp(rv.elapsed / rv.duration, 0, 1);
		const env = smoothstep(prog / 0.12) * (1 - smoothstep((prog - 0.58) / 0.42));
		if (env <= 0.02) return;

		ctx.save();
		ctx.beginPath();
		ctx.rect(0, rv.clipY, this.viewW, Math.max(0, this.viewH - rv.clipY));
		ctx.clip();

		const pts = rv.trail;
		const head = pts[pts.length - 1];
		const tail = pts[0];
		const grad = ctx.createLinearGradient(tail.x, tail.y, head.x, head.y);
		grad.addColorStop(0, 'rgba(124, 128, 132, 0)');
		grad.addColorStop(1, `rgba(116, 120, 126, ${(0.18 * env).toFixed(3)})`);

		ctx.strokeStyle = grad;
		ctx.lineWidth = rv.width * 1.15;
		ctx.lineCap = 'round';
		ctx.beginPath();
		ctx.moveTo(pts[0].x + 1.1, pts[0].y + 1.4);
		for (let i = 1; i < pts.length; i++) {
			ctx.lineTo(pts[i].x + 1.1, pts[i].y + 1.4);
		}
		ctx.stroke();
		ctx.restore();
	}

	private drawRivuletSheen(ctx: CanvasRenderingContext2D, rv: VerticalRivulet): void {
		const prog = clamp(rv.elapsed / rv.duration, 0, 1);
		const env = smoothstep(prog / 0.12) * (1 - smoothstep((prog - 0.56) / 0.44));
		if (env <= 0.02) return;

		ctx.save();
		ctx.beginPath();
		ctx.rect(0, rv.clipY, this.viewW, Math.max(0, this.viewH - rv.clipY));
		ctx.clip();

		const pts = rv.trail;
		const head = pts[pts.length - 1];
		const tail = pts[0];
		const grad = ctx.createLinearGradient(tail.x, tail.y, head.x, head.y);
		grad.addColorStop(0, 'rgba(255, 253, 246, 0)');
		grad.addColorStop(0.65, `rgba(255, 253, 246, ${(0.16 * env).toFixed(3)})`);
		grad.addColorStop(1, `rgba(255, 254, 249, ${(0.3 * env).toFixed(3)})`);

		ctx.strokeStyle = grad;
		ctx.lineWidth = Math.max(0.75, rv.width * 0.48);
		ctx.lineCap = 'round';
		ctx.beginPath();
		ctx.moveTo(pts[0].x - 0.45, pts[0].y - 0.4);
		for (let i = 1; i < pts.length; i++) {
			const prev = pts[i - 1];
			const curr = pts[i];
			ctx.quadraticCurveTo(prev.x - 0.45, prev.y - 0.4, (prev.x + curr.x) * 0.5 - 0.45, (prev.y + curr.y) * 0.5 - 0.4);
		}
		ctx.stroke();
		ctx.restore();
	}

	/**
	 * Hydrophobic 2-5px optical micro-bead — Pass 1 (Multiply shadeCanvas):
	 * Subtle +1px/+1.5px down-right soft contact shadow + whisper refractive meniscus rim absorption.
	 * ZERO dark vector outline stroke, ZERO clipart sprite!
	 */
	private drawMicroBeadShade(ctx: CanvasRenderingContext2D, b: MicroBead, vx: number, vy: number): void {
		const a = clamp(b.alpha, 0, 1);
		if (a < 0.04) return;
		const r = b.radius;
		const stretch = b.caughtOnLip ? 1.18 : 1.06 + clamp(b.vy * 0.003, 0, 0.28);
		const rx = r;
		const ry = r * stretch;

		// 1. Soft directional down-right contact shadow (+1.0px..+1.5px matching upper-left skylight)
		const shX = vx + clamp(r * 0.62, 0.9, 1.45);
		const shY = vy + clamp(r * 0.88, 1.15, 1.85);
		const shRad = Math.max(rx, ry) * 1.38;
		const shGrad = ctx.createRadialGradient(shX, shY, r * 0.15, shX, shY, shRad);
		shGrad.addColorStop(0, `rgba(42, 38, 34, ${(0.3 * a).toFixed(3)})`);
		shGrad.addColorStop(0.6, `rgba(54, 50, 45, ${(0.14 * a).toFixed(3)})`);
		shGrad.addColorStop(1, 'rgba(54, 50, 45, 0)');
		ctx.fillStyle = shGrad;
		ctx.beginPath();
		ctx.ellipse(shX, shY, rx * 1.24, ry * 1.22, 0, 0, Math.PI * 2);
		ctx.fill();

		// 2. Subtle refractive hemispherical edge darkening (transparent core, gentle upper-left meniscus shade)
		const bodyGrad = ctx.createRadialGradient(
			vx + rx * 0.22,
			vy + ry * 0.25,
			r * 0.15,
			vx,
			vy,
			Math.max(rx, ry) * 1.05
		);
		if (b.tintAlpha > 0.03) {
			const tr = Math.round(b.tintR);
			const tg = Math.round(b.tintG);
			const tb = Math.round(b.tintB);
			bodyGrad.addColorStop(0, `rgba(${tr}, ${tg}, ${tb}, ${(b.tintAlpha * a * 0.28).toFixed(3)})`);
			bodyGrad.addColorStop(0.74, `rgba(${tr}, ${tg}, ${tb}, ${(b.tintAlpha * a * 0.52).toFixed(3)})`);
			bodyGrad.addColorStop(1, `rgba(72, 68, 64, ${(0.22 * a).toFixed(3)})`);
		} else {
			bodyGrad.addColorStop(0, 'rgba(130, 134, 138, 0)');
			bodyGrad.addColorStop(0.76, `rgba(110, 114, 118, ${(0.08 * a).toFixed(3)})`);
			bodyGrad.addColorStop(1, `rgba(76, 80, 84, ${(0.22 * a).toFixed(3)})`);
		}
		ctx.fillStyle = bodyGrad;
		ctx.beginPath();
		ctx.ellipse(vx, vy, rx, ry, 0, 0, Math.PI * 2);
		ctx.fill();
	}

	/**
	 * Hydrophobic 2-5px optical micro-bead — Pass 2 (Screen sheenCanvas):
	 * Warm bright refracted caustic focused inside the lower-right belly + 1px upper-left skylight pinpoint.
	 * ZERO cartoon white oval!
	 */
	private drawMicroBeadSheen(ctx: CanvasRenderingContext2D, b: MicroBead, vx: number, vy: number): void {
		const a = clamp(b.alpha, 0, 1);
		if (a < 0.04) return;
		const r = b.radius;
		const stretch = b.caughtOnLip ? 1.18 : 1.06 + clamp(b.vy * 0.003, 0, 0.28);
		const rx = r;
		const ry = r * stretch;

		// 1. Warm focused refracted caustic inside lower-right belly where upper-left skylight exits lens
		const cX = vx + rx * 0.26;
		const cY = vy + ry * 0.36;
		const cRad = Math.max(0.95, r * 0.68);
		const cGrad = ctx.createRadialGradient(cX, cY, 0.1, cX, cY, cRad);
		const causticBoost = b.surface === 'photo' ? 0.78 : 0.56;
		cGrad.addColorStop(0, `rgba(255, 249, 232, ${(causticBoost * a).toFixed(3)})`);
		cGrad.addColorStop(0.55, `rgba(255, 245, 224, ${(causticBoost * 0.42 * a).toFixed(3)})`);
		cGrad.addColorStop(1, 'rgba(255, 245, 224, 0)');
		ctx.fillStyle = cGrad;
		ctx.beginPath();
		ctx.arc(cX, cY, cRad, 0, Math.PI * 2);
		ctx.fill();

		// 2. Crisp ~1px upper-left skylight specular pinpoint on the curved upper-left rim
		const pX = vx - rx * 0.36;
		const pY = vy - ry * 0.36;
		const pRad = clamp(r * 0.34, 0.5, 0.85);
		ctx.fillStyle = `rgba(255, 254, 250, ${(0.92 * a).toFixed(3)})`;
		ctx.beginPath();
		ctx.arc(pX, pY, pRad, 0, Math.PI * 2);
		ctx.fill();
	}
}
