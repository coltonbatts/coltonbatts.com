import type { RopeFrame } from './rope';

interface FiberSpec {
	/** Normalized arc-length position along thread [0.025 .. 0.975] */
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
			u: 0.025 + rng() * 0.95,
			side: rng() > 0.5 ? 1 : -1,
			angle: (rng() - 0.5) * 0.78,
			length: 2.1 + rng() * 3.5,
			bend: (rng() - 0.5) * 2.3,
			alpha: 0.22 + rng() * 0.24,
			bright: rng() > 0.45,
		});
	}
	return fibers;
}

/**
 * High-definition Retina Canvas renderer for:
 * - An old weathered gray steel wall nail (entry pinhole, protruding shank,
 *   angled wall cast shadow, and hammered flat-top steel nail head)
 * - A 3-ply twisted crimson cotton thread wrapped around the steel shank,
 *   with deterministic micro-fuzz fibers, progressive wall shadow, and a
 *   cinched bottom knot with frayed tail ends through the box eyelet.
 */
export class RedThreadRenderer {
	public static readonly DESKTOP_WIDTH = 600;
	public static readonly DESKTOP_HEIGHT = 460;
	public static readonly DESKTOP_ORIGIN_X = 300;
	public static readonly DESKTOP_ORIGIN_Y = 56;

	public static readonly MOBILE_WIDTH = 240;
	public static readonly MOBILE_HEIGHT = 220;
	public static readonly MOBILE_ORIGIN_X = 208;
	public static readonly MOBILE_ORIGIN_Y = 40;

	private readonly canvas: HTMLCanvasElement;
	private readonly ctx: CanvasRenderingContext2D | null;
	private readonly fibers: FiberSpec[];
	private dpr = 0;
	private compact = false;
	private viewWidth = RedThreadRenderer.DESKTOP_WIDTH;
	private viewHeight = RedThreadRenderer.DESKTOP_HEIGHT;
	private originX = RedThreadRenderer.DESKTOP_ORIGIN_X;
	private originY = RedThreadRenderer.DESKTOP_ORIGIN_Y;
	private thickness = 2.6;

	constructor(canvas: HTMLCanvasElement) {
		this.canvas = canvas;
		this.ctx = canvas.getContext('2d');
		this.fibers = buildFiberTable(68);
		this.configureResolution();
	}

	public setCompact(compact: boolean): void {
		const changed = this.compact !== compact;
		this.compact = compact;
		this.thickness = compact ? 2.05 : 2.6;
		this.viewWidth = compact ? RedThreadRenderer.MOBILE_WIDTH : RedThreadRenderer.DESKTOP_WIDTH;
		this.viewHeight = compact ? RedThreadRenderer.MOBILE_HEIGHT : RedThreadRenderer.DESKTOP_HEIGHT;
		this.originX = compact ? RedThreadRenderer.MOBILE_ORIGIN_X : RedThreadRenderer.DESKTOP_ORIGIN_X;
		this.originY = compact ? RedThreadRenderer.MOBILE_ORIGIN_Y : RedThreadRenderer.DESKTOP_ORIGIN_Y;
		if (changed) {
			this.dpr = 0;
			this.configureResolution();
		}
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

	public render(frame: RopeFrame): void {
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

		// 1. Wall entry shadow + sharp-to-soft diagonal shadow cast by the old steel nail
		this.drawSteelNailShadowAndShank(ctx);

		// 2. Progressive wall cast shadow of the red thread (contact at nail shank -> peels down-right)
		this.drawProgressiveShadow(ctx, samples, totalLen, frame);

		// 3. Micro stray cotton fibers along the thread edges
		this.drawMicroFibers(ctx, samples, totalLen);

		// 4. 3-ply twisted crimson cotton thread wrapped around the steel nail shank
		this.drawTwistedThread(ctx, samples);

		// 5. Top shank loop wrap & bottom cinched grommet knot with loose frayed tail ends
		this.drawKnotsAndTails(ctx, samples, frame);

		// 6. Weathered hammered gray steel nail head sitting cleanly in front of the red loop
		this.drawSteelNailHead(ctx);

		ctx.restore();
	}

	private drawSteelNailShadowAndShank(ctx: CanvasRenderingContext2D): void {
		const s = this.compact ? 0.82 : 1.0;

		// Subtle wall plaster dimple / entry pinhole where the nail pierces the alabaster wall
		ctx.beginPath();
		ctx.ellipse(3.2 * s, 3.0 * s, 2.2 * s, 1.8 * s, 0.6, 0, Math.PI * 2);
		ctx.fillStyle = 'rgba(22, 21, 20, 0.34)';
		ctx.fill();

		// Soft ambient shadow cast down-right by the protruding nail shank + flat round head
		ctx.save();
		ctx.lineCap = 'round';
		ctx.beginPath();
		ctx.moveTo(3.0 * s, 3.0 * s);
		ctx.lineTo(10.5 * s, 11.2 * s);
		ctx.strokeStyle = 'rgba(18, 17, 16, 0.12)';
		ctx.lineWidth = 6.2 * s;
		ctx.stroke();

		ctx.beginPath();
		ctx.moveTo(2.8 * s, 2.8 * s);
		ctx.lineTo(9.4 * s, 10.0 * s);
		ctx.strokeStyle = 'rgba(18, 17, 16, 0.2)';
		ctx.lineWidth = 3.2 * s;
		ctx.stroke();

		// Shadow of the round nail head landing on the wall down-right
		ctx.beginPath();
		ctx.ellipse(9.6 * s, 10.4 * s, 5.4 * s, 4.4 * s, -0.4, 0, Math.PI * 2);
		ctx.fillStyle = 'rgba(18, 17, 16, 0.14)';
		ctx.fill();

		ctx.beginPath();
		ctx.ellipse(9.2 * s, 10.0 * s, 4.1 * s, 3.3 * s, -0.4, 0, Math.PI * 2);
		ctx.fillStyle = 'rgba(18, 17, 16, 0.14)';
		ctx.fill();
		ctx.restore();

		// Protruding weathered steel nail shank (from wall pinhole at +3,+3 forward to nail head at 0,0)
		const shankGrad = ctx.createLinearGradient(-1.5 * s, -1.5 * s, 4.5 * s, 4.5 * s);
		shankGrad.addColorStop(0, '#7E8287');
		shankGrad.addColorStop(0.55, '#55585D');
		shankGrad.addColorStop(1, '#313337');

		ctx.beginPath();
		ctx.moveTo(3.1 * s, 2.9 * s);
		ctx.lineTo(0.2 * s, 0.2 * s);
		ctx.strokeStyle = shankGrad;
		ctx.lineWidth = 3.1 * s;
		ctx.lineCap = 'round';
		ctx.stroke();

		// Thin cool-gray specular highlight along top edge of shank
		ctx.beginPath();
		ctx.moveTo(2.6 * s, 2.0 * s);
		ctx.lineTo(0.1 * s, -0.3 * s);
		ctx.strokeStyle = 'rgba(196, 200, 206, 0.48)';
		ctx.lineWidth = 0.8 * s;
		ctx.stroke();
	}

	private drawSteelNailHead(ctx: CanvasRenderingContext2D): void {
		const s = this.compact ? 0.82 : 1.0;
		const r = 5.4 * s;
		// Slight offset forward-up-left from wall entry point (feels genuinely 3D)
		const hx = -0.6 * s;
		const hy = -0.6 * s;

		// Soft occlusion drop shadow directly behind the nail head onto the red thread loop
		ctx.beginPath();
		ctx.arc(hx + 1.1 * s, hy + 1.4 * s, r * 1.04, 0, Math.PI * 2);
		ctx.fillStyle = 'rgba(18, 15, 14, 0.32)';
		ctx.fill();

		// Slightly imperfect hammered round steel head silhouette
		ctx.beginPath();
		ctx.ellipse(hx, hy, r, r * 0.94, -0.22, 0, Math.PI * 2);
		const rimGrad = ctx.createLinearGradient(hx - r, hy - r, hx + r, hy + r);
		rimGrad.addColorStop(0, '#9DA1A7');
		rimGrad.addColorStop(0.42, '#6A6E74');
		rimGrad.addColorStop(0.82, '#414449');
		rimGrad.addColorStop(1, '#2D2F33');
		ctx.fillStyle = rimGrad;
		ctx.fill();

		// Subtle forged bevel edge
		ctx.lineWidth = 0.75 * s;
		ctx.strokeStyle = 'rgba(32, 34, 38, 0.65)';
		ctx.stroke();

		// Matte hammered flat face on top of the nail head
		ctx.beginPath();
		ctx.ellipse(hx - 0.35 * s, hy - 0.35 * s, r * 0.74, r * 0.69, -0.22, 0, Math.PI * 2);
		const faceGrad = ctx.createRadialGradient(
			hx - r * 0.35,
			hy - r * 0.35,
			r * 0.08,
			hx,
			hy,
			r * 0.82
		);
		faceGrad.addColorStop(0, '#B5B9BF');
		faceGrad.addColorStop(0.45, '#7F8389');
		faceGrad.addColorStop(0.85, '#595D62');
		faceGrad.addColorStop(1, '#45484D');
		ctx.fillStyle = faceGrad;
		ctx.fill();

		// Subtle aged hammer scuff / crossed-iron texture mark on the old steel head
		ctx.beginPath();
		ctx.moveTo(hx - 2.2 * s, hy - 0.5 * s);
		ctx.lineTo(hx + 1.7 * s, hy + 0.9 * s);
		ctx.strokeStyle = 'rgba(34, 36, 40, 0.36)';
		ctx.lineWidth = 0.65 * s;
		ctx.stroke();

		ctx.beginPath();
		ctx.moveTo(hx - 1.4 * s, hy + 1.3 * s);
		ctx.lineTo(hx + 1.2 * s, hy - 1.5 * s);
		ctx.strokeStyle = 'rgba(218, 222, 228, 0.28)';
		ctx.lineWidth = 0.55 * s;
		ctx.stroke();

		// Tiny crisp upper-left metallic catchlight
		ctx.beginPath();
		ctx.arc(hx - 1.8 * s, hy - 1.8 * s, 1.05 * s, 0, Math.PI * 2);
		ctx.fillStyle = 'rgba(235, 238, 242, 0.55)';
		ctx.fill();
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
		const maxOffX = Math.max(5.5, frame.shadowX * 0.95);
		const maxOffY = Math.max(6.2, frame.shadowY * 0.74);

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
				// Starts near the steel shank shadow (3,3) and peels cleanly outward down toward the box
				const lift = Math.pow(u, 0.8);
				const sx = pt.x + (2.6 + maxOffX * lift) * layer.scale;
				const sy = pt.y + (2.8 + maxOffY * lift) * layer.scale;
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

		// Red thread loop wrapped tightly around the steel nail shank behind the nail head
		ctx.beginPath();
		ctx.ellipse(first.x + 1.2, first.y + 2.4, this.thickness * 1.15, this.thickness * 0.95, 0.35, 0, Math.PI * 2);
		ctx.fillStyle = '#8A1712';
		ctx.fill();
		ctx.beginPath();
		ctx.arc(first.x + 0.6, first.y + 2.1, this.thickness * 0.45, 0, Math.PI * 2);
		ctx.fillStyle = 'rgba(232, 86, 74, 0.58)';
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
