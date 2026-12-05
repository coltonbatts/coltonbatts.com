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
	tiltSide: number; // -1 left bias, 1 right bias
	activeCount: number;
	liftedSoundPlayed: boolean;
}

interface CaretakerAgent {
	id: number;
	portal: PrintPortal | null; // null = slips from left/right alabaster margin
	marginSide: -1 | 1;
	homeX: number; // document X
	homeY: number; // document Y (exact bottom edge of print or margin anchor)
	x: number;
	y: number;
	vx: number;
	vy: number;
	facing: -1 | 1;
	scale: number;
	height: number;
	phase: AgentPhase;
	phaseTime: number;
	stridePhase: number;
	scrubPhase: number;
	scrubHold: number;
	shoveTimer: number;
	isScrubbing: boolean;
	carryingCloth: boolean;
	tasks: TaskKind[];
	taskIndex: number;
	/** Calibrated movement speed (px/s) so any mess cleans up briskly in ~3.5–7.5s */
	moveSpeed: number;
	/** Smooth vertical emergence factor [0 = tucked behind print, 1 = fully out on page] */
	emerge: number;
}

const PRINT_SELECTORS = '.lux-hero__plate-btn, .lux-print__trigger';

/**
 * Miniature draped-linen gallery caretakers (echoing the cloth silhouettes in
 * Suburban Gothic & 365 / 256) that peel up the bottom edge of the nearest
 * mounted photograph in 3D perspective, emerge onto the alabaster page, scrub
 * wax marks away live through WaxPaperEngine, nudge knocked typography back
 * straight, and slip quietly back underneath as the print settles flat.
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
	 * Dispatch 1–3 draped-linen caretakers from beneath the closest mounted photograph(s)
	 * (or alabaster margins) to live-scrub wax strokes and straighten crooked words.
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

		// If already running, ignore duplicate autonomous trigger; manual trigger can finish immediately via caller
		if (this.active) return true;

		this.isAutonomousRun = autonomous;
		this.pendingClear = hasWax;

		// Gather wax erase waypoints, prioritizing strokes near the current viewport first
		const viewCenterY = window.scrollY + window.innerHeight * 0.5;
		const sortedPaths = [...paths].sort((a, b) => {
			const da = Math.abs((a.minY + a.maxY) * 0.5 - viewCenterY);
			const db = Math.abs((b.minY + b.maxY) * 0.5 - viewCenterY);
			return da - db;
		});

		const allTasks: TaskKind[] = [];
		// Cap total sampled points so even chaotic multi-crayon explosions stay snappy (~4–7s)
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

		// Choose 1–3 caretakers depending on mess volume
		const mobile = window.innerWidth <= 768;
		const desiredCount =
			allTasks.length >= 20 ? (mobile ? 2 : 3) : allTasks.length >= 8 ? 2 : 1;

		// Partition tasks spatially into horizontal bands, then order each band with a greedy
		// nearest-neighbor tour so caretakers scrub coherently instead of zig-zagging across the page
		const buckets: TaskKind[][] = Array.from({ length: desiredCount }, () => []);
		const byY = [...allTasks].sort((a, b) => a.y - b.y || a.x - b.x);
		const chunkSize = Math.ceil(byY.length / desiredCount);
		for (let i = 0; i < desiredCount; i++) {
			const slice = byY.slice(i * chunkSize, (i + 1) * chunkSize);
			if (slice.length > 0) buckets[i] = slice;
		}

		// Reset portals & spawn agents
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
			const scale = mobile ? 0.86 : 0.96 + (i % 2) * 0.08;
			const height = 34 * scale;

			let homeX: number;
			let homeY: number;
			let marginSide: -1 | 1 = centroidX < docW * 0.5 ? -1 : 1;

			if (portal) {
				const rect = portal.el.getBoundingClientRect();
				const docLeft = rect.left + window.scrollX;
				const docBottom = rect.bottom + window.scrollY;
				// Emerge near the bottom corner biased toward the mess
				const cornerBias = centroidX >= docLeft + rect.width * 0.5 ? 0.72 + (i % 2) * 0.1 : 0.28 - (i % 2) * 0.08;
				homeX = docLeft + rect.width * Math.max(0.16, Math.min(0.84, cornerBias));
				homeY = docBottom;
				portal.activeCount++;
				portal.liftTarget = 1;
				portal.tiltSide = cornerBias >= 0.5 ? 1 : -1;
			} else {
				// Slip quietly in from the nearest alabaster page margin
				marginSide = centroidX < docW * 0.5 ? -1 : 1;
				homeX = marginSide === -1 ? -22 : docW + 22;
				homeY = Math.max(120, centroidY);
			}

			// Order this caretaker's waypoints by nearest-neighbor from home so movement feels purposeful
			const orderedTasks = this.orderTasksNearest(tasks, homeX, homeY);
			const routeDist = this.measureRouteDistance(orderedTasks, homeX, homeY);
			// Target ~4.2–6.2s of active scrubbing even for sprawling multi-crayon messes
			const targetWorkSec = Math.min(6.0, Math.max(2.6, 2.2 + orderedTasks.length * 0.14));
			const moveSpeed = Math.max(300, Math.min(680, routeDist / targetWorkSec));

			this.agents.push({
				id: this.nextAgentId++,
				portal,
				marginSide,
				homeX,
				homeY,
				x: homeX,
				y: homeY - (portal ? 8 : 0),
				vx: 0,
				vy: 0,
				facing: centroidX >= homeX ? 1 : -1,
				scale,
				height,
				phase: 'peeking',
				phaseTime: -i * 0.16, // gentle stagger so they peek out one beat apart
				stridePhase: Math.random() * Math.PI * 2,
				scrubPhase: 0,
				scrubHold: 0,
				shoveTimer: 0,
				isScrubbing: false,
				carryingCloth: i % 2 === 1,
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

	/** Politely recall autonomous caretakers back beneath their prints if the user starts drawing again */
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

	/** Immediate finish (double-clicking Clear or reduced motion) */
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
			// Mark long jumps between separate streaks as pathBreak so caretakers trot briskly between patches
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
		// Only emerge from a print if it's reasonably close (~1100px); otherwise slip in from the margin
		return best && bestDist < 1150 ? best : null;
	}

	private handleResize = (): void => {
		if (!this.active) return;
		this.configureCanvas();
	};

	private configureCanvas(): void {
		const w = document.documentElement.clientWidth || window.innerWidth;
		const h = window.innerHeight;
		const dpr = Math.min(window.devicePixelRatio || 1, 2);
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
			const speed = p.liftTarget > p.liftCurrent ? 6.5 : 5.2;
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
				const rx = p.liftCurrent * 9.5; // bottom edge curls outward & upward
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

			// Refresh portal bottom anchor in case layout shifted
			if (a.portal) {
				const r = a.portal.el.getBoundingClientRect();
				a.homeY = r.bottom + window.scrollY;
			}

			a.phaseTime += dt;
			if (a.phaseTime < 0) continue; // staggered start delay

			if (a.phase === 'peeking') {
				anyStillWorking = true;
				const dur = a.portal ? 0.36 : 0.24;
				const p = Math.min(1, a.phaseTime / dur);
				a.emerge = p * 0.48;
				if (a.portal) {
					a.x = a.homeX;
					a.y = a.homeY - 6 + p * 12;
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
				const dur = 0.28;
				const p = Math.min(1, a.phaseTime / dur);
				a.emerge = 0.48 + p * 0.52;
				if (a.portal) {
					a.y = a.homeY + 6 + p * 24 - Math.sin(p * Math.PI) * 7;
				} else {
					const inset = a.marginSide === -1 ? 44 : -44;
					a.x = a.homeX + inset * (0.4 + p * 0.6);
				}
				a.stridePhase += dt * 15;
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
						a.stridePhase += dt * 17;

						if (!task.pathBreak) {
							a.isScrubbing = true;
							a.scrubPhase += dt * 28;
							// Scrub smoothly along the continuous wax path beneath the caretaker's arm!
							const armX = a.x + a.facing * 9 + Math.cos(a.scrubPhase) * 4;
							const armY = a.y - 7 + Math.sin(a.scrubPhase * 1.4) * 3;
							this.waxEngine.eraseBrushAt(armX, armY, 30);
							this.waxEngine.eraseBrushAt((prevX + a.x) * 0.5, (prevY + a.y) * 0.5 - 5, 28);
							this.callbacks?.onScrubTick?.();
						} else {
							a.isScrubbing = false;
						}
					} else {
						// Brief vigorous circular scrub right on the spot before advancing
						a.isScrubbing = true;
						a.scrubPhase += dt * 32;
						a.scrubHold += dt;
						const sx = task.x + Math.cos(a.scrubPhase) * 6;
						const sy = task.y + Math.sin(a.scrubPhase * 1.3) * 5;
						this.waxEngine.eraseBrushAt(sx, sy, 32);
						this.callbacks?.onScrubTick?.();
						if (a.scrubHold >= 0.042) {
							a.scrubHold = 0;
							a.taskIndex++;
						}
					}
				} else {
					// Straighten a knocked monograph word
					a.isScrubbing = false;
					const targetX = task.x - a.facing * 18;
					const targetY = task.y + 8;
					const wdx = targetX - a.x;
					const wdy = targetY - a.y;
					const wDist = Math.hypot(wdx, wdy);

					if (wDist > 14 && a.shoveTimer === 0) {
						const step = Math.min(wDist, Math.max(380, a.moveSpeed * 1.2) * dt);
						a.x += (wdx / wDist) * step;
						a.y += (wdy / wDist) * step;
						a.stridePhase += dt * 17;
					} else {
						if (a.shoveTimer === 0) {
							this.typeEngine.straightenWord(task.wordId);
						}
						a.shoveTimer += dt;
						if (a.shoveTimer >= 0.2) {
							a.shoveTimer = 0;
							a.taskIndex++;
						}
					}
				}
				continue;
			}

			if (a.phase === 'returning') {
				a.isScrubbing = false;
				// Refresh portal lift while returning so it stays open to receive the caretaker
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
					a.stridePhase += dt * 18;
				} else {
					a.phase = 'tucking';
					a.phaseTime = 0;
				}
				continue;
			}

			if (a.phase === 'tucking') {
				const dur = 0.3;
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

		// Once every agent has finished scrubbing/straightening and entered return/tuck, clear remaining wax history cleanly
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

		for (const a of this.agents) {
			if (a.phase === 'done' || a.phaseTime < 0) continue;

			const cx = a.x - sx;
			const cy = a.y - sy;
			// Skip agents currently scrolled well outside viewport
			if (cx < -60 || cx > this.viewW + 60 || cy < -60 || cy > this.viewH + 60) continue;

			ctx.save();

			// Clip cleanly along the lifted photograph's bottom edge while peeking/hopping/tucking
			// so the figure authentically emerges from UNDERNEATH the mounted print!
			if (a.portal && (a.phase === 'peeking' || a.phase === 'hopping_out' || a.phase === 'tucking')) {
				const rect = a.portal.el.getBoundingClientRect();
				const clipTop = rect.bottom - 4;
				ctx.beginPath();
				ctx.rect(0, clipTop, this.viewW, Math.max(0, this.viewH - clipTop));
				ctx.clip();
			}

			this.drawDrapedCaretaker(ctx, a, cx, cy);
			ctx.restore();
		}

		ctx.restore();
	}

	/**
	 * Renders a miniature sculptural draped-linen gallery figure directly inspired by
	 * Colton's Suburban Gothic & 365 / 256 photography: pale cool-linen cloth folds,
	 * charcoal pleats, grounded gallery shadow, subtle foot patter, and miniature
	 * gum eraser / studio cloth scrubbing motion.
	 */
	private drawDrapedCaretaker(ctx: CanvasRenderingContext2D, a: CaretakerAgent, cx: number, cy: number): void {
		const s = a.scale;
		const h = a.height;
		const w = 15.5 * s;
		const walkBob = a.phase === 'working' || a.phase === 'returning' || a.phase === 'hopping_out'
			? Math.abs(Math.sin(a.stridePhase)) * 2.2 * s
			: 0;
		const shoveLean = a.shoveTimer > 0 ? Math.sin((a.shoveTimer / 0.24) * Math.PI) * 0.18 * a.facing : 0;
		const strideLean = (a.isScrubbing ? 0.11 : 0.06) * a.facing + shoveLean;
		const sway = Math.sin(a.stridePhase) * 1.1 * s;

		// Grounded contact shadow on alabaster paper
		const shadowAlpha = 0.22 * Math.max(0.25, a.emerge);
		ctx.save();
		ctx.beginPath();
		ctx.ellipse(cx + 1.5 * s, cy + 1.2 * s, w * 0.62, 3.2 * s, 0, 0, Math.PI * 2);
		ctx.fillStyle = `rgba(17, 15, 13, ${shadowAlpha.toFixed(3)})`;
		ctx.fill();
		ctx.restore();

		ctx.save();
		ctx.translate(cx, cy - walkBob);
		ctx.rotate(strideLean);

		// Tiny dark shoes peeking subtly beneath the linen hem during stride
		const footL = Math.sin(a.stridePhase) * 2.4 * s;
		const footR = -footL;
		ctx.fillStyle = '#1E1D1B';
		ctx.beginPath();
		ctx.ellipse(-2.8 * s + footL * 0.5, -0.8 * s + Math.max(0, footL * 0.2), 2.1 * s, 1.25 * s, 0, 0, Math.PI * 2);
		ctx.ellipse(2.8 * s + footR * 0.5, -0.8 * s + Math.max(0, footR * 0.2), 2.1 * s, 1.25 * s, 0, 0, Math.PI * 2);
		ctx.fill();

		// Draped cloth outer silhouette (tall sculptural hood tapering to pleated hem)
		const hemY = -2.2 * s;
		const headY = -h;
		const hemL = -w * 0.54 + sway * 0.4;
		const hemR = w * 0.54 + sway * 0.4;

		const clothGrad = ctx.createLinearGradient(-w * 0.5, headY, w * 0.55, hemY);
		clothGrad.addColorStop(0, '#F5F4EE');
		clothGrad.addColorStop(0.35, '#E4E3DC');
		clothGrad.addColorStop(0.72, '#C8C9C3');
		clothGrad.addColorStop(1, '#989B96');

		ctx.beginPath();
		ctx.moveTo(0, headY);
		// Right draped slope
		ctx.bezierCurveTo(w * 0.34, headY + h * 0.14, w * 0.48, headY + h * 0.56, hemR, hemY);
		// Organic scalloped cloth hem (3 soft pleats)
		ctx.quadraticCurveTo(w * 0.26 + sway * 0.35, hemY + 2.3 * s, w * 0.06 + sway * 0.2, hemY - 0.5 * s);
		ctx.quadraticCurveTo(-w * 0.14 + sway * 0.25, hemY + 2.4 * s, -w * 0.34 + sway * 0.3, hemY - 0.4 * s);
		ctx.quadraticCurveTo(-w * 0.44 + sway * 0.35, hemY + 1.4 * s, hemL, hemY);
		// Left draped slope back to crown
		ctx.bezierCurveTo(-w * 0.46, headY + h * 0.54, -w * 0.32, headY + h * 0.14, 0, headY);
		ctx.closePath();

		ctx.fillStyle = clothGrad;
		ctx.fill();
		ctx.strokeStyle = 'rgba(28, 28, 26, 0.42)';
		ctx.lineWidth = 0.85 * s;
		ctx.stroke();

		// Sculptural vertical cloth drape folds (echoing 365/256 sheet pleats)
		const folds = [
			{ x0: -0.6 * s, x1: -2.8 * s + sway * 0.25, alpha: 0.24, width: 1.05 * s },
			{ x0: 1.2 * s, x1: 1.8 * s + sway * 0.22, alpha: 0.3, width: 1.15 * s },
			{ x0: 2.6 * s, x1: 5.0 * s + sway * 0.3, alpha: 0.2, width: 0.9 * s },
		];
		ctx.lineCap = 'round';
		for (const f of folds) {
			ctx.beginPath();
			ctx.moveTo(f.x0, headY + h * 0.18);
			ctx.quadraticCurveTo((f.x0 + f.x1) * 0.52, headY + h * 0.58, f.x1, hemY - 0.8 * s);
			ctx.strokeStyle = `rgba(54, 58, 56, ${f.alpha})`;
			ctx.lineWidth = f.width;
			ctx.stroke();
		}

		// Soft pale highlight ridge along the sunlit side of the linen drape
		ctx.beginPath();
		ctx.moveTo(-1.1 * s, headY + h * 0.12);
		ctx.quadraticCurveTo(-2.9 * s, headY + h * 0.52, -4.2 * s + sway * 0.2, hemY - 2.0 * s);
		ctx.strokeStyle = 'rgba(255, 255, 250, 0.65)';
		ctx.lineWidth = 1.1 * s;
		ctx.stroke();

		// Miniature gum eraser or folded studio cloth held out from the side fold
		const scrubX = a.isScrubbing ? Math.cos(a.scrubPhase) * 3.8 * s : 0;
		const scrubY = a.isScrubbing ? Math.sin(a.scrubPhase * 1.4) * 2.2 * s : 0;
		const handX = a.facing * (w * 0.42 + (a.shoveTimer > 0 ? 3.5 * s : 0)) + scrubX;
		const handY = -h * 0.36 + scrubY;

		// Subtle cloth-draped sleeve fold reaching toward eraser
		ctx.beginPath();
		ctx.moveTo(a.facing * w * 0.22, -h * 0.46);
		ctx.quadraticCurveTo(a.facing * w * 0.38, -h * 0.38, handX, handY);
		ctx.strokeStyle = 'rgba(130, 132, 126, 0.55)';
		ctx.lineWidth = 2.0 * s;
		ctx.stroke();

		if (a.carryingCloth) {
			// Folded tiny studio polishing cloth
			ctx.save();
			ctx.translate(handX, handY);
			ctx.rotate(a.facing * 0.25 + (a.isScrubbing ? Math.sin(a.scrubPhase) * 0.28 : 0));
			ctx.fillStyle = '#EFECE2';
			ctx.strokeStyle = 'rgba(36, 33, 28, 0.42)';
			ctx.lineWidth = 0.75 * s;
			ctx.beginPath();
			ctx.roundRect(-3.6 * s, -2.6 * s, 7.2 * s, 5.2 * s, 1.3 * s);
			ctx.fill();
			ctx.stroke();
			ctx.restore();
		} else {
			// Miniature pink-taupe gum eraser with paper cuff (matching the box's Gum Eraser!)
			ctx.save();
			ctx.translate(handX, handY);
			ctx.rotate(a.facing * -0.45 + (a.isScrubbing ? Math.sin(a.scrubPhase) * 0.32 : 0));
			ctx.fillStyle = '#E6CFC4';
			ctx.strokeStyle = 'rgba(28, 26, 24, 0.5)';
			ctx.lineWidth = 0.75 * s;
			ctx.beginPath();
			ctx.roundRect(-2.4 * s, -4.4 * s, 4.8 * s, 8.8 * s, 1.1 * s);
			ctx.fill();
			ctx.stroke();
			// Paper sleeve band
			ctx.fillStyle = '#F4F1EA';
			ctx.fillRect(-2.2 * s, -0.8 * s, 4.4 * s, 4.2 * s);
			ctx.restore();
		}

		ctx.restore();
	}
}
