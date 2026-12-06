export interface WetSpot {
	id: number;
	x: number; // document X
	y: number; // document Y
	radius: number;
}

interface PourCascade {
	originX: number; // client X directly beneath the top-bar "Wash" button
	originY: number; // client Y directly below sticky header
	elapsed: number;
	pourDuration: number;
	frontY: number;
	tailY: number;
	frontVy: number;
	tailVy: number;
	seed: number;
	lastDropSpawnAt: number;
	lastKnockAt: number;
}

interface SplashDrop {
	x: number;
	y: number;
	vx: number;
	vy: number;
	radius: number;
	life: number;
	maxLife: number;
}

interface SurfaceBead {
	x: number; // client X
	y: number; // document Y (scroll-locked to the wet sheet!)
	radius: number;
	vy: number; // slow trickling rivulet speed (decays to 0 as bead clings)
	trailY: number; // starting Y of shiny rivulet streak
	alpha: number;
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

const GRID_W = 112;
const GRID_H = 72;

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
 * Physical "Wash" liquid cascade + whole-sheet archival wet-paper & 3D cockle engine.
 *
 * Clicking "Wash" in the top header:
 * 1. Pours an actual visible translucent liquid waterfall sheet straight down from
 *    under the "Wash" button, complete with rushing caustic ribbons, foamy splash crest,
 *    and gravity-driven glistening droplets splashing outward across the monograph.
 * 2. The advancing liquid curtain wets the cotton-rag paper live in its wake—darkening
 *    museum alabaster with jagged capillary tide-lines and swelling into normal-mapped
 *    3D cockled wrinkles, while glossy surface beads & slow rivulets cling to the sheet.
 * 3. Tiny articulated helpers rush out with blotting towels to physically dry every
 *    wet zone and wipe away every lingering surface bead right behind their hands.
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

	private readonly shadeBuf: HTMLCanvasElement;
	private readonly sheenBuf: HTMLCanvasElement;
	private readonly shadeBufCtx: CanvasRenderingContext2D | null;
	private readonly sheenBufCtx: CanvasRenderingContext2D | null;
	private readonly shadeImg: ImageData | null;
	private readonly sheenImg: ImageData | null;

	private readonly wetness = new Float32Array(GRID_W * GRID_H);
	private readonly cockle = new Float32Array(GRID_W * GRID_H);
	private readonly fiberNoise = new Float32Array(GRID_W * GRID_H);
	private readonly baseRipple = new Float32Array(GRID_W * GRID_H);
	private readonly heightField = new Float32Array(GRID_W * GRID_H);

	private cascades: PourCascade[] = [];
	private splashDrops: SplashDrop[] = [];
	private surfaceBeads: SurfaceBead[] = [];
	private dryWisps: DryWisp[] = [];
	private wetSpots: WetSpot[] = [];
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

	constructor(
		shadeCanvas: HTMLCanvasElement,
		sheenCanvas: HTMLCanvasElement,
		onWetChange?: (wetness01: number) => void,
		onSplashImpact?: (clientX: number, clientY: number, vx: number, vy: number) => void
	) {
		this.shadeCanvas = shadeCanvas;
		this.sheenCanvas = sheenCanvas;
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
	}

	public hasWater(): boolean {
		return (
			this.active &&
			(this.cascades.length > 0 ||
				this.wetSpots.length > 0 ||
				this.surfaceBeads.length > 0 ||
				this.getMaxWetness() > 0.04)
		);
	}

	public isPouring(): boolean {
		return this.cascades.length > 0;
	}

	public getAverageWetness(): number {
		return this.lastAvgWet;
	}

	public getMaxWetness(): number {
		let m = 0;
		for (let i = 0; i < this.wetness.length; i++) {
			if (this.wetness[i] > m) m = this.wetness[i];
		}
		return m;
	}

	/**
	 * Dump a visible physical liquid cascade straight down from the top header ("Wash"),
	 * splashing glossy droplets outward and soaking/wrinkling the cotton-rag sheet in its wake!
	 */
	public pourFromTop(originClientX?: number, originClientY?: number, reducedMotion = false): void {
		this.configureCanvases();
		if (!this.active) {
			this.anchorScrollY = window.scrollY;
			this.precomputePaperFields((Date.now() ^ 0x5f3759df) >>> 0);
		}

		const ox =
			originClientX !== undefined && this.viewW > 0
				? Math.max(40, Math.min(this.viewW - 40, originClientX))
				: this.viewW * 0.82;
		const oy = originClientY !== undefined ? Math.max(48, Math.min(100, originClientY)) : 70;

		this.active = true;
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

		this.cascades.push({
			originX: ox,
			originY: oy,
			elapsed: 0,
			pourDuration: 0.56,
			frontY: oy,
			tailY: oy,
			frontVy: 560,
			tailVy: 0,
			seed: (Date.now() ^ Math.floor(ox * 17)) >>> 0,
			lastDropSpawnAt: 0,
			lastKnockAt: 0,
		});

		// Immediate burst of shiny droplets bursting outward right beneath "Wash"
		for (let i = 0; i < 14; i++) {
			const spread = (Math.random() - 0.52) * 520;
			this.splashDrops.push({
				x: ox + (Math.random() - 0.5) * 44,
				y: oy + Math.random() * 14,
				vx: spread,
				vy: 140 + Math.random() * 340,
				radius: 2.2 + Math.random() * 3.8,
				life: 0.65 + Math.random() * 0.55,
				maxLife: 1.2,
			});
		}

		this.gridDirty = true;
		this.wake();
	}

	public getWetSpots(): WetSpot[] {
		if (this.wetSpots.length === 0 && this.getMaxWetness() > 0.08) {
			this.rebuildWetSpots();
		}
		return this.wetSpots.map((s) => ({ ...s }));
	}

	public removeWetSpot(id: number): void {
		const idx = this.wetSpots.findIndex((s) => s.id === id);
		if (idx !== -1) {
			this.wetSpots.splice(idx, 1);
		}
		if (this.wetSpots.length === 0 && this.cascades.length === 0) {
			this.checkIfCompletelyDry();
		}
	}

	/**
	 * Physically blot & dry the soaked sheet AND wipe away lingering surface water beads
	 * directly beneath a helper's moving towel.
	 */
	public mopAt(pageX: number, pageY: number, radiusPx = 92): void {
		if (!this.active || this.viewW <= 0 || this.viewH <= 0) return;
		const clientX = pageX - window.scrollX;
		const clientY = pageY - this.anchorScrollY;

		const uCenter = clientX / this.viewW;
		const vCenter = clientY / this.viewH;
		const rx = radiusPx / this.viewW;
		const ry = radiusPx / this.viewH;

		const gxMin = Math.max(0, Math.floor((uCenter - rx) * (GRID_W - 1)));
		const gxMax = Math.min(GRID_W - 1, Math.ceil((uCenter + rx) * (GRID_W - 1)));
		const gyMin = Math.max(0, Math.floor((vCenter - ry) * (GRID_H - 1)));
		const gyMax = Math.min(GRID_H - 1, Math.ceil((vCenter + ry) * (GRID_H - 1)));

		let driedAny = false;
		for (let gy = gyMin; gy <= gyMax; gy++) {
			const dy = (gy / (GRID_H - 1) - vCenter) / ry;
			const dy2 = dy * dy;
			if (dy2 >= 1) continue;
			for (let gx = gxMin; gx <= gxMax; gx++) {
				const dx = (gx / (GRID_W - 1) - uCenter) / rx;
				const d2 = dx * dx + dy2;
				if (d2 >= 1) continue;
				const idx = gy * GRID_W + gx;
				if (this.wetness[idx] <= 0.001 && this.cockle[idx] <= 0.001) continue;

				const falloff = smoothstep(1 - Math.sqrt(d2));
				this.wetness[idx] = Math.max(0, this.wetness[idx] - falloff * 0.58);
				this.cockle[idx] = Math.max(0, this.cockle[idx] - falloff * 0.42);
				if (this.wetness[idx] < 0.03) this.wetness[idx] = 0;
				driedAny = true;
			}
		}

		// Physically blot away any glistening surface beads caught under the helper's towel!
		for (let i = this.surfaceBeads.length - 1; i >= 0; i--) {
			const b = this.surfaceBeads[i];
			const dist = Math.hypot(b.x - clientX, b.y - pageY);
			if (dist < radiusPx * 0.95) {
				b.alpha -= 0.48;
				b.radius *= 0.72;
				if (b.alpha <= 0.06 || b.radius < 1.2) {
					this.surfaceBeads.splice(i, 1);
				}
				driedAny = true;
			}
		}

		if (driedAny) {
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

	public mopSegment(x0: number, y0: number, x1: number, y1: number, radiusPx = 92): void {
		const dist = Math.hypot(x1 - x0, y1 - y0);
		const steps = Math.max(1, Math.min(6, Math.ceil(dist / 26)));
		for (let i = 1; i <= steps; i++) {
			const t = i / steps;
			this.mopAt(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, radiusPx);
		}
	}

	public clearImmediate(): void {
		this.wetness.fill(0);
		this.cockle.fill(0);
		this.cascades = [];
		this.splashDrops = [];
		this.surfaceBeads = [];
		this.dryWisps = [];
		this.wetSpots = [];
		this.active = false;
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

	/** Compute the left & right X edges of the pouring waterfall fan at vertical position clientY */
	private getCascadeSpanAtY(c: PourCascade, y: number): { left: number; right: number } {
		const fall = Math.max(0, y - c.originY);
		const frac = Math.min(1, fall / Math.max(240, this.viewH * 0.72));
		// Starts as a focused spout right under "Wash" (~64px wide), fans swiftly across the entire sheet!
		const fanEase = 1 - Math.pow(1 - frac, 2.2);
		const leftEdge = c.originX - 32 - fanEase * (c.originX + 48);
		const rightEdge = c.originX + 32 + fanEase * (this.viewW - c.originX + 48);
		return { left: leftEdge, right: rightEdge };
	}

	private getWaveFrontAtX(c: PourCascade, x: number): number {
		const u = x / Math.max(1, this.viewW);
		const distFromSpout = Math.abs(x - c.originX) / Math.max(1, this.viewW);
		// Center of spout races slightly ahead of outer splash wings, with organic liquid fingers
		const archLag = distFromSpout * 140;
		const fingers =
			Math.sin(u * 19 + c.elapsed * 9 + c.seed) * 24 +
			Math.cos(u * 37 - c.elapsed * 13) * 12;
		return c.frontY - archLag + fingers;
	}

	private rebuildWetSpots(): void {
		this.wetSpots = [];
		const cols = this.viewW <= 768 ? 3 : 5;
		const rows = 3;
		const sx = window.scrollX;

		for (let r = 0; r < rows; r++) {
			const gyStart = Math.floor((r * GRID_H) / rows);
			const gyEnd = Math.floor(((r + 1) * GRID_H) / rows);
			for (let c = 0; c < cols; c++) {
				const gxStart = Math.floor((c * GRID_W) / cols);
				const gxEnd = Math.floor(((c + 1) * GRID_W) / cols);

				let maxLocal = 0;
				let weightSum = 0;
				let sumX = 0;
				let sumY = 0;
				for (let gy = gyStart; gy < gyEnd; gy++) {
					for (let gx = gxStart; gx < gxEnd; gx++) {
						const val = this.wetness[gy * GRID_W + gx];
						if (val > maxLocal) maxLocal = val;
						if (val > 0.12) {
							weightSum += val;
							sumX += (gx / (GRID_W - 1)) * this.viewW * val;
							sumY += (gy / (GRID_H - 1)) * this.viewH * val;
						}
					}
				}
				if (maxLocal > 0.16 && weightSum > 0) {
					const docX = sx + sumX / weightSum;
					const docY = this.anchorScrollY + sumY / weightSum;
					const cellW = this.viewW / cols;
					const cellH = this.viewH / rows;
					this.wetSpots.push({
						id: this.nextSpotId++,
						x: Math.max(24, Math.min(this.viewW - 24, docX)),
						y: Math.max(88, docY),
						radius: Math.max(120, Math.max(cellW, cellH) * 0.72),
					});
				}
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

		// 1. Step physical pouring water cascades — wetting cotton paper live in their wake!
		if (this.cascades.length > 0) {
			stillAnimating = true;
			for (let i = this.cascades.length - 1; i >= 0; i--) {
				const c = this.cascades[i];
				c.elapsed += dt;
				c.frontVy += 1950 * dt;
				c.frontY += c.frontVy * dt;

				if (c.elapsed > c.pourDuration) {
					c.tailVy += 2100 * dt;
					c.tailY += c.tailVy * dt;
				}

				// Wet grid cells directly wherever the rushing liquid sheet covers them!
				const yTop = Math.max(c.originY - 12, c.tailY - 30);
				const yBot = Math.min(this.viewH + 30, c.frontY + 24);
				const gyStart = Math.max(0, Math.floor((yTop / Math.max(1, this.viewH)) * (GRID_H - 1)));
				const gyEnd = Math.min(GRID_H - 1, Math.ceil((yBot / Math.max(1, this.viewH)) * (GRID_H - 1)));

				for (let gy = gyStart; gy <= gyEnd; gy++) {
					const py = (gy / (GRID_H - 1)) * this.viewH;
					const span = this.getCascadeSpanAtY(c, py);
					const gxStart = Math.max(0, Math.floor((span.left / Math.max(1, this.viewW)) * (GRID_W - 1)) - 5);
					const gxEnd = Math.min(GRID_W - 1, Math.ceil((span.right / Math.max(1, this.viewW)) * (GRID_W - 1)) + 5);
					for (let gx = gxStart; gx <= gxEnd; gx++) {
						const px = (gx / (GRID_W - 1)) * this.viewW;
						const localFront = this.getWaveFrontAtX(c, px);
						const idx = gy * GRID_W + gx;
						const ragJitter = (this.fiberNoise[idx] - 0.5) * 76;
						if (py <= localFront + ragJitter && py >= c.originY - 8) {
							const edgeDist = Math.min(px - span.left, span.right - px);
							const edgeSoft = smoothstep((edgeDist + 42 + ragJitter * 1.35) / 156);
							if (edgeSoft <= 0.002) continue;
							const targetW = (0.78 + this.fiberNoise[idx] * 0.2) * edgeSoft;
							if (targetW > this.wetness[idx]) {
								this.wetness[idx] += (targetW - this.wetness[idx]) * Math.min(1, dt * 13);
							}
						}
					}
				}
				this.gridDirty = true;

				// Spawn glistening splashing droplets along the advancing wave crest
				if (c.frontY < this.viewH + 60 && c.elapsed - c.lastDropSpawnAt > 0.028) {
					c.lastDropSpawnAt = c.elapsed;
					const span = this.getCascadeSpanAtY(c, Math.min(this.viewH, c.frontY));
					for (let k = 0; k < 3; k++) {
						const sx = Math.max(
							12,
							Math.min(this.viewW - 12, span.left + Math.random() * (span.right - span.left))
						);
						const sy = Math.max(c.originY, this.getWaveFrontAtX(c, sx));
						if (sy > this.viewH) continue;
						this.splashDrops.push({
							x: sx,
							y: sy,
							vx: (sx < c.originX ? -1 : 1) * (50 + Math.random() * 210) + (Math.random() - 0.5) * 120,
							vy: -60 + Math.random() * 280,
							radius: 2.0 + Math.random() * 3.6,
							life: 0.45 + Math.random() * 0.45,
							maxLife: 0.9,
						});
					}
				}

				// Lightly jostle a couple hero words as the waterfall crashes across them
				if (this.onSplashImpact && c.frontY > 110 && c.frontY < 320 && c.elapsed - c.lastKnockAt > 0.14) {
					c.lastKnockAt = c.elapsed;
					const span = this.getCascadeSpanAtY(c, c.frontY);
					const hitX = Math.max(80, Math.min(this.viewW - 80, span.left + Math.random() * (span.right - span.left)));
					this.onSplashImpact(hitX, c.frontY - 24, (hitX < c.originX ? -1 : 1) * 160, 290);
				}

				// Deposit clinging glossy surface beads & slow trickling rivulets behind the tail
				if (c.elapsed > c.pourDuration && c.tailY < this.viewH && this.surfaceBeads.length < 24 && Math.random() < 0.48) {
					const span = this.getCascadeSpanAtY(c, Math.max(c.originY + 20, c.tailY));
					const bx = Math.max(24, Math.min(this.viewW - 24, span.left + Math.random() * (span.right - span.left)));
					const by = Math.max(c.originY + 18, c.tailY + (Math.random() - 0.3) * 65);
					if (by < this.viewH - 40) {
						const docY = by + this.anchorScrollY;
						this.surfaceBeads.push({
							x: bx,
							y: docY,
							radius: 3.0 + Math.random() * 4.8,
							vy: Math.random() < 0.55 ? 24 + Math.random() * 38 : 0,
							trailY: docY,
							alpha: 0.85,
						});
					}
				}

				if (c.tailY > this.viewH + 160) {
					this.cascades.splice(i, 1);
					if (this.cascades.length === 0) {
						this.rebuildWetSpots();
					}
				}
			}
		}

		// 2. Step flying splashing droplets under gravity
		if (this.splashDrops.length > 0) {
			stillAnimating = true;
			for (let i = this.splashDrops.length - 1; i >= 0; i--) {
				const d = this.splashDrops[i];
				d.life -= dt;
				d.vy += 1550 * dt;
				d.x += d.vx * dt;
				d.y += d.vy * dt;
				if (d.life <= 0 || d.y > this.viewH + 40) {
					this.splashDrops.splice(i, 1);
				}
			}
		}

		// 3. Step slow trickling surface rivulets clinging to the damp wrinkled paper
		if (this.surfaceBeads.length > 0) {
			for (let i = this.surfaceBeads.length - 1; i >= 0; i--) {
				const b = this.surfaceBeads[i];
				if (b.vy > 1.5) {
					stillAnimating = true;
					b.y += b.vy * dt;
					b.vy *= Math.pow(0.955, dt * 60);
					// Wet the tiny rivulet track slightly
					const gx = Math.max(0, Math.min(GRID_W - 1, Math.round((b.x / Math.max(1, this.viewW)) * (GRID_W - 1))));
					const gy = Math.max(
						0,
						Math.min(GRID_H - 1, Math.round(((b.y - this.anchorScrollY) / Math.max(1, this.viewH)) * (GRID_H - 1)))
					);
					const idx = gy * GRID_W + gx;
					if (this.wetness[idx] < 0.55) {
						this.wetness[idx] = Math.min(0.65, this.wetness[idx] + dt * 0.4);
						this.gridDirty = true;
					}
				} else {
					b.vy = 0;
				}
			}
		}

		// 4. Cellulose fiber cockle swelling & relaxing + gentle ambient air-evap for barely-damp traces (< 0.16)
		let maxDelta = 0;
		let sumWet = 0;
		let maxWet = 0;
		let maxCockle = 0;
		for (let i = 0; i < this.wetness.length; i++) {
			let w = this.wetness[i];
			if (this.cascades.length === 0 && w > 0 && w < 0.16) {
				const prevW = w;
				w = Math.max(0, w - dt * 0.24);
				this.wetness[i] = w;
				const dw = Math.abs(prevW - w);
				if (dw > maxDelta) maxDelta = dw;
			}
			const targetC = w > 0.04 ? smoothstep((w - 0.04) / 0.62) : 0;
			const c = this.cockle[i];
			const rate = targetC > c ? 2.5 : 5.4;
			const nextC = c + (targetC - c) * Math.min(1, dt * rate);
			const diff = Math.abs(nextC - c);
			if (diff > maxDelta) maxDelta = diff;
			this.cockle[i] = nextC < 0.004 && w < 0.01 ? 0 : nextC;

			sumWet += w;
			if (w > maxWet) maxWet = w;
			if (this.cockle[i] > maxCockle) maxCockle = this.cockle[i];
		}

		if (maxDelta > 0.0012) {
			stillAnimating = true;
			this.gridDirty = true;
		}

		// Fade any orphaned tiny beads once the whole sheet is completely dry
		if (this.cascades.length === 0 && maxWet < 0.04 && this.surfaceBeads.length > 0) {
			stillAnimating = true;
			for (let i = this.surfaceBeads.length - 1; i >= 0; i--) {
				this.surfaceBeads[i].alpha -= dt * 1.8;
				if (this.surfaceBeads[i].alpha <= 0) this.surfaceBeads.splice(i, 1);
			}
		}

		// 5. Step subtle evaporating dry wisps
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

	private updatePaperBuffers(): void {
		if (!this.shadeBufCtx || !this.sheenBufCtx || !this.shadeImg || !this.sheenImg) return;

		for (let i = 0; i < this.heightField.length; i++) {
			this.heightField[i] = this.baseRipple[i] * this.cockle[i];
		}

		const sData = this.shadeImg.data;
		const hData = this.sheenImg.data;

		for (let gy = 0; gy < GRID_H; gy++) {
			const ym = Math.max(0, gy - 1);
			const yp = Math.min(GRID_H - 1, gy + 1);
			for (let gx = 0; gx < GRID_W; gx++) {
				const xm = Math.max(0, gx - 1);
				const xp = Math.min(GRID_W - 1, gx + 1);
				const idx = gy * GRID_W + gx;
				const p = idx * 4;

				const w = this.wetness[idx];
				const c = this.cockle[idx];
				if (w <= 0.004 && c <= 0.004) {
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

				const dhx = (this.heightField[gy * GRID_W + xp] - this.heightField[gy * GRID_W + xm]) * 2.85;
				const dhy = (this.heightField[yp * GRID_W + gx] - this.heightField[ym * GRID_W + gx]) * 2.85;
				const lightDot = -(dhx * 0.72 + dhy * 0.56);

				const rag = this.fiberNoise[idx];
				const dampCore = smoothstep(w / 0.72) * (0.14 + rag * 0.05);
				const tideBand = Math.exp(-Math.pow((w - 0.24) / 0.12, 2)) * (0.11 + rag * 0.06);
				const valleyShade = lightDot < 0 ? Math.min(0.32, -lightDot * 0.36) * c : 0;
				const totalDarken = Math.min(0.46, dampCore + tideBand + valleyShade);

				sData[p] = Math.round(255 * (1 - totalDarken * 0.94));
				sData[p + 1] = Math.round(255 * (1 - totalDarken * 0.99));
				sData[p + 2] = Math.round(255 * (1 - totalDarken * 1.12));
				sData[p + 3] = Math.round(Math.min(255, smoothstep(Math.max(w, c) / 0.14) * 255));

				const ridgeSpec = lightDot > 0.05 ? Math.min(1, (lightDot - 0.05) * 0.48) * c : 0;
				const glossAlpha = Math.min(0.22, ridgeSpec * 0.2 + (w > 0.45 ? Math.max(0, lightDot) * 0.06 : 0));

				hData[p] = 255;
				hData[p + 1] = 252;
				hData[p + 2] = 244;
				hData[p + 3] = Math.round(glossAlpha * 255);
			}
		}

		this.shadeBufCtx.putImageData(this.shadeImg, 0, 0);
		this.sheenBufCtx.putImageData(this.sheenImg, 0, 0);
	}

	private renderCanvases(): void {
		if (!this.shadeCtx || !this.sheenCtx) return;

		const scrollOffset = this.anchorScrollY - window.scrollY;

		// 1. Multiply canvas: soaked cotton-rag darkening + tide-lines + 3D wrinkle valleys
		this.shadeCtx.save();
		this.shadeCtx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
		this.shadeCtx.clearRect(0, 0, this.viewW, this.viewH);
		this.shadeCtx.imageSmoothingEnabled = true;
		this.shadeCtx.imageSmoothingQuality = 'high';
		this.shadeCtx.drawImage(this.shadeBuf, 0, scrollOffset, this.viewW, this.viewH);
		this.shadeCtx.restore();

		// 2. Sheen & Physical Liquid canvas: sunlit wrinkle crests + pouring waterfall + droplets + clinging beads
		const ctx = this.sheenCtx;
		ctx.save();
		ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
		ctx.clearRect(0, 0, this.viewW, this.viewH);
		ctx.imageSmoothingEnabled = true;
		ctx.imageSmoothingQuality = 'high';
		ctx.drawImage(this.sheenBuf, 0, scrollOffset, this.viewW, this.viewH);

		// Render lingering glossy surface water beads & slow trickling rivulets
		for (const b of this.surfaceBeads) {
			const cy = b.y - window.scrollY;
			if (cy < -30 || cy > this.viewH + 30) continue;
			const startY = b.trailY - window.scrollY;
			if (cy - startY > 4) {
				// Shiny micro-rivulet track behind trickling bead
				const trailGrad = ctx.createLinearGradient(b.x, startY, b.x, cy);
				trailGrad.addColorStop(0, 'rgba(255, 255, 255, 0)');
				trailGrad.addColorStop(1, `rgba(255, 255, 255, ${(0.34 * b.alpha).toFixed(3)})`);
				ctx.strokeStyle = trailGrad;
				ctx.lineWidth = Math.max(1.2, b.radius * 0.45);
				ctx.lineCap = 'round';
				ctx.beginPath();
				ctx.moveTo(b.x, startY);
				ctx.lineTo(b.x, cy);
				ctx.stroke();
			}
			this.drawWaterBead(ctx, b.x, cy, b.radius, b.alpha, b.vy > 8 ? 1.28 : 1.0);
		}

		// Render active physical pouring liquid cascades gushing from under the "Wash" button!
		for (const c of this.cascades) {
			this.drawPourCascade(ctx, c);
		}

		// Render flying splashing droplets
		for (const d of this.splashDrops) {
			const alpha = Math.min(0.92, (d.life / d.maxLife) * 1.35);
			const speed = Math.hypot(d.vx, d.vy);
			const angle = Math.atan2(d.vy, d.vx) - Math.PI * 0.5;
			ctx.save();
			ctx.translate(d.x, d.y);
			ctx.rotate(angle);
			const stretch = 1 + Math.min(0.9, speed / 950);
			this.drawWaterBead(ctx, 0, 0, d.radius, alpha, stretch);
			ctx.restore();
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

	/** Traces a smooth midpoint-quadratic curve through a list of 2D points */
	private traceSmoothCurve(
		ctx: CanvasRenderingContext2D,
		pts: Array<{ x: number; y: number }>,
		moveFirst: boolean,
		offsetY = 0
	): void {
		if (pts.length === 0) return;
		if (moveFirst) {
			ctx.moveTo(pts[0].x, pts[0].y + offsetY);
		} else {
			ctx.lineTo(pts[0].x, pts[0].y + offsetY);
		}
		if (pts.length === 1) return;
		for (let i = 1; i < pts.length - 1; i++) {
			const midX = (pts[i].x + pts[i + 1].x) * 0.5;
			const midY = (pts[i].y + pts[i + 1].y) * 0.5 + offsetY;
			ctx.quadraticCurveTo(pts[i].x, pts[i].y + offsetY, midX, midY);
		}
		const last = pts[pts.length - 1];
		ctx.lineTo(last.x, last.y + offsetY);
	}

	/**
	 * Renders a realistic translucent glassy pouring liquid sheet fanning down from the
	 * top header "Wash" button, with soft refractive flow bands and a glossy splash crest.
	 */
	private drawPourCascade(ctx: CanvasRenderingContext2D, c: PourCascade): void {
		const yTop = Math.max(c.originY, c.tailY);
		const yBotMax = Math.min(this.viewH + 40, c.frontY);
		if (yBotMax <= yTop + 4) return;

		const samples = 32;
		const leftPts: Array<{ x: number; y: number }> = [];
		const rightPts: Array<{ x: number; y: number }> = [];
		const stepsY = 18;

		for (let i = 0; i <= stepsY; i++) {
			const t = i / stepsY;
			const y = yTop + (yBotMax - yTop) * t;
			const span = this.getCascadeSpanAtY(c, y);
			const edgeRipple = Math.sin(y * 0.022 - c.elapsed * 14) * (5 + t * 7);
			leftPts.push({ x: span.left + edgeRipple, y });
			rightPts.push({ x: span.right - edgeRipple, y });
		}

		const botSpan = this.getCascadeSpanAtY(c, yBotMax);
		const crestPts: Array<{ x: number; y: number }> = [];
		for (let i = 0; i <= samples; i++) {
			const u = i / samples;
			const x = botSpan.right + (botSpan.left - botSpan.right) * u;
			const y = Math.max(yTop + 4, Math.min(this.viewH + 60, this.getWaveFrontAtX(c, x)));
			crestPts.push({ x, y });
		}

		const leftReversed = [...leftPts].reverse();

		ctx.save();
		// Clip strictly below sticky header so liquid visibly pours OUT from beneath "Wash"
		ctx.beginPath();
		ctx.rect(0, c.originY, this.viewW, Math.max(0, this.viewH - c.originY));
		ctx.clip();

		// 1. Translucent glassy water sheet body (smooth organic curves)
		ctx.beginPath();
		this.traceSmoothCurve(ctx, rightPts, true);
		this.traceSmoothCurve(ctx, crestPts, false);
		this.traceSmoothCurve(ctx, leftReversed, false);
		ctx.closePath();

		const bodyGrad = ctx.createLinearGradient(c.originX, yTop, c.originX, yBotMax);
		bodyGrad.addColorStop(0, 'rgba(226, 236, 240, 0.44)');
		bodyGrad.addColorStop(0.26, 'rgba(202, 218, 224, 0.22)');
		bodyGrad.addColorStop(0.76, 'rgba(208, 224, 230, 0.25)');
		bodyGrad.addColorStop(1, 'rgba(242, 248, 250, 0.44)');
		ctx.fillStyle = bodyGrad;
		ctx.fill();

		// 2. Soft, wide, feathered caustic light & shadow flow bands inside the liquid sheet
		ctx.save();
		ctx.clip();
		ctx.lineCap = 'round';
		ctx.lineJoin = 'round';
		const bandCount = 8;
		const ribbonSteps = 22;
		for (let r = 0; r < bandCount; r++) {
			const frac = (r + 0.5) / bandCount;
			const phase = r * 1.9 + c.elapsed * (8.5 + (r % 3) * 2.2);
			const pts: Array<{ x: number; y: number }> = [];
			for (let k = 0; k <= ribbonSteps; k++) {
				const fracY = k / ribbonSteps;
				const ky = yTop + (yBotMax - yTop) * fracY;
				const span = this.getCascadeSpanAtY(c, ky);
				const wobble = Math.sin(ky * 0.015 - phase) * (6 + fracY * 14);
				const kx = span.left + (span.right - span.left) * frac + wobble;
				pts.push({ x: kx, y: ky });
			}

			// Wide, soft refractive water-volume depth wave (subtle cool shadow)
			ctx.beginPath();
			this.traceSmoothCurve(ctx, pts, true);
			ctx.strokeStyle = 'rgba(34, 48, 54, 0.075)';
			ctx.lineWidth = 22 + (r % 3) * 10;
			ctx.stroke();

			// Broad feathered liquid specular highlight band (no crisp wireframe lines)
			const highlightPts = pts.map((pt) => ({ x: pt.x - 4, y: pt.y }));
			ctx.beginPath();
			this.traceSmoothCurve(ctx, highlightPts, true);
			ctx.strokeStyle = r % 2 === 0 ? 'rgba(255, 255, 255, 0.22)' : 'rgba(234, 244, 248, 0.16)';
			ctx.lineWidth = r % 2 === 0 ? 11 : 16;
			ctx.stroke();

			// Soft inner glossy shimmer on alternate bands
			if (r % 2 === 0) {
				ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
				ctx.lineWidth = 4.2;
				ctx.stroke();
			}
		}

		// Subtle horizontal translucent surface wave ripples rolling down the sheet
		for (let w = 0; w < 3; w++) {
			const rippleFrac = ((c.elapsed * 1.35 + w * 0.34) % 1);
			const ry = yTop + (yBotMax - yTop) * rippleFrac;
			const rSpan = this.getCascadeSpanAtY(c, ry);
			const rWidth = rSpan.right - rSpan.left;
			if (rWidth < 40) continue;
			const rGrad = ctx.createLinearGradient(rSpan.left, ry, rSpan.right, ry);
			rGrad.addColorStop(0, 'rgba(255, 255, 255, 0)');
			rGrad.addColorStop(0.25, 'rgba(255, 255, 255, 0.18)');
			rGrad.addColorStop(0.5, 'rgba(255, 255, 255, 0.26)');
			rGrad.addColorStop(0.75, 'rgba(255, 255, 255, 0.14)');
			rGrad.addColorStop(1, 'rgba(255, 255, 255, 0)');
			ctx.beginPath();
			ctx.moveTo(rSpan.left, ry);
			ctx.quadraticCurveTo(
				(rSpan.left + rSpan.right) * 0.5,
				ry + 18 + Math.sin(c.elapsed * 9 + w) * 6,
				rSpan.right,
				ry
			);
			ctx.strokeStyle = rGrad;
			ctx.lineWidth = 10;
			ctx.stroke();
		}
		ctx.restore();

		// 3. Soft glossy meniscus along the curved leading splash crest
		ctx.lineCap = 'round';
		ctx.lineJoin = 'round';

		// Soft refractive cast shadow directly underneath the rolling water lip
		ctx.beginPath();
		this.traceSmoothCurve(ctx, crestPts, true, 5);
		ctx.strokeStyle = 'rgba(26, 36, 42, 0.16)';
		ctx.lineWidth = 10;
		ctx.stroke();

		ctx.beginPath();
		this.traceSmoothCurve(ctx, crestPts, true, 3);
		ctx.strokeStyle = 'rgba(28, 40, 46, 0.22)';
		ctx.lineWidth = 4.5;
		ctx.stroke();

		// Translucent rolling liquid cushion
		ctx.beginPath();
		this.traceSmoothCurve(ctx, crestPts, true, 0.5);
		ctx.strokeStyle = 'rgba(236, 245, 248, 0.52)';
		ctx.lineWidth = 6.5;
		ctx.stroke();

		// Crisp wet specular sheen riding the top of the wave lip
		ctx.beginPath();
		this.traceSmoothCurve(ctx, crestPts, true, -0.5);
		ctx.strokeStyle = 'rgba(255, 255, 255, 0.8)';
		ctx.lineWidth = 2.1;
		ctx.stroke();

		// Tiny glossy spray beads hugging the crest for physical liquid texture
		for (let i = 2; i < crestPts.length - 2; i += 3) {
			const pt = crestPts[i];
			const jitter = Math.sin(i * 4.7 + c.elapsed * 12) * 5;
			this.drawWaterBead(ctx, pt.x + jitter, pt.y + 1.5, 2.1 + (i % 3) * 0.85, 0.62, 1.0);
		}

		// 4. Glossy pouring lip right under "Wash" while actively pouring
		if (c.elapsed <= c.pourDuration + 0.08) {
			const lipFade = c.elapsed <= c.pourDuration ? 1 : Math.max(0, 1 - (c.elapsed - c.pourDuration) / 0.08);
			const lipGrad = ctx.createRadialGradient(c.originX, c.originY + 6, 4, c.originX, c.originY + 12, 48);
			lipGrad.addColorStop(0, `rgba(255, 255, 255, ${(0.76 * lipFade).toFixed(3)})`);
			lipGrad.addColorStop(0.52, `rgba(214, 230, 236, ${(0.38 * lipFade).toFixed(3)})`);
			lipGrad.addColorStop(1, 'rgba(214, 230, 236, 0)');
			ctx.fillStyle = lipGrad;
			ctx.beginPath();
			ctx.ellipse(c.originX, c.originY + 8, 46, 15, 0, 0, Math.PI * 2);
			ctx.fill();
		}

		ctx.restore();
	}

	/** Draws a realistic clear lens-like water droplet with cast shadow, dark rim refraction & specular dot */
	private drawWaterBead(
		ctx: CanvasRenderingContext2D,
		x: number,
		y: number,
		r: number,
		alpha: number,
		stretchY = 1.0
	): void {
		const a = Math.max(0, Math.min(1, alpha));
		if (a < 0.02 || r < 0.8) return;

		ctx.save();
		ctx.translate(x, y);
		ctx.scale(1, stretchY);

		// Soft cast shadow offset down-right
		ctx.beginPath();
		ctx.arc(r * 0.34, r * 0.44, r * 0.96, 0, Math.PI * 2);
		ctx.fillStyle = `rgba(20, 26, 28, ${(0.22 * a).toFixed(3)})`;
		ctx.fill();

		// Clear refractive liquid lens interior
		const grad = ctx.createRadialGradient(-r * 0.25, -r * 0.25, r * 0.08, 0, 0, r);
		grad.addColorStop(0, `rgba(255, 255, 255, ${(0.45 * a).toFixed(3)})`);
		grad.addColorStop(0.55, `rgba(210, 224, 228, ${(0.18 * a).toFixed(3)})`);
		grad.addColorStop(0.88, `rgba(42, 54, 60, ${(0.28 * a).toFixed(3)})`);
		grad.addColorStop(1, `rgba(26, 34, 38, ${(0.36 * a).toFixed(3)})`);
		ctx.beginPath();
		ctx.arc(0, 0, r, 0, Math.PI * 2);
		ctx.fillStyle = grad;
		ctx.fill();

		// Crisp bright specular glint on upper-left curve
		ctx.beginPath();
		ctx.ellipse(-r * 0.3, -r * 0.3, Math.max(0.7, r * 0.26), Math.max(0.5, r * 0.17), -0.6, 0, Math.PI * 2);
		ctx.fillStyle = `rgba(255, 255, 255, ${(0.88 * a).toFixed(3)})`;
		ctx.fill();

		// Subtle lower-right caustic bounce light
		ctx.beginPath();
		ctx.arc(r * 0.24, r * 0.28, Math.max(0.5, r * 0.16), 0, Math.PI * 2);
		ctx.fillStyle = `rgba(244, 250, 252, ${(0.46 * a).toFixed(3)})`;
		ctx.fill();

		ctx.restore();
	}
}
