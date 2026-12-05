export interface WetSpot {
	id: number;
	x: number; // document X
	y: number; // document Y
	radius: number;
}

interface SoakWave {
	/** Normalized grid center [0..1] */
	u: number;
	v: number;
	currentR: number;
	targetR: number;
	speed: number;
	strength: number;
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
 * Whole-sheet archival wet-paper & 3D cockle wrinkling engine.
 *
 * When "Clean Page" splashes water across the monograph:
 * 1. An organic capillary soak wave floods across the visible sheet of paper,
 *    darkening museum alabaster into damp waterlogged cotton rag with jagged
 *    watercolor tide-line edges.
 * 2. As the paper absorbs moisture, cellulose fibers swell into a real
 *    normal-mapped 3D cockled & wrinkled surface shaded against the upper-left
 *    gallery spotlight (multiply troughs + warm specular wrinkle crests).
 * 3. Every cell is physically dried by tiny helpers walking across the sheet:
 *    wetness w(x, y) drops directly beneath their blotting towels, lightening
 *    the damp paper and relaxing the 3D wrinkles back to flat alabaster live.
 *
 * Sleeps cleanly to 0% idle CPU and hides both overlay canvases when dry.
 */
export class WaterSpillEngine {
	private readonly shadeCanvas: HTMLCanvasElement;
	private readonly sheenCanvas: HTMLCanvasElement;
	private readonly shadeCtx: CanvasRenderingContext2D | null;
	private readonly sheenCtx: CanvasRenderingContext2D | null;
	private readonly onWetChange?: (wetness01: number) => void;

	// Small offscreen buffers for smooth hardware-bilinear upscaling
	private readonly shadeBuf: HTMLCanvasElement;
	private readonly sheenBuf: HTMLCanvasElement;
	private readonly shadeBufCtx: CanvasRenderingContext2D | null;
	private readonly sheenBufCtx: CanvasRenderingContext2D | null;
	private readonly shadeImg: ImageData | null;
	private readonly sheenImg: ImageData | null;

	// Scalar fields across GRID_W x GRID_H
	private readonly wetness = new Float32Array(GRID_W * GRID_H);
	private readonly cockle = new Float32Array(GRID_W * GRID_H); // lags behind wetness like swelling fibers!
	private readonly fiberNoise = new Float32Array(GRID_W * GRID_H);
	private readonly baseRipple = new Float32Array(GRID_W * GRID_H);
	private readonly heightField = new Float32Array(GRID_W * GRID_H);

	private soakWaves: SoakWave[] = [];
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
	private dirty = false;
	private lastAvgWet = 0;

	constructor(
		shadeCanvas: HTMLCanvasElement,
		sheenCanvas: HTMLCanvasElement,
		onWetChange?: (wetness01: number) => void
	) {
		this.shadeCanvas = shadeCanvas;
		this.sheenCanvas = sheenCanvas;
		this.shadeCtx = shadeCanvas.getContext('2d');
		this.sheenCtx = sheenCanvas.getContext('2d');
		this.onWetChange = onWetChange;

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

				// Organic capillary cotton-rag wicking texture for jagged natural tide-lines
				this.fiberNoise[idx] = fbm2(u * 6.5, v * 4.8, seed);

				// Multi-octave organic paper cockling waves (broad swells + medium creases + diagonal warps)
				const broad =
					Math.sin(u * 13.5 + v * 5.2 + fbm2(u * 3.0, v * 2.4, seed + 101) * 4.4) * 0.48 +
					Math.cos(v * 11.2 - u * 4.6 + fbm2(u * 2.6, v * 3.1, seed + 211) * 3.9) * 0.34;
				const medium =
					(fbm2(u * 9.5, v * 6.8, seed + 307) - 0.5) * 1.15;
				const diagonalCrease =
					Math.sin((u * 1.15 + v * 0.85) * 19.0 + fbm2(u * 4.2, v * 4.2, seed + 409) * 3.2) * 0.22;

				this.baseRipple[idx] = broad + medium + diagonalCrease;
			}
		}
	}

	public hasWater(): boolean {
		return this.active && (this.soakWaves.length > 0 || this.wetSpots.length > 0 || this.getMaxWetness() > 0.04);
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
	 * Splash water broadly across the entire visible sheet of paper so the monograph
	 * darkens with jagged capillary tide-lines and swells into 3D cockled wrinkles.
	 */
	public splashWholeSheet(originClientX?: number, originClientY?: number, reducedMotion = false): void {
		this.configureCanvases();
		if (!this.active) {
			this.anchorScrollY = window.scrollY;
			// Re-seed subtle cockle topography on each fresh soak so every spill wrinkles uniquely
			this.precomputePaperFields((Date.now() ^ 0x5f3759df) >>> 0);
		}

		const u0 =
			originClientX !== undefined && this.viewW > 0
				? Math.max(0.18, Math.min(0.82, originClientX / this.viewW))
				: 0.35 + Math.random() * 0.32;
		const v0 =
			originClientY !== undefined && this.viewH > 0
				? Math.max(0.16, Math.min(0.76, originClientY / this.viewH))
				: 0.28 + Math.random() * 0.28;

		this.active = true;
		this.shadeCanvas.hidden = false;
		this.sheenCanvas.hidden = false;

		if (reducedMotion) {
			for (let i = 0; i < this.wetness.length; i++) {
				this.wetness[i] = 0.82;
				this.cockle[i] = 0.72;
			}
			this.rebuildWetSpots();
			this.renderCanvases();
			this.emitWetLevel();
			return;
		}

		// Launch 3 sweeping overlapping soak waves that drench ~80-98% of the visible page
		const waveSpecs: Array<{ du: number; dv: number; targetR: number; speed: number; strength: number }> = [
			{ du: 0, dv: 0, targetR: 0.78, speed: 1.05, strength: 0.96 },
			{ du: (Math.random() > 0.5 ? 1 : -1) * 0.24, dv: 0.16, targetR: 0.64, speed: 0.88, strength: 0.88 },
			{ du: (Math.random() - 0.5) * 0.38, dv: -0.14, targetR: 0.56, speed: 0.94, strength: 0.82 },
		];

		for (let i = 0; i < waveSpecs.length; i++) {
			const sp = waveSpecs[i];
			this.soakWaves.push({
				u: Math.max(0.12, Math.min(0.88, u0 + sp.du)),
				v: Math.max(0.14, Math.min(0.82, v0 + sp.dv)),
				currentR: 0.04,
				targetR: sp.targetR,
				speed: sp.speed,
				strength: sp.strength,
				seed: (Date.now() + i * 3571) >>> 0,
			});
		}

		this.dirty = true;
		this.wake();
	}

	/** Return document-space drying targets covering every remaining wet/wrinkled patch on the sheet */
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
		// Check if helpers have finished drying the whole sheet
		if (this.wetSpots.length === 0 && this.soakWaves.length === 0) {
			this.checkIfCompletelyDry();
		}
	}

	/**
	 * Physically blot & dry a circular area of the wet sheet directly beneath a helper's towel,
	 * immediately lightening the damp paper and relaxing the 3D cockled wrinkles right where they scrub!
	 */
	public mopAt(pageX: number, pageY: number, radiusPx = 88): void {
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
				// Strong blot directly under the helper's moving towel
				this.wetness[idx] = Math.max(0, this.wetness[idx] - falloff * 0.58);
				this.cockle[idx] = Math.max(0, this.cockle[idx] - falloff * 0.42);
				if (this.wetness[idx] < 0.03) this.wetness[idx] = 0;
				driedAny = true;
			}
		}

		if (driedAny) {
			// Spawn a subtle pale drying mist/blotter wisp right behind the helper's cloth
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
			this.dirty = true;
			this.wake();
		}
	}

	/** Continuous blot swath between consecutive helper frames */
	public mopSegment(x0: number, y0: number, x1: number, y1: number, radiusPx = 88): void {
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
		this.soakWaves = [];
		this.dryWisps = [];
		this.wetSpots = [];
		this.active = false;
		this.dirty = false;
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
		// Partition the ENTIRE grid [0..GRID_W) x [0..GRID_H) including extreme left/right/top/bottom edges
		// so NO damp corner or edge blotch is ever skipped!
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
		if (maxW < 0.05 && maxC < 0.04 && this.dryWisps.length === 0) {
			this.clearImmediate();
		} else {
			this.dirty = true;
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

		// 1. Expand organic capillary soak waves across the whole visible sheet
		if (this.soakWaves.length > 0) {
			stillAnimating = true;
			for (let i = this.soakWaves.length - 1; i >= 0; i--) {
				const sw = this.soakWaves[i];
				sw.currentR = Math.min(sw.targetR, sw.currentR + sw.speed * dt);

				const aspect = this.viewW > 0 ? this.viewH / this.viewW : 0.65;
				for (let gy = 0; gy < GRID_H; gy++) {
					const v = gy / (GRID_H - 1);
					const dv = (v - sw.v) * aspect;
					for (let gx = 0; gx < GRID_W; gx++) {
						const u = gx / (GRID_W - 1);
						const du = u - sw.u;
						const idx = gy * GRID_W + gx;
						// Organic cotton-fiber wicking distortion along the advancing soak edge
						const edgeNoise = (this.fiberNoise[idx] - 0.5) * 0.24;
						const dist = Math.hypot(du, dv) + edgeNoise;
						if (dist < sw.currentR) {
							const depth = smoothstep((sw.currentR - dist) / 0.11);
							const targetW = depth * sw.strength;
							if (targetW > this.wetness[idx]) {
								this.wetness[idx] += (targetW - this.wetness[idx]) * Math.min(1, dt * 9.5);
							}
						}
					}
				}

				if (sw.currentR >= sw.targetR - 0.004) {
					this.soakWaves.splice(i, 1);
					if (this.soakWaves.length === 0) {
						this.rebuildWetSpots();
					}
				}
			}
			this.dirty = true;
		}

		// 2. Cellulose fibers swell into 3D cockled wrinkles as paper absorbs moisture,
		//    and relax smoothly back to flat wherever helpers blot wetness down!
		//    Barely-damp residual traces (< 0.15) finish air-evaporating naturally after blotting.
		let maxDelta = 0;
		let sumWet = 0;
		let maxWet = 0;
		let maxCockle = 0;
		for (let i = 0; i < this.wetness.length; i++) {
			let w = this.wetness[i];
			if (this.soakWaves.length === 0 && w > 0 && w < 0.16) {
				const prevW = w;
				w = Math.max(0, w - dt * 0.22);
				this.wetness[i] = w;
				const dw = Math.abs(prevW - w);
				if (dw > maxDelta) maxDelta = dw;
			}
			const targetC = w > 0.04 ? smoothstep((w - 0.04) / 0.62) : 0;
			const c = this.cockle[i];
			const rate = targetC > c ? 2.4 : 5.4;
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
			this.dirty = true;
		}

		// 3. Step subtle pale drying wisps behind moving blotter towels
		if (this.dryWisps.length > 0) {
			stillAnimating = true;
			this.dirty = true;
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

		if (this.dirty) {
			this.renderCanvases();
			this.dirty = false;
			this.lastAvgWet = sumWet / this.wetness.length;
			this.emitWetLevel();
		}

		// Hide cleanly once completely dried by helpers (0% idle CPU)
		if (!stillAnimating && maxWet < 0.04 && maxCockle < 0.03 && this.dryWisps.length === 0) {
			this.clearImmediate();
			return;
		}

		if (stillAnimating) {
			this.rafId = requestAnimationFrame(this.tick);
		} else {
			this.rafId = null;
		}
	};

	private emitWetLevel(): void {
		this.onWetChange?.(Math.min(1, this.lastAvgWet * 1.45));
	}

	/**
	 * Computes exact 3D paper-cockle heightfield normals & renders:
	 * - shadeCanvas (`multiply`): darkened waterlogged cotton rag + jagged capillary tide-lines + raking-light wrinkle valleys
	 * - sheenCanvas (alpha): sunlit 3D wrinkle ridges & subtle damp gloss + drying wisps
	 */
	private renderCanvases(): void {
		if (!this.shadeCtx || !this.sheenCtx || !this.shadeBufCtx || !this.sheenBufCtx || !this.shadeImg || !this.sheenImg) {
			return;
		}

		// 1. Build live cockle heightfield H(x, y) modulated by fiber swell cockle(x, y)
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
					// Multiply neutral = pure white (255,255,255,0)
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

				// Surface gradient of the buckled wet sheet (normal-map raking light from upper-left!)
				const dhx = (this.heightField[gy * GRID_W + xp] - this.heightField[gy * GRID_W + xm]) * 2.85;
				const dhy = (this.heightField[yp * GRID_W + gx] - this.heightField[ym * GRID_W + gx]) * 2.85;
				// Upper-left gallery spotlight direction (-0.72, -0.56)
				const lightDot = -(dhx * 0.72 + dhy * 0.56);

				// 1. Waterlogged cotton-rag darkening (warmer aged damp paper tone)
				const rag = this.fiberNoise[idx];
				const dampCore = smoothstep(w / 0.72) * (0.14 + rag * 0.05);

				// 2. Jagged capillary watercolor tide-line rim where water edge wicks into dry fibers
				const tideBand = Math.exp(-Math.pow((w - 0.24) / 0.12, 2)) * (0.11 + rag * 0.06);

				// 3. Raking-light 3D wrinkle valley shadows (when slope faces away from upper-left light)
				const valleyShade = lightDot < 0 ? Math.min(0.32, -lightDot * 0.36) * c : 0;

				const totalDarken = Math.min(0.46, dampCore + tideBand + valleyShade);

				// Multiply RGB: subtle warm damp archival tint (slightly cooler/warmer shadow in troughs)
				sData[p] = Math.round(255 * (1 - totalDarken * 0.94));
				sData[p + 1] = Math.round(255 * (1 - totalDarken * 0.99));
				sData[p + 2] = Math.round(255 * (1 - totalDarken * 1.12));
				sData[p + 3] = Math.round(Math.min(255, smoothstep(Math.max(w, c) / 0.14) * 255));

				// 4. Subtle silky sunlit 3D wrinkle crests (never frosty over dark photography!)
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

		const scrollOffset = this.anchorScrollY - window.scrollY;

		// Blit smoothly upscaled multiply dampness + wrinkle troughs
		this.shadeCtx.save();
		this.shadeCtx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
		this.shadeCtx.clearRect(0, 0, this.viewW, this.viewH);
		this.shadeCtx.imageSmoothingEnabled = true;
		this.shadeCtx.imageSmoothingQuality = 'high';
		this.shadeCtx.drawImage(this.shadeBuf, 0, scrollOffset, this.viewW, this.viewH);
		this.shadeCtx.restore();

		// Blit smoothly upscaled sunlit wrinkle ridges + evaporating dry wisps
		this.sheenCtx.save();
		this.sheenCtx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
		this.sheenCtx.clearRect(0, 0, this.viewW, this.viewH);
		this.sheenCtx.imageSmoothingEnabled = true;
		this.sheenCtx.imageSmoothingQuality = 'high';
		this.sheenCtx.drawImage(this.sheenBuf, 0, scrollOffset, this.viewW, this.viewH);

		for (const p of this.dryWisps) {
			const alpha = Math.max(0, (p.life / p.maxLife) * 0.28);
			const grad = this.sheenCtx.createRadialGradient(p.x, p.y + scrollOffset, 0, p.x, p.y + scrollOffset, p.size);
			grad.addColorStop(0, `rgba(255, 253, 246, ${alpha.toFixed(3)})`);
			grad.addColorStop(1, 'rgba(255, 253, 246, 0)');
			this.sheenCtx.fillStyle = grad;
			this.sheenCtx.beginPath();
			this.sheenCtx.arc(p.x, p.y + scrollOffset, p.size, 0, Math.PI * 2);
			this.sheenCtx.fill();
		}
		this.sheenCtx.restore();
	}
}
