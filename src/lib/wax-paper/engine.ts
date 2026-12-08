export interface WaxStick {
	readonly id: string;
	readonly name: string;
	readonly pigment: string;
	readonly shade: string;
	readonly highlight: string;
	readonly wrapper: string;
	readonly band: string;
	readonly isEraser?: boolean;
	readonly isLight?: boolean;
	/** Mineral flocculation / granulation propensity [0..1] (high = heavy mineral grain in valleys, low = smooth dye glaze) */
	readonly granulation?: number;
}

export const WAX_STICKS: readonly WaxStick[] = [
	{
		id: 'safelight-red',
		name: 'Safelight Red',
		pigment: '#C4362B',
		shade: '#8E2017',
		highlight: '#E36155',
		wrapper: '#ECE7DD',
		band: '#221E1D',
		granulation: 0.12,
	},
	{
		id: 'yellow-ochre',
		name: 'Yellow Ochre',
		pigment: '#D4942A',
		shade: '#9E6814',
		highlight: '#EBBA5E',
		wrapper: '#ECE7DD',
		band: '#221E1D',
		granulation: 0.18,
	},
	{
		id: 'verdigris',
		name: 'Verdigris',
		pigment: '#3F7966',
		shade: '#265244',
		highlight: '#63A18C',
		wrapper: '#ECE7DD',
		band: '#221E1D',
		granulation: 0.82,
	},
	{
		id: 'prussian-cobalt',
		name: 'Prussian Cobalt',
		pigment: '#2F598B',
		shade: '#1B3A5E',
		highlight: '#5480B5',
		wrapper: '#ECE7DD',
		band: '#221E1D',
		granulation: 0.88,
	},
	{
		id: 'cotton-candy',
		name: 'Cotton Candy Violet',
		pigment: '#A3559E',
		shade: '#73356F',
		highlight: '#C77CC2',
		wrapper: '#ECE7DD',
		band: '#221E1D',
		granulation: 0.10,
	},
	{
		id: 'burnt-umber',
		name: 'Burnt Umber',
		pigment: '#7A4D34',
		shade: '#51301E',
		highlight: '#9F6D52',
		wrapper: '#ECE7DD',
		band: '#221E1D',
		granulation: 0.86,
	},
	{
		id: 'lamp-charcoal',
		name: 'Lamp Charcoal',
		pigment: '#262523',
		shade: '#141312',
		highlight: '#4D4B47',
		wrapper: '#ECE7DD',
		band: '#221E1D',
		granulation: 0.92,
	},
	{
		id: 'chalk-white',
		name: 'Chalk White',
		pigment: '#F5F1E7',
		shade: '#D5CEC0',
		highlight: '#FFFFFF',
		wrapper: '#DFD8CA',
		band: '#4C4943',
		isLight: true,
		granulation: 0.24,
	},
	{
		id: 'gum-eraser',
		name: 'Gum Eraser',
		pigment: '#E6CFC4',
		shade: '#CBB1A4',
		highlight: '#F4E7E0',
		wrapper: '#F4F1EA',
		band: '#6C6860',
		isEraser: true,
	},
] as const;

interface StrokePoint {
	/** Horizontal offset from viewport center so strokes stay aligned to centered layout */
	dx: number;
	/** Document Y coordinate */
	y: number;
	/** Normalized pressure / velocity weight [0.38 .. 1.0] */
	weight: number;
}

interface WaxStroke {
	id: number;
	stickId: string;
	seed: number;
	points: StrokePoint[];
	minY: number;
	maxY: number;
}

const TILE_HEIGHT = 1024;
const TOOTH_SIZE = 256;
const TOOTH_MASK = TOOTH_SIZE - 1;
const MAX_DPR = 2;
const STAMP_SPACING = 2.0;

function hexToRgb(hex: string): RGB {
	const clean = hex.replace('#', '');
	const num = Number.parseInt(clean, 16);
	return {
		r: (num >> 16) & 255,
		g: (num >> 8) & 255,
		b: num & 255,
	};
}

/** Deterministic fast PRNG for reproducible wax grain on undo/resize */
function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Hash helper for seamless tileable 2D value noise */
function hash2d(x: number, y: number, period: number, seed: number): number {
	const wx = ((x % period) + period) % period;
	const wy = ((y % period) + period) % period;
	let h = Math.imul(wx, 374761393) + Math.imul(wy, 668265263) + Math.imul(seed, 1442695041);
	h = (h ^ (h >>> 13)) | 0;
	h = Math.imul(h, 1274126177);
	return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function smoothstep(t: number): number {
	return t * t * (3 - 2 * t);
}

function sampleTileableNoise(u: number, v: number, freq: number, seed: number): number {
	const x = u * freq;
	const y = v * freq;
	const x0 = Math.floor(x);
	const y0 = Math.floor(y);
	const fx = smoothstep(x - x0);
	const fy = smoothstep(y - y0);

	const n00 = hash2d(x0, y0, freq, seed);
	const n10 = hash2d(x0 + 1, y0, freq, seed);
	const n01 = hash2d(x0, y0 + 1, freq, seed);
	const n11 = hash2d(x0 + 1, y0 + 1, freq, seed);

	const nx0 = n00 + (n10 - n00) * fx;
	const nx1 = n01 + (n11 - n01) * fx;
	return nx0 + (nx1 - nx0) * fy;
}

/**
 * Generates a seamless 256x256 paper-tooth heightmap.
 * Wax clings to raised paper peaks and skips recessed valleys so repeated
 * passes build pigment naturally across both alabaster paper and dark prints.
 */
function buildPaperTooth(): Float32Array {
	const field = new Float32Array(TOOTH_SIZE * TOOTH_SIZE);
	for (let y = 0; y < TOOTH_SIZE; y++) {
		const v = y / TOOTH_SIZE;
		for (let x = 0; x < TOOTH_SIZE; x++) {
			const u = x / TOOTH_SIZE;
			const coarse = sampleTileableNoise(u, v, 16, 11);
			const medium = sampleTileableNoise(u, v, 48, 29);
			const fine = sampleTileableNoise(u, v, 128, 73);
			const rag = sampleTileableNoise(u, v * 0.5, 64, 97);
			const combined = coarse * 0.22 + medium * 0.36 + fine * 0.30 + rag * 0.12;
			field[y * TOOTH_SIZE + x] = Math.min(1, Math.max(0, combined));
		}
	}
	return field;
}

export interface RGB {
	r: number;
	g: number;
	b: number;
}

export interface RawPigmentStroke {
	id: number;
	stickId: string;
	pigment: string;
	rgb: RGB;
	isLight: boolean;
	granulation: number;
	points: ReadonlyArray<{ dx: number; y: number; weight: number }>;
	minY: number;
	maxY: number;
}

export interface WaxEngineState {
	strokeCount: number;
	activeStickId: string | null;
}

export interface WaxStrokePath {
	id: number;
	stickId: string;
	pigment: string;
	/** Horizontal offsets from stage center (dx) + document Y so helpers stay locked even if window resizes */
	points: Array<{ dx: number; y: number }>;
	minY: number;
	maxY: number;
	/** Optional custom scrub radius so wide melted trails & halos are 100% physically erased */
	eraseRadius?: number;
}

export interface WaxEngineCallbacks {
	onStrokeStart?: (isEraser: boolean, stickId?: string, pageX?: number, pageY?: number, weight?: number) => void;
	onStrokeMove?: (
		velocityPxPerMs: number,
		isEraser: boolean,
		pageX: number,
		pageY: number,
		stickId?: string,
		weight?: number
	) => void;
	onStrokeEnd?: () => void;
	onStrokeRemoved?: (strokeId: number) => void;
	onTilesRebuilt?: () => void;
	onClear?: () => void;
}

interface ActiveExternalStroke {
	stroke: WaxStroke;
	rng: () => number;
	lastPoint: { x: number; y: number; time: number; weight: number };
	lastMid: { x: number; y: number };
}

export class WaxPaperEngine {
	private readonly stage: HTMLElement;
	private readonly onStateChange: (state: WaxEngineState) => void;
	private readonly callbacks?: WaxEngineCallbacks;
	private readonly sticksById = new Map<string, WaxStick>();
	private readonly rgbById = new Map<string, RGB>();
	private readonly tiles = new Map<number, { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D }>();
	private readonly externalStrokes = new Map<string, ActiveExternalStroke>();
	private readonly caretakerRng = mulberry32(314159);

	private tooth: Float32Array | null = null;
	private strokes: WaxStroke[] = [];
	private nextStrokeId = 1;
	private activeStickId: string | null = null;
	private currentStroke: WaxStroke | null = null;
	private currentRng: (() => number) | null = null;
	private activePointerId: number | null = null;
	private lastPoint: { x: number; y: number; time: number; weight: number } | null = null;
	private lastMid: { x: number; y: number } | null = null;
	private stageWidth = 0;
	private stageHeight = 0;
	private dpr = 1;
	private resizeTimer: number | null = null;
	private resizeObserver: ResizeObserver | null = null;

	constructor(
		stage: HTMLElement,
		onStateChange: (state: WaxEngineState) => void,
		callbacks?: WaxEngineCallbacks
	) {
		this.stage = stage;
		this.onStateChange = onStateChange;
		this.callbacks = callbacks;

		for (const stick of WAX_STICKS) {
			this.sticksById.set(stick.id, stick);
			this.rgbById.set(stick.id, hexToRgb(stick.pigment));
		}

		this.syncStageDimensions();
		this.bindEvents();
	}

	public setActiveStick(stickId: string | null): void {
		if (stickId !== null && !this.sticksById.has(stickId)) return;
		this.activeStickId = stickId;
		this.stage.classList.toggle('is-drawing', stickId !== null);
		this.emitState();
	}

	public getActiveStick(): WaxStick | null {
		return this.activeStickId ? (this.sticksById.get(this.activeStickId) ?? null) : null;
	}

	public getStrokeCount(): number {
		return this.strokes.length;
	}

	/** Count total drawn pigment sample points (used to sense when heavy mess accumulates) */
	public getTotalDrawnPoints(): number {
		let total = 0;
		for (const s of this.strokes) {
			const stick = this.sticksById.get(s.stickId);
			if (stick?.isEraser) continue;
			total += s.points.length;
		}
		return total;
	}

	public getStageCenterX(): number {
		return this.getCenterX();
	}

	public getStageElement(): HTMLElement {
		return this.stage;
	}

	public getStageBounds(): { width: number; height: number; centerX: number } {
		return {
			width: this.stageWidth,
			height: this.stageHeight,
			centerX: this.getCenterX(),
		};
	}

	public getStickById(stickId: string): WaxStick | null {
		return this.sticksById.get(stickId) ?? null;
	}

	public getRgbById(stickId: string): RGB | null {
		return this.rgbById.get(stickId) ?? null;
	}

	/** Sample the seamless 256x256 cotton-rag paper-tooth heightmap at document world coordinates */
	public samplePaperTooth(worldX: number, worldY: number): number {
		return this.sampleTooth(worldX, worldY);
	}

	/** Return full non-eraser pigment strokes for progressive water dissolution & drip physics */
	public getRawPigmentStrokes(): RawPigmentStroke[] {
		const out: RawPigmentStroke[] = [];
		for (const s of this.strokes) {
			const stick = this.sticksById.get(s.stickId);
			if (!stick || stick.isEraser || s.points.length === 0) continue;
			const rgb = this.rgbById.get(s.stickId);
			if (!rgb) continue;
			out.push({
				id: s.id,
				stickId: s.stickId,
				pigment: stick.pigment,
				rgb,
				isLight: Boolean(stick.isLight),
				granulation: stick.granulation ?? 0.25,
				points: s.points,
				minY: s.minY,
				maxY: s.maxY,
			});
		}
		return out;
	}

	/**
	 * Sample local hydrophobic wax crayon deposit density [0..1] near (pageX, pageY).
	 * Used by WaterSpillEngine so optical micro-beads only form on hydrophobic wax ridges
	 * (or mounted satin photographs) and never on bare uncoated cotton-rag paper.
	 */
	public sampleWaxDensity(pageX: number, pageY: number, radiusPx = 11): number {
		if (this.strokes.length === 0) return 0;
		const cx = this.getCenterX();
		const r2 = radiusPx * radiusPx;
		let accum = 0;
		for (const s of this.strokes) {
			const stick = this.sticksById.get(s.stickId);
			if (!stick || stick.isEraser || s.points.length === 0) continue;
			if (s.maxY < pageY - radiusPx || s.minY > pageY + radiusPx) continue;
			const step = s.points.length > 60 ? 2 : 1;
			for (let i = 0; i < s.points.length; i += step) {
				const pt = s.points[i];
				const dx = cx + pt.dx - pageX;
				const dy = pt.y - pageY;
				const d2 = dx * dx + dy * dy;
				if (d2 <= r2) {
					const falloff = 1 - Math.sqrt(d2) / radiusPx;
					accum += pt.weight * falloff;
					if (accum >= 1.25) return 1;
				}
			}
		}
		return Math.min(1, accum);
	}

	/**
	 * Sample representative thick wax-ridge anchor positions (in document coordinates)
	 * so WaterSpillEngine can seed tiny hydrophobic optical micro-beads strictly on wax ridges.
	 */
	public getWaxRidgeSamples(maxSamples = 24): Array<{ x: number; y: number; weight: number }> {
		if (this.strokes.length === 0) return [];
		const cx = this.getCenterX();
		const out: Array<{ x: number; y: number; weight: number }> = [];
		for (const s of this.strokes) {
			const stick = this.sticksById.get(s.stickId);
			if (!stick || stick.isEraser || s.points.length === 0) continue;
			const stride = Math.max(3, Math.floor(s.points.length / 5));
			for (let i = 0; i < s.points.length; i += stride) {
				const pt = s.points[i];
				if (pt.weight < 0.56) continue;
				out.push({ x: cx + pt.dx, y: pt.y, weight: pt.weight });
				if (out.length >= maxSamples) return out;
			}
		}
		return out;
	}

	/**
	 * Run a custom z:2 Retina drawing callback across all document tiles overlapping [minY, maxY].
	 * Keeps all melted pigment, watercolor halos, and drips strictly on the z:2 wax layer.
	 */
	public withTilesInYRange(
		minY: number,
		maxY: number,
		createIfMissing: boolean,
		fn: (ctx: CanvasRenderingContext2D, tileTop: number, tileHeight: number) => void
	): void {
		if (createIfMissing) {
			this.syncStageDimensions();
		}
		const minTile = Math.max(0, Math.floor(minY / TILE_HEIGHT));
		const maxTile = Math.max(0, Math.floor(maxY / TILE_HEIGHT));
		for (let t = minTile; t <= maxTile; t++) {
			const tile = createIfMissing ? this.getOrCreateTile(t) : this.tiles.get(t);
			if (!tile) continue;
			fn(tile.ctx, t * TILE_HEIGHT, TILE_HEIGHT);
		}
	}

	/** Remove empty canvas tile elements once all strokes & drips have been physically scrubbed clean */
	public pruneEmptyTiles(): void {
		if (this.strokes.length > 0 || this.tiles.size === 0) return;
		for (const tile of this.tiles.values()) {
			tile.canvas.remove();
		}
		this.tiles.clear();
	}

	/** Return center-relative polylines of all visible pigment strokes for helpers to trace continuously */
	public getStrokePaths(): WaxStrokePath[] {
		const cx = this.getCenterX();
		const paths: WaxStrokePath[] = [];
		for (const s of this.strokes) {
			const stick = this.sticksById.get(s.stickId);
			if (!stick || stick.isEraser || s.points.length === 0) continue;
			const sampled: Array<{ dx: number; y: number }> = [];
			let lastX = -99999;
			let lastY = -99999;
			for (let i = 0; i < s.points.length; i++) {
				const dx = s.points[i].dx;
				const px = cx + dx;
				const py = s.points[i].y;
				if (i === 0 || i === s.points.length - 1 || Math.hypot(px - lastX, py - lastY) >= 14) {
					sampled.push({ dx, y: py });
					lastX = px;
					lastY = py;
				}
			}
			paths.push({
				id: s.id,
				stickId: s.stickId,
				pigment: stick.pigment,
				points: sampled,
				minY: s.minY,
				maxY: s.maxY,
			});
		}
		return paths;
	}

	/** Return true if any non-eraser wax stroke point falls within the given document rect (padded) */
	public hasMarksInRect(left: number, top: number, right: number, bottom: number, pad = 12): boolean {
		const cx = this.getCenterX();
		for (const s of this.strokes) {
			const stick = this.sticksById.get(s.stickId);
			if (!stick || stick.isEraser || s.points.length === 0) continue;
			if (s.maxY < top - pad || s.minY > bottom + pad) continue;
			for (const pt of s.points) {
				const px = cx + pt.dx;
				if (px >= left - pad && px <= right + pad && pt.y >= top - pad && pt.y <= bottom + pad) {
					return true;
				}
			}
		}
		return false;
	}

	/**
	 * Remove a stroke record AFTER a helper has physically traced and scrubbed it off the canvas.
	 * Never wipes canvas pixels — every erased pixel comes strictly from physical scrubbing!
	 */
	public removeStrokeRecord(strokeId: number): void {
		const idx = this.strokes.findIndex((s) => s.id === strokeId);
		if (idx === -1) return;
		this.strokes.splice(idx, 1);
		this.callbacks?.onStrokeRemoved?.(strokeId);
		this.emitState();
	}

	/** Remove purely eraser-only records when no pigment strokes remain */
	public pruneOrphanEraserRecords(): void {
		const hasPigment = this.strokes.some((s) => !this.sticksById.get(s.stickId)?.isEraser);
		if (!hasPigment && this.strokes.length > 0) {
			this.strokes = [];
			this.emitState();
		}
	}

	/**
	 * Live physical wax erase pass driven by a helper's miniature gum eraser or cloth.
	 * Uses destination-out with full core removal so wax visibly scrubs away beneath their hand.
	 */
	public eraseBrushAt(pageX: number, pageY: number, radius = 24, thorough = true): void {
		const margin = radius + 8;
		const minTile = Math.max(0, Math.floor((pageY - margin) / TILE_HEIGHT));
		const maxTile = Math.max(0, Math.floor((pageY + margin) / TILE_HEIGHT));

		const tileEntries: Array<{ ctx: CanvasRenderingContext2D; top: number }> = [];
		for (let t = minTile; t <= maxTile; t++) {
			const tile = this.tiles.get(t);
			if (tile) tileEntries.push({ ctx: tile.ctx, top: t * TILE_HEIGHT });
		}
		if (tileEntries.length === 0) return;

		for (const entry of tileEntries) {
			entry.ctx.save();
			entry.ctx.globalCompositeOperation = 'destination-out';
			const ly = pageY - entry.top;
			const grad = entry.ctx.createRadialGradient(pageX, ly, radius * (thorough ? 0.45 : 0.2), pageX, ly, radius);
			grad.addColorStop(0, thorough ? 'rgba(0,0,0,1)' : 'rgba(0,0,0,0.94)');
			grad.addColorStop(0.74, thorough ? 'rgba(0,0,0,0.96)' : 'rgba(0,0,0,0.72)');
			grad.addColorStop(1, 'rgba(0,0,0,0)');
			entry.ctx.fillStyle = grad;
			entry.ctx.beginPath();
			entry.ctx.arc(pageX, ly, radius, 0, Math.PI * 2);
			entry.ctx.fill();
		}

		const grains = 12;
		for (let i = 0; i < grains; i++) {
			const a = this.caretakerRng() * Math.PI * 2;
			const r = (0.55 + this.caretakerRng() * 0.55) * radius;
			const gx = pageX + Math.cos(a) * r;
			const gy = pageY + Math.sin(a) * r;
			const tooth = this.sampleTooth(gx, gy);
			const alpha = thorough ? 0.72 + tooth * 0.28 : 0.45 + tooth * 0.45;
			const size = 3.2 + this.caretakerRng() * 4.2;
			for (const entry of tileEntries) {
				const ly = gy - entry.top;
				if (ly < -10 || ly > TILE_HEIGHT + 10) continue;
				entry.ctx.fillStyle = `rgba(0,0,0,${alpha.toFixed(3)})`;
				entry.ctx.beginPath();
				entry.ctx.arc(gx, ly, size * 0.5, 0, Math.PI * 2);
				entry.ctx.fill();
			}
		}

		for (const entry of tileEntries) {
			entry.ctx.restore();
		}
	}

	/**
	 * Continuous physical capsule erase between two consecutive helper hand positions
	 * so walking along a stroke never leaves missed gaps between animation frames.
	 */
	public eraseSegment(x0: number, y0: number, x1: number, y1: number, radius = 25): void {
		const minY = Math.min(y0, y1) - radius - 8;
		const maxY = Math.max(y0, y1) + radius + 8;
		const minTile = Math.max(0, Math.floor(minY / TILE_HEIGHT));
		const maxTile = Math.max(0, Math.floor(maxY / TILE_HEIGHT));

		for (let t = minTile; t <= maxTile; t++) {
			const tile = this.tiles.get(t);
			if (!tile) continue;
			const top = t * TILE_HEIGHT;
			tile.ctx.save();
			tile.ctx.globalCompositeOperation = 'destination-out';
			tile.ctx.lineCap = 'round';
			tile.ctx.lineJoin = 'round';
			// Solid core wipe directly along the helper's scrubbing path
			tile.ctx.strokeStyle = 'rgba(0,0,0,1)';
			tile.ctx.lineWidth = radius * 1.48;
			tile.ctx.beginPath();
			tile.ctx.moveTo(x0, y0 - top);
			tile.ctx.lineTo(x1, y1 - top);
			tile.ctx.stroke();

			// Soft feathered outer rim for authentic eraser edge
			tile.ctx.strokeStyle = 'rgba(0,0,0,0.48)';
			tile.ctx.lineWidth = radius * 1.92;
			tile.ctx.beginPath();
			tile.ctx.moveTo(x0, y0 - top);
			tile.ctx.lineTo(x1, y1 - top);
			tile.ctx.stroke();
			tile.ctx.restore();
		}
	}

	/**
	 * Stamp a tiny stubborn smudge of wax residue left behind by a hasty first-wave helper,
	 * giving the second-wave "inspector" helper a real visible mark to come back and scrub!
	 */
	public stampResidueSmudge(pageX: number, pageY: number, pigmentHex: string): void {
		this.syncStageDimensions();
		const rgb = hexToRgb(pigmentHex);
		const radius = 12;
		const minTile = Math.max(0, Math.floor((pageY - radius - 4) / TILE_HEIGHT));
		const maxTile = Math.max(0, Math.floor((pageY + radius + 4) / TILE_HEIGHT));

		for (let t = minTile; t <= maxTile; t++) {
			const tile = this.getOrCreateTile(t);
			if (!tile) continue;
			const top = t * TILE_HEIGHT;
			const ctx = tile.ctx;
			ctx.save();
			// Subtle streaky rubbed-wax smudge + a few paper-tooth flecks
			const ly = pageY - top;
			const grad = ctx.createRadialGradient(pageX, ly, 1, pageX, ly, radius);
			grad.addColorStop(0, `rgba(${rgb.r},${rgb.g},${rgb.b},0.38)`);
			grad.addColorStop(0.55, `rgba(${rgb.r},${rgb.g},${rgb.b},0.22)`);
			grad.addColorStop(1, `rgba(${rgb.r},${rgb.g},${rgb.b},0)`);
			ctx.fillStyle = grad;
			ctx.beginPath();
			ctx.ellipse(pageX, ly, radius * 1.15, radius * 0.72, (this.caretakerRng() - 0.5) * 1.4, 0, Math.PI * 2);
			ctx.fill();

			for (let i = 0; i < 16; i++) {
				const a = this.caretakerRng() * Math.PI * 2;
				const r = this.caretakerRng() * radius * 0.9;
				const gx = pageX + Math.cos(a) * r;
				const gy = pageY + Math.sin(a) * r * 0.65;
				const tooth = this.sampleTooth(gx, gy);
				if (tooth < 0.42) continue;
				const alpha = 0.24 + tooth * 0.34;
				ctx.fillStyle = `rgba(${rgb.r},${rgb.g},${rgb.b},${alpha.toFixed(3)})`;
				ctx.fillRect(gx - 1.2, gy - top - 0.9, 2.4, 1.8);
			}
			ctx.restore();
		}
	}

	/**
	 * Stamp an asymmetric, paper-tooth-warped capillary meniscus residue pool left behind
	 * by a hasty Wave 1 helper, giving the Wave 2 detail-inspector a real mark to polish off
	 * (zero vector-outlined symmetrical teardrops!).
	 */
	public stampPooledBeadResidue(pageX: number, pageY: number, pigmentHex: string): void {
		this.syncStageDimensions();
		const rgb = hexToRgb(pigmentHex);
		const radius = 5.6;
		const minTile = Math.max(0, Math.floor((pageY - radius - 7) / TILE_HEIGHT));
		const maxTile = Math.max(0, Math.floor((pageY + radius + 7) / TILE_HEIGHT));
		const darkR = Math.max(0, Math.round(rgb.r * 0.62));
		const darkG = Math.max(0, Math.round(rgb.g * 0.62));
		const darkB = Math.max(0, Math.round(rgb.b * 0.62));

		const lobes = 16;
		const pA = this.caretakerRng() * Math.PI * 2;
		const pB = this.caretakerRng() * Math.PI * 2;
		const relPts: Array<{ x: number; y: number; tooth: number }> = [];
		for (let i = 0; i < lobes; i++) {
			const theta = (i / lobes) * Math.PI * 2;
			const cT = Math.cos(theta);
			const sT = Math.sin(theta);
			const wx = pageX + cT * radius;
			const wy = pageY + sT * radius;
			const tooth = this.sampleTooth(wx, wy);
			// Gravity-weighted bottom fullness + paper-fiber micro-wicking
			const sag = sT > 0 ? 1 + sT * 0.24 : 1 - Math.abs(sT) * 0.08;
			const fiberWick =
				0.78 +
				Math.sin(theta * 2 + pA) * 0.14 +
				Math.cos(theta * 3 - pB) * 0.1 +
				(0.5 - tooth) * 0.34;
			const rLocal = Math.max(radius * 0.48, Math.min(radius * 1.32, radius * sag * fiberWick));
			relPts.push({ x: cT * rLocal * 0.94, y: sT * rLocal * 1.06, tooth });
		}

		for (let t = minTile; t <= maxTile; t++) {
			const tile = this.getOrCreateTile(t);
			if (!tile) continue;
			const top = t * TILE_HEIGHT;
			const ctx = tile.ctx;
			const ly = pageY - top;
			ctx.save();
			ctx.translate(pageX, ly);

			ctx.beginPath();
			const last = relPts[relPts.length - 1];
			const first = relPts[0];
			ctx.moveTo((last.x + first.x) * 0.5, (last.y + first.y) * 0.5);
			for (let i = 0; i < relPts.length; i++) {
				const curr = relPts[i];
				const next = relPts[(i + 1) % relPts.length];
				ctx.quadraticCurveTo(curr.x, curr.y, (curr.x + next.x) * 0.5, (curr.y + next.y) * 0.5);
			}
			ctx.closePath();

			const grad = ctx.createRadialGradient(-radius * 0.15, -radius * 0.25, 0.7, 0, radius * 0.28, radius * 1.25);
			grad.addColorStop(0, `rgba(${rgb.r},${rgb.g},${rgb.b},0.34)`);
			grad.addColorStop(0.62, `rgba(${rgb.r},${rgb.g},${rgb.b},0.62)`);
			grad.addColorStop(1, `rgba(${darkR},${darkG},${darkB},0.74)`);
			ctx.fillStyle = grad;
			ctx.fill();

			// Broken, tooth-modulated capillary pigment rim (never a uniform vector outline)
			for (let i = 0; i < relPts.length; i++) {
				const pt = relPts[i];
				if (pt.tooth > 0.66) continue;
				const edgeAlpha = (0.3 + (0.66 - pt.tooth) * 0.75) * (pt.y > 0 ? 1.15 : 0.78);
				const spotR = 0.7 + (0.66 - pt.tooth) * 1.15;
				ctx.fillStyle = `rgba(${darkR},${darkG},${darkB},${Math.min(0.76, edgeAlpha).toFixed(3)})`;
				ctx.beginPath();
				ctx.arc(pt.x * 0.96, pt.y * 0.96, spotR, 0, Math.PI * 2);
				ctx.fill();
			}
			ctx.restore();
		}
	}

	public isExternalStrokeActive(channelId?: string): boolean {
		return channelId ? this.externalStrokes.has(channelId) : this.externalStrokes.size > 0;
	}

	/**
	 * Start a programmatic wax stroke driven directly by a held or vacuum-tumbling
	 * physical crayon. Supports multiple concurrent crayons via unique channelId.
	 */
	public beginExternalStroke(stickId: string, pageX: number, pageY: number, pressure = 0.88): void {
		const stick = this.sticksById.get(stickId);
		if (!stick) return;
		if (this.externalStrokes.has(stickId)) {
			this.endExternalStroke(stickId);
		}

		this.syncStageDimensions();
		const cx = this.getCenterX();
		const weight = Math.min(1, Math.max(0.32, pressure));
		const seed = ((Date.now() ^ Math.floor(pageX * 73) ^ Math.floor(pageY * 151) ^ (this.strokes.length * 31)) >>> 0) || 1;

		const stroke: WaxStroke = {
			id: this.nextStrokeId++,
			stickId,
			seed,
			points: [{ dx: pageX - cx, y: pageY, weight }],
			minY: pageY,
			maxY: pageY,
		};

		const rng = mulberry32(seed);
		const channel: ActiveExternalStroke = {
			stroke,
			rng,
			lastPoint: { x: pageX, y: pageY, time: performance.now(), weight },
			lastMid: { x: pageX, y: pageY },
		};
		this.externalStrokes.set(stickId, channel);
		this.stampNib(pageX, pageY, 0, weight, stick, rng);
		this.callbacks?.onStrokeStart?.(Boolean(stick.isEraser), stickId, pageX, pageY, weight);
	}

	/** Continue an active physical-crayon stroke at document coordinates (pageX, pageY) */
	public moveExternalStroke(stickId: string, pageX: number, pageY: number, pressure?: number): void {
		const channel = this.externalStrokes.get(stickId);
		if (!channel) return;
		const stick = this.sticksById.get(channel.stroke.stickId);
		if (!stick) return;

		const dx = pageX - channel.lastPoint.x;
		const dy = pageY - channel.lastPoint.y;
		const dist = Math.hypot(dx, dy);
		if (dist < 1.2) return;

		const now = performance.now();
		const dt = Math.max(1, now - channel.lastPoint.time);
		const velocity = dist / dt;
		const velWeight = Math.max(0.42, Math.min(1, 1.0 - Math.max(0, velocity - 0.38) * 0.25));
		const targetWeight = pressure !== undefined ? Math.min(1, Math.max(0.3, pressure)) : velWeight;
		const weight = channel.lastPoint.weight * 0.58 + targetWeight * 0.42;

		const midX = (channel.lastPoint.x + pageX) * 0.5;
		const midY = (channel.lastPoint.y + pageY) * 0.5;

		this.renderQuadCurve(
			channel.lastMid.x,
			channel.lastMid.y,
			channel.lastPoint.x,
			channel.lastPoint.y,
			midX,
			midY,
			channel.lastPoint.weight,
			weight,
			stick,
			channel.rng
		);

		const cx = this.getCenterX();
		channel.stroke.points.push({ dx: pageX - cx, y: pageY, weight });
		if (pageY < channel.stroke.minY) channel.stroke.minY = pageY;
		if (pageY > channel.stroke.maxY) channel.stroke.maxY = pageY;

		channel.lastPoint = { x: pageX, y: pageY, time: now, weight };
		channel.lastMid = { x: midX, y: midY };
		this.callbacks?.onStrokeMove?.(velocity, Boolean(stick.isEraser), pageX, pageY, stickId, weight);
	}

	/** Commit and finish an active physical-crayon stroke */
	public endExternalStroke(stickId?: string): void {
		const ids = stickId ? [stickId] : Array.from(this.externalStrokes.keys());
		let committed = false;

		for (const id of ids) {
			const channel = this.externalStrokes.get(id);
			if (!channel) continue;
			this.externalStrokes.delete(id);

			const stick = this.sticksById.get(channel.stroke.stickId);
			if (stick) {
				this.renderLineSegment(
					channel.lastMid.x,
					channel.lastMid.y,
					channel.lastPoint.x,
					channel.lastPoint.y,
					channel.lastPoint.weight,
					channel.lastPoint.weight,
					stick,
					channel.rng
				);
			}
			this.strokes.push(channel.stroke);
			committed = true;
		}

		if (committed) {
			this.emitState();
			if (this.externalStrokes.size === 0) {
				this.callbacks?.onStrokeEnd?.();
			}
		}
	}

	public undo(): void {
		const removed = this.strokes.pop();
		if (!removed) return;

		this.callbacks?.onStrokeRemoved?.(removed.id);
		const startTile = Math.max(0, Math.floor((removed.minY - 36) / TILE_HEIGHT));
		const endTile = Math.max(0, Math.floor((removed.maxY + 36) / TILE_HEIGHT));
		this.rebuildTiles(startTile, endTile);
		this.callbacks?.onTilesRebuilt?.();
		this.emitState();
	}

	public clear(): void {
		if (this.strokes.length === 0 && this.tiles.size === 0) return;
		this.strokes = [];
		this.currentStroke = null;
		for (const tile of this.tiles.values()) {
			tile.canvas.remove();
		}
		this.tiles.clear();
		this.callbacks?.onClear?.();
		this.emitState();
	}

	public destroy(): void {
		this.stage.removeEventListener('pointerdown', this.handlePointerDown);
		window.removeEventListener('pointermove', this.handlePointerMove);
		window.removeEventListener('pointerup', this.handlePointerUp);
		window.removeEventListener('pointercancel', this.handlePointerUp);
		window.removeEventListener('resize', this.handleResize);
		this.resizeObserver?.disconnect();
		if (this.resizeTimer !== null) window.clearTimeout(this.resizeTimer);
		this.clear();
	}

	private emitState(): void {
		this.onStateChange({
			strokeCount: this.strokes.length,
			activeStickId: this.activeStickId,
		});
	}

	private ensureTooth(): Float32Array {
		if (!this.tooth) {
			this.tooth = buildPaperTooth();
		}
		return this.tooth;
	}

	private sampleTooth(worldX: number, worldY: number): number {
		const field = this.ensureTooth();
		const ix = Math.floor(worldX) & TOOTH_MASK;
		const iy = Math.floor(worldY) & TOOTH_MASK;
		return field[iy * TOOTH_SIZE + ix];
	}

	private syncStageDimensions(): void {
		const docHeight = Math.max(
			document.documentElement.scrollHeight,
			document.body.scrollHeight,
			window.innerHeight
		);
		this.stageWidth = document.documentElement.clientWidth || window.innerWidth;
		this.stageHeight = docHeight;
		this.dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
		this.stage.style.height = `${this.stageHeight}px`;
	}

	private bindEvents(): void {
		this.stage.addEventListener('pointerdown', this.handlePointerDown);
		window.addEventListener('pointermove', this.handlePointerMove, { passive: false });
		window.addEventListener('pointerup', this.handlePointerUp);
		window.addEventListener('pointercancel', this.handlePointerUp);
		window.addEventListener('resize', this.handleResize);

		if ('ResizeObserver' in window) {
			this.resizeObserver = new ResizeObserver(() => {
				const newHeight = Math.max(
					document.documentElement.scrollHeight,
					document.body.scrollHeight,
					window.innerHeight
				);
				if (Math.abs(newHeight - this.stageHeight) > 8) {
					this.stageHeight = newHeight;
					this.stage.style.height = `${this.stageHeight}px`;
				}
			});
			this.resizeObserver.observe(document.body);
		}
	}

	private handleResize = (): void => {
		if (this.resizeTimer !== null) window.clearTimeout(this.resizeTimer);
		this.resizeTimer = window.setTimeout(() => {
			const prevWidth = this.stageWidth;
			const prevDpr = this.dpr;
			this.syncStageDimensions();
			if (this.strokes.length > 0 && (prevWidth !== this.stageWidth || prevDpr !== this.dpr)) {
				this.rebuildAllTiles();
			}
		}, 140);
	};

	private getCenterX(): number {
		return this.stageWidth * 0.5;
	}

	private handlePointerDown = (e: PointerEvent): void => {
		if (!this.activeStickId) return;
		if (e.button !== 0 && e.pointerType === 'mouse') return;
		if (this.activePointerId !== null) return;

		e.preventDefault();
		this.syncStageDimensions();

		const x = e.pageX;
		const y = e.pageY;
		const cx = this.getCenterX();
		const pressure = e.pressure > 0 && e.pointerType === 'pen' ? Math.min(1, Math.max(0.45, e.pressure)) : 0.84;
		const seed = ((Date.now() ^ Math.floor(x * 73) ^ Math.floor(y * 151)) >>> 0) || 1;

		const stroke: WaxStroke = {
			id: this.nextStrokeId++,
			stickId: this.activeStickId,
			seed,
			points: [{ dx: x - cx, y, weight: pressure }],
			minY: y,
			maxY: y,
		};

		this.activePointerId = e.pointerId;
		this.currentStroke = stroke;
		this.currentRng = mulberry32(seed);
		this.lastPoint = { x, y, time: performance.now(), weight: pressure };
		this.lastMid = { x, y };

		try {
			this.stage.setPointerCapture(e.pointerId);
		} catch {
			// Ignore capture errors on synthetic pointer events
		}

		const stick = this.sticksById.get(stroke.stickId);
		if (stick && this.currentRng) {
			this.stampNib(x, y, 0, pressure, stick, this.currentRng);
			this.callbacks?.onStrokeStart?.(Boolean(stick.isEraser), stick.id, x, y, pressure);
		}
	};

	private handlePointerMove = (e: PointerEvent): void => {
		if (this.activePointerId === null || e.pointerId !== this.activePointerId) return;
		if (!this.currentStroke || !this.lastPoint || !this.lastMid || !this.currentRng) return;

		const stick = this.sticksById.get(this.currentStroke.stickId);
		if (!stick) return;

		const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
		const cx = this.getCenterX();

		for (const ev of events) {
			const x = ev.pageX;
			const y = ev.pageY;
			const dx = x - this.lastPoint.x;
			const dy = y - this.lastPoint.y;
			const dist = Math.hypot(dx, dy);
			if (dist < 1.2) continue;

			const now = performance.now();
			const dt = Math.max(1, now - this.lastPoint.time);
			const velocity = dist / dt;

			const velWeight = Math.max(0.44, Math.min(1, 1.0 - Math.max(0, velocity - 0.35) * 0.26));
			const targetWeight =
				ev.pressure > 0 && ev.pointerType === 'pen'
					? Math.min(1, Math.max(0.4, ev.pressure * 0.95))
					: velWeight;
			const weight: number = this.lastPoint.weight * 0.65 + targetWeight * 0.35;

			const midX = (this.lastPoint.x + x) * 0.5;
			const midY = (this.lastPoint.y + y) * 0.5;

			this.renderQuadCurve(
				this.lastMid.x,
				this.lastMid.y,
				this.lastPoint.x,
				this.lastPoint.y,
				midX,
				midY,
				this.lastPoint.weight,
				weight,
				stick,
				this.currentRng
			);

			this.currentStroke.points.push({ dx: x - cx, y, weight });
			if (y < this.currentStroke.minY) this.currentStroke.minY = y;
			if (y > this.currentStroke.maxY) this.currentStroke.maxY = y;

			this.lastPoint = { x, y, time: now, weight };
			this.lastMid = { x: midX, y: midY };
			this.callbacks?.onStrokeMove?.(velocity, Boolean(stick.isEraser), x, y, stick.id, weight);
		}
	};

	private handlePointerUp = (e: PointerEvent): void => {
		if (this.activePointerId === null || e.pointerId !== this.activePointerId) return;

		if (this.currentStroke && this.lastPoint && this.lastMid && this.currentRng) {
			const stick = this.sticksById.get(this.currentStroke.stickId);
			if (stick) {
				this.renderLineSegment(
					this.lastMid.x,
					this.lastMid.y,
					this.lastPoint.x,
					this.lastPoint.y,
					this.lastPoint.weight,
					this.lastPoint.weight,
					stick,
					this.currentRng
				);
			}
			this.strokes.push(this.currentStroke);
			this.emitState();
			this.callbacks?.onStrokeEnd?.();
		}

		try {
			if (this.stage.hasPointerCapture(e.pointerId)) {
				this.stage.releasePointerCapture(e.pointerId);
			}
		} catch {
			// Ignore release errors
		}

		this.activePointerId = null;
		this.currentStroke = null;
		this.currentRng = null;
		this.lastPoint = null;
		this.lastMid = null;
	};

	private getOrCreateTile(tileIndex: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
		if (tileIndex < 0) return null;
		const existing = this.tiles.get(tileIndex);
		if (existing) return existing;

		const tileTop = tileIndex * TILE_HEIGHT;
		const tileH = Math.min(TILE_HEIGHT, Math.max(256, this.stageHeight - tileTop));
		const canvas = document.createElement('canvas');
		canvas.className = 'wax-stage__tile';
		canvas.width = Math.max(1, Math.round(this.stageWidth * this.dpr));
		canvas.height = Math.max(1, Math.round(tileH * this.dpr));
		canvas.style.top = `${tileTop}px`;
		canvas.style.width = `${this.stageWidth}px`;
		canvas.style.height = `${tileH}px`;

		const ctx = canvas.getContext('2d');
		if (!ctx) return null;
		ctx.scale(this.dpr, this.dpr);

		this.stage.appendChild(canvas);
		const entry = { canvas, ctx };
		this.tiles.set(tileIndex, entry);
		return entry;
	}

	private renderQuadCurve(
		x0: number,
		y0: number,
		cx: number,
		cy: number,
		x1: number,
		y1: number,
		w0: number,
		w1: number,
		stick: WaxStick,
		rng: () => number
	): void {
		const approxLen = Math.hypot(cx - x0, cy - y0) + Math.hypot(x1 - cx, y1 - cy);
		const steps = Math.max(1, Math.ceil(approxLen / STAMP_SPACING));
		let prevX = x0;
		let prevY = y0;

		for (let i = 1; i <= steps; i++) {
			const t = i / steps;
			const inv = 1 - t;
			const px = inv * inv * x0 + 2 * inv * t * cx + t * t * x1;
			const py = inv * inv * y0 + 2 * inv * t * cy + t * t * y1;
			const angle = Math.atan2(py - prevY, px - prevX);
			const w = w0 + (w1 - w0) * t;
			this.stampNib(px, py, angle, w, stick, rng);
			prevX = px;
			prevY = py;
		}
	}

	private renderLineSegment(
		x0: number,
		y0: number,
		x1: number,
		y1: number,
		w0: number,
		w1: number,
		stick: WaxStick,
		rng: () => number
	): void {
		const dist = Math.hypot(x1 - x0, y1 - y0);
		if (dist < 0.5) return;
		const steps = Math.max(1, Math.ceil(dist / STAMP_SPACING));
		const angle = Math.atan2(y1 - y0, x1 - x0);
		for (let i = 1; i <= steps; i++) {
			const t = i / steps;
			const px = x0 + (x1 - x0) * t;
			const py = y0 + (y1 - y0) * t;
			const w = w0 + (w1 - w0) * t;
			this.stampNib(px, py, angle, w, stick, rng);
		}
	}

	/**
	 * Semi-opaque waxy pigment stamping calibrated so crayons read authentically
	 * on BOTH warm alabaster paper and dark gallery photography.
	 */
	private stampNib(
		worldX: number,
		worldY: number,
		angle: number,
		weight: number,
		stick: WaxStick,
		rng: () => number
	): void {
		const isEraser = Boolean(stick.isEraser);
		const radius = isEraser ? 14 + weight * 4.5 : 5.4 + weight * 3.4;
		const margin = radius + 4;

		const minTile = Math.max(0, Math.floor((worldY - margin) / TILE_HEIGHT));
		const maxTile = Math.max(0, Math.floor((worldY + margin) / TILE_HEIGHT));

		const tileEntries: Array<{ idx: number; ctx: CanvasRenderingContext2D; top: number }> = [];
		for (let t = minTile; t <= maxTile; t++) {
			const tile = isEraser ? this.tiles.get(t) : this.getOrCreateTile(t);
			if (tile) {
				tileEntries.push({ idx: t, ctx: tile.ctx, top: t * TILE_HEIGHT });
			}
		}
		if (tileEntries.length === 0) return;

		if (isEraser) {
			const grains = 28;
			for (const entry of tileEntries) {
				entry.ctx.save();
				entry.ctx.globalCompositeOperation = 'destination-out';
			}

			for (let i = 0; i < grains; i++) {
				const a = rng() * Math.PI * 2;
				const r = Math.sqrt(rng()) * radius;
				const gx = worldX + Math.cos(a) * r;
				const gy = worldY + Math.sin(a) * r;
				const tooth = this.sampleTooth(gx, gy);
				const alpha = (0.3 + tooth * 0.48) * (1 - (r / radius) * 0.42);
				const size = 2.8 + rng() * 4.0;

				for (const entry of tileEntries) {
					const ly = gy - entry.top;
					if (ly < -8 || ly > TILE_HEIGHT + 8) continue;
					entry.ctx.fillStyle = `rgba(0,0,0,${alpha.toFixed(3)})`;
					entry.ctx.beginPath();
					entry.ctx.arc(gx, ly, size * 0.5, 0, Math.PI * 2);
					entry.ctx.fill();
				}
			}

			for (const entry of tileEntries) {
				entry.ctx.restore();
			}
			return;
		}

		const rgb = this.rgbById.get(stick.id);
		if (!rgb) return;

		const cosA = Math.cos(angle);
		const sinA = Math.sin(angle);
		const rx = radius * 0.88;
		const ry = radius * 1.18;
		const grainCount = Math.round(28 + weight * 24);
		const opacityBoost = stick.isLight ? 1.18 : 1.05;

		for (let i = 0; i < grainCount; i++) {
			const u = (rng() + rng() - 1) * rx;
			const v = (rng() + rng() - 1) * ry;
			const distNorm = Math.hypot(u / rx, v / ry);
			if (distNorm > 1.08) continue;

			const gx = worldX + u * cosA - v * sinA;
			const gy = worldY + u * sinA + v * cosA;
			const tooth = this.sampleTooth(gx, gy);

			// Paper tooth valley skip: rich waxy core under pressure, authentic dry skip along edges
			const threshold = 0.43 - weight * 0.25 + distNorm * 0.19;
			if (tooth < threshold) continue;

			const peakStrength = Math.min(1, (tooth - threshold) / (1 - threshold + 0.001));
			const edgeFade = Math.max(0, 1 - distNorm * 0.56);
			const alpha = Math.min(
				0.88,
				(0.22 + peakStrength * 0.58) * edgeFade * (0.72 + weight * 0.38) * opacityBoost
			);

			const jitter = Math.round((rng() - 0.5) * 16);
			const r = Math.min(255, Math.max(0, rgb.r + jitter));
			const g = Math.min(255, Math.max(0, rgb.g + jitter));
			const b = Math.min(255, Math.max(0, rgb.b + jitter));

			const fw = 1.3 + rng() * 2.15;
			const fh = 1.05 + rng() * 1.8;

			for (const entry of tileEntries) {
				const ly = gy - entry.top;
				if (ly < -4 || ly > TILE_HEIGHT + 4) continue;
				entry.ctx.fillStyle = `rgba(${r},${g},${b},${alpha.toFixed(3)})`;
				entry.ctx.fillRect(gx - fw * 0.5, ly - fh * 0.5, fw, fh);
			}
		}
	}

	private replayStroke(stroke: WaxStroke, cx: number): void {
		const stick = this.sticksById.get(stroke.stickId);
		if (!stick || stroke.points.length === 0) return;

		const rng = mulberry32(stroke.seed);
		const pts = stroke.points;

		const firstX = cx + pts[0].dx;
		const firstY = pts[0].y;
		this.stampNib(firstX, firstY, 0, pts[0].weight, stick, rng);

		if (pts.length === 1) return;

		let lastX = firstX;
		let lastY = firstY;
		let lastW = pts[0].weight;
		let midX = firstX;
		let midY = firstY;

		for (let i = 1; i < pts.length; i++) {
			const x = cx + pts[i].dx;
			const y = pts[i].y;
			const w = pts[i].weight;
			const nextMidX = (lastX + x) * 0.5;
			const nextMidY = (lastY + y) * 0.5;

			this.renderQuadCurve(midX, midY, lastX, lastY, nextMidX, nextMidY, lastW, w, stick, rng);

			lastX = x;
			lastY = y;
			lastW = w;
			midX = nextMidX;
			midY = nextMidY;
		}

		this.renderLineSegment(midX, midY, lastX, lastY, lastW, lastW, stick, rng);
	}

	private rebuildTiles(startTile: number, endTile: number): void {
		for (let t = startTile; t <= endTile; t++) {
			const tile = this.tiles.get(t);
			if (tile) {
				tile.canvas.remove();
				this.tiles.delete(t);
			}
		}

		const rangeMinY = startTile * TILE_HEIGHT - 36;
		const rangeMaxY = (endTile + 1) * TILE_HEIGHT + 36;
		const cx = this.getCenterX();

		for (const stroke of this.strokes) {
			if (stroke.maxY < rangeMinY || stroke.minY > rangeMaxY) continue;
			this.replayStroke(stroke, cx);
		}
	}

	private rebuildAllTiles(): void {
		for (const tile of this.tiles.values()) {
			tile.canvas.remove();
		}
		this.tiles.clear();

		const cx = this.getCenterX();
		for (const stroke of this.strokes) {
			this.replayStroke(stroke, cx);
		}
		this.callbacks?.onTilesRebuilt?.();
	}
}

/** Generates a crisp native-speed SVG cursor tinted with the active wax stick */
export function createStickCursor(stick: WaxStick): string {
	if (stick.isEraser) {
		const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28"><g transform="rotate(-35 14 14)"><rect x="8" y="3" width="12" height="19" rx="1.8" fill="${stick.pigment}" stroke="#111110" stroke-width="1.25"/><rect x="8" y="13" width="12" height="9" rx="1" fill="#F4F1EA" stroke="#111110" stroke-width="1.25"/><line x1="8" y1="16" x2="20" y2="16" stroke="#6C6860" stroke-width="1"/></g></svg>`;
		return `url("data:image/svg+xml,${encodeURIComponent(svg)}") 6 22, crosshair`;
	}

	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30" viewBox="0 0 30 30"><g transform="rotate(35 6 24)"><polygon points="4,24 8,24 9.5,18 2.5,18" fill="${stick.pigment}" stroke="#111110" stroke-width="1.15" stroke-linejoin="round"/><rect x="2.5" y="4" width="7" height="14" rx="0.8" fill="${stick.wrapper}" stroke="#111110" stroke-width="1.15"/><rect x="2.5" y="14" width="7" height="2" fill="${stick.pigment}"/><line x1="2.5" y1="12" x2="9.5" y2="12" stroke="#111110" stroke-width="1"/><line x1="2.5" y1="7" x2="9.5" y2="7" stroke="#111110" stroke-width="1"/></g></svg>`;
	return `url("data:image/svg+xml,${encodeURIComponent(svg)}") 3 25, crosshair`;
}
