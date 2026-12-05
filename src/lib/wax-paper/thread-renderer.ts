import type { RopeFrame } from './rope';

interface FiberSpec {
	/** Normalized arc-length position along thread [0.02 .. 0.98] */
	u: number;
	/** Side of thread (-1 or 1) */
	side: number;
	/** Outward angle offset in radians */
	angle: number;
	/** Fiber length in CSS px */
	length: number;
	/** Curvature bend */
	bend: number;
	/** Base opacity */
	alpha: number;
	/** Light vs deep crimson tone */
	bright: boolean;
}

interface SplineSample {
	x: number;
	y: number;
	tx: number;
	ty: number;
	nx: number;
	ny: number;
	s: number;
}

interface PlasterFleck {
	x: number;
	y: number;
	vx: number;
	vy: number;
	size: number;
	alpha: number;
	life: number;
	maxLife: number;
	tone: string;
}

export interface RedThreadRendererOptions {
	nailSrc?: string;
	nailHeadSrc?: string;
	onAssetReady?: () => void;
}

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function buildFiberTable(count: number): FiberSpec[] {
	const rng = mulberry32(84217);
	const fibers: FiberSpec[] = [];
	for (let i = 0; i < count; i++) {
		fibers.push({
			u: 0.02 + rng() * 0.96,
			side: rng() > 0.5 ? 1 : -1,
			angle: (rng() - 0.5) * 0.78,
			length: 2.1 + rng() * 3.6,
			bend: (rng() - 0.5) * 2.4,
			alpha: 0.21 + rng() * 0.25,
			bright: rng() > 0.45,
		});
	}
	return fibers;
}

/**
 * High-definition Retina Canvas renderer for:
 * - A studio-photographed, oxidized & pitted old steel wall nail protruding at an angle
 *   from a faint dusty plaster chip / wall pinhole with realistic wall cast shadow
 * - Loosening extraction, shed plaster flecks, empty pinhole scar when detached, and 2-tap hammer pulse
 * - A 3-ply twisted crimson cotton thread looped snugly behind the dirty iron nail head,
 *   with deterministic micro-fuzz fibers, progressive wall shadow, and a cinched bottom knot
 *   with frayed tail ends through the box eyelet.
 */
export class RedThreadRenderer {
	public static readonly DESKTOP_WIDTH = 660;
	public static readonly DESKTOP_HEIGHT = 560;
	public static readonly DESKTOP_ORIGIN_X = 330;
	public static readonly DESKTOP_ORIGIN_Y = 64;

	// Compact mobile bounds keep (WIDTH - ORIGIN_X = 32px) strictly inside right margin (0px overflow)
	public static readonly MOBILE_WIDTH = 236;
	public static readonly MOBILE_HEIGHT = 250;
	public static readonly MOBILE_ORIGIN_X = 204;
	public static readonly MOBILE_ORIGIN_Y = 44;

	private readonly canvas: HTMLCanvasElement;
	private readonly ctx: CanvasRenderingContext2D | null;
	private readonly fibers: FiberSpec[];
	private readonly onAssetReady?: () => void;

	private nailImg: HTMLImageElement | null = null;
	private nailHeadImg: HTMLImageElement | null = null;
	private nailLoaded = false;
	private nailHeadLoaded = false;

	private dpr = 0;
	private compact = false;
	private extendedHeight = 0;
	private viewWidth = RedThreadRenderer.DESKTOP_WIDTH;
	private viewHeight = RedThreadRenderer.DESKTOP_HEIGHT;
	private originX = RedThreadRenderer.DESKTOP_ORIGIN_X;
	private originY = RedThreadRenderer.DESKTOP_ORIGIN_Y;
	private thickness = 2.65;

	// Lightweight falling plaster dust flecks shed during pull or hammer re-hang
	private flecks: PlasterFleck[] = [];
	private fleckRafId: number | null = null;
	private lastFleckTs = 0;
	private lastRenderedFrame: RopeFrame | null = null;

	constructor(canvas: HTMLCanvasElement, options?: RedThreadRendererOptions) {
		this.canvas = canvas;
		this.ctx = canvas.getContext('2d');
		this.fibers = buildFiberTable(96);
		this.onAssetReady = options?.onAssetReady;
		this.configureResolution();

		if (options?.nailSrc) {
			const img = new Image();
			img.decoding = 'async';
			img.onload = () => {
				this.nailLoaded = true;
				this.onAssetReady?.();
			};
			img.src = options.nailSrc;
			this.nailImg = img;
		}

		if (options?.nailHeadSrc) {
			const headImg = new Image();
			headImg.decoding = 'async';
			headImg.onload = () => {
				this.nailHeadLoaded = true;
				this.onAssetReady?.();
			};
			headImg.src = options.nailHeadSrc;
			this.nailHeadImg = headImg;
		}
	}

	public setCompact(compact: boolean): void {
		const changed = this.compact !== compact;
		this.compact = compact;
		this.thickness = compact ? 2.05 : 2.65;
		this.viewWidth = compact ? RedThreadRenderer.MOBILE_WIDTH : RedThreadRenderer.DESKTOP_WIDTH;
		this.originX = compact ? RedThreadRenderer.MOBILE_ORIGIN_X : RedThreadRenderer.DESKTOP_ORIGIN_X;
		this.originY = compact ? RedThreadRenderer.MOBILE_ORIGIN_Y : RedThreadRenderer.DESKTOP_ORIGIN_Y;
		this.syncViewHeight();
		if (changed) {
			this.dpr = 0;
			this.configureResolution();
		}
	}

	/** Temporarily extend vertical canvas coverage when the nail & thread crash down to the viewport floor */
	public setExtendedHeight(minHeightPx: number): void {
		const next = Math.max(0, Math.round(minHeightPx));
		if (Math.abs(next - this.extendedHeight) < 8) return;
		this.extendedHeight = next;
		this.syncViewHeight();
		this.configureResolution();
		if (this.lastRenderedFrame) {
			this.render(this.lastRenderedFrame);
		}
	}

	private syncViewHeight(): void {
		const baseH = this.compact ? RedThreadRenderer.MOBILE_HEIGHT : RedThreadRenderer.DESKTOP_HEIGHT;
		this.viewHeight = Math.max(baseH, this.extendedHeight);
	}

	public configureResolution(): void {
		const nextDpr = Math.min(window.devicePixelRatio || 1, 3);
		const expectedW = Math.round(this.viewWidth * nextDpr);
		const expectedH = Math.round(this.viewHeight * nextDpr);
		if (nextDpr === this.dpr && this.canvas.width === expectedW && this.canvas.height === expectedH) return;
		this.dpr = nextDpr;
		this.canvas.width = expectedW;
		this.canvas.height = expectedH;
		this.canvas.style.width = `${this.viewWidth}px`;
		this.canvas.style.height = `${this.viewHeight}px`;
	}

	/** Shed tiny authentic alabaster/taupe plaster dust flecks from the wall pinhole */
	public spawnPlasterFlecks(count = 6, intensity = 1): void {
		const box = this.getNailDrawBox();
		const tones = ['rgba(208, 200, 186, ', 'rgba(138, 126, 112, ', 'rgba(92, 82, 72, ', 'rgba(232, 226, 214, '];
		for (let i = 0; i < count; i++) {
			const life = 0.55 + Math.random() * 0.65;
			this.flecks.push({
				x: box.entryX + (Math.random() - 0.5) * 6,
				y: box.entryY + (Math.random() - 0.5) * 4,
				vx: (Math.random() - 0.5) * 48 * intensity,
				vy: -14 + Math.random() * 26 * intensity,
				size: 0.9 + Math.random() * 1.9,
				alpha: 0.45 + Math.random() * 0.42,
				life,
				maxLife: life,
				tone: tones[Math.floor(Math.random() * tones.length)],
			});
		}
		if (this.fleckRafId === null) {
			this.lastFleckTs = performance.now();
			this.fleckRafId = requestAnimationFrame(this.tickFlecks);
		}
	}

	private tickFlecks = (ts: number): void => {
		const dt = Math.min(0.032, Math.max(0.004, (ts - this.lastFleckTs) / 1000));
		this.lastFleckTs = ts;

		for (let i = this.flecks.length - 1; i >= 0; i--) {
			const f = this.flecks[i];
			f.life -= dt;
			if (f.life <= 0) {
				this.flecks.splice(i, 1);
				continue;
			}
			f.vy += 310 * dt;
			f.vx *= Math.pow(0.95, dt * 60);
			f.x += f.vx * dt;
			f.y += f.vy * dt;
		}

		if (this.lastRenderedFrame) {
			this.render(this.lastRenderedFrame);
		}

		if (this.flecks.length > 0) {
			this.fleckRafId = requestAnimationFrame(this.tickFlecks);
		} else {
			this.fleckRafId = null;
		}
	};

	public render(frame: RopeFrame): void {
		this.lastRenderedFrame = frame;
		const ctx = this.ctx;
		if (!ctx || frame.points.length < 2) return;

		ctx.save();
		ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
		ctx.clearRect(0, 0, this.viewWidth, this.viewHeight);
		ctx.translate(this.originX, this.originY);

		const samples = this.sampleSpline(frame.points, 0.85);
		if (samples.length < 2) {
			ctx.restore();
			return;
		}
		const totalLen = samples[samples.length - 1].s || 1;
		const isDetached = frame.nailState === 'detached';

		// 1. Permanent dusty plaster wall pinhole scar (+ wall nail shadow when mounted/pulling/rehanging)
		this.drawWallPlasterAndNailShadow(ctx, frame);

		// 2. Full rusted steel nail (at pinhole when mounted, sliding out while pulling, or falling with thread)
		this.drawRustedNailBase(ctx, frame);

		// 3. Progressive wall cast shadow of the 3-ply red thread
		this.drawProgressiveShadow(ctx, samples, totalLen, frame);

		// 4. Micro stray cotton fibers along the thread edges
		this.drawMicroFibers(ctx, samples, totalLen);

		// 5. 3-ply twisted crimson cotton thread hanging from the rusty shank collar
		this.drawTwistedThread(ctx, samples);

		// 6. Top shank wrap loop & bottom cinched grommet knot with loose frayed tail ends
		this.drawKnotsAndTails(ctx, samples, frame);

		// 7. Dirty hammered iron nail head sitting physically in front of the red loop
		this.drawRustedNailHeadForeground(ctx, frame);

		// 8. Subtle hammer tap shock ring when seating the nail back into the plaster wall
		if (!isDetached && frame.hammerPulse > 0.02) {
			this.drawHammerPulse(ctx, frame.hammerPulse);
		}

		// 9. Shed plaster dust flecks drifting down the gallery wall
		if (this.flecks.length > 0) {
			this.drawPlasterFlecks(ctx);
		}

		ctx.restore();
	}

	public destroy(): void {
		if (this.fleckRafId !== null) {
			cancelAnimationFrame(this.fleckRafId);
			this.fleckRafId = null;
		}
		this.flecks = [];
	}

	private getNailDrawBox(): { x: number; y: number; w: number; h: number; entryX: number; entryY: number; scale: number } {
		const s = this.compact ? 0.82 : 1.0;
		const w = 27.5 * s;
		const h = w * (161 / 192);
		// Position nail so the neck collar where the thread loops sits directly at (0, 0)
		// In studio-old-nail.webp (192x161): head center ~(0.29, 0.36), neck collar ~(0.46, 0.49), shank wall tip ~(0.88, 0.84)
		const x = -w * 0.45;
		const y = -h * 0.49;
		const entryX = x + w * 0.87;
		const entryY = y + h * 0.83;
		return { x, y, w, h, entryX, entryY, scale: s };
	}

	private getNailTransform(frame: RopeFrame): { tx: number; ty: number; rot: number; scale: number } {
		const s = this.compact ? 0.82 : 1.0;
		if (frame.nailState === 'detached') {
			return {
				tx: frame.nailX,
				ty: frame.nailY,
				rot: frame.nailAngleRad,
				scale: s,
			};
		}

		// Slide outward along the nail's protruding diagonal axis (-0.76, -0.65) as pull rises
		const pullOut = frame.nailPull * 9.5 * s;
		return {
			tx: frame.nailX - pullOut * 0.76,
			ty: frame.nailY - pullOut * 0.65,
			rot: frame.nailAngleRad,
			scale: s * (1 + frame.nailPull * 0.045),
		};
	}

	private drawWallPlasterAndNailShadow(ctx: CanvasRenderingContext2D, frame: RopeFrame): void {
		const box = this.getNailDrawBox();
		const s = box.scale;
		const ex = box.entryX;
		const ey = box.entryY;
		const isDetached = frame.nailState === 'detached';

		// Faint dusty plaster & iron-oxide smudge halo around the wall entry point
		const smudgeGrad = ctx.createRadialGradient(ex - 0.5 * s, ey + 0.6 * s, 0.6 * s, ex, ey + 0.8 * s, 9.5 * s);
		smudgeGrad.addColorStop(0, isDetached ? 'rgba(54, 46, 38, 0.28)' : 'rgba(62, 54, 46, 0.22)');
		smudgeGrad.addColorStop(0.35, 'rgba(84, 72, 60, 0.12)');
		smudgeGrad.addColorStop(0.7, 'rgba(110, 98, 84, 0.045)');
		smudgeGrad.addColorStop(1, 'rgba(110, 98, 84, 0)');
		ctx.beginPath();
		ctx.arc(ex, ey + 0.8 * s, 9.5 * s, 0, Math.PI * 2);
		ctx.fillStyle = smudgeGrad;
		ctx.fill();

		// Chipped plaster recess & hairline stress fracture at nail puncture
		ctx.save();
		ctx.beginPath();
		ctx.ellipse(ex + 0.4 * s, ey + 0.3 * s, (isDetached ? 3.8 : 3.2) * s, (isDetached ? 3.1 : 2.5) * s, 0.45, 0, Math.PI * 2);
		ctx.fillStyle = isDetached ? 'rgba(216, 210, 198, 0.94)' : 'rgba(222, 218, 208, 0.85)';
		ctx.fill();
		ctx.strokeStyle = isDetached ? 'rgba(64, 56, 48, 0.38)' : 'rgba(72, 65, 56, 0.28)';
		ctx.lineWidth = 0.65 * s;
		ctx.stroke();

		// Dark nail entry pinhole (deeper & crisply visible as an empty scar when nail is gone)
		ctx.beginPath();
		ctx.ellipse(ex, ey, (isDetached ? 2.4 : 2.1) * s, (isDetached ? 2.0 : 1.7) * s, 0.5, 0, Math.PI * 2);
		ctx.fillStyle = isDetached ? 'rgba(18, 16, 14, 0.78)' : 'rgba(20, 18, 16, 0.56)';
		ctx.fill();

		// Micro-hairline plaster cracks angling from the hammered entry
		ctx.beginPath();
		ctx.moveTo(ex - 1.2 * s, ey + 1.0 * s);
		ctx.lineTo(ex - 3.8 * s, ey + 3.6 * s);
		ctx.lineTo(ex - 5.1 * s, ey + 4.3 * s);
		if (isDetached) {
			ctx.moveTo(ex + 1.6 * s, ey - 1.0 * s);
			ctx.lineTo(ex + 4.4 * s, ey - 2.4 * s);
		}
		ctx.strokeStyle = isDetached ? 'rgba(54, 48, 42, 0.24)' : 'rgba(54, 48, 42, 0.16)';
		ctx.lineWidth = 0.55 * s;
		ctx.stroke();

		// Tiny speck of knocked-loose plaster dust directly below the hole
		ctx.fillStyle = 'rgba(78, 70, 62, 0.22)';
		ctx.fillRect(ex - 0.8 * s, ey + 4.2 * s, 1.1 * s, 0.9 * s);
		ctx.fillRect(ex + 1.6 * s, ey + 5.1 * s, 0.8 * s, 0.8 * s);

		// Cast wall shadow only while the nail is still seated or being pulled from the wall
		if (!isDetached) {
			const pullLen = 1 + frame.nailPull * 0.55;
			ctx.lineCap = 'round';
			ctx.beginPath();
			ctx.moveTo(ex, ey);
			ctx.lineTo(ex + 5.6 * s * pullLen, ey + 7.2 * s * pullLen);
			ctx.strokeStyle = 'rgba(18, 16, 14, 0.12)';
			ctx.lineWidth = 5.6 * s;
			ctx.stroke();

			ctx.beginPath();
			ctx.moveTo(ex - 0.4 * s, ey);
			ctx.lineTo(ex + 4.6 * s * pullLen, ey + 6.4 * s * pullLen);
			ctx.strokeStyle = 'rgba(18, 16, 14, 0.20)';
			ctx.lineWidth = 2.8 * s;
			ctx.stroke();

			ctx.beginPath();
			ctx.ellipse(ex + 3.2 * s * pullLen, ey + 5.6 * s * pullLen, 6.2 * s, 5.1 * s, -0.45, 0, Math.PI * 2);
			ctx.fillStyle = 'rgba(18, 16, 14, 0.13)';
			ctx.fill();

			ctx.beginPath();
			ctx.ellipse(ex + 2.6 * s * pullLen, ey + 4.9 * s * pullLen, 4.4 * s, 3.6 * s, -0.45, 0, Math.PI * 2);
			ctx.fillStyle = 'rgba(18, 16, 14, 0.15)';
			ctx.fill();
		}
		ctx.restore();
	}

	private drawRustedNailBase(ctx: CanvasRenderingContext2D, frame: RopeFrame): void {
		const box = this.getNailDrawBox();
		const tf = this.getNailTransform(frame);

		ctx.save();
		ctx.translate(tf.tx, tf.ty);
		ctx.rotate(tf.rot);

		if (frame.nailState === 'detached') {
			// Subtle cast floor/air shadow directly beneath the fallen nail
			ctx.save();
			ctx.translate(2.5, 4.5);
			ctx.globalAlpha = 0.24;
			ctx.beginPath();
			ctx.ellipse(0, 0, box.w * 0.42, box.h * 0.24, 0.4, 0, Math.PI * 2);
			ctx.fillStyle = '#141210';
			ctx.fill();
			ctx.restore();
		}

		if (this.nailImg && this.nailLoaded) {
			ctx.drawImage(this.nailImg, box.x, box.y, box.w, box.h);
			ctx.restore();
			return;
		}

		const s = box.scale;
		const shankGrad = ctx.createLinearGradient(-2 * s, -2 * s, box.entryX, box.entryY);
		shankGrad.addColorStop(0, '#5A5550');
		shankGrad.addColorStop(0.5, '#3A3632');
		shankGrad.addColorStop(1, '#262320');

		ctx.beginPath();
		ctx.moveTo(box.entryX, box.entryY);
		ctx.lineTo(-2.5 * s, -2.5 * s);
		ctx.strokeStyle = shankGrad;
		ctx.lineWidth = 3.4 * s;
		ctx.lineCap = 'round';
		ctx.stroke();
		ctx.restore();
	}

	private drawRustedNailHeadForeground(ctx: CanvasRenderingContext2D, frame: RopeFrame): void {
		const box = this.getNailDrawBox();
		const tf = this.getNailTransform(frame);
		const s = box.scale;

		ctx.save();
		ctx.translate(tf.tx, tf.ty);
		ctx.rotate(tf.rot);

		ctx.beginPath();
		ctx.ellipse(-2.1 * s, -1.6 * s, 6.0 * s, 5.4 * s, -0.35, 0, Math.PI * 2);
		ctx.fillStyle = 'rgba(16, 12, 10, 0.28)';
		ctx.fill();

		if (this.nailHeadImg && this.nailHeadLoaded) {
			ctx.drawImage(this.nailHeadImg, box.x, box.y, box.w, box.h);
		} else {
			const hx = -3.8 * s;
			const hy = -3.0 * s;
			const r = 5.6 * s;
			ctx.beginPath();
			ctx.ellipse(hx, hy, r, r * 0.92, -0.3, 0, Math.PI * 2);
			const grad = ctx.createRadialGradient(hx - r * 0.3, hy - r * 0.3, r * 0.1, hx, hy, r);
			grad.addColorStop(0, '#726C65');
			grad.addColorStop(0.55, '#4A4540');
			grad.addColorStop(0.85, '#392F28');
			grad.addColorStop(1, '#262321');
			ctx.fillStyle = grad;
			ctx.fill();
		}
		ctx.restore();
	}

	private drawHammerPulse(ctx: CanvasRenderingContext2D, pulse: number): void {
		const box = this.getNailDrawBox();
		const s = box.scale;
		const expand = 1 - pulse;
		const r = (7 + expand * 15) * s;
		ctx.save();
		ctx.beginPath();
		ctx.arc(box.entryX - 3 * s, box.entryY - 2 * s, r, 0, Math.PI * 2);
		ctx.strokeStyle = `rgba(74, 65, 56, ${(pulse * 0.26).toFixed(3)})`;
		ctx.lineWidth = (1.3 - expand * 0.6) * s;
		ctx.stroke();
		ctx.restore();
	}

	private drawPlasterFlecks(ctx: CanvasRenderingContext2D): void {
		ctx.save();
		for (const f of this.flecks) {
			const fade = Math.max(0, Math.min(1, f.life / f.maxLife));
			ctx.fillStyle = `${f.tone}${(f.alpha * fade).toFixed(3)})`;
			ctx.fillRect(f.x, f.y, f.size, f.size * 0.85);
		}
		ctx.restore();
	}

	private sampleSpline(points: ReadonlyArray<{ x: number; y: number }>, stepPx: number): SplineSample[] {
		const raw: Array<{ x: number; y: number }> = [];
		const n = points.length;

		if (n === 2) {
			const dist = Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y);
			const steps = Math.max(2, Math.ceil(dist / stepPx));
			for (let i = 0; i <= steps; i++) {
				const t = i / steps;
				raw.push({
					x: points[0].x + (points[1].x - points[0].x) * t,
					y: points[0].y + (points[1].y - points[0].y) * t,
				});
			}
		} else {
			let p0 = points[0];
			raw.push({ x: p0.x, y: p0.y });

			for (let i = 1; i < n - 1; i++) {
				const ctrl = points[i];
				const p2 =
					i === n - 2
						? points[n - 1]
						: { x: (points[i].x + points[i + 1].x) * 0.5, y: (points[i].y + points[i + 1].y) * 0.5 };

				const segLen = Math.hypot(ctrl.x - p0.x, ctrl.y - p0.y) + Math.hypot(p2.x - ctrl.x, p2.y - ctrl.y);
				const steps = Math.max(2, Math.ceil(segLen / stepPx));

				for (let k = 1; k <= steps; k++) {
					const t = k / steps;
					const inv = 1 - t;
					raw.push({
						x: inv * inv * p0.x + 2 * inv * t * ctrl.x + t * t * p2.x,
						y: inv * inv * p0.y + 2 * inv * t * ctrl.y + t * t * p2.y,
					});
				}
				p0 = p2;
			}
		}

		const samples: SplineSample[] = [];
		let accum = 0;
		for (let i = 0; i < raw.length; i++) {
			const cur = raw[i];
			if (i > 0) {
				accum += Math.hypot(cur.x - raw[i - 1].x, cur.y - raw[i - 1].y);
			}
			const prev = raw[Math.max(0, i - 1)];
			const next = raw[Math.min(raw.length - 1, i + 1)];
			const dx = next.x - prev.x;
			const dy = next.y - prev.y;
			const len = Math.hypot(dx, dy) || 1;
			const tx = dx / len;
			const ty = dy / len;
			samples.push({
				x: cur.x,
				y: cur.y,
				tx,
				ty,
				nx: -ty,
				ny: tx,
				s: accum,
			});
		}
		return samples;
	}

	private drawProgressiveShadow(
		ctx: CanvasRenderingContext2D,
		samples: SplineSample[],
		totalLen: number,
		frame: RopeFrame
	): void {
		const isDetached = frame.nailState === 'detached';
		const maxOffX = isDetached ? 3.5 : Math.max(5.5, frame.shadowX * 0.95);
		const maxOffY = isDetached ? 4.5 : Math.max(6.2, frame.shadowY * 0.74);

		const layers = [
			{ width: this.thickness * 2.8, alpha: 0.055, scale: 1.08 },
			{ width: this.thickness * 1.65, alpha: 0.088, scale: 1.0 },
			{ width: this.thickness * 0.95, alpha: 0.095, scale: 0.94 },
		];

		ctx.lineCap = 'round';
		ctx.lineJoin = 'round';

		for (const layer of layers) {
			ctx.beginPath();
			for (let i = 0; i < samples.length; i++) {
				const pt = samples[i];
				const u = pt.s / totalLen;
				const lift = isDetached ? 0.55 : Math.pow(u, 0.8);
				const sx = pt.x + (3.2 + maxOffX * lift) * layer.scale;
				const sy = pt.y + (3.4 + maxOffY * lift) * layer.scale;
				if (i === 0) ctx.moveTo(sx, sy);
				else ctx.lineTo(sx, sy);
			}
			ctx.strokeStyle = `rgba(17, 15, 13, ${layer.alpha})`;
			ctx.lineWidth = layer.width;
			ctx.stroke();
		}
	}

	private drawMicroFibers(ctx: CanvasRenderingContext2D, samples: SplineSample[], totalLen: number): void {
		ctx.lineCap = 'round';
		const radius = this.thickness * 0.45;

		for (const f of this.fibers) {
			const targetS = f.u * totalLen;
			let lo = 0;
			let hi = samples.length - 1;
			while (lo < hi) {
				const mid = (lo + hi) >> 1;
				if (samples[mid].s < targetS) lo = mid + 1;
				else hi = mid;
			}
			const pt = samples[lo];
			const startX = pt.x + pt.nx * f.side * radius * 0.85;
			const startY = pt.y + pt.ny * f.side * radius * 0.85;

			const cosA = Math.cos(f.angle);
			const sinA = Math.sin(f.angle);
			const ox = pt.nx * f.side * cosA + pt.tx * sinA;
			const oy = pt.ny * f.side * cosA + pt.ty * sinA;

			const endX = startX + ox * f.length;
			const endY = startY + oy * f.length;
			const ctrlX = (startX + endX) * 0.5 + pt.tx * f.bend;
			const ctrlY = (startY + endY) * 0.5 + pt.ty * f.bend;

			ctx.beginPath();
			ctx.moveTo(startX, startY);
			ctx.quadraticCurveTo(ctrlX, ctrlY, endX, endY);
			ctx.strokeStyle = f.bright
				? `rgba(218, 72, 60, ${f.alpha.toFixed(2)})`
				: `rgba(138, 22, 18, ${(f.alpha * 0.92).toFixed(2)})`;
			ctx.lineWidth = 0.55;
			ctx.stroke();
		}
	}

	private drawTwistedThread(ctx: CanvasRenderingContext2D, samples: SplineSample[]): void {
		const r = this.thickness * 0.5;

		ctx.beginPath();
		for (let i = 0; i < samples.length; i++) {
			const pt = samples[i];
			if (i === 0) ctx.moveTo(pt.x, pt.y);
			else ctx.lineTo(pt.x, pt.y);
		}
		ctx.lineCap = 'round';
		ctx.lineJoin = 'round';
		ctx.strokeStyle = '#6B110E';
		ctx.lineWidth = this.thickness;
		ctx.stroke();

		ctx.beginPath();
		for (let i = 0; i < samples.length; i++) {
			const pt = samples[i];
			const lx = pt.x - 0.25;
			const ly = pt.y - 0.2;
			if (i === 0) ctx.moveTo(lx, ly);
			else ctx.lineTo(lx, ly);
		}
		ctx.strokeStyle = '#B5221B';
		ctx.lineWidth = this.thickness * 0.76;
		ctx.stroke();

		const twistFreq = 0.72;
		for (let i = 1; i < samples.length; i++) {
			const pt = samples[i];
			const phase = pt.s * twistFreq;
			const wave = Math.sin(phase);
			const groove = Math.cos(phase);

			const span = r * 0.92;
			const diagX = pt.nx * span + pt.tx * (r * 0.75);
			const diagY = pt.ny * span + pt.ty * (r * 0.75);

			if (wave > 0.15) {
				const intensity = (wave - 0.15) / 0.85;
				ctx.beginPath();
				ctx.moveTo(pt.x - diagX * 0.85, pt.y - diagY * 0.85);
				ctx.lineTo(pt.x + diagX * 0.65, pt.y + diagY * 0.65);
				ctx.strokeStyle = `rgba(222, 68, 56, ${(0.45 + intensity * 0.42).toFixed(2)})`;
				ctx.lineWidth = this.thickness * 0.46;
				ctx.stroke();

				if (intensity > 0.55) {
					ctx.beginPath();
					ctx.moveTo(pt.x - diagX * 0.55 - 0.2, pt.y - diagY * 0.55 - 0.2);
					ctx.lineTo(pt.x + diagX * 0.1 - 0.2, pt.y + diagY * 0.1 - 0.2);
					ctx.strokeStyle = `rgba(248, 154, 140, ${((intensity - 0.55) * 0.78).toFixed(2)})`;
					ctx.lineWidth = this.thickness * 0.24;
					ctx.stroke();
				}
			} else if (groove < -0.35) {
				const depth = (-groove - 0.35) / 0.65;
				ctx.beginPath();
				ctx.moveTo(pt.x - diagX * 0.9, pt.y - diagY * 0.9);
				ctx.lineTo(pt.x + diagX * 0.9, pt.y + diagY * 0.9);
				ctx.strokeStyle = `rgba(68, 9, 7, ${(0.35 + depth * 0.48).toFixed(2)})`;
				ctx.lineWidth = 0.75;
				ctx.stroke();
			}
		}
	}

	private drawKnotsAndTails(ctx: CanvasRenderingContext2D, samples: SplineSample[], frame: RopeFrame): void {
		const first = samples[0];
		const last = samples[samples.length - 1];
		const rad = (frame.angleDeg * Math.PI) / 180;
		const cosR = Math.cos(rad);
		const sinR = Math.sin(rad);

		// Red thread collar wrap hugging snugly around the rusted steel shank directly behind the nail head
		ctx.beginPath();
		ctx.ellipse(first.x + 1.0, first.y + 0.8, this.thickness * 1.15, this.thickness * 0.9, 0.55, 0, Math.PI * 2);
		ctx.fillStyle = '#7E1410';
		ctx.fill();
		ctx.beginPath();
		ctx.ellipse(first.x + 1.4, first.y + 1.3, this.thickness * 0.9, this.thickness * 0.6, 0.55, 0, Math.PI * 2);
		ctx.fillStyle = '#B8231B';
		ctx.fill();
		ctx.beginPath();
		ctx.arc(first.x + 1.1, first.y + 1.0, this.thickness * 0.38, 0, Math.PI * 2);
		ctx.fillStyle = 'rgba(232, 86, 74, 0.52)';
		ctx.fill();

		// Bottom cinched hitch knot at the box brass grommet + 2 short organic loose ends
		const tail1End = {
			x: last.x + (-7.8 * cosR - 6.8 * sinR),
			y: last.y + (-7.8 * sinR + 6.8 * cosR),
		};
		const tail1Ctrl = {
			x: last.x + (-5.4 * cosR - 1.5 * sinR),
			y: last.y + (-5.4 * sinR + 1.5 * cosR),
		};
		const tail2End = {
			x: last.x + (6.0 * cosR - 5.4 * sinR),
			y: last.y + (6.0 * sinR + 5.4 * cosR),
		};
		const tail2Ctrl = {
			x: last.x + (3.8 * cosR - 1.0 * sinR),
			y: last.y + (3.8 * sinR + 1.0 * cosR),
		};

		const shX = frame.shadowX * 0.65;
		const shY = frame.shadowY * 0.55;
		ctx.lineCap = 'round';
		ctx.strokeStyle = 'rgba(17, 15, 13, 0.14)';
		ctx.lineWidth = this.thickness * 0.72;
		ctx.beginPath();
		ctx.moveTo(last.x + shX, last.y + shY);
		ctx.quadraticCurveTo(tail1Ctrl.x + shX, tail1Ctrl.y + shY, tail1End.x + shX, tail1End.y + shY);
		ctx.moveTo(last.x + shX, last.y + shY);
		ctx.quadraticCurveTo(tail2Ctrl.x + shX, tail2Ctrl.y + shY, tail2End.x + shX, tail2End.y + shY);
		ctx.stroke();

		ctx.strokeStyle = '#9D1C16';
		ctx.lineWidth = this.thickness * 0.68;
		ctx.beginPath();
		ctx.moveTo(last.x, last.y);
		ctx.quadraticCurveTo(tail1Ctrl.x, tail1Ctrl.y, tail1End.x, tail1End.y);
		ctx.moveTo(last.x, last.y);
		ctx.quadraticCurveTo(tail2Ctrl.x, tail2Ctrl.y, tail2End.x, tail2End.y);
		ctx.stroke();

		ctx.strokeStyle = 'rgba(232, 86, 74, 0.68)';
		ctx.lineWidth = this.thickness * 0.28;
		ctx.beginPath();
		ctx.moveTo(last.x - 0.3, last.y - 0.3);
		ctx.quadraticCurveTo(tail1Ctrl.x - 0.3, tail1Ctrl.y - 0.3, tail1End.x - 0.2, tail1End.y - 0.2);
		ctx.moveTo(last.x - 0.3, last.y - 0.3);
		ctx.quadraticCurveTo(tail2Ctrl.x - 0.3, tail2Ctrl.y - 0.3, tail2End.x - 0.2, tail2End.y - 0.2);
		ctx.stroke();

		ctx.beginPath();
		ctx.ellipse(last.x, last.y - 1.5, this.thickness * 1.15, this.thickness * 0.82, rad, 0, Math.PI * 2);
		ctx.fillStyle = '#7C1510';
		ctx.fill();

		ctx.beginPath();
		ctx.ellipse(last.x - 0.4, last.y - 1.9, this.thickness * 0.8, this.thickness * 0.48, rad, 0, Math.PI * 2);
		ctx.fillStyle = '#C92B22';
		ctx.fill();

		ctx.beginPath();
		ctx.arc(last.x - 0.8, last.y - 2.2, this.thickness * 0.28, 0, Math.PI * 2);
		ctx.fillStyle = 'rgba(248, 152, 138, 0.72)';
		ctx.fill();
	}
}
