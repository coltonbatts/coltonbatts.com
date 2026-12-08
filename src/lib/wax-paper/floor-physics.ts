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

export interface FloorObstacle {
	id: string;
	x: number;
	y: number;
	halfW: number;
	halfH: number;
	vx: number;
	vy: number;
	isMoving: boolean;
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
	onReturnToBox?: (stickId: string, arrival?: { vx: number; vy: number }) => void;
	onVacuumStateChange?: (active: boolean) => void;
	onHoldChange?: (stickId: string | null) => void;
	onDrawStart?: (stickId: string, pageX: number, pageY: number, pressure?: number) => void;
	onDrawMove?: (stickId: string, pageX: number, pageY: number, pressure?: number) => void;
	onDrawEnd?: (stickId: string) => void;
	onCrayonImpact?: (intensity: number) => void;
	onBodySweep?: (clientX: number, clientY: number, vx: number, vy: number, radius: number) => void;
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
	state: 'active' | 'dragging' | 'gathering' | 'vacuuming';
	gatherStartX: number;
	gatherStartY: number;
	gatherStartAngle: number;
	gatherEndX: number;
	gatherEndY: number;
	gatherProgress: number;
	gatherDelay: number;
	vacDelay: number;
	vacTremble: number;
	vacTime: number;
	vacSwirlSign: number;
	vacBaseX: number;
	vacBaseY: number;
	vacBaseAngle: number;
	vacTumblePhase: number;
	vacTumbleFreq: number;
	vacSkimming: boolean;
	restingFrames: number;
	sleeping: boolean;
	lastSoundAt: number;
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
	private readonly onReturnToBox?: (stickId: string, arrival?: { vx: number; vy: number }) => void;
	private readonly onVacuumStateChange?: (active: boolean) => void;
	private readonly onHoldChange?: (stickId: string | null) => void;
	private readonly onDrawStart?: (stickId: string, pageX: number, pageY: number, pressure?: number) => void;
	private readonly onDrawMove?: (stickId: string, pageX: number, pageY: number, pressure?: number) => void;
	private readonly onDrawEnd?: (stickId: string) => void;
	private readonly onCrayonImpact?: (intensity: number) => void;
	private readonly onBodySweep?: (clientX: number, clientY: number, vx: number, vy: number, radius: number) => void;

	private reducedMotion: boolean;
	private floorBottomInset = 12;
	private bodies = new Map<string, FloorBody>();
	private drag: DragInfo | null = null;
	private rafId: number | null = null;
	private lastTs = 0;
	private idleFrames = 0;
	private vacuumActive = false;

	constructor(options: CrayonFloorOptions) {
		this.container = options.container;
		this.reducedMotion = options.reducedMotion;
		this.isMobileFn = options.isMobile;
		this.getReturnTarget = options.getReturnTarget;
		this.isOverTray = options.isOverTray;
		this.onDroppedChange = options.onDroppedChange;
		this.onPickUp = options.onPickUp;
		this.onReturnToBox = options.onReturnToBox;
		this.onVacuumStateChange = options.onVacuumStateChange;
		this.onHoldChange = options.onHoldChange;
		this.onDrawStart = options.onDrawStart;
		this.onDrawMove = options.onDrawMove;
		this.onDrawEnd = options.onDrawEnd;
		this.onCrayonImpact = options.onCrayonImpact;
		this.onBodySweep = options.onBodySweep;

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
				b.sleeping = false;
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

	/** Live viewport-relative Y coordinate of the floor plane where dropped crayons rest */
	public getFloorY(): number {
		return Math.max(120, window.innerHeight - this.floorBottomInset);
	}

	/**
	 * Live client-space obstacle bounds for resting, sliding, or bouncing floor crayons
	 * so grounded caretakers can physically step/hop cleanly over them or evade rolling sticks.
	 */
	public getFloorObstacles(): ReadonlyArray<FloorObstacle> {
		if (this.bodies.size === 0) return [];
		const out: FloorObstacle[] = [];
		for (const b of this.bodies.values()) {
			if (b.state !== 'active') continue;
			const halfL = b.length * 0.5;
			const halfR = b.width * 0.5;
			const absSin = Math.abs(Math.sin(b.angle));
			const absCos = Math.abs(Math.cos(b.angle));
			const halfW = halfL * absSin + halfR;
			const halfH = halfL * absCos + halfR;
			const speed = Math.hypot(b.vx, b.vy);
			const isMoving = !b.sleeping && (speed > 18 || Math.abs(b.angVel) > 0.35);
			out.push({
				id: b.id,
				x: b.x,
				y: b.y,
				halfW,
				halfH,
				vx: b.vx,
				vy: b.vy,
				isMoving,
			});
		}
		return out;
	}

	/**
	 * Impart a playful wet-floor skid & rotational clack impulse to any dropped crayons
	 * resting along the viewport floor when a Wash waterfall splashes down from the header!
	 */
	public applySplashImpulse(originClientX: number): void {
		if (this.reducedMotion || this.bodies.size === 0) return;
		const viewW = Math.max(320, window.innerWidth);
		let wokeAny = false;
		let clacked = 0;

		for (const b of this.bodies.values()) {
			if (b.state !== 'active') continue;
			b.sleeping = false;
			b.restingFrames = 0;

			// Splash cascades down-left from the top-right Wash spout; push crayons away with lively skid
			const deltaX = b.x - originClientX;
			const proximity = 1 - Math.min(0.65, Math.abs(deltaX) / viewW);
			const dir = deltaX <= 24 ? -1 : 1;
			const horizImpulse = dir * (220 + Math.random() * 260) * (0.65 + proximity * 0.55);
			b.vx += horizImpulse;
			b.vy = Math.min(b.vy, -(95 + Math.random() * 135) * (0.7 + proximity * 0.4));
			b.angVel += dir * (2.6 + Math.random() * 3.8);
			wokeAny = true;

			if (clacked < 2 && Math.random() < 0.75) {
				this.emitCrayonImpact(b, 0.34 + proximity * 0.22);
				clacked++;
			}
		}

		if (wokeAny) {
			this.wake();
		}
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
			vacDelay: 0,
			vacTremble: 0,
			vacTime: 0,
			vacSwirlSign: 1,
			vacBaseX: 0,
			vacBaseY: 0,
			vacBaseAngle: 0,
			vacTumblePhase: 0,
			vacTumbleFreq: 10,
			vacSkimming: false,
			restingFrames: 0,
			sleeping: false,
			lastSoundAt: 0,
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

	/**
	 * Joyfully vacuum all dropped crayons off the floor back into the box:
	 * nearest crayons shiver and lift first, then swirl along an accelerating
	 * suction vortex straight into their moving box slots with catch recoil.
	 */
	public gatherAll(): void {
		if (this.bodies.size === 0) return;

		if (this.reducedMotion) {
			const ids = Array.from(this.bodies.keys());
			for (const id of ids) {
				this.removeCrayon(id);
				this.onReturnToBox?.(id);
			}
			this.setVacuumActive(false);
			return;
		}

		// Sort crayons by distance to their box target so nearest ones get caught first in a cascading wave
		const list = Array.from(this.bodies.values())
			.filter((b) => b.state !== 'gathering' && b.state !== 'vacuuming')
			.map((b) => {
				const t = this.getReturnTarget(b.id);
				return { body: b, dist: Math.hypot(t.x - b.x, t.y - b.y) };
			})
			.sort((a, b) => a.dist - b.dist);

		if (list.length === 0) return;

		this.setVacuumActive(true);
		list.forEach(({ body }, idx) => {
			if (this.drag?.body === body) {
				if (this.drag.isDrawing) this.onDrawEnd?.(body.id);
				this.drag = null;
				body.el.classList.remove('is-grabbed', 'is-drawing-hand');
				this.onHoldChange?.(null);
			}

			body.state = 'vacuuming';
			body.sleeping = false;
			body.vacDelay = idx * 0.068;
			body.vacTremble = 0.16;
			body.vacTime = 0;
			body.vacSwirlSign = idx % 2 === 0 ? 1 : -1;
			body.vacBaseX = body.x;
			body.vacBaseY = body.y;
			body.vacBaseAngle = body.angle;
			body.vacTumblePhase = Math.random() * Math.PI * 2;
			body.vacTumbleFreq = 9.5 + Math.random() * 4.5;
			body.vacSkimming = false;
			body.vx = (Math.random() - 0.5) * 65;
			body.vy = -70 - Math.random() * 55;
			body.angVel = 0;
			body.el.style.pointerEvents = 'none';
			body.el.classList.add('is-vacuumed');
		});

		this.wake();
	}

	private setVacuumActive(active: boolean): void {
		if (this.vacuumActive === active) return;
		this.vacuumActive = active;
		this.onVacuumStateChange?.(active);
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
			if (body.state === 'gathering' || body.state === 'vacuuming') return;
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
			body.sleeping = false;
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
					// Brisk swipe while holding a physical crayon can playfully nudge words askew
					const swipeSpeed = Math.hypot(drag.vx, drag.vy);
					if (swipeSpeed > 420) {
						this.onBodySweep?.(ev.clientX, ev.clientY, drag.vx * 0.65, drag.vy * 0.65, 24);
					}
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
		body.sleeping = false;
		body.restingFrames = 0;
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
			body.sleeping = false;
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
		const completedReturns: Array<{ id: string; vx: number; vy: number }> = [];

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

			if (b.state === 'vacuuming') {
				anyMoving = true;
				if (b.vacDelay > 0) {
					b.vacDelay = Math.max(0, b.vacDelay - dt);
					// Subtle pre-suction anticipation hum on floor
					const hum = Math.sin(performance.now() * 0.055 + b.vacBaseX) * 0.8;
					b.x = b.vacBaseX + hum;
					this.renderBody(b);
					continue;
				}

				const target = this.getReturnTarget(b.id);

				// Phase 1: Shiver, lift off the floor, and point nose toward the box mouth
				if (b.vacTremble > 0) {
					b.vacTremble = Math.max(0, b.vacTremble - dt);
					const p = 1 - b.vacTremble / 0.16;
					const shake = (1 - p * 0.3) * 3.2;
					const tNow = performance.now();
					b.x = b.vacBaseX + Math.sin(tNow * 0.095 + b.vacSwirlSign) * shake;
					b.y = b.vacBaseY - p * 18 + Math.cos(tNow * 0.11) * shake * 0.5;
					const aimAngle = Math.atan2(target.x - b.x, -(target.y - b.y));
					b.angle = this.easeAngleShortest(b.angle, aimAngle, Math.min(1, dt * 10));
					this.renderBody(b);
					continue;
				}

				// Phase 2: 3D-tumbling inverse-square suction vortex that hilariously skims wax marks on the way up!
				b.vacTime += dt;
				b.vacTumblePhase += b.vacTumbleFreq * dt;

				const dx = target.x - b.x;
				const dy = target.y - b.y;
				const dist = Math.hypot(dx, dy) || 0.001;
				const dirX = dx / dist;
				const dirY = dy / dist;

				// Accelerating radial suction + playful swirling curl that funnels cleanly near the mouth
				const radialAccel = 2500 + b.vacTime * 7200 + 260000 / (dist + 95);
				const swirlWeight = Math.min(1, Math.max(0, (dist - 75) / 260)) * Math.max(0, 1 - b.vacTime * 1.1);
				const swirlAccel = swirlWeight * 2250 * b.vacSwirlSign;
				const perpX = -dirY;
				const perpY = dirX;

				b.vx += (dirX * radialAccel + perpX * swirlAccel) * dt;
				b.vy += (dirY * radialAccel + perpY * swirlAccel) * dt;

				// Velocity steering damp keeps trajectory crisp & prevents orbiting
				const steerDamp = Math.pow(0.885, dt * 60);
				b.vx *= steerDamp;
				b.vy *= steerDamp;

				b.x += b.vx * dt;
				b.y += b.vy * dt;

				// Align nose-first along flight path, then straighten upright into cardboard pocket
				const speed = Math.hypot(b.vx, b.vy);
				if (speed > 180) {
					this.onBodySweep?.(b.x, b.y, b.vx * 0.55, b.vy * 0.55, 28);
				}
				const flightAngle = speed > 40 ? Math.atan2(b.vx, -b.vy) : 0;
				const slotBlend = Math.max(0, Math.min(1, 1 - dist / 145));
				const desiredAngle = this.easeAngleShortest(flightAngle, 0, slotBlend);
				b.angle = this.easeAngleShortest(b.angle, desiredAngle, Math.min(1, dt * 19));

				// Simulated 3D perspective tumble + intermittent Z-depth bounce off the paper surface
				const tumbleAmp = Math.min(1, Math.max(0, (dist - 55) / 150));
				const liftZ = 0.5 + 0.5 * Math.sin(b.vacTumblePhase * 1.15 - 0.55); // 0 = grazing paper, 1 = lifted in air
				const rotXDeg = Math.sin(b.vacTumblePhase) * 48 * tumbleAmp;
				const rotYDeg = Math.cos(b.vacTumblePhase * 0.78) * 42 * tumbleAmp;
				const depthScale = 1 + liftZ * 0.16 * tumbleAmp;

				// When the tumbling wax tip grazes close to the paper, scrape cheeky dry-skip wax streaks!
				const tipDist = b.length * 0.46;
				const tipClientX = b.x + Math.sin(b.angle) * tipDist;
				const tipClientY = b.y - Math.cos(b.angle) * tipDist;
				const overTray = this.isOverTray?.(tipClientX, tipClientY) ?? false;
				const shouldSkim = dist > 76 && !overTray && liftZ < 0.54;

				if (shouldSkim) {
					const skimPressure = 0.34 + (0.54 - liftZ) * 0.58;
					const pageX = tipClientX + window.scrollX;
					const pageY = tipClientY + window.scrollY;
					if (!b.vacSkimming) {
						b.vacSkimming = true;
						this.onDrawStart?.(b.id, pageX, pageY, skimPressure);
					} else {
						this.onDrawMove?.(b.id, pageX, pageY, skimPressure);
					}
				} else if (b.vacSkimming) {
					b.vacSkimming = false;
					this.onDrawEnd?.(b.id);
				}

				const tuckFade = dist < 54 ? Math.max(0.12, dist / 54) : 1;
				const tuckScale = (dist < 68 ? 0.8 + 0.2 * (dist / 68) : 1) * depthScale;
				this.renderBody(b, tuckFade, tuckScale, rotXDeg, rotYDeg);

				const nextDist = Math.hypot(target.x - b.x, target.y - b.y);
				if (nextDist < 28 || b.vacTime > 1.35) {
					if (b.vacSkimming) {
						b.vacSkimming = false;
						this.onDrawEnd?.(b.id);
					}
					completedReturns.push({ id: b.id, vx: b.vx, vy: b.vy });
				}
				continue;
			}

			if (b.state === 'gathering') {
				anyMoving = true;
				if (b.gatherDelay > 0) {
					b.gatherDelay = Math.max(0, b.gatherDelay - dt);
					continue;
				}
				b.gatherProgress = Math.min(1, b.gatherProgress + dt * 2.8);
				const t = b.gatherProgress;
				const ease = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
				const arcHeight = Math.min(120, Math.max(40, Math.hypot(b.gatherEndX - b.gatherStartX, b.gatherEndY - b.gatherStartY) * 0.22));

				b.x = b.gatherStartX + (b.gatherEndX - b.gatherStartX) * ease;
				b.y = b.gatherStartY + (b.gatherEndY - b.gatherStartY) * ease - Math.sin(ease * Math.PI) * arcHeight;
				b.angle = this.easeAngleShortest(b.gatherStartAngle, 0, ease);

				this.renderBody(b, 1 - Math.max(0, (t - 0.72) / 0.28));
				if (t >= 1) {
					completedReturns.push({ id: b.id, vx: 0, vy: -320 });
				}
				continue;
			}

			// Sleeping crayons stay 100% motionless (0px jitter, 0 audio, 0% CPU)
			if (b.sleeping) {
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

			const flightSpeed = Math.hypot(b.vx, b.vy);
			if (flightSpeed > 150) {
				this.onBodySweep?.(b.x, b.y, b.vx, b.vy, 30);
			}

			const halfL = b.length * 0.5;
			const halfR = b.width * 0.5;
			const cosA = Math.cos(b.angle);
			const sinA = Math.sin(b.angle);

			// Floor contact & realistic rod-tipping torque (smoothly tapers lever arm to 0 when flat so rods never seesaw!)
			const lowestY = b.y + halfL * Math.abs(cosA) + halfR;
			if (lowestY >= floorY) {
				b.y -= lowestY - floorY;

				const absCos = Math.abs(cosA);
				const flatness = Math.abs(sinA);
				// When flat on the floor, BOTH ends are supported -> zero single-tip seesaw lever arm
				const leverScale = Math.min(1, Math.max(0, (absCos - 0.1) / 0.25));
				const bottomHits = cosA >= 0;
				const leverX = (bottomHits ? -1 : 1) * halfL * sinA * leverScale;
				const contactVy = b.vy + b.angVel * leverX;

				if (contactVy > 0) {
					const restitution = contactVy > 145 ? FLOOR_RESTITUTION : 0;
					const invInertia = 1 / (halfL * halfL * 0.34);
					const denom = 1 + leverX * leverX * invInertia;
					const j = (-(1 + restitution) * contactVy) / denom;

					b.vy += j;
					if (leverScale > 0) {
						b.angVel += j * leverX * invInertia;
					}
					if (contactVy > 185 && Math.abs(b.vy) > 55) {
						this.emitCrayonImpact(b, Math.min(1, (contactVy - 145) / 720));
					}
					if (restitution === 0 && Math.abs(b.vy) < 42) {
						b.vy = 0;
					}
				} else if (b.vy > 0) {
					b.vy = 0;
				}

				// Gravity torque naturally tips leaning crayons flat onto their side (+/- PI/2)
				if (flatness < 0.985) {
					let tipDir = Math.sin(2 * b.angle);
					if (Math.abs(tipDir) < 0.08 && absCos > 0.5) {
						tipDir = b.vx >= 0 ? 0.35 : -0.35;
					}
					b.angVel += tipDir * 16.5 * dt;
					b.vx *= Math.pow(0.86, dt * 60);
				} else {
					// Lying flat on its cylindrical body — smooth wax rolling friction straight to dead stop
					b.vy = Math.min(0, b.vy);
					b.angVel *= Math.pow(0.68, dt * 60);
					const nearestFlat = b.angle >= 0 ? Math.PI * 0.5 : -Math.PI * 0.5;
					b.angle += (nearestFlat - b.angle) * Math.min(1, dt * 18);
					if (Math.abs(nearestFlat - b.angle) < 0.012 && Math.abs(b.angVel) < 0.15) {
						b.angle = nearestFlat;
						b.angVel = 0;
					}
					b.vx *= Math.pow(0.92, dt * 60);
					if (Math.abs(b.vx) < 8) b.vx = 0;
				}
			}

			// Ceiling guard (keep tossed crayons inside top of viewport)
			const highestY = b.y - halfL * Math.abs(cosA) - halfR;
			if (highestY < 8) {
				b.y += 8 - highestY;
				if (b.vy < 0) b.vy *= -0.35;
			}

			// Left & right viewport walls (strictly zero horizontal overflow; dead-zone stops corner jitter!)
			const halfSpanX = halfL * Math.abs(sinA) + halfR;
			if (b.x - halfSpanX < WALL_PADDING) {
				b.x = halfSpanX + WALL_PADDING;
				if (b.vx < 0) {
					const impactSpeed = Math.abs(b.vx);
					if (impactSpeed > 180) {
						this.emitCrayonImpact(b, Math.min(0.85, impactSpeed / 820));
					}
					if (impactSpeed > 48) {
						b.vx = -b.vx * WALL_RESTITUTION;
						if (impactSpeed > 110) {
							b.angVel += (Math.random() - 0.5) * Math.min(2.2, impactSpeed * 0.008);
						}
					} else {
						b.vx = 0;
					}
				}
			} else if (b.x + halfSpanX > viewW - WALL_PADDING) {
				b.x = viewW - WALL_PADDING - halfSpanX;
				if (b.vx > 0) {
					const impactSpeed = Math.abs(b.vx);
					if (impactSpeed > 180) {
						this.emitCrayonImpact(b, Math.min(0.85, impactSpeed / 820));
					}
					if (impactSpeed > 48) {
						b.vx = -b.vx * WALL_RESTITUTION;
						if (impactSpeed > 110) {
							b.angVel += (Math.random() - 0.5) * Math.min(2.2, impactSpeed * 0.008);
						}
					} else {
						b.vx = 0;
					}
				}
			}

			// Normalize angle into [-PI, PI]
			if (b.angle > Math.PI) b.angle -= Math.PI * 2;
			else if (b.angle < -Math.PI) b.angle += Math.PI * 2;
		}

		// 2. Gentle crayon-to-crayon collisions (playful bumps without corner pinching!)
		const activeBodies = Array.from(this.bodies.values()).filter((b) => b.state === 'active');
		const usableWidth = Math.max(120, viewW - WALL_PADDING * 2);
		for (let i = 0; i < activeBodies.length; i++) {
			for (let j = i + 1; j < activeBodies.length; j++) {
				this.resolveCrayonPair(activeBodies[i], activeBodies[j], viewW, usableWidth, floorY, activeBodies.length);
			}
		}

		// Re-clamp horizontal & floor bounds after pair separation so crayons never oscillate across walls
		for (const b of activeBodies) {
			if (b.sleeping) continue;
			const halfL = b.length * 0.5;
			const halfR = b.width * 0.5;
			const halfSpanX = halfL * Math.abs(Math.sin(b.angle)) + halfR;
			const minX = halfSpanX + WALL_PADDING;
			const maxX = viewW - WALL_PADDING - halfSpanX;
			if (b.x < minX) {
				b.x = minX;
				if (b.vx < 0) b.vx = 0;
			} else if (b.x > maxX) {
				b.x = maxX;
				if (b.vx > 0) b.vx = 0;
			}
			const lowestY = this.getLowestY(b);
			if (lowestY > floorY) {
				b.y -= lowestY - floorY;
				if (b.vy > 0) b.vy = 0;
			}
		}

		// 3. Render updated transforms & check sleep state
		for (const b of this.bodies.values()) {
			if (b.state !== 'active' || b.sleeping) continue;
			const speed = Math.hypot(b.vx, b.vy);
			const isOnFloor = this.getLowestY(b) >= floorY - 2.0;
			const isFlat = Math.abs(Math.cos(b.angle)) < 0.06;
			if (isOnFloor && isFlat && speed < 14 && Math.abs(b.angVel) < 0.16) {
				b.restingFrames++;
				if (b.restingFrames >= 8) {
					b.vx = 0;
					b.vy = 0;
					b.angVel = 0;
					b.angle = b.angle >= 0 ? Math.PI * 0.5 : -Math.PI * 0.5;
					b.y = floorY - b.width * 0.5;
					b.sleeping = true;
					this.renderBody(b);
					continue;
				}
			} else {
				b.restingFrames = 0;
			}
			anyMoving = true;
			this.renderBody(b);
		}

		// 4. Clean up finished vacuum / gather arrivals with catch recoil
		if (completedReturns.length > 0) {
			for (const ret of completedReturns) {
				this.removeCrayon(ret.id);
				this.onReturnToBox?.(ret.id, { vx: ret.vx, vy: ret.vy });
			}
			const stillVacuuming = Array.from(this.bodies.values()).some((b) => b.state === 'vacuuming');
			if (!stillVacuuming) {
				this.setVacuumActive(false);
			}
		}

		return anyMoving;
	}

	private emitCrayonImpact(body: FloorBody, intensity: number): void {
		const now = performance.now();
		if (now - body.lastSoundAt < 120) return;
		body.lastSoundAt = now;
		this.onCrayonImpact?.(intensity);
	}

	private resolveCrayonPair(
		a: FloorBody,
		b: FloorBody,
		viewW: number,
		usableWidth: number,
		floorY: number,
		activeCount: number
	): void {
		if (a.sleeping && b.sleeping) return;

		// Quick broadphase AABB check
		const maxDist = (a.length + b.length) * 0.54;
		if (Math.abs(a.x - b.x) > maxDist || Math.abs(a.y - b.y) > maxDist) return;

		const aNearFloor = this.getLowestY(a) >= floorY - a.width * 1.1;
		const bNearFloor = this.getLowestY(b) >= floorY - b.width * 1.1;
		const bothNearFlat = Math.abs(Math.cos(a.angle)) < 0.42 && Math.abs(Math.cos(b.angle)) < 0.42;

		// When two crayons share the floor strip, separate gently along X within exact available span
		// and NEVER fall through to the 5-circle capsule solver (which launches crowded piles upward!)
		if (aNearFloor && bNearFloor && bothNearFlat) {
			const idealSpacing = (a.length + b.length) * 0.46;
			const spanAvailable = Math.max(24, usableWidth - (a.length + a.width) - 10);
			const maxFitSpacing = activeCount > 1 ? spanAvailable / (activeCount - 1) : idealSpacing;
			const minFlatX = Math.max(14, Math.min(idealSpacing, maxFitSpacing));

			const overlapX = minFlatX - Math.abs(a.x - b.x);
			if (overlapX < 2.0) return;

			const dir = a.x <= b.x ? -1 : 1;
			const aHalf = a.length * 0.5 + a.width * 0.5;
			const bHalf = b.length * 0.5 + b.width * 0.5;
			const aPinned =
				a.sleeping ||
				(dir < 0 && a.x - aHalf <= WALL_PADDING + 3) ||
				(dir > 0 && a.x + aHalf >= viewW - WALL_PADDING - 3);
			const bPinned =
				b.sleeping ||
				(dir > 0 && b.x - bHalf <= WALL_PADDING + 3) ||
				(dir < 0 && b.x + bHalf >= viewW - WALL_PADDING - 3);

			if (aPinned && bPinned) return;

			const push = Math.min(overlapX * 0.3, 8);
			if (aPinned) {
				b.x -= dir * push * 1.4;
			} else if (bPinned) {
				a.x += dir * push * 1.4;
			} else {
				a.x += dir * push;
				b.x -= dir * push;
			}

			// Gentle roll only for substantial overlaps while crayons are actively sliding
			if (overlapX > 12 && (Math.abs(a.vx) > 18 || Math.abs(b.vx) > 18)) {
				const roll = Math.min(28, (overlapX - 10) * 0.45);
				if (!aPinned) a.vx = a.vx * 0.75 + dir * roll;
				if (!bPinned) b.vx = b.vx * 0.75 - dir * roll;
			}
			return;
		}

		// When the floor is crowded with many flat crayons, skip explosive capsule pops near the floor
		const crowdedFloor = activeCount * a.length > usableWidth * 0.95;
		if (crowdedFloor && aNearFloor && bNearFloor) return;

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
				const overlap = (minDist - dist) * 0.45;
				const nx = dx / dist;
				const ny = dy / dist;

				if (!a.sleeping) {
					a.x -= nx * overlap;
					a.y -= ny * overlap * 0.4;
				}
				if (!b.sleeping) {
					b.x += nx * overlap;
					b.y += ny * overlap * 0.4;
				}

				const rvx = b.vx - a.vx;
				const rvy = b.vy - a.vy;
				const relNormal = rvx * nx + rvy * ny;
				if (relNormal < -28) {
					const restitution = Math.abs(relNormal) > 105 ? 0.34 : 0;
					const impulse = -(1 + restitution) * relNormal * 0.46;
					if (Math.abs(relNormal) > 110) {
						a.sleeping = false;
						b.sleeping = false;
					}
					if (!a.sleeping) {
						a.vx -= impulse * nx;
						a.vy -= impulse * ny * 0.45;
						a.angVel -= impulse * 0.004 * (oa >= 0 ? 1 : -1);
						a.restingFrames = 0;
					}
					if (!b.sleeping) {
						b.vx += impulse * nx;
						b.vy += impulse * ny * 0.45;
						b.angVel += impulse * 0.004 * (ob >= 0 ? 1 : -1);
						b.restingFrames = 0;
					}
					if (Math.abs(relNormal) > 155) {
						this.emitCrayonImpact(a, Math.min(0.8, Math.abs(relNormal) / 560));
					}
				}
				return;
			}
		}
	}

	private renderBody(b: FloorBody, opacity = 1, scale = 1, rotXDeg = 0, rotYDeg = 0): void {
		const halfW = b.width * 0.5;
		const halfL = b.length * 0.5;
		const deg = (b.angle * 180) / Math.PI;
		const has3D = Math.abs(rotXDeg) > 0.5 || Math.abs(rotYDeg) > 0.5;
		const perspPart = has3D ? ` perspective(540px) rotateX(${rotXDeg.toFixed(1)}deg) rotateY(${rotYDeg.toFixed(1)}deg)` : '';
		const scalePart = Math.abs(scale - 1) > 0.005 ? ` scale(${scale.toFixed(3)})` : '';

		b.el.style.transform = `translate3d(${(b.x - halfW).toFixed(1)}px, ${(b.y - halfL).toFixed(1)}px, 0px)${perspPart} rotate(${deg.toFixed(2)}deg)${scalePart}`;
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
