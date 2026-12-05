import type { WaxPaperEngine } from './engine';
import type { KnockableTypeEngine } from './knockable-type';

export interface CaretakerCallbacks {
	onPrintLift?: (lifting: boolean) => void;
	onScrubTick?: () => void;
	onComplete?: () => void;
}

export interface CaretakerOptions {
	canvas: HTMLCanvasElement;
	waxEngine: WaxPaperEngine;
	typeEngine: KnockableTypeEngine;
	reducedMotion: boolean;
	callbacks?: CaretakerCallbacks;
}

type TaskKind =
	| { kind: 'erase'; x: number; y: number; pathBreak: boolean }
	| { kind: 'straighten'; wordId: string; x: number; y: number };

type AgentPhase = 'peeking' | 'hopping_out' | 'working' | 'returning' | 'tucking' | 'done';

interface PrintPortal {
	el: HTMLElement;
	figure: HTMLElement;
	liftCurrent: number;
	liftTarget: number;
	tiltSide: number;
	activeCount: number;
	liftedSoundPlayed: boolean;
}

interface Wardrobe {
	coat: string;
	coatShade: string;
	trousers: string;
	trousersBack: string;
	skin: string;
	hair: string;
	hairStyle: 'cropped' | 'bun' | 'tousled';
	hasApron: boolean;
	carryingCloth: boolean;
}

interface Vec2 {
	x: number;
	y: number;
}

interface ArticulatedPose {
	hip: Vec2;
	shoulder: Vec2;
	head: Vec2;
	headTilt: number;
	torsoAngle: number;
	backKnee: Vec2;
	backFoot: Vec2;
	frontKnee: Vec2;
	frontFoot: Vec2;
	backElbow: Vec2;
	backHand: Vec2;
	frontElbow: Vec2;
	frontHand: Vec2;
	footBackGrounded: number;
	footFrontGrounded: number;
}

interface CaretakerAgent {
	id: number;
	wardrobe: Wardrobe;
	portal: PrintPortal | null;
	marginSide: -1 | 1;
	homeX: number;
	homeY: number;
	x: number;
	y: number;
	facing: -1 | 1;
	scale: number;
	phase: AgentPhase;
	phaseTime: number;
	stridePhase: number;
	scrubPhase: number;
	scrubHold: number;
	shoveTimer: number;
	isScrubbing: boolean;
	isWalking: boolean;
	tasks: TaskKind[];
	taskIndex: number;
	moveSpeed: number;
	emerge: number;
}

const PRINT_SELECTORS = '.lux-hero__plate-btn, .lux-print__trigger';

// Editorial museum-preparator palettes matched to alabaster (#F7F6F2) & obsidian ink (#111110)
const WARDROBES: readonly Wardrobe[] = [
	{
		coat: '#EAE5DA',
		coatShade: '#CCC5B6',
		trousers: '#1E1D1B',
		trousersBack: '#121110',
		skin: '#DFBFA6',
		hair: '#1E1B18',
		hairStyle: 'cropped',
		hasApron: false,
		carryingCloth: false,
	},
	{
		coat: '#302F2C',
		coatShade: '#1D1C1A',
		trousers: '#191816',
		trousersBack: '#100F0E',
		skin: '#C89F82',
		hair: '#1A1715',
		hairStyle: 'bun',
		hasApron: true,
		carryingCloth: true,
	},
	{
		coat: '#736A5C',
		coatShade: '#544C41',
		trousers: '#1F1E1C',
		trousersBack: '#131211',
		skin: '#D6B398',
		hair: '#2B2019',
		hairStyle: 'tousled',
		hasApron: false,
		carryingCloth: false,
	},
];

/**
 * Miniature articulated gallery preparators (tiny scale-model humans with
 * real walking kinematics, scrubbing arms, two-handed type straightening, and
 * directional gallery cast shadows) that lift the bottom edge of the nearest
 * mounted photograph in 3D perspective, emerge onto the alabaster page, clean
 * up wax strokes & knocked lettering, and slip quietly back underneath.
 *
 * Consumes 0% CPU when idle.
 */
export class GalleryCaretakers {
	private readonly canvas: HTMLCanvasElement;
	private readonly ctx: CanvasRenderingContext2D | null;
	private readonly waxEngine: WaxPaperEngine;
	private readonly typeEngine: KnockableTypeEngine;
	private readonly callbacks?: CaretakerCallbacks;

	private reducedMotion: boolean;
	private portals: PrintPortal[] = [];
	private agents: CaretakerAgent[] = [];
	private rafId: number | null = null;
	private lastTs = 0;
	private dpr = 1;
	private viewW = 0;
	private viewH = 0;
	private active = false;
	private isAutonomousRun = false;
	private pendingClear = false;
	private nextAgentId = 1;

	constructor(options: CaretakerOptions) {
		this.canvas = options.canvas;
		this.ctx = options.canvas.getContext('2d');
		this.waxEngine = options.waxEngine;
		this.typeEngine = options.typeEngine;
		this.reducedMotion = options.reducedMotion;
		this.callbacks = options.callbacks;

		this.portals = Array.from(document.querySelectorAll<HTMLElement>(PRINT_SELECTORS))
			.map((el) => {
				const figure = el.closest<HTMLElement>('figure');
				if (!figure) return null;
				return {
					el,
					figure,
					liftCurrent: 0,
					liftTarget: 0,
					tiltSide: 1,
					activeCount: 0,
					liftedSoundPlayed: false,
				};
			})
			.filter((p): p is PrintPortal => p !== null);

		window.addEventListener('resize', this.handleResize, { passive: true });
	}

	public setReducedMotion(reduced: boolean): void {
		this.reducedMotion = reduced;
		if (reduced && this.active) {
			this.finishImmediately();
		}
	}

	public isActive(): boolean {
		return this.active;
	}

	public isRunningAutonomously(): boolean {
		return this.active && this.isAutonomousRun;
	}

	/**
	 * Dispatch 1–3 tiny articulated gallery preparators from beneath the closest
	 * mounted photograph(s) (or alabaster margins) to scrub wax & straighten words.
	 */
	public startCleanup(autonomous = false): boolean {
		const paths = this.waxEngine.getStrokePaths();
		const displacedWords = this.typeEngine.getDisplacedWords();
		const hasWax = paths.length > 0 || this.waxEngine.getStrokeCount() > 0;
		const hasWords = displacedWords.length > 0;

		if (!hasWax && !hasWords) return false;

		if (this.reducedMotion) {
			this.waxEngine.clear();
			this.typeEngine.straightenAll(true);
			this.callbacks?.onComplete?.();
			return true;
		}

		if (this.active) return true;

		this.isAutonomousRun = autonomous;
		this.pendingClear = hasWax;

		const viewCenterY = window.scrollY + window.innerHeight * 0.5;
		const sortedPaths = [...paths].sort((a, b) => {
			const da = Math.abs((a.minY + a.maxY) * 0.5 - viewCenterY);
			const db = Math.abs((b.minY + b.maxY) * 0.5 - viewCenterY);
			return da - db;
		});

		const allTasks: TaskKind[] = [];
		let totalPts = 0;
		for (const p of sortedPaths) totalPts += p.points.length;
		const stride = totalPts > 42 ? Math.ceil(totalPts / 42) : 1;

		for (const path of sortedPaths) {
			for (let i = 0; i < path.points.length; i += stride) {
				const pt = path.points[i];
				allTasks.push({ kind: 'erase', x: pt.x, y: pt.y, pathBreak: i === 0 });
			}
			const last = path.points[path.points.length - 1];
			if (path.points.length > 1 && (path.points.length - 1) % stride !== 0) {
				allTasks.push({ kind: 'erase', x: last.x, y: last.y, pathBreak: false });
			}
		}

		for (const word of displacedWords) {
			allTasks.push({ kind: 'straighten', wordId: word.id, x: word.pageX, y: word.pageY });
		}

		if (allTasks.length === 0) {
			this.waxEngine.clear();
			this.callbacks?.onComplete?.();
			return true;
		}

		const mobile = window.innerWidth <= 768;
		const desiredCount =
			allTasks.length >= 18 ? (mobile ? 2 : 3) : allTasks.length >= 7 ? 2 : 1;

		const buckets: TaskKind[][] = Array.from({ length: desiredCount }, () => []);
		const byY = [...allTasks].sort((a, b) => a.y - b.y || a.x - b.x);
		const chunkSize = Math.ceil(byY.length / desiredCount);
		for (let i = 0; i < desiredCount; i++) {
			const slice = byY.slice(i * chunkSize, (i + 1) * chunkSize);
			if (slice.length > 0) buckets[i] = slice;
		}

		this.agents = [];
		for (const p of this.portals) {
			p.activeCount = 0;
			p.liftTarget = 0;
			p.liftedSoundPlayed = false;
		}

		const docW = document.documentElement.clientWidth || window.innerWidth;
		for (let i = 0; i < buckets.length; i++) {
			const tasks = buckets[i];
			if (tasks.length === 0) continue;

			const centroidX = tasks.reduce((s, t) => s + t.x, 0) / tasks.length;
			const centroidY = tasks.reduce((s, t) => s + t.y, 0) / tasks.length;

			const portal = this.findNearestPortal(centroidX, centroidY);
			const scale = mobile ? 0.88 : 1.0 + (i % 2) * 0.06;

			let homeX: number;
			let homeY: number;
			let marginSide: -1 | 1 = centroidX < docW * 0.5 ? -1 : 1;

			if (portal) {
				const rect = portal.el.getBoundingClientRect();
				const docLeft = rect.left + window.scrollX;
				const docBottom = rect.bottom + window.scrollY;
				const cornerBias = centroidX >= docLeft + rect.width * 0.5 ? 0.72 + (i % 2) * 0.09 : 0.28 - (i % 2) * 0.07;
				homeX = docLeft + rect.width * Math.max(0.16, Math.min(0.84, cornerBias));
				homeY = docBottom;
				portal.activeCount++;
				portal.liftTarget = 1;
				portal.tiltSide = cornerBias >= 0.5 ? 1 : -1;
			} else {
				marginSide = centroidX < docW * 0.5 ? -1 : 1;
				homeX = marginSide === -1 ? -24 : docW + 24;
				homeY = Math.max(120, centroidY);
			}

			const orderedTasks = this.orderTasksNearest(tasks, homeX, homeY);
			const routeDist = this.measureRouteDistance(orderedTasks, homeX, homeY);
			const targetWorkSec = Math.min(5.6, Math.max(2.4, 2.0 + orderedTasks.length * 0.13));
			const moveSpeed = Math.max(300, Math.min(680, routeDist / targetWorkSec));

			this.agents.push({
				id: this.nextAgentId++,
				wardrobe: WARDROBES[(i + this.nextAgentId) % WARDROBES.length],
				portal,
				marginSide,
				homeX,
				homeY,
				x: homeX,
				y: homeY - (portal ? 6 : 0),
				facing: centroidX >= homeX ? 1 : -1,
				scale,
				phase: 'peeking',
				phaseTime: -i * 0.15,
				stridePhase: Math.random() * Math.PI * 2,
				scrubPhase: 0,
				scrubHold: 0,
				shoveTimer: 0,
				isScrubbing: false,
				isWalking: false,
				tasks: orderedTasks,
				taskIndex: 0,
				moveSpeed,
				emerge: 0,
			});
		}

		if (this.agents.length === 0) return false;

		this.active = true;
		this.canvas.hidden = false;
		this.configureCanvas();
		this.startLoop();
		return true;
	}

	/** Politely recall autonomous preparators back beneath their prints if the visitor resumes drawing */
	public recallPolitely(): void {
		if (!this.active) return;
		this.pendingClear = false;
		for (const a of this.agents) {
			if (a.phase === 'working' || a.phase === 'hopping_out' || a.phase === 'peeking') {
				a.phase = 'returning';
				a.phaseTime = 0;
				a.isScrubbing = false;
				a.tasks = [];
			}
		}
	}

	/** Immediate finish (second click on Clear or reduced motion) */
	public finishImmediately(): void {
		this.waxEngine.clear();
		this.typeEngine.straightenAll(true);
		this.resetAllPortalsImmediate();
		this.agents = [];
		this.active = false;
		this.pendingClear = false;
		this.isAutonomousRun = false;
		this.stopLoop();
		this.canvas.hidden = true;
		this.callbacks?.onComplete?.();
	}

	public destroy(): void {
		window.removeEventListener('resize', this.handleResize);
		this.resetAllPortalsImmediate();
		this.stopLoop();
		this.agents = [];
		this.active = false;
	}

	private orderTasksNearest(tasks: TaskKind[], startX: number, startY: number): TaskKind[] {
		const remaining = [...tasks];
		const ordered: TaskKind[] = [];
		let cx = startX;
		let cy = startY;
		while (remaining.length > 0) {
			let bestIdx = 0;
			let bestDist = Infinity;
			for (let i = 0; i < remaining.length; i++) {
				const d = Math.hypot(remaining[i].x - cx, remaining[i].y - cy);
				if (d < bestDist) {
					bestDist = d;
					bestIdx = i;
				}
			}
			const next = remaining.splice(bestIdx, 1)[0];
			if (next.kind === 'erase') {
				ordered.push({ ...next, pathBreak: bestDist > 110 });
			} else {
				ordered.push(next);
			}
			cx = next.x;
			cy = next.y;
		}
		return ordered;
	}

	private measureRouteDistance(tasks: TaskKind[], homeX: number, homeY: number): number {
		let total = 0;
		let cx = homeX;
		let cy = homeY;
		for (const t of tasks) {
			total += Math.hypot(t.x - cx, t.y - cy);
			cx = t.x;
			cy = t.y;
		}
		return total + Math.hypot(homeX - cx, homeY - cy) * 0.5;
	}

	private findNearestPortal(docX: number, docY: number): PrintPortal | null {
		let best: PrintPortal | null = null;
		let bestDist = Infinity;
		for (const p of this.portals) {
			const r = p.el.getBoundingClientRect();
			if (r.width <= 0 || r.height <= 0) continue;
			const px = r.left + r.width * 0.5 + window.scrollX;
			const py = r.bottom + window.scrollY;
			const dist = Math.hypot(docX - px, docY - py);
			if (dist < bestDist) {
				bestDist = dist;
				best = p;
			}
		}
		return best && bestDist < 1150 ? best : null;
	}

	private handleResize = (): void => {
		if (!this.active) return;
		this.configureCanvas();
	};

	private configureCanvas(): void {
		const w = document.documentElement.clientWidth || window.innerWidth;
		const h = window.innerHeight;
		const dpr = Math.min(window.devicePixelRatio || 1, 3);
		if (w === this.viewW && h === this.viewH && dpr === this.dpr) return;
		this.viewW = w;
		this.viewH = h;
		this.dpr = dpr;
		this.canvas.width = Math.max(1, Math.round(w * dpr));
		this.canvas.height = Math.max(1, Math.round(h * dpr));
		this.canvas.style.width = `${w}px`;
		this.canvas.style.height = `${h}px`;
	}

	private startLoop(): void {
		if (this.rafId !== null) return;
		this.lastTs = performance.now();
		this.rafId = requestAnimationFrame(this.tick);
	}

	private stopLoop(): void {
		if (this.rafId !== null) {
			cancelAnimationFrame(this.rafId);
			this.rafId = null;
		}
		if (this.ctx) {
			this.ctx.setTransform(1, 0, 0, 1, 0, 0);
			this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
		}
	}

	private tick = (ts: number): void => {
		const dt = Math.min(0.032, Math.max(0.004, (ts - this.lastTs) / 1000));
		this.lastTs = ts;

		this.stepPortals(dt);
		const anyAgentAlive = this.stepAgents(dt);
		this.render();

		const anyPortalLifted = this.portals.some((p) => p.liftCurrent > 0.008 || p.liftTarget > 0);
		if (!anyAgentAlive && !anyPortalLifted) {
			this.resetAllPortalsImmediate();
			if (this.pendingClear) {
				this.waxEngine.clear();
				this.pendingClear = false;
			}
			this.agents = [];
			this.active = false;
			this.isAutonomousRun = false;
			this.stopLoop();
			this.canvas.hidden = true;
			this.callbacks?.onComplete?.();
			return;
		}

		this.rafId = requestAnimationFrame(this.tick);
	};

	private stepPortals(dt: number): void {
		for (const p of this.portals) {
			const prev = p.liftCurrent;
			const speed = p.liftTarget > p.liftCurrent ? 7.5 : 5.4;
			p.liftCurrent += (p.liftTarget - p.liftCurrent) * Math.min(1, dt * speed);
			if (Math.abs(p.liftTarget - p.liftCurrent) < 0.005) {
				p.liftCurrent = p.liftTarget;
			}

			if (p.liftTarget > 0 && !p.liftedSoundPlayed && p.liftCurrent > 0.14) {
				p.liftedSoundPlayed = true;
				this.callbacks?.onPrintLift?.(true);
			} else if (p.liftTarget === 0 && p.liftedSoundPlayed && p.liftCurrent < 0.12 && prev >= 0.12) {
				p.liftedSoundPlayed = false;
				this.callbacks?.onPrintLift?.(false);
			}

			if (p.liftCurrent > 0.005) {
				p.figure.classList.add('is-print-peeling');
				p.el.classList.add('is-peeled');
				const rx = p.liftCurrent * 9.5;
				const ry = p.liftCurrent * -2.2 * p.tiltSide;
				const liftY = -p.liftCurrent * 6.5;
				p.el.style.transform = `rotateX(${rx.toFixed(2)}deg) rotateY(${ry.toFixed(2)}deg) translateY(${liftY.toFixed(2)}px)`;
				const s1 = (0.28 * p.liftCurrent).toFixed(3);
				const s2 = (0.18 * p.liftCurrent).toFixed(3);
				p.el.style.boxShadow = `0 ${(26 * p.liftCurrent).toFixed(1)}px ${(38 * p.liftCurrent).toFixed(1)}px -10px rgba(17, 15, 13, ${s1}), 0 ${(8 * p.liftCurrent).toFixed(1)}px ${(16 * p.liftCurrent).toFixed(1)}px -4px rgba(17, 15, 13, ${s2})`;
			} else {
				p.figure.classList.remove('is-print-peeling');
				p.el.classList.remove('is-peeled');
				p.el.style.transform = '';
				p.el.style.boxShadow = '';
			}
		}
	}

	private resetAllPortalsImmediate(): void {
		for (const p of this.portals) {
			p.liftCurrent = 0;
			p.liftTarget = 0;
			p.activeCount = 0;
			p.liftedSoundPlayed = false;
			p.figure.classList.remove('is-print-peeling');
			p.el.classList.remove('is-peeled');
			p.el.style.transform = '';
			p.el.style.boxShadow = '';
		}
	}

	private stepAgents(dt: number): boolean {
		let alive = false;
		let anyStillWorking = false;

		for (const a of this.agents) {
			if (a.phase === 'done') continue;
			alive = true;

			if (a.portal) {
				const r = a.portal.el.getBoundingClientRect();
				a.homeY = r.bottom + window.scrollY;
			}

			a.phaseTime += dt;
			if (a.phaseTime < 0) continue;

			if (a.phase === 'peeking') {
				anyStillWorking = true;
				a.isWalking = false;
				a.isScrubbing = false;
				const dur = a.portal ? 0.28 : 0.2;
				const p = Math.min(1, a.phaseTime / dur);
				a.emerge = p * 0.5;
				if (a.portal) {
					a.x = a.homeX;
					a.y = a.homeY - 6 + p * 14;
				} else {
					const inset = a.marginSide === -1 ? 18 : -18;
					a.x = a.homeX + inset * p;
					a.y = a.homeY;
				}
				if (p >= 1) {
					a.phase = 'hopping_out';
					a.phaseTime = 0;
				}
				continue;
			}

			if (a.phase === 'hopping_out') {
				anyStillWorking = true;
				a.isWalking = true;
				a.isScrubbing = false;
				const dur = 0.24;
				const p = Math.min(1, a.phaseTime / dur);
				a.emerge = 0.5 + p * 0.5;
				if (a.portal) {
					a.y = a.homeY + 8 + p * 24 - Math.sin(p * Math.PI) * 6;
				} else {
					const inset = a.marginSide === -1 ? 44 : -44;
					a.x = a.homeX + inset * (0.4 + p * 0.6);
				}
				a.stridePhase += dt * 16;
				if (p >= 1) {
					a.emerge = 1;
					a.phase = 'working';
					a.phaseTime = 0;
				}
				continue;
			}

			if (a.phase === 'working') {
				anyStillWorking = true;
				const task = a.tasks[a.taskIndex];
				if (!task) {
					a.phase = 'returning';
					a.phaseTime = 0;
					a.isScrubbing = false;
					a.isWalking = true;
					continue;
				}

				const dx = task.x - a.x;
				const dy = task.y - a.y;
				const dist = Math.hypot(dx, dy);
				if (Math.abs(dx) > 4) {
					a.facing = dx >= 0 ? 1 : -1;
				}

				if (task.kind === 'erase') {
					const speed = task.pathBreak ? a.moveSpeed * 1.25 : a.moveSpeed;
					if (dist > 16) {
						const step = Math.min(dist, speed * dt);
						const prevX = a.x;
						const prevY = a.y;
						a.x += (dx / dist) * step;
						a.y += (dy / dist) * step;
						a.isWalking = true;
						a.stridePhase += dt * 16.5;

						if (!task.pathBreak) {
							a.isScrubbing = true;
							a.scrubPhase += dt * 28;
							const armX = a.x + a.facing * 11 + Math.cos(a.scrubPhase) * 4;
							const armY = a.y - 12 + Math.sin(a.scrubPhase * 1.4) * 3;
							this.waxEngine.eraseBrushAt(armX, armY, 30);
							this.waxEngine.eraseBrushAt((prevX + a.x) * 0.5, (prevY + a.y) * 0.5 - 8, 28);
							this.callbacks?.onScrubTick?.();
						} else {
							a.isScrubbing = false;
						}
					} else {
						a.isWalking = false;
						a.isScrubbing = true;
						a.scrubPhase += dt * 32;
						a.scrubHold += dt;
						const sx = task.x + Math.cos(a.scrubPhase) * 6;
						const sy = task.y + Math.sin(a.scrubPhase * 1.3) * 5;
						this.waxEngine.eraseBrushAt(sx, sy, 32);
						this.callbacks?.onScrubTick?.();
						if (a.scrubHold >= 0.045) {
							a.scrubHold = 0;
							a.taskIndex++;
						}
					}
				} else {
					// Walk up beside knocked word and nudge it straight with both hands
					a.isScrubbing = false;
					const targetX = task.x - a.facing * 18;
					const targetY = task.y + 12;
					const wdx = targetX - a.x;
					const wdy = targetY - a.y;
					const wDist = Math.hypot(wdx, wdy);

					if (wDist > 14 && a.shoveTimer === 0) {
						a.isWalking = true;
						const step = Math.min(wDist, Math.max(380, a.moveSpeed * 1.2) * dt);
						a.x += (wdx / wDist) * step;
						a.y += (wdy / wDist) * step;
						a.stridePhase += dt * 16.5;
					} else {
						a.isWalking = false;
						if (a.shoveTimer === 0) {
							this.typeEngine.straightenWord(task.wordId);
						}
						a.shoveTimer += dt;
						if (a.shoveTimer >= 0.24) {
							a.shoveTimer = 0;
							a.taskIndex++;
						}
					}
				}
				continue;
			}

			if (a.phase === 'returning') {
				a.isScrubbing = false;
				a.isWalking = true;
				if (a.portal) {
					a.portal.liftTarget = 1;
				}
				const destX = a.homeX;
				const destY = a.portal ? a.homeY + 14 : a.homeY;
				const dx = destX - a.x;
				const dy = destY - a.y;
				const dist = Math.hypot(dx, dy);
				if (Math.abs(dx) > 3) a.facing = dx >= 0 ? 1 : -1;

				if (dist > 12) {
					const step = Math.min(dist, Math.max(420, a.moveSpeed * 1.25) * dt);
					a.x += (dx / dist) * step;
					a.y += (dy / dist) * step;
					a.stridePhase += dt * 17.5;
				} else {
					a.phase = 'tucking';
					a.phaseTime = 0;
				}
				continue;
			}

			if (a.phase === 'tucking') {
				a.isWalking = false;
				const dur = 0.26;
				const p = Math.min(1, a.phaseTime / dur);
				a.emerge = 1 - p;
				if (a.portal) {
					a.y = a.homeY + 14 - p * 22;
				} else {
					a.x = a.homeX + (a.marginSide === -1 ? -16 : 16) * p;
				}
				if (p >= 1) {
					a.phase = 'done';
					if (a.portal) {
						a.portal.activeCount = Math.max(0, a.portal.activeCount - 1);
						if (a.portal.activeCount === 0) {
							a.portal.liftTarget = 0;
						}
					}
				}
			}
		}

		if (!anyStillWorking && this.pendingClear) {
			this.waxEngine.clear();
			this.pendingClear = false;
		}

		return alive;
	}

	private render(): void {
		const ctx = this.ctx;
		if (!ctx) return;

		ctx.save();
		ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
		ctx.clearRect(0, 0, this.viewW, this.viewH);

		const sx = window.scrollX;
		const sy = window.scrollY;

		// Sort back-to-front by Y so tiny people occlude each other naturally
		const visible = this.agents
			.filter((a) => a.phase !== 'done' && a.phaseTime >= 0)
			.sort((a, b) => a.y - b.y);

		for (const a of visible) {
			const cx = a.x - sx;
			const cy = a.y - sy;
			if (cx < -64 || cx > this.viewW + 64 || cy < -64 || cy > this.viewH + 64) continue;

			ctx.save();

			// Clip cleanly along the lifted photograph's bottom edge while emerging/tucking
			if (a.portal && (a.phase === 'peeking' || a.phase === 'hopping_out' || a.phase === 'tucking')) {
				const rect = a.portal.el.getBoundingClientRect();
				const clipTop = rect.bottom - 4;
				ctx.beginPath();
				ctx.rect(0, clipTop, this.viewW, Math.max(0, this.viewH - clipTop));
				ctx.clip();
			}

			this.drawMiniaturePerson(ctx, a, cx, cy);
			ctx.restore();
		}

		ctx.restore();
	}

	/**
	 * Computes real 2-joint articulated human kinematics (hips, knees, ankles,
	 * torso lean, shoulders, elbows, hands, and head) shared by BOTH the
	 * projected gallery cast shadow and the foreground miniature preparator.
	 */
	private computePose(a: CaretakerAgent): ArticulatedPose {
		const f = a.facing;
		const crouch = Math.max(0, 1 - a.emerge) * 4.5;
		const stride = a.isWalking ? Math.sin(a.stridePhase) : 0;
		const strideCos = a.isWalking ? Math.cos(a.stridePhase) : 1;
		const walkBob = a.isWalking ? Math.abs(stride) * 1.45 : 0;
		const shove = a.shoveTimer > 0 ? Math.sin((a.shoveTimer / 0.24) * Math.PI) : 0;

		const torsoAngle =
			(a.isScrubbing ? 0.24 : a.isWalking ? 0.11 : 0.04) * f +
			shove * 0.22 * f +
			crouch * 0.06 * f;

		const hipY = -15.5 + crouch * 0.65 - walkBob;
		const hip: Vec2 = { x: 0, y: hipY };

		const torsoLen = 12.2 - crouch * 0.22;
		const shoulder: Vec2 = {
			x: hip.x + Math.sin(torsoAngle) * torsoLen,
			y: hip.y - Math.cos(torsoAngle) * torsoLen,
		};

		const headTilt = a.isScrubbing ? 0.22 * f : shove * 0.1 * f;
		const head: Vec2 = {
			x: shoulder.x + Math.sin(torsoAngle + headTilt * 0.5) * 4.8,
			y: shoulder.y - Math.cos(torsoAngle + headTilt * 0.5) * 4.8,
		};

		// Articulated 2-segment legs (upper thigh + lower shin)
		const solveLeg = (phaseSign: number): { knee: Vec2; foot: Vec2; grounded: number } => {
			if (!a.isWalking) {
				// Planted balanced stance when scrubbing or shoving typography
				const stanceSpread = a.isScrubbing || shove > 0 ? 3.2 : 1.8;
				const footX = phaseSign * stanceSpread * f;
				const kneeX = hip.x + footX * 0.55 + f * (crouch * 0.5 + 0.8);
				const kneeY = hip.y + (0 - hip.y) * 0.48 + crouch * 0.25;
				return {
					knee: { x: kneeX, y: kneeY },
					foot: { x: footX, y: 0 },
					grounded: 1,
				};
			}

			const legPhase = a.stridePhase + (phaseSign < 0 ? Math.PI : 0);
			const swing = Math.sin(legPhase);
			const lift = Math.max(0, Math.cos(legPhase)); // foot lifts off floor during forward pass
			const thighAngle = swing * 0.48 * f + 0.06 * f;
			const kneeBend = (0.14 + lift * 0.56 + crouch * 0.08) * f;
			const thighLen = 8.1;
			const shinLen = 7.9;

			const knee: Vec2 = {
				x: hip.x + Math.sin(thighAngle) * thighLen,
				y: hip.y + Math.cos(thighAngle) * thighLen,
			};
			const shinAngle = thighAngle - kneeBend;
			const footRawY = knee.y + Math.cos(shinAngle) * shinLen;
			const foot: Vec2 = {
				x: knee.x + Math.sin(shinAngle) * shinLen,
				y: Math.min(0, footRawY - lift * 1.4),
			};
			const grounded = Math.max(0, 1 - Math.abs(foot.y) / 3.2);
			return { knee, foot, grounded };
		};

		const frontLeg = solveLeg(1);
		const backLeg = solveLeg(-1);

		// Articulated 2-segment arms
		let frontElbow: Vec2;
		let frontHand: Vec2;
		let backElbow: Vec2;
		let backHand: Vec2;

		if (shove > 0) {
			// Purposeful two-handed push straightening a crooked letterpress word
			const reach = 9.5 + shove * 4.5;
			frontElbow = { x: shoulder.x + f * (reach * 0.52), y: shoulder.y + 1.8 };
			frontHand = { x: shoulder.x + f * reach, y: shoulder.y - 0.6 - shove * 1.4 };
			backElbow = { x: shoulder.x + f * (reach * 0.46), y: shoulder.y + 2.8 };
			backHand = { x: shoulder.x + f * (reach * 0.92), y: shoulder.y + 0.4 - shove * 1.2 };
		} else if (a.isScrubbing) {
			// Active brisk scrubbing arc with front arm; back arm counter-balances
			const sx = Math.cos(a.scrubPhase) * 3.8;
			const sy = Math.sin(a.scrubPhase * 1.4) * 2.2;
			frontHand = {
				x: shoulder.x + f * 9.8 + sx,
				y: shoulder.y + 6.4 + sy,
			};
			frontElbow = {
				x: (shoulder.x + frontHand.x) * 0.5 - f * 1.4,
				y: (shoulder.y + frontHand.y) * 0.5 + 1.8,
			};
			backElbow = { x: shoulder.x - f * 2.6, y: shoulder.y + 4.8 };
			backHand = { x: shoulder.x - f * 4.2, y: shoulder.y + 9.2 };
		} else {
			// Natural opposite-arm counter-swing during brisk walk (holding eraser/cloth ready)
			const armSwing = a.isWalking ? -stride * 0.45 : 0;
			const frontUpperAngle = (0.34 + armSwing * 0.5) * f;
			frontElbow = {
				x: shoulder.x + Math.sin(frontUpperAngle) * 5.6,
				y: shoulder.y + Math.cos(frontUpperAngle) * 5.6,
			};
			frontHand = {
				x: frontElbow.x + f * (4.2 + strideCos * 0.4),
				y: frontElbow.y + 2.2,
			};

			const backUpperAngle = (-0.24 - armSwing * 0.85) * f;
			backElbow = {
				x: shoulder.x + Math.sin(backUpperAngle) * 5.4,
				y: shoulder.y + Math.cos(backUpperAngle) * 5.4,
			};
			backHand = {
				x: backElbow.x + Math.sin(backUpperAngle + 0.25 * f) * 4.8,
				y: backElbow.y + Math.cos(backUpperAngle + 0.25 * f) * 4.8,
			};
		}

		return {
			hip,
			shoulder,
			head,
			headTilt,
			torsoAngle,
			backKnee: backLeg.knee,
			backFoot: backLeg.foot,
			frontKnee: frontLeg.knee,
			frontFoot: frontLeg.foot,
			backElbow,
			backHand,
			frontElbow,
			frontHand,
			footBackGrounded: backLeg.grounded,
			footFrontGrounded: frontLeg.grounded,
		};
	}

	/**
	 * Draws a realistic projected directional cast shadow of the articulated figure
	 * angled down-right onto the alabaster page (matching the top-left gallery lighting
	 * of the rusted nail & hanging crayon box), plus tight shoe contact occlusion.
	 */
	private drawPersonShadow(ctx: CanvasRenderingContext2D, pose: ArticulatedPose, scale: number, emerge: number): void {
		const alphaScale = Math.max(0.25, emerge);

		// 1. Projected directional silhouette shadow on the paper plane (soft outer + crisp core)
		const passes = [
			{ alpha: 0.085 * alphaScale, extraW: 1.5, offX: 0.8, offY: 1.0 },
			{ alpha: 0.135 * alphaScale, extraW: 0, offX: 0, offY: 0.4 },
		];

		for (const pass of passes) {
			ctx.save();
			// Shear right (+0.62) & flatten vertically (0.34) for authentic gallery spotlight shadow
			ctx.transform(1, 0, 0.62, 0.34, pass.offX * scale, (1.1 + pass.offY) * scale);
			ctx.scale(scale, scale);
			ctx.strokeStyle = `rgba(17, 15, 13, ${pass.alpha.toFixed(3)})`;
			ctx.fillStyle = `rgba(17, 15, 13, ${pass.alpha.toFixed(3)})`;
			ctx.lineCap = 'round';
			ctx.lineJoin = 'round';

			// Legs
			ctx.lineWidth = 2.7 + pass.extraW;
			ctx.beginPath();
			ctx.moveTo(pose.hip.x, pose.hip.y);
			ctx.lineTo(pose.backKnee.x, pose.backKnee.y);
			ctx.lineTo(pose.backFoot.x, pose.backFoot.y);
			ctx.moveTo(pose.hip.x, pose.hip.y);
			ctx.lineTo(pose.frontKnee.x, pose.frontKnee.y);
			ctx.lineTo(pose.frontFoot.x, pose.frontFoot.y);
			ctx.stroke();

			// Torso
			ctx.lineWidth = 5.4 + pass.extraW;
			ctx.beginPath();
			ctx.moveTo(pose.hip.x, pose.hip.y + 1.5);
			ctx.lineTo(pose.shoulder.x, pose.shoulder.y);
			ctx.stroke();

			// Arms
			ctx.lineWidth = 2.0 + pass.extraW * 0.7;
			ctx.beginPath();
			ctx.moveTo(pose.shoulder.x, pose.shoulder.y + 1);
			ctx.lineTo(pose.backElbow.x, pose.backElbow.y);
			ctx.lineTo(pose.backHand.x, pose.backHand.y);
			ctx.moveTo(pose.shoulder.x, pose.shoulder.y + 1);
			ctx.lineTo(pose.frontElbow.x, pose.frontElbow.y);
			ctx.lineTo(pose.frontHand.x, pose.frontHand.y);
			ctx.stroke();

			// Head
			ctx.beginPath();
			ctx.ellipse(pose.head.x, pose.head.y, 2.9 + pass.extraW * 0.4, 3.2 + pass.extraW * 0.4, 0, 0, Math.PI * 2);
			ctx.fill();
			ctx.restore();
		}

		// 2. Tight dark ambient-occlusion contact shadows directly beneath each grounded shoe
		ctx.save();
		ctx.scale(scale, scale);
		const shoes = [
			{ pt: pose.backFoot, g: pose.footBackGrounded },
			{ pt: pose.frontFoot, g: pose.footFrontGrounded },
		];
		for (const sh of shoes) {
			if (sh.g <= 0.05) continue;
			ctx.beginPath();
			ctx.ellipse(sh.pt.x + 0.6, 0.9, 2.6 * sh.g + 0.6, 1.05, 0, 0, Math.PI * 2);
			ctx.fillStyle = `rgba(17, 15, 13, ${(0.26 * sh.g * alphaScale).toFixed(3)})`;
			ctx.fill();
		}
		ctx.restore();
	}

	/**
	 * Renders an articulated miniature gallery preparator (~36px tall) with
	 * directional cast shadow, realistic human proportions, studio workwear,
	 * articulated limbs, and miniature gum eraser or folded archival cloth.
	 */
	private drawMiniaturePerson(ctx: CanvasRenderingContext2D, a: CaretakerAgent, cx: number, cy: number): void {
		const s = a.scale;
		const f = a.facing;
		const w = a.wardrobe;
		const pose = this.computePose(a);

		ctx.save();
		ctx.translate(cx, cy);

		// 1. Directional gallery cast shadow + shoe contact occlusion
		this.drawPersonShadow(ctx, pose, s, a.emerge);

		// 2. Foreground miniature articulated human
		ctx.scale(s, s);
		ctx.lineCap = 'round';
		ctx.lineJoin = 'round';

		// Back arm (slightly darker for 3D depth separation)
		ctx.strokeStyle = w.coatShade;
		ctx.lineWidth = 2.05;
		ctx.beginPath();
		ctx.moveTo(pose.shoulder.x - f * 0.6, pose.shoulder.y + 1.2);
		ctx.lineTo(pose.backElbow.x, pose.backElbow.y);
		ctx.lineTo(pose.backHand.x, pose.backHand.y);
		ctx.stroke();

		ctx.fillStyle = w.skin;
		ctx.beginPath();
		ctx.arc(pose.backHand.x, pose.backHand.y, 1.15, 0, Math.PI * 2);
		ctx.fill();

		// Back leg & shoe
		ctx.strokeStyle = w.trousersBack;
		ctx.lineWidth = 2.65;
		ctx.beginPath();
		ctx.moveTo(pose.hip.x - f * 0.4, pose.hip.y);
		ctx.lineTo(pose.backKnee.x, pose.backKnee.y);
		ctx.lineTo(pose.backFoot.x, pose.backFoot.y - 0.8);
		ctx.stroke();
		this.drawShoe(ctx, pose.backFoot.x, pose.backFoot.y, f, '#151412');

		// Front leg & shoe
		ctx.strokeStyle = w.trousers;
		ctx.lineWidth = 2.75;
		ctx.beginPath();
		ctx.moveTo(pose.hip.x + f * 0.4, pose.hip.y);
		ctx.lineTo(pose.frontKnee.x, pose.frontKnee.y);
		ctx.lineTo(pose.frontFoot.x, pose.frontFoot.y - 0.8);
		ctx.stroke();
		this.drawShoe(ctx, pose.frontFoot.x, pose.frontFoot.y, f, '#1F1D1A');

		// Tailored studio coat / work jacket torso
		ctx.save();
		ctx.translate(pose.hip.x, pose.hip.y);
		ctx.rotate(pose.torsoAngle);

		// Coat silhouette (slightly wider at shoulders, subtle tailored flare at hem)
		ctx.beginPath();
		ctx.moveTo(-2.7, -12.4);
		ctx.quadraticCurveTo(0, -13.4, 2.7, -12.4);
		ctx.lineTo(3.4, 1.4);
		ctx.quadraticCurveTo(0, 2.2, -3.4, 1.4);
		ctx.closePath();
		ctx.fillStyle = w.coat;
		ctx.fill();
		ctx.strokeStyle = 'rgba(17, 17, 16, 0.28)';
		ctx.lineWidth = 0.6;
		ctx.stroke();

		// Subtle back-side shadow fold on the studio coat for crisp readability on light alabaster
		ctx.beginPath();
		ctx.moveTo(-f * 2.5, -12.1);
		ctx.lineTo(-f * 3.1, 1.3);
		ctx.lineTo(-f * 0.6, 1.5);
		ctx.lineTo(-f * 0.4, -12.3);
		ctx.closePath();
		ctx.fillStyle = w.coatShade;
		ctx.globalAlpha = 0.42;
		ctx.fill();
		ctx.globalAlpha = 1;

		// Optional unbleached canvas studio apron (Preparator B)
		if (w.hasApron) {
			ctx.fillStyle = '#E4DFD3';
			ctx.beginPath();
			ctx.moveTo(f * 0.2, -9.2);
			ctx.lineTo(f * 2.9, -9.0);
			ctx.lineTo(f * 3.2, 2.8);
			ctx.lineTo(-f * 0.5, 2.6);
			ctx.closePath();
			ctx.fill();
			ctx.strokeStyle = 'rgba(24, 22, 18, 0.28)';
			ctx.lineWidth = 0.5;
			ctx.stroke();
		}
		ctx.restore();

		// Neck & sculpted human head
		ctx.strokeStyle = w.skin;
		ctx.lineWidth = 1.65;
		ctx.beginPath();
		ctx.moveTo(pose.shoulder.x, pose.shoulder.y - 0.5);
		ctx.lineTo(pose.head.x, pose.head.y + 2.2);
		ctx.stroke();

		ctx.save();
		ctx.translate(pose.head.x, pose.head.y);
		ctx.rotate(pose.headTilt);

		// Head shape
		ctx.beginPath();
		ctx.ellipse(0, 0, 2.75, 3.15, 0, 0, Math.PI * 2);
		ctx.fillStyle = w.skin;
		ctx.fill();
		ctx.strokeStyle = 'rgba(24, 20, 16, 0.24)';
		ctx.lineWidth = 0.5;
		ctx.stroke();

		// Hair silhouette (cropped, neat bun, or tousled editorial cut)
		ctx.fillStyle = w.hair;
		ctx.beginPath();
		ctx.arc(-f * 0.35, -0.55, 2.85, Math.PI * 0.92, Math.PI * 2.12);
		ctx.quadraticCurveTo(f * 1.4, -2.1, -f * 2.4, 0.7);
		ctx.closePath();
		ctx.fill();

		// Back hairline taper
		ctx.beginPath();
		ctx.ellipse(-f * 1.75, -0.1, 1.35, 2.15, f * 0.15, 0, Math.PI * 2);
		ctx.fill();

		if (w.hairStyle === 'bun') {
			ctx.beginPath();
			ctx.arc(-f * 3.15, -1.05, 1.35, 0, Math.PI * 2);
			ctx.fill();
		} else if (w.hairStyle === 'tousled') {
			ctx.beginPath();
			ctx.arc(f * 0.85, -2.55, 1.15, 0, Math.PI * 2);
			ctx.fill();
		}
		ctx.restore();

		// Miniature gum eraser or folded archival cloth held in front hand
		if (a.shoveTimer === 0) {
			ctx.save();
			ctx.translate(pose.frontHand.x, pose.frontHand.y);
			if (w.carryingCloth) {
				ctx.rotate(f * 0.22 + (a.isScrubbing ? Math.sin(a.scrubPhase) * 0.3 : 0));
				ctx.fillStyle = '#F2EFE6';
				ctx.strokeStyle = 'rgba(32, 29, 24, 0.42)';
				ctx.lineWidth = 0.65;
				ctx.beginPath();
				ctx.roundRect(-3.2, -2.2, 6.4, 4.4, 1.1);
				ctx.fill();
				ctx.stroke();
			} else {
				ctx.rotate(f * -0.4 + (a.isScrubbing ? Math.sin(a.scrubPhase) * 0.34 : 0));
				ctx.fillStyle = '#E6CFC4';
				ctx.strokeStyle = 'rgba(28, 25, 22, 0.48)';
				ctx.lineWidth = 0.65;
				ctx.beginPath();
				ctx.roundRect(-2.0, -3.9, 4.0, 7.8, 0.9);
				ctx.fill();
				ctx.stroke();
				ctx.fillStyle = '#F4F1EA';
				ctx.fillRect(-1.85, -0.7, 3.7, 3.6);
			}
			ctx.restore();
		}

		// Front arm (rendered in front of torso for clean layering)
		ctx.strokeStyle = w.coat;
		ctx.lineWidth = 2.25;
		ctx.beginPath();
		ctx.moveTo(pose.shoulder.x + f * 0.5, pose.shoulder.y + 1.1);
		ctx.lineTo(pose.frontElbow.x, pose.frontElbow.y);
		ctx.lineTo(pose.frontHand.x, pose.frontHand.y);
		ctx.stroke();

		// Subtle crisp edge line on light coat sleeve so it pops cleanly on alabaster paper
		ctx.strokeStyle = 'rgba(20, 19, 17, 0.24)';
		ctx.lineWidth = 0.55;
		ctx.stroke();

		ctx.fillStyle = w.skin;
		ctx.beginPath();
		ctx.arc(pose.frontHand.x, pose.frontHand.y, 1.2, 0, Math.PI * 2);
		ctx.fill();

		ctx.restore();
	}

	private drawShoe(ctx: CanvasRenderingContext2D, x: number, y: number, facing: -1 | 1, color: string): void {
		ctx.fillStyle = color;
		ctx.beginPath();
		ctx.ellipse(x + facing * 0.9, y - 0.5, 2.05, 1.05, 0, 0, Math.PI * 2);
		ctx.fill();
	}
}
