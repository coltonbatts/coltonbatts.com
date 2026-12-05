export interface WetSpot {
	id: number;
	x: number;
	y: number;
	radius: number;
}

interface ActiveDrip {
	x: number;
	y: number;
	vx: number;
	vy: number;
	radius: number;
	life: number;
	maxLife: number;
	lastSpotY: number;
}

interface ActiveSpread {
	x: number;
	y: number;
	currentR: number;
	targetR: number;
	seed: number;
	tintHex: string | null;
}

const TILE_HEIGHT = 1024;
const MAX_DPR = 2;

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * Comedy-of-errors wet-paper spill engine.
 * Clicking "Clean Page" pours water directly onto the museum alabaster paper,
 * leaving soggy damp puddles, murky watercolor tide-lines, glossy wet highlights,
 * and slow downward gravity drips that tiny gallery helpers must physically
 * blot and mop dry beneath their towels — never magically disappearing.
 */
export class WaterSpillEngine {
	private readonly stage: HTMLElement;
	private readonly onWetChange?: (hasWater: boolean) => void;
	private readonly tiles = new Map<number, { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D }>();

	private wetSpots: WetSpot[] = [];
	private activeSpreads: ActiveSpread[] = [];
	private activeDrips: ActiveDrip[] = [];
	private nextSpotId = 1;
	private stageWidth = 0;
	private stageHeight = 0;
	private dpr = 1;
	private rafId: number | null = null;
	private lastTs = 0;

	constructor(stage: HTMLElement, onWetChange?: (hasWater: boolean) => void) {
		this.stage = stage;
		this.onWetChange = onWetChange;
		this.syncStageDimensions();
	}

	public hasWater(): boolean {
		return this.wetSpots.length > 0 || this.activeSpreads.length > 0 || this.activeDrips.length > 0;
	}

	public getWetSpots(): WetSpot[] {
		return this.wetSpots.map((s) => ({ ...s }));
	}

	public removeWetSpot(id: number): void {
		const idx = this.wetSpots.findIndex((s) => s.id === id);
		if (idx === -1) return;
		this.wetSpots.splice(idx, 1);
		if (this.wetSpots.length === 0 && this.activeDrips.length === 0 && this.activeSpreads.length === 0) {
			// All wet spots have been physically blotted dry by helpers — prune now-empty water tile DOM nodes
			for (const tile of this.tiles.values()) {
				tile.canvas.remove();
			}
			this.tiles.clear();
			this.onWetChange?.(false);
		}
	}

	/**
	 * Pour an organic splash of water onto the page around document coordinates (pageX, pageY),
	 * spreading soaked damp puddles and launching 3–5 slow downward gravity drips.
	 */
	public pourAt(pageX: number, pageY: number, reducedMotion = false, tintHex: string | null = null): void {
		this.syncStageDimensions();
		const mobile = this.stageWidth <= 768;
		const mainR = mobile ? 44 + Math.random() * 18 : 58 + Math.random() * 24;
		const safeX = Math.max(mainR + 14, Math.min(this.stageWidth - mainR - 14, pageX));
		const safeY = Math.max(96, Math.min(this.stageHeight - 120, pageY));

		if (reducedMotion) {
			this.stampWetBlob(safeX, safeY, mainR, Date.now(), tintHex);
			this.registerWetCluster(safeX, safeY, mainR);
			this.onWetChange?.(true);
			return;
		}

		// Main soaked puddle + 2 overlapping secondary lobes so the silhouette looks organically spilled
		this.activeSpreads.push({
			x: safeX,
			y: safeY,
			currentR: mainR * 0.25,
			targetR: mainR,
			seed: (Date.now() ^ Math.floor(safeX * 19)) >>> 0,
			tintHex,
		});

		const lobeCount = 2;
		for (let i = 0; i < lobeCount; i++) {
			const ang = Math.random() * Math.PI * 2;
			const dist = mainR * (0.45 + Math.random() * 0.42);
			const lx = Math.max(36, Math.min(this.stageWidth - 36, safeX + Math.cos(ang) * dist));
			const ly = Math.max(88, safeY + Math.sin(ang) * dist * 0.78);
			const lr = mainR * (0.45 + Math.random() * 0.28);
			this.activeSpreads.push({
				x: lx,
				y: ly,
				currentR: lr * 0.22,
				targetR: lr,
				seed: ((Date.now() + i * 7919) ^ Math.floor(lx * 31)) >>> 0,
				tintHex,
			});
		}

		// Satellite splash droplets scattered around the splash impact
		const spatterCount = mobile ? 5 : 8;
		for (let i = 0; i < spatterCount; i++) {
			const ang = Math.random() * Math.PI * 2;
			const dist = mainR * (1.05 + Math.random() * 0.72);
			const sx = Math.max(18, Math.min(this.stageWidth - 18, safeX + Math.cos(ang) * dist));
			const sy = Math.max(80, safeY + Math.sin(ang) * dist * 0.85);
			const sr = 6 + Math.random() * 11;
			this.stampWetBlob(sx, sy, sr, (Date.now() + i * 131) >>> 0, tintHex);
			this.wetSpots.push({ id: this.nextSpotId++, x: sx, y: sy, radius: Math.max(18, sr + 10) });
		}

		// 3–5 slow gravity water drips oozing down the alabaster paper
		const dripCount = mobile ? 3 : 4;
		for (let i = 0; i < dripCount; i++) {
			const dx = safeX + (Math.random() - 0.5) * mainR * 1.25;
			const dy = safeY + mainR * (0.38 + Math.random() * 0.35);
			const life = 0.85 + Math.random() * 0.75;
			this.activeDrips.push({
				x: Math.max(20, Math.min(this.stageWidth - 20, dx)),
				y: dy,
				vx: (Math.random() - 0.5) * 8,
				vy: 58 + Math.random() * 52,
				radius: 4.5 + Math.random() * 3.8,
				life,
				maxLife: life,
				lastSpotY: dy,
			});
		}

		this.onWetChange?.(true);
		this.wake();
	}

	/** Physically blot/mop up wet puddles & drips right beneath a helper's moving towel */
	public mopAt(pageX: number, pageY: number, radius = 28): void {
		const margin = radius + 8;
		const minTile = Math.max(0, Math.floor((pageY - margin) / TILE_HEIGHT));
		const maxTile = Math.max(0, Math.floor((pageY + margin) / TILE_HEIGHT));

		for (let t = minTile; t <= maxTile; t++) {
			const tile = this.tiles.get(t);
			if (!tile) continue;
			const top = t * TILE_HEIGHT;
			const ly = pageY - top;
			tile.ctx.save();
			tile.ctx.globalCompositeOperation = 'destination-out';
			const grad = tile.ctx.createRadialGradient(pageX, ly, radius * 0.42, pageX, ly, radius);
			grad.addColorStop(0, 'rgba(0,0,0,1)');
			grad.addColorStop(0.76, 'rgba(0,0,0,0.92)');
			grad.addColorStop(1, 'rgba(0,0,0,0)');
			tile.ctx.fillStyle = grad;
			tile.ctx.beginPath();
			tile.ctx.arc(pageX, ly, radius, 0, Math.PI * 2);
			tile.ctx.fill();
			tile.ctx.restore();
		}
	}

	/** Continuous towel/mop swath between two helper frames so no soggy strips are skipped */
	public mopSegment(x0: number, y0: number, x1: number, y1: number, radius = 28): void {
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
			tile.ctx.strokeStyle = 'rgba(0,0,0,1)';
			tile.ctx.lineWidth = radius * 1.55;
			tile.ctx.beginPath();
			tile.ctx.moveTo(x0, y0 - top);
			tile.ctx.lineTo(x1, y1 - top);
			tile.ctx.stroke();

			tile.ctx.strokeStyle = 'rgba(0,0,0,0.45)';
			tile.ctx.lineWidth = radius * 2.05;
			tile.ctx.beginPath();
			tile.ctx.moveTo(x0, y0 - top);
			tile.ctx.lineTo(x1, y1 - top);
			tile.ctx.stroke();
			tile.ctx.restore();
		}
	}

	/** Only used on instant reduced-motion clear or destroy */
	public clearImmediate(): void {
		this.wetSpots = [];
		this.activeSpreads = [];
		this.activeDrips = [];
		if (this.rafId !== null) {
			cancelAnimationFrame(this.rafId);
			this.rafId = null;
		}
		for (const tile of this.tiles.values()) {
			tile.canvas.remove();
		}
		this.tiles.clear();
		this.onWetChange?.(false);
	}

	public destroy(): void {
		this.clearImmediate();
	}

	private registerWetCluster(cx: number, cy: number, radius: number): void {
		// Break large puddle into overlapping mop targets so helpers visibly traverse the whole puddle
		this.wetSpots.push({ id: this.nextSpotId++, x: cx, y: cy, radius: Math.max(26, radius * 0.65) });
		if (radius > 32) {
			const ring = 4;
			for (let i = 0; i < ring; i++) {
				const a = (i / ring) * Math.PI * 2 + 0.4;
				this.wetSpots.push({
					id: this.nextSpotId++,
					x: cx + Math.cos(a) * radius * 0.56,
					y: cy + Math.sin(a) * radius * 0.52,
					radius: Math.max(24, radius * 0.52),
				});
			}
		}
	}

	private syncStageDimensions(): void {
		this.stageWidth = document.documentElement.clientWidth || window.innerWidth;
		this.stageHeight = Math.max(
			document.documentElement.scrollHeight,
			document.body.scrollHeight,
			window.innerHeight
		);
		this.dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
	}

	private getOrCreateTile(tileIndex: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
		if (tileIndex < 0) return null;
		const existing = this.tiles.get(tileIndex);
		if (existing) return existing;

		const tileTop = tileIndex * TILE_HEIGHT;
		const tileH = Math.min(TILE_HEIGHT, Math.max(256, this.stageHeight - tileTop));
		const canvas = document.createElement('canvas');
		canvas.className = 'wax-stage__tile wax-stage__tile--water';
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

	private wake(): void {
		if (this.rafId !== null) return;
		this.lastTs = performance.now();
		this.rafId = requestAnimationFrame(this.tick);
	}

	private tick = (ts: number): void => {
		const dt = Math.min(0.032, Math.max(0.004, (ts - this.lastTs) / 1000));
		this.lastTs = ts;

		// 1. Expand organic soaked water puddles smoothly outward
		for (let i = this.activeSpreads.length - 1; i >= 0; i--) {
			const sp = this.activeSpreads[i];
			const stepR = (sp.targetR - sp.currentR) * Math.min(1, dt * 8.5) + dt * 28;
			sp.currentR = Math.min(sp.targetR, sp.currentR + stepR);
			this.stampWetBlob(sp.x, sp.y, sp.currentR, sp.seed, sp.tintHex);

			if (sp.currentR >= sp.targetR - 0.5) {
				this.registerWetCluster(sp.x, sp.y, sp.targetR);
				this.activeSpreads.splice(i, 1);
			}
		}

		// 2. Run slow downward gravity drips down the soggy paper
		for (let i = this.activeDrips.length - 1; i >= 0; i--) {
			const d = this.activeDrips[i];
			d.life -= dt;
			const prevX = d.x;
			const prevY = d.y;
			d.vx += (Math.random() - 0.5) * 18 * dt;
			d.vx *= 0.92;
			d.vy *= Math.pow(0.975, dt * 60);
			d.x = Math.max(16, Math.min(this.stageWidth - 16, d.x + d.vx * dt));
			d.y = Math.min(this.stageHeight - 40, d.y + d.vy * dt);

			const fade = Math.max(0.35, d.life / d.maxLife);
			this.stampDripSegment(prevX, prevY, d.x, d.y, d.radius * fade);

			if (d.y - d.lastSpotY >= 26 || d.life <= 0) {
				this.wetSpots.push({ id: this.nextSpotId++, x: d.x, y: d.y, radius: 22 });
				d.lastSpotY = d.y;
			}

			if (d.life <= 0) {
				// Tiny pooled teardrop bead at the end of the drip
				this.stampWetBlob(d.x, d.y, d.radius * 1.45, Math.floor(d.x * 17 + d.y * 23), null);
				this.activeDrips.splice(i, 1);
			}
		}

		if (this.activeSpreads.length > 0 || this.activeDrips.length > 0) {
			this.rafId = requestAnimationFrame(this.tick);
		} else {
			this.rafId = null;
		}
	};

	/** Draws an organic irregular wet-paper puddle with damp tide-line & glossy specular sheen */
	private stampWetBlob(cx: number, cy: number, radius: number, seed: number, tintHex: string | null): void {
		const margin = radius * 1.35 + 6;
		const minTile = Math.max(0, Math.floor((cy - margin) / TILE_HEIGHT));
		const maxTile = Math.max(0, Math.floor((cy + margin) / TILE_HEIGHT));
		const rng = mulberry32(seed);

		// Deterministic irregular organic blob harmonics
		const p1 = rng() * Math.PI * 2;
		const p2 = rng() * Math.PI * 2;
		const p3 = rng() * Math.PI * 2;
		const a1 = 0.08 + rng() * 0.12;
		const a2 = 0.05 + rng() * 0.09;
		const a3 = 0.03 + rng() * 0.06;

		for (let t = minTile; t <= maxTile; t++) {
			const tile = this.getOrCreateTile(t);
			if (!tile) continue;
			const top = t * TILE_HEIGHT;
			const ly = cy - top;
			const ctx = tile.ctx;

			ctx.save();
			ctx.beginPath();
			const verts = 28;
			for (let i = 0; i <= verts; i++) {
				const theta = (i / verts) * Math.PI * 2;
				const wobble =
					1 +
					a1 * Math.sin(theta * 2 + p1) +
					a2 * Math.cos(theta * 3 + p2) +
					a3 * Math.sin(theta * 5 + p3);
				const px = cx + Math.cos(theta) * radius * wobble;
				const py = ly + Math.sin(theta) * radius * wobble * 0.92;
				if (i === 0) ctx.moveTo(px, py);
				else ctx.lineTo(px, py);
			}
			ctx.closePath();

			// Translucent wet-stain absorption gradient (darkens alabaster realistically without looking milky on dark prints!)
			const grad = ctx.createRadialGradient(
				cx - radius * 0.22,
				ly - radius * 0.22,
				radius * 0.08,
				cx,
				ly,
				radius * 1.15
			);
			grad.addColorStop(0, 'rgba(72, 66, 54, 0.09)');
			grad.addColorStop(0.58, 'rgba(64, 58, 46, 0.14)');
			grad.addColorStop(0.86, 'rgba(48, 42, 34, 0.21)');
			grad.addColorStop(1, 'rgba(42, 36, 28, 0.03)');
			ctx.fillStyle = grad;
			ctx.fill();

			// Subtle murky tinted water runoff when splashing near wax pigment
			if (tintHex) {
				ctx.globalAlpha = 0.11;
				ctx.fillStyle = tintHex;
				ctx.fill();
				ctx.globalAlpha = 1;
			}

			// Damp watercolor tide-line rim where water pools on heavy cotton paper
			ctx.strokeStyle = 'rgba(48, 42, 34, 0.22)';
			ctx.lineWidth = 1.4;
			ctx.stroke();

			// Crisp liquid glass specular crescent along the upper-left curve
			ctx.beginPath();
			ctx.arc(cx - radius * 0.15, ly - radius * 0.14, radius * 0.64, Math.PI * 1.1, Math.PI * 1.54);
			ctx.strokeStyle = 'rgba(255, 254, 248, 0.36)';
			ctx.lineWidth = Math.max(1.1, radius * 0.05);
			ctx.lineCap = 'round';
			ctx.stroke();

			ctx.restore();
		}
	}

	private stampDripSegment(x0: number, y0: number, x1: number, y1: number, radius: number): void {
		const minY = Math.min(y0, y1) - radius - 4;
		const maxY = Math.max(y0, y1) + radius + 4;
		const minTile = Math.max(0, Math.floor(minY / TILE_HEIGHT));
		const maxTile = Math.max(0, Math.floor(maxY / TILE_HEIGHT));

		for (let t = minTile; t <= maxTile; t++) {
			const tile = this.getOrCreateTile(t);
			if (!tile) continue;
			const top = t * TILE_HEIGHT;
			const ctx = tile.ctx;
			ctx.save();
			ctx.lineCap = 'round';

			// Wet soaked trail
			ctx.beginPath();
			ctx.moveTo(x0, y0 - top);
			ctx.lineTo(x1, y1 - top);
			ctx.strokeStyle = 'rgba(58, 52, 42, 0.2)';
			ctx.lineWidth = radius * 1.5;
			ctx.stroke();

			// Glossy wet highlight spine down the drip
			ctx.beginPath();
			ctx.moveTo(x0 - radius * 0.22, y0 - top);
			ctx.lineTo(x1 - radius * 0.22, y1 - top);
			ctx.strokeStyle = 'rgba(255, 254, 248, 0.34)';
			ctx.lineWidth = Math.max(0.9, radius * 0.35);
			ctx.stroke();

			ctx.restore();
		}
	}
}
