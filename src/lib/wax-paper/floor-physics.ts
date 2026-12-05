import type { WaxStick } from './engine';

export interface FloorCrayonSpec {
	stick: WaxStick;
	photoSrc: string;
	photoWidth: number;
	photoHeight: number;
}

export interface DropOrigin {
	x: number;
	y: number;
	vx?: number;
	vy?: number;
	angleRad?: number;
	angVel?: number;
}

export interface CrayonFloorOptions {
	container: HTMLElement;
	specs: ReadonlyArray<FloorCrayonSpec>;
	reducedMotion: boolean;
	isMobile: () => boolean;
	getReturnTarget: (stickId: string) => { x: number; y: number };
	isOverTray?: (clientX: number, clientY: number) => boolean;
	onDroppedChange: (droppedIds: ReadonlySet<string>) => void;
	onPickUp: (stickId: string) => void;
	onReturnToBox?: (stickId: string) => void;
	onHoldChange?: (stickId: string | null) => void;
	onDrawStart?: (stickId: string, pageX: number, pageY: number) => void;
	onDrawMove?: (stickId: string, pageX: number, pageY: number) => void;
	onDrawEnd?: (stickId: string) => void;
}

interface FloorBody {
	id: string;
	spec: FloorCrayonSpec;
	el: HTMLButtonElement;
	shadowEl: HTMLSpanElement;
	x: number;
	y: number;
	vx: number;
	vy: number;
	angle: number; // radians, 0 = upright tip-up, +/-PI/2 = lying flat
	angVel: number;
	width: number;
	length: number;
	state: 'active' | 'dragging' | 'gathering';
	gatherStartX: number;
	gatherStartY: number;
	gatherStartAngle: number;
	gatherEndX: number;
	gatherEndY: number;
	gatherProgress: number;
	gatherDelay: number;
	restingFrames: number;
}

interface DragInfo {
	body: FloorBody;
	pointerId: number;
	fromTray: boolean;
	startClientX: number;
	startClientY: number;
	pointerClientX: number;
	pointerClientY: number;
	lastClientX: number;
	lastClientY: number;
	lastTime: number;
	vx: number;
	vy: number;
	hasDragged: boolean;
	isDrawing: boolean;
}

const GRAVITY = 2100; // px/s^2
const AIR_DRAG = 0.996;
const FLOOR_RESTITUTION = 0.44;
const WALL_RESTITUTION = 0.52;
const WALL_PADDING = 10;
// Natural hand-held drawing angle (~-141 deg): tapered wax tip points down-left at cursor, body extends up-right
const HOLD_DRAW_ANGLE = -2.46;

/**
 * Lightweight 2D rigid-rod floor physics engine for dropped wax crayons.
 * Crayons tumble with gravity, bounce off the bottom viewport edge and walls,
 * tip onto their sides with realistic torque, bump gently against neighbors,
 * cast dynamic height-aware floor shadows, and sleep to 0% idle CPU when settled.
 */
export class CrayonFloorPhysics {
	private readonly container: HTMLElement;
	private readonly specsById = new Map<string, FloorCrayonSpec>();
	private readonly isMobileFn: () => boolean;
	private readonly getReturnTarget: (stickId: string) => { x: number; y: number };
	private readonly isOverTray?: (clientX: number, clientY: number) => boolean;
	private readonly onDroppedChange: (droppedIds: ReadonlySet<string>) => void;
	private readonly onPickUp: (stickId: string) => void;
	private readonly onReturnToBox?: (stickId: string) => void;
	private readonly onHoldChange?: (stickId: string | null) => void;
	private readonly onDrawStart?: (stickId: string, pageX: number, pageY: number) => void;
	private readonly onDrawMove?: (stickId: string, pageX: number, pageY: number) => void;
	private readonly onDrawEnd?: (stickId: string) => void;

	private reducedMotion: boolean;
	private floorBottomInset = 12;
	private bodies = new Map<string, FloorBody>();
	private drag: DragInfo | null = null;
	private rafId: number | null = null;
	private lastTs = 0;
	private idleFrames = 0;

	constructor(options: CrayonFloorOptions) {
		this.container = options.container;
		this.reducedMotion = options.reducedMotion;
		this.isMobileFn = options.isMobile;
		this.getReturnTarget = options.getReturnTarget;
		this.isOverTray = options.isOverTray;
		this.onDroppedChange = options.onDroppedChange;
		this.onPickUp = options.onPickUp;
		this.onReturnToBox = options.onReturnToBox;
		this.onHoldChange = options.onHoldChange;
		this.onDrawStart = options.onDrawStart;
		this.onDrawMove = options.onDrawMove;
		this.onDrawEnd = options.onDrawEnd;

		for (const spec of options.specs) {
			this.specsById.set(spec.stick.id, spec);
		}

		window.addEventListener('resize', this.handleResize, { passive: true });
		window.addEventListener('pointermove', this.handleWindowPointerMove);
		window.addEventListener('pointerup', this.handleWindowPointerUp);
		window.addEventListener('pointercancel', this.handleWindowPointerUp);
	}

	public setReducedMotion(reduced: boolean): void {
		this.reducedMotion = reduced;
	}

	/** Adjust the floor plane offset from the bottom of the viewport (e.g. above mobile open tray) */
	public setFloorBottomInset(px: number): void {
		const next = Math.max(8, px);
		if (Math.abs(next - this.floorBottomInset) < 1) return;
		this.floorBottomInset = next;
		if (this.bodies.size > 0) {
			for (const b of this.bodies.values()) {
				b.restingFrames = 0;
				// Give resting crayons a gentle hop if floor rises beneath them
				const floorY = this.getFloorY();
				const lowest = this.getLowestY(b);
				if (lowest > floorY + 2) {
					b.y -= lowest - floorY;
					b.vy = Math.min(b.vy, -140);
					b.angVel += (Math.random() - 0.5) * 2.2;
				}
			}
			this.wake();
		}
	}

	public isDropped(stickId: string): boolean {
		return this.bodies.has(stickId);
	}

	public getDroppedIds(): ReadonlySet<string> {
		return new Set(this.bodies.keys());
	}

	public getDroppedCount(): number {
		return this.bodies.size;
	}

	/** Spawn a crayon into physical floor space from a given viewport point and velocity */
	public dropCrayon(stickId: string, origin: DropOrigin): boolean {
		if (this.bodies.has(stickId)) return false;
		const spec = this.specsById.get(stickId);
		if (!spec) return false;

		const dims = this.getStickDimensions(spec);
		const floorY = this.getFloorY();
		const viewW = window.innerWidth;

		const shadowEl = document.createElement('span');
		shadowEl.className = 'wax-floor-shadow';
		shadowEl.setAttribute('aria-hidden', 'true');

		const el = document.createElement('button');
		el.type = 'button';
		el.className = 'wax-floor-stick';
		el.dataset.waxFloorStick = stickId;
		el.setAttribute('aria-label', spec.stick.isEraser ? 'Pick up Gum Eraser' : `Pick up ${spec.stick.name} crayon`);
		el.title = spec.stick.name;
		el.style.width = `${dims.width}px`;
		el.style.height = `${dims.length}px`;

		const img = document.createElement('img');
		img.src = spec.photoSrc;
		img.width = spec.photoWidth;
		img.height = spec.photoHeight;
		img.alt = '';
		img.draggable = false;
		img.className = 'wax-floor-stick__img';
		el.appendChild(img);

		this.container.appendChild(shadowEl);
		this.container.appendChild(el);

		const startX = Math.max(dims.length * 0.5 + WALL_PADDING, Math.min(viewW - dims.length * 0.5 - WALL_PADDING, origin.x));
		const startY = this.reducedMotion ? floorY - dims.width * 0.52 : origin.y;
		const startAngle = this.reducedMotion
			? (Math.random() > 0.5 ? 1 : -1) * (Math.PI * 0.5 + (Math.random() - 0.5) * 0.08)
			: (origin.angleRad ?? (Math.random() - 0.5) * 0.65);

		const body: FloorBody = {
			id: stickId,
			spec,
			el,
			shadowEl,
			x: startX,
			y: startY,
			vx: this.reducedMotion ? 0 : (origin.vx ?? (Math.random() - 0.5) * 260),
			vy: this.reducedMotion ? 0 : (origin.vy ?? -120 - Math.random() * 140),
			angle: startAngle,
			angVel: this.reducedMotion ? 0 : (origin.angVel ?? (Math.random() - 0.5) * 8.5),
			width: dims.width,
			length: dims.length,
			state: 'active',
			gatherStartX: 0,
			gatherStartY: 0,
			gatherStartAngle: 0,
			gatherEndX: 0,
			gatherEndY: 0,
			gatherProgress: 0,
			gatherDelay: 0,
			restingFrames: 0,
		};

		this.bindBodyPointerEvents(body);
		this.bodies.set(stickId, body);
		this.renderBody(body);
		this.notifyChange();
		if (!this.reducedMotion) {
			this.wake();
		}
		return true;
	}

	/**
	 * Pop a crayon directly out of the tray pocket into an active hand-held grip
	 * so holding the mouse button down draws straight from its real wax tip, and
	 * releasing lets it tumble naturally onto the floor.
	 */
	public startPulledCrayon(stickId: string, clientX: number, clientY: number, pointerId: number): boolean {
		if (this.bodies.has(stickId)) return false;
		const spawned = this.dropCrayon(stickId, {
			x: clientX,
			y: clientY,
			vx: 0,
			vy: 0,
			angleRad: HOLD_DRAW_ANGLE,
			angVel: 0,
		});
		if (!spawned) return false;

		const body = this.bodies.get(stickId);
		if (!body) return false;

		body.state = 'dragging';
		body.vx = 0;
		body.vy = 0;
		body.angVel = 0;
		body.angle = HOLD_DRAW_ANGLE;
		this.alignTipToPoint(body, clientX, clientY, 1);
		body.el.classList.add('is-grabbed', 'is-drawing-hand');

		this.drag = {
			body,
			pointerId,
			fromTray: true,
			startClientX: clientX,
			startClientY: clientY,
			pointerClientX: clientX,
			pointerClientY: clientY,
			lastClientX: clientX,
			lastClientY: clientY,
			lastTime: performance.now(),
			vx: 0,
			vy: 0,
			hasDragged: true,
			isDrawing: false,
		};

		this.onHoldChange?.(stickId);
		this.renderBody(body);
		this.wake();
		return true;
	}

	/** Position crayon center so its actual tapered wax tip touches (clientX, clientY) */
	private alignTipToPoint(body: FloorBody, clientX: number, clientY: number, lerp = 1): void {
		const tipDist = body.length * 0.47;
		const tipOffX = tipDist * Math.sin(body.angle);
		const tipOffY = -tipDist * Math.cos(body.angle);
		const targetX = clientX - tipOffX;
		const targetY = clientY - tipOffY;
		body.x += (targetX - body.x) * lerp;
		body.y += (targetY - body.y) * lerp;
	}

	private easeAngleShortest(current: number, target: number, factor: number): number {
		let delta = target - current;
		while (delta > Math.PI) delta -= Math.PI * 2;
		while (delta < -Math.PI) delta += Math.PI * 2;
		return current + delta * factor;
	}

	/** Remove a single dropped crayon immediately (e.g. when picked up to draw) */
	public removeCrayon(stickId: string): void {
		const body = this.bodies.get(stickId);
		if (!body) return;
		if (this.drag?.body.id === stickId) {
			this.drag = null;
		}
		body.el.remove();
		body.shadowEl.remove();
		this.bodies.delete(stickId);
		this.notifyChange();
	}

	/** Smoothly fly all dropped crayons in playful parabolic arcs back into the crayon box */
	public gatherAll(): void {
		if (this.bodies.size === 0) return;

		if (this.reducedMotion) {
			const ids = Array.from(this.bodies.keys());
			for (const id of ids) {
				this.removeCrayon(id);
				this.onReturnToBox?.(id);
			}
			return;
		}

		let idx = 0;
		for (const body of this.bodies.values()) {
			if (body.state === 'gathering') continue;
			const target = this.getReturnTarget(body.id);
			body.state = 'gathering';
			body.gatherStartX = body.x;
			body.gatherStartY = body.y;
			body.gatherStartAngle = body.angle;
			body.gatherEndX = target.x;
			body.gatherEndY = target.y;
			body.gatherProgress = 0;
			body.gatherDelay = idx * 0.045;
			body.el.style.pointerEvents = 'none';
			idx++;
		}
		this.wake();
	}

	public destroy(): void {
		window.removeEventListener('resize', this.handleResize);
		window.removeEventListener('pointermove', this.handleWindowPointerMove);
		window.removeEventListener('pointerup', this.handleWindowPointerUp);
		window.removeEventListener('pointercancel', this.handleWindowPointerUp);
		if (this.rafId !== null) {
			cancelAnimationFrame(this.rafId);
			this.rafId = null;
		}
		for (const body of this.bodies.values()) {
			body.el.remove();
			body.shadowEl.remove();
		}
		this.bodies.clear();
	}

	private getStickDimensions(spec: FloorCrayonSpec): { width: number; length: number } {
		const width = this.isMobileFn() ? 15.5 : 21;
		const aspect = spec.photoHeight / Math.max(1, spec.photoWidth);
		return { width, length: Math.round(width * aspect) };
	}

	private getFloorY(): number {
		return Math.max(120, window.innerHeight - this.floorBottomInset);
	}

	private getLowestY(b: FloorBody): number {
		const halfL = b.length * 0.5;
		const halfR = b.width * 0.5;
		return b.y + halfL * Math.abs(Math.cos(b.angle)) + halfR;
	}

	private notifyChange(): void {
		this.onDroppedChange(new Set(this.bodies.keys()));
	}

	private bindBodyPointerEvents(body: FloorBody): void {
		const el = body.el;

		el.addEventListener('pointerdown', (e) => {
			if (body.state === 'gathering') return;
			if (e.button !== 0 && e.pointerType === 'mouse') return;
			e.stopPropagation();
			e.preventDefault();

			this.drag = {
				body,
				pointerId: e.pointerId,
				fromTray: false,
				startClientX: e.clientX,
				startClientY: e.clientY,
				pointerClientX: e.clientX,
				pointerClientY: e.clientY,
				lastClientX: e.clientX,
				lastClientY: e.clientY,
				lastTime: performance.now(),
				vx: 0,
				vy: 0,
				hasDragged: false,
				isDrawing: false,
			};

			body.state = 'dragging';
			body.restingFrames = 0;
			body.vx = 0;
			body.vy = 0;
			body.angVel = 0;
			el.classList.add('is-grabbed');
			this.onHoldChange?.(body.id);
			this.wake();
		});

		// Keyboard accessibility: Enter / Space picks up the crayon
		el.addEventListener('keydown', (e) => {
			if (e.key === 'Enter' || e.key === ' ') {
				e.preventDefault();
				this.removeCrayon(body.id);
				this.onPickUp(body.id);
			}
		});
	}

	private handleWindowPointerMove = (e: PointerEvent): void => {
		if (!this.drag || e.pointerId !== this.drag.pointerId) return;
		const drag = this.drag;
		const body = drag.body;
		const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];

		for (const ev of events) {
			const now = performance.now();
			const dt = Math.max(0.004, (now - drag.lastTime) / 1000);
			const dx = ev.clientX - drag.lastClientX;
			const dy = ev.clientY - drag.lastClientY;

			const movedFromStart = Math.hypot(ev.clientX - drag.startClientX, ev.clientY - drag.startClientY);
			if (!drag.hasDragged && movedFromStart > 5) {
				drag.hasDragged = true;
				body.el.classList.add('is-drawing-hand');
			}

			const instVx = dx / dt;
			const instVy = dy / dt;
			drag.vx = drag.vx * 0.45 + instVx * 0.55;
			drag.vy = drag.vy * 0.45 + instVy * 0.55;
			drag.pointerClientX = ev.clientX;
			drag.pointerClientY = ev.clientY;
			drag.lastClientX = ev.clientX;
			drag.lastClientY = ev.clientY;
			drag.lastTime = now;

			if (!drag.hasDragged) continue;

			// Smoothly rotate into natural hand-held drawing angle with subtle wrist tilt
			const wristTilt = Math.max(-0.18, Math.min(0.18, drag.vx * 0.00016));
			const targetAngle = HOLD_DRAW_ANGLE + wristTilt;
			body.angle = this.easeAngleShortest(body.angle, targetAngle, 0.36);
			this.alignTipToPoint(body, ev.clientX, ev.clientY, 0.72);

			const overTray = this.isOverTray?.(ev.clientX, ev.clientY) ?? false;
			const floorY = this.getFloorY();
			const inBottomFloorStrip = !drag.fromTray && ev.clientY >= floorY - 20 && movedFromStart < 34;

			if (!overTray && !inBottomFloorStrip) {
				const pageX = ev.clientX + window.scrollX;
				const pageY = ev.clientY + window.scrollY;
				if (!drag.isDrawing) {
					drag.isDrawing = true;
					// Snap angle & tip cleanly right as wax meets paper
					body.angle = targetAngle;
					this.alignTipToPoint(body, ev.clientX, ev.clientY, 1);
					this.onDrawStart?.(body.id, pageX, pageY);
				} else {
					this.onDrawMove?.(body.id, pageX, pageY);
				}
			} else if (overTray && drag.isDrawing) {
				drag.isDrawing = false;
				this.onDrawEnd?.(body.id);
			}
		}

		this.renderBody(body);
	};

	private handleWindowPointerUp = (e: PointerEvent): void => {
		if (!this.drag || e.pointerId !== this.drag.pointerId) return;
		const info = this.drag;
		const body = info.body;
		this.drag = null;
		body.el.classList.remove('is-grabbed', 'is-drawing-hand');

		if (info.isDrawing) {
			this.onDrawEnd?.(body.id);
		}
		this.onHoldChange?.(null);

		if (!info.hasDragged) {
			// Quick tap / click picks the crayon straight off the floor to draw with it!
			this.removeCrayon(body.id);
			this.onPickUp(body.id);
			return;
		}

		// Check if user dropped it right back onto the open box/tray area
		const target = this.getReturnTarget(body.id);
		const droppedOnTray = (this.isOverTray?.(e.clientX, e.clientY) ?? false) || Math.hypot(body.x - target.x, body.y - target.y) < 62;
		if (droppedOnTray) {
			body.state = 'gathering';
			body.gatherStartX = body.x;
			body.gatherStartY = body.y;
			body.gatherStartAngle = body.angle;
			body.gatherEndX = target.x;
			body.gatherEndY = target.y;
			body.gatherProgress = 0;
			body.gatherDelay = 0;
			body.el.style.pointerEvents = 'none';
			this.wake();
			return;
		}

		if (this.reducedMotion) {
			const floorY = this.getFloorY();
			body.y = floorY - body.width * 0.52;
			body.angle = (Math.random() > 0.5 ? 1 : -1) * (Math.PI * 0.5);
			body.state = 'active';
			body.vx = 0;
			body.vy = 0;
			body.angVel = 0;
			this.renderBody(body);
			return;
		}

		// Release into gravity: gentle drop after calm drawing, playful toss if flicked briskly!
		const velScale = info.isDrawing ? 0.52 : 0.85;
		body.state = 'active';
		body.vx = Math.max(-1650, Math.min(1650, info.vx * velScale));
		body.vy = Math.max(-1400, Math.min(1200, info.vy * velScale));
		body.angVel = Math.max(-10, Math.min(10, info.vx * 0.0055 + (Math.random() - 0.5) * 2.2));
		this.wake();
	};

	private handleResize = (): void => {
		if (this.bodies.size === 0) return;
		const viewW = window.innerWidth;
		const floorY = this.getFloorY();
		for (const body of this.bodies.values()) {
			const dims = this.getStickDimensions(body.spec);
			body.width = dims.width;
			body.length = dims.length;
			body.el.style.width = `${dims.width}px`;
			body.el.style.height = `${dims.length}px`;

			const halfSpanX = body.length * 0.5 * Math.abs(Math.sin(body.angle)) + body.width * 0.5;
			body.x = Math.max(halfSpanX + WALL_PADDING, Math.min(viewW - halfSpanX - WALL_PADDING, body.x));
			const lowest = this.getLowestY(body);
			if (lowest > floorY) {
				body.y -= lowest - floorY;
			}
			body.restingFrames = 0;
			this.renderBody(body);
		}
		if (!this.reducedMotion) {
			this.wake();
		}
	};

	private wake(): void {
		this.idleFrames = 0;
		if (this.rafId !== null) return;
		this.lastTs = performance.now();
		this.rafId = requestAnimationFrame(this.tick);
	}

	private tick = (ts: number): void => {
		const dt = Math.min(0.032, Math.max(0.004, (ts - this.lastTs) / 1000));
		this.lastTs = ts;

		const anyMoving = this.step(dt);

		if (this.bodies.size === 0) {
			this.rafId = null;
			return;
		}

		if (!anyMoving && !this.drag) {
			this.idleFrames++;
			if (this.idleFrames > 16) {
				this.rafId = null;
				return;
			}
		} else {
			this.idleFrames = 0;
		}

		this.rafId = requestAnimationFrame(this.tick);
	};

	private step(dt: number): boolean {
		const floorY = this.getFloorY();
		const viewW = window.innerWidth;
		let anyMoving = false;
		const completedGathers: string[] = [];

		// 1. Integrate individual crayon bodies
		for (const b of this.bodies.values()) {
			if (b.state === 'dragging') {
				anyMoving = true;
				// Smoothly finish wrist-turn toward drawing angle even while paused in hand
				if (this.drag && this.drag.body === b && this.drag.hasDragged) {
					b.angle = this.easeAngleShortest(b.angle, HOLD_DRAW_ANGLE, Math.min(1, dt * 16));
					this.alignTipToPoint(b, this.drag.pointerClientX, this.drag.pointerClientY, Math.min(1, dt * 24));
				}
				this.renderBody(b);
				continue;
			}

			if (b.state === 'gathering') {
				anyMoving = true;
				if (b.gatherDelay > 0) {
					b.gatherDelay = Math.max(0, b.gatherDelay - dt);
					continue;
				}
				b.gatherProgress = Math.min(1, b.gatherProgress + dt * 2.65);
				const t = b.gatherProgress;
				// Smooth cubic ease-in-out with graceful upward arc
				const ease = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
				const arcHeight = Math.min(140, Math.max(48, Math.hypot(b.gatherEndX - b.gatherStartX, b.gatherEndY - b.gatherStartY) * 0.24));

				b.x = b.gatherStartX + (b.gatherEndX - b.gatherStartX) * ease;
				b.y = b.gatherStartY + (b.gatherEndY - b.gatherStartY) * ease - Math.sin(ease * Math.PI) * arcHeight;
				b.angle = b.gatherStartAngle * (1 - ease);

				this.renderBody(b, 1 - Math.max(0, (t - 0.72) / 0.28));
				if (t >= 1) {
					completedGathers.push(b.id);
				}
				continue;
			}

			// Active gravity + air drag
			b.vy += GRAVITY * dt;
			const airFactor = Math.pow(AIR_DRAG, dt * 60);
			b.vx *= airFactor;
			b.vy *= airFactor;
			b.angVel *= Math.pow(0.992, dt * 60);

			b.x += b.vx * dt;
			b.y += b.vy * dt;
			b.angle += b.angVel * dt;

			const halfL = b.length * 0.5;
			const halfR = b.width * 0.5;
			const cosA = Math.cos(b.angle);
			const sinA = Math.sin(b.angle);

			// Floor contact & realistic rod-tipping torque
			const lowestY = b.y + halfL * Math.abs(cosA) + halfR;
			if (lowestY >= floorY) {
				b.y -= lowestY - floorY;

				// Contact lever arm along X: positive = contact is to the right of center
				const bottomHits = cosA >= 0;
				const leverX = (bottomHits ? -1 : 1) * halfL * sinA;
				const contactVy = b.vy + b.angVel * leverX;

				if (contactVy > 0) {
					const restitution = contactVy > 110 ? FLOOR_RESTITUTION : 0;
					const invInertia = 1 / (halfL * halfL * 0.34);
					const denom = 1 + leverX * leverX * invInertia;
					const j = (-(1 + restitution) * contactVy) / denom;

					b.vy += j;
					b.angVel += j * leverX * invInertia;
				} else if (b.vy > 0) {
					b.vy = 0;
				}

				// Gravity torque naturally tips vertical/leaning crayons flat onto their side (+/- PI/2)
				const flatness = Math.abs(sinA);
				if (flatness < 0.992) {
					// Torque pushes cos(angle) -> 0
					let tipDir = Math.sin(2 * b.angle);
					if (Math.abs(tipDir) < 0.08 && Math.abs(cosA) > 0.5) {
						// Break dead-vertical symmetry subtly
						tipDir = b.vx >= 0 ? 0.35 : -0.35;
					}
					b.angVel += tipDir * 16.5 * dt;
					// Tangential friction on tip contact
					b.vx *= Math.pow(0.88, dt * 60);
				} else {
					// Lying flat on its cylindrical body — gentle wax rolling friction!
					b.angVel *= Math.pow(0.76, dt * 60);
					// Snap tiny remaining tilt toward flat horizontal
					const nearestFlat = b.angle >= 0 ? Math.PI * 0.5 : -Math.PI * 0.5;
					b.angle += (nearestFlat - b.angle) * Math.min(1, dt * 14);
					b.vx *= Math.pow(0.955, dt * 60);
					if (Math.abs(b.vx) < 4) b.vx = 0;
				}
			}

			// Ceiling guard (keep tossed crayons inside top of viewport)
			const highestY = b.y - halfL * Math.abs(cosA) - halfR;
			if (highestY < 8) {
				b.y += 8 - highestY;
				if (b.vy < 0) b.vy *= -0.35;
			}

			// Left & right viewport walls (strictly zero horizontal overflow!)
			const halfSpanX = halfL * Math.abs(sinA) + halfR;
			if (b.x - halfSpanX < WALL_PADDING) {
				b.x = halfSpanX + WALL_PADDING;
				if (b.vx < 0) {
					b.vx = -b.vx * WALL_RESTITUTION;
					b.angVel += (Math.random() - 0.5) * 3.0;
				}
			} else if (b.x + halfSpanX > viewW - WALL_PADDING) {
				b.x = viewW - WALL_PADDING - halfSpanX;
				if (b.vx > 0) {
					b.vx = -b.vx * WALL_RESTITUTION;
					b.angVel += (Math.random() - 0.5) * 3.0;
				}
			}

			// Normalize angle into [-PI, PI]
			if (b.angle > Math.PI) b.angle -= Math.PI * 2;
			else if (b.angle < -Math.PI) b.angle += Math.PI * 2;
		}

		// 2. Gentle crayon-to-crayon collisions (playful bumps & clatter!)
		const activeBodies = Array.from(this.bodies.values()).filter((b) => b.state === 'active');
		for (let i = 0; i < activeBodies.length; i++) {
			for (let j = i + 1; j < activeBodies.length; j++) {
				this.resolveCrayonPair(activeBodies[i], activeBodies[j]);
			}
		}

		// 3. Render updated transforms & check sleep state
		for (const b of this.bodies.values()) {
			if (b.state !== 'active') continue;
			const speed = Math.hypot(b.vx, b.vy);
			const isOnFloor = this.getLowestY(b) >= floorY - 1.5;
			const isFlat = Math.abs(Math.cos(b.angle)) < 0.08;
			if (isOnFloor && isFlat && speed < 6 && Math.abs(b.angVel) < 0.08) {
				b.restingFrames++;
				if (b.restingFrames > 10) {
					b.vx = 0;
					b.vy = 0;
					b.angVel = 0;
				} else {
					anyMoving = true;
				}
			} else {
				b.restingFrames = 0;
				anyMoving = true;
			}
			this.renderBody(b);
		}

		// 4. Clean up finished gather animations
		if (completedGathers.length > 0) {
			for (const id of completedGathers) {
				this.removeCrayon(id);
				this.onReturnToBox?.(id);
			}
		}

		return anyMoving;
	}

	private resolveCrayonPair(a: FloorBody, b: FloorBody): void {
		// Quick broadphase AABB check
		const maxDist = (a.length + b.length) * 0.54;
		if (Math.abs(a.x - b.x) > maxDist || Math.abs(a.y - b.y) > maxDist) return;

		// If both crayons are lying nearly flat at the same floor level, roll them neatly apart along X
		const bothFlat = Math.abs(Math.cos(a.angle)) < 0.25 && Math.abs(Math.cos(b.angle)) < 0.25;
		const sameRow = Math.abs(a.y - b.y) < a.width * 0.85;
		const minFlatX = (a.length + b.length) * 0.48;
		if (bothFlat && sameRow && Math.abs(a.x - b.x) < minFlatX) {
			const dir = a.x <= b.x ? -1 : 1;
			const overlapX = minFlatX - Math.abs(a.x - b.x);
			const push = Math.min(overlapX * 0.42, 16);
			a.x += dir * push;
			b.x -= dir * push;
			const nudge = Math.min(110, 34 + overlapX * 1.15);
			a.vx += dir * nudge * 0.25;
			b.vx -= dir * nudge * 0.25;
			a.restingFrames = 0;
			b.restingFrames = 0;
			return;
		}

		// 5-circle capsule approximation for crisp mid-air & angled clatter collisions
		const offsets = [-0.42, -0.21, 0, 0.21, 0.42];
		const sinA = Math.sin(a.angle);
		const cosA = Math.cos(a.angle);
		const sinB = Math.sin(b.angle);
		const cosB = Math.cos(b.angle);
		const minDist = (a.width + b.width) * 0.52;
		const minDistSq = minDist * minDist;

		for (const oa of offsets) {
			const ax = a.x + sinA * a.length * oa;
			const ay = a.y - cosA * a.length * oa;

			for (const ob of offsets) {
				const bx = b.x + sinB * b.length * ob;
				const by = b.y - cosB * b.length * ob;

				const dx = bx - ax;
				const dy = by - ay;
				const distSq = dx * dx + dy * dy;
				if (distSq >= minDistSq || distSq < 0.001) continue;

				const dist = Math.sqrt(distSq);
				const overlap = (minDist - dist) * 0.55;
				const nx = dx / dist;
				const ny = dy / dist;

				a.x -= nx * overlap;
				b.x += nx * overlap;
				a.y -= ny * overlap * 0.72;
				b.y += ny * overlap * 0.72;

				const rvx = b.vx - a.vx;
				const rvy = b.vy - a.vy;
				const relNormal = rvx * nx + rvy * ny;
				if (relNormal < 0) {
					const impulse = -(1 + 0.42) * relNormal * 0.5;
					a.vx -= impulse * nx;
					a.vy -= impulse * ny * 0.6;
					b.vx += impulse * nx;
					b.vy += impulse * ny * 0.6;
					a.angVel -= impulse * 0.006 * (oa >= 0 ? 1 : -1);
					b.angVel += impulse * 0.006 * (ob >= 0 ? 1 : -1);
					a.restingFrames = 0;
					b.restingFrames = 0;
				}
				return;
			}
		}
	}

	private renderBody(b: FloorBody, opacity = 1): void {
		const halfW = b.width * 0.5;
		const halfL = b.length * 0.5;
		const deg = (b.angle * 180) / Math.PI;

		b.el.style.transform = `translate3d(${(b.x - halfW).toFixed(1)}px, ${(b.y - halfL).toFixed(1)}px, 0px) rotate(${deg.toFixed(2)}deg)`;
		b.el.style.opacity = opacity < 0.99 ? opacity.toFixed(2) : '';

		// Dynamic height-aware floor shadow directly under the crayon
		const floorY = this.getFloorY();
		const heightAboveFloor = Math.max(0, floorY - this.getLowestY(b));
		const heightFactor = Math.max(0, 1 - heightAboveFloor / 320);
		const spanW = b.length * Math.abs(Math.sin(b.angle)) * 0.92 + b.width * 1.15;
		const shadowW = spanW * (0.94 + (1 - heightFactor) * 0.35);
		const shadowH = (b.width * 0.42) * (0.9 + (1 - heightFactor) * 0.6);
		const shadowAlpha = Math.max(0, heightFactor * heightFactor * 0.36 * opacity);

		b.shadowEl.style.width = `${shadowW.toFixed(1)}px`;
		b.shadowEl.style.height = `${shadowH.toFixed(1)}px`;
		b.shadowEl.style.transform = `translate3d(${(b.x - shadowW * 0.5).toFixed(1)}px, ${(floorY - shadowH * 0.45).toFixed(1)}px, 0px)`;
		b.shadowEl.style.opacity = shadowAlpha.toFixed(3);
	}
}
