import type { WaxPaperEngine } from './engine';
import type { KnockableTypeEngine } from './knockable-type';
import type { PigmentMeltEngine } from './pigment-melt';
import type { WaterSpillEngine } from './water-spill';

export interface CaretakerCallbacks {
	onPrintLift?: (lifting: boolean) => void;
	onScrubTick?: () => void;
	onMopTick?: () => void;
	onComplete?: () => void;
}

export interface CaretakerOptions {
	canvas: HTMLCanvasElement;
	waxEngine: WaxPaperEngine;
	typeEngine: KnockableTypeEngine;
	waterEngine?: WaterSpillEngine;
	pigmentMelt?: PigmentMeltEngine;
	reducedMotion: boolean;
	callbacks?: CaretakerCallbacks;
}

type HelperJob =
	| {
			kind: 'erase_stroke';
			strokeId: number;
			dripId?: number;
			isDrip: boolean;
			eraseRadius: number;
			pigment: string;
			points: Array<{ dx: number; y: number }>;
			pointIndex: number;
			reachedStart: boolean;
			leaveResidue: boolean;
			lastEraseX: number | null;
			lastEraseY: number | null;
	  }
	| {
			kind: 'scrub_residue';
			dx: number;
			y: number;
			holdTime: number;
	  }
	| {
			kind: 'mop_water';
			spotId: number;
			x: number;
			y: number;
			radius: number;
			holdTime: number;
			lastMopX: number | null;
			lastMopY: number | null;
	  }
	| {
			kind: 'straighten';
			wordId: string;
			x: number;
			y: number;
	  };

interface ResidueSpot {
	dx: number;
	y: number;
	pigment: string;
}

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
	shoveTimer: number;
	isScrubbing: boolean;
	isMopping: boolean;
	isWalking: boolean;
	jobs: HelperJob[];
	jobIndex: number;
	walkSpeed: number;
	scrubSpeed: number;
	emerge: number;
}

const PRINT_SELECTORS = '.lux-hero__plate-btn, .lux-print__trigger';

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
 * Miniature articulated gallery preparators that emerge from beneath 3D-lifted
 * photographs to physically scrub every single wax stroke, blot wet water puddles,
 * and straighten knocked typography right beneath their moving hands.
 *
 * ZERO magic canvas wipes: every single erased mark is physically traced by a
 * helper's hand. Hasty Wave 1 helpers even occasionally leave 1–2 tiny smears of
 * stubborn wax residue behind, prompting a comedic Wave 2 detail-inspector to
 * peek back out a beat later and polish them completely spotless!
 */
export class GalleryCaretakers {
	private readonly canvas: HTMLCanvasElement;
	private readonly ctx: CanvasRenderingContext2D | null;
	private readonly waxEngine: WaxPaperEngine;
	private readonly typeEngine: KnockableTypeEngine;
	private readonly waterEngine?: WaterSpillEngine;
	private readonly pigmentMelt?: PigmentMeltEngine;
	private readonly callbacks?: CaretakerCallbacks;

	private reducedMotion: boolean;
	private portals: PrintPortal[] = [];
	private agents: CaretakerAgent[] = [];
	private pendingResidues: ResidueSpot[] = [];
	private residueTimer: number | null = null;
	private rafId: number | null = null;
	private lastTs = 0;
	private dpr = 1;
	private viewW = 0;
	private viewH = 0;
	private active = false;
	private isAutonomousRun = false;
	private currentWave: 1 | 2 = 1;
	private nextAgentId = 1;

	constructor(options: CaretakerOptions) {
		this.canvas = options.canvas;
		this.ctx = options.canvas.getContext('2d');
		this.waxEngine = options.waxEngine;
		this.typeEngine = options.typeEngine;
		this.waterEngine = options.waterEngine;
		this.pigmentMelt = options.pigmentMelt;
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

	public hasPendingResidues(): boolean {
		return this.pendingResidues.length > 0;
	}

	/**
	 * Dispatch 1–3 tiny articulated gallery preparators to physically trace & scrub
	 * every wax stroke, blot every wet water puddle, and straighten knocked words.
	 */
	public startCleanup(autonomous = false): boolean {
		const paths = this.waxEngine.getStrokePaths();
		const dripPaths = this.pigmentMelt?.getCleanableDripPaths() ?? [];
		const wetSpots = this.waterEngine?.getWetSpots() ?? [];
		const displacedWords = this.typeEngine.getDisplacedWords();
		const hasResidues = this.pendingResidues.length > 0;

		if (
			paths.length === 0 &&
			dripPaths.length === 0 &&
			wetSpots.length === 0 &&
			displacedWords.length === 0 &&
			!hasResidues
		) {
			this.waxEngine.pruneOrphanEraserRecords();
			this.waxEngine.pruneEmptyTiles();
			this.pigmentMelt?.sleepIfClean();
			return false;
		}

		if (this.reducedMotion) {
			this.waxEngine.clear();
			this.pigmentMelt?.clearImmediate();
			this.waterEngine?.clearImmediate();
			this.typeEngine.straightenAll(true);
			this.pendingResidues = [];
			this.callbacks?.onComplete?.();
			return true;
		}

		if (this.active) return true;

		if (this.residueTimer !== null) {
			window.clearTimeout(this.residueTimer);
			this.residueTimer = null;
		}

		this.isAutonomousRun = autonomous;
		this.currentWave = 1;

		// Build real intact jobs (strokes and melted drip trails stay intact polylines so nothing is ever skipped!)
		const rawJobs: HelperJob[] = [];

		// Prefer leaving 1–2 tiny stubborn pooled drip-bottom beads for the Wave 2 detail-inspector
		// when melted drips exist; otherwise fall back to 1–2 stroke smears as before.
		const totalPigmentJobs = paths.length + dripPaths.length;
		const residueSlots = totalPigmentJobs >= 2 ? 2 : totalPigmentJobs === 1 ? 1 : 0;
		let residuesPlanned = 0;

		// Pick the longest melted drips first for Wave 2 pooled-bead residue payoff
		const dripResidueIds = new Set<number>();
		if (dripPaths.length > 0 && residueSlots > 0) {
			const longestDrips = [...dripPaths].sort((a, b) => b.maxY - b.minY - (a.maxY - a.minY));
			for (let i = 0; i < Math.min(residueSlots, longestDrips.length); i++) {
				dripResidueIds.add(longestDrips[i].id);
				residuesPlanned++;
			}
		}

		for (let i = 0; i < paths.length; i++) {
			const p = paths[i];
			if (p.points.length === 0) continue;
			const leaveResidue = residuesPlanned < residueSlots;
			if (leaveResidue) residuesPlanned++;
			rawJobs.push({
				kind: 'erase_stroke',
				strokeId: p.id,
				isDrip: false,
				eraseRadius: p.eraseRadius ?? 29,
				pigment: p.pigment,
				points: p.points.map((pt) => ({ ...pt })),
				pointIndex: 0,
				reachedStart: false,
				leaveResidue,
				lastEraseX: null,
				lastEraseY: null,
			});
		}

		for (const d of dripPaths) {
			if (d.points.length === 0) continue;
			rawJobs.push({
				kind: 'erase_stroke',
				strokeId: -d.id,
				dripId: d.id,
				isDrip: true,
				eraseRadius: d.eraseRadius,
				pigment: d.pigment,
				points: d.points.map((pt) => ({ ...pt })),
				pointIndex: 0,
				reachedStart: false,
				leaveResidue: dripResidueIds.has(d.id),
				lastEraseX: null,
				lastEraseY: null,
			});
		}

		// Add any leftover residue spots already on the page
		if (hasResidues) {
			for (const r of this.pendingResidues) {
				rawJobs.push({ kind: 'scrub_residue', dx: r.dx, y: r.y, holdTime: 0 });
			}
			this.pendingResidues = [];
		}

		for (const spot of wetSpots) {
			rawJobs.push({
				kind: 'mop_water',
				spotId: spot.id,
				x: spot.x,
				y: spot.y,
				radius: spot.radius,
				holdTime: 0,
				lastMopX: null,
				lastMopY: null,
			});
		}

		for (const word of displacedWords) {
			rawJobs.push({
				kind: 'straighten',
				wordId: word.id,
				x: word.pageX,
				y: word.pageY,
			});
		}

		if (rawJobs.length === 0) return false;

		const mobile = window.innerWidth <= 768;
		const totalComplexity = paths.length * 2 + dripPaths.length + wetSpots.length + displacedWords.length;
		const desiredCount =
			totalComplexity >= 8 ? (mobile ? 2 : 3) : totalComplexity >= 3 ? 2 : 1;

		this.dispatchWave(rawJobs, desiredCount, false);
		return true;
	}

	/**
	 * Wave 2 comedic follow-up: after Wave 1 trots proudly back under the photo,
	 * a fresh tiny inspector peeks back out to polish the 1–2 stubborn smears left behind!
	 */
	private startResidueInspectorWave(): void {
		if (this.active || this.reducedMotion || this.pendingResidues.length === 0) return;

		const spots = this.pendingResidues.splice(0, this.pendingResidues.length);
		const jobs: HelperJob[] = spots.map((s) => ({
			kind: 'scrub_residue',
			dx: s.dx,
			y: s.y,
			holdTime: 0,
		}));

		// Also pick up any wet spots or newly settled drips that appeared during the pause
		const wetSpots = this.waterEngine?.getWetSpots() ?? [];
		for (const spot of wetSpots) {
			jobs.push({
				kind: 'mop_water',
				spotId: spot.id,
				x: spot.x,
				y: spot.y,
				radius: spot.radius,
				holdTime: 0,
				lastMopX: null,
				lastMopY: null,
			});
		}

		const leftoverDrips = this.pigmentMelt?.getCleanableDripPaths() ?? [];
		for (const d of leftoverDrips) {
			if (d.points.length === 0) continue;
			jobs.push({
				kind: 'erase_stroke',
				strokeId: -d.id,
				dripId: d.id,
				isDrip: true,
				eraseRadius: d.eraseRadius,
				pigment: d.pigment,
				points: d.points.map((pt) => ({ ...pt })),
				pointIndex: 0,
				reachedStart: false,
				leaveResidue: false,
				lastEraseX: null,
				lastEraseY: null,
			});
		}

		this.currentWave = 2;
		this.dispatchWave(jobs, jobs.length >= 4 ? 2 : 1, true);
	}

	private dispatchWave(rawJobs: HelperJob[], desiredCount: number, forceClothWardrobe: boolean): void {
		const buckets: HelperJob[][] = Array.from({ length: Math.min(desiredCount, rawJobs.length) }, () => []);
		// Sort jobs vertically so each helper covers a coherent spatial region
		const sorted = [...rawJobs].sort((a, b) => this.getJobAnchor(a).y - this.getJobAnchor(b).y);
		for (let i = 0; i < sorted.length; i++) {
			buckets[i % buckets.length].push(sorted[i]);
		}

		this.agents = [];
		for (const p of this.portals) {
			p.activeCount = 0;
			p.liftTarget = 0;
			p.liftedSoundPlayed = false;
		}

		const mobile = window.innerWidth <= 768;
		const docW = document.documentElement.clientWidth || window.innerWidth;

		for (let i = 0; i < buckets.length; i++) {
			const jobs = buckets[i];
			if (jobs.length === 0) continue;

			const anchors = jobs.map((j) => this.getJobAnchor(j));
			const centroidX = anchors.reduce((s, pt) => s + pt.x, 0) / anchors.length;
			const centroidY = anchors.reduce((s, pt) => s + pt.y, 0) / anchors.length;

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

			// Order whole jobs by nearest-neighbor (and reverse stroke direction if tail is closer!)
			const orderedJobs = this.orderJobsNearest(jobs, homeX, homeY);
			const totalDist = this.measureJobsDistance(orderedJobs, homeX, homeY);

			// Keep speeds brisk and readable while guaranteeing EVERY stroke & melted drip is physically traced
			const walkSpeed = Math.max(380, Math.min(820, totalDist / 2.9));
			const scrubSpeed = Math.max(300, Math.min(720, totalDist / 3.4));

			const baseWardrobe = forceClothWardrobe
				? WARDROBES[1]
				: WARDROBES[(i + this.nextAgentId) % WARDROBES.length];
			const hasWaterJob = orderedJobs.some((j) => j.kind === 'mop_water');
			const wardrobe: Wardrobe = hasWaterJob || forceClothWardrobe
				? { ...baseWardrobe, carryingCloth: true }
				: baseWardrobe;

			this.agents.push({
				id: this.nextAgentId++,
				wardrobe,
				portal,
				marginSide,
				homeX,
				homeY,
				x: homeX,
				y: homeY - (portal ? 6 : 0),
				facing: centroidX >= homeX ? 1 : -1,
				scale,
				phase: 'peeking',
				phaseTime: -i * 0.16,
				stridePhase: Math.random() * Math.PI * 2,
				scrubPhase: 0,
				shoveTimer: 0,
				isScrubbing: false,
				isMopping: false,
				isWalking: false,
				jobs: orderedJobs,
				jobIndex: 0,
				walkSpeed,
				scrubSpeed,
				emerge: 0,
			});
		}

		if (this.agents.length === 0) return;

		this.active = true;
		this.canvas.hidden = false;
		this.configureCanvas();
		this.startLoop();
	}

	/** Politely recall autonomous helpers back beneath their prints if visitor starts drawing again */
	public recallPolitely(): void {
		if (this.residueTimer !== null) {
			window.clearTimeout(this.residueTimer);
			this.residueTimer = null;
		}
		if (!this.active) return;
		for (const a of this.agents) {
			if (a.phase === 'working' || a.phase === 'hopping_out' || a.phase === 'peeking') {
				a.phase = 'returning';
				a.phaseTime = 0;
				a.isScrubbing = false;
				a.isMopping = false;
				a.jobs = [];
			}
		}
	}

	/** Instant cleanup (only used for prefers-reduced-motion) */
	public finishImmediately(): void {
		if (this.residueTimer !== null) {
			window.clearTimeout(this.residueTimer);
			this.residueTimer = null;
		}
		this.waxEngine.clear();
		this.pigmentMelt?.clearImmediate();
		this.waterEngine?.clearImmediate();
		this.typeEngine.straightenAll(true);
		this.pendingResidues = [];
		this.resetAllPortalsImmediate();
		this.agents = [];
		this.active = false;
		this.isAutonomousRun = false;
		this.stopLoop();
		this.canvas.hidden = true;
		this.callbacks?.onComplete?.();
	}

	public destroy(): void {
		if (this.residueTimer !== null) {
			window.clearTimeout(this.residueTimer);
			this.residueTimer = null;
		}
		window.removeEventListener('resize', this.handleResize);
		this.resetAllPortalsImmediate();
		this.stopLoop();
		this.agents = [];
		this.active = false;
	}

	private resolveStrokePt(pt: { dx: number; y: number }): Vec2 {
		return { x: this.waxEngine.getStageCenterX() + pt.dx, y: pt.y };
	}

	private getJobAnchor(job: HelperJob): Vec2 {
		if (job.kind === 'erase_stroke') {
			return job.points[0] ? this.resolveStrokePt(job.points[0]) : { x: 0, y: 0 };
		}
		if (job.kind === 'scrub_residue') {
			return { x: this.waxEngine.getStageCenterX() + job.dx, y: job.y };
		}
		return { x: job.x, y: job.y };
	}

	private orderJobsNearest(jobs: HelperJob[], startX: number, startY: number): HelperJob[] {
		// Prioritize blotting wet zones first so active drips arrest in place before scrubbing trails!
		const mopJobs = jobs.filter((j) => j.kind === 'mop_water');
		const otherJobs = jobs.filter((j) => j.kind !== 'mop_water');
		const ordered: HelperJob[] = [];
		let cx = startX;
		let cy = startY;

		const appendNearestGroup = (group: HelperJob[]) => {
			const remaining = [...group];
			while (remaining.length > 0) {
				let bestIdx = 0;
				let bestDist = Infinity;
				let reverseStroke = false;

				for (let i = 0; i < remaining.length; i++) {
					const j = remaining[i];
					if (j.kind === 'erase_stroke' && j.points.length > 1) {
						const first = this.resolveStrokePt(j.points[0]);
						const last = this.resolveStrokePt(j.points[j.points.length - 1]);
						const dStart = Math.hypot(first.x - cx, first.y - cy);
						const dEnd = Math.hypot(last.x - cx, last.y - cy);
						const dMin = Math.min(dStart, dEnd);
						if (dMin < bestDist) {
							bestDist = dMin;
							bestIdx = i;
							// Keep drips tracing top-to-bottom when leaving a bottom pooled-bead residue
							reverseStroke = !j.isDrip && dEnd < dStart;
						}
					} else {
						const pt = this.getJobAnchor(j);
						const d = Math.hypot(pt.x - cx, pt.y - cy);
						if (d < bestDist) {
							bestDist = d;
							bestIdx = i;
							reverseStroke = false;
						}
					}
				}

				const chosen = remaining.splice(bestIdx, 1)[0];
				if (chosen.kind === 'erase_stroke' && reverseStroke) {
					chosen.points.reverse();
				}
				ordered.push(chosen);

				if (chosen.kind === 'erase_stroke' && chosen.points.length > 0) {
					const endPt = this.resolveStrokePt(chosen.points[chosen.points.length - 1]);
					cx = endPt.x;
					cy = endPt.y;
				} else {
					const endPt = this.getJobAnchor(chosen);
					cx = endPt.x;
					cy = endPt.y;
				}
			}
		};

		appendNearestGroup(mopJobs);
		appendNearestGroup(otherJobs);
		return ordered;
	}

	private measureJobsDistance(jobs: HelperJob[], homeX: number, homeY: number): number {
		let total = 0;
		let cx = homeX;
		let cy = homeY;
		for (const j of jobs) {
			if (j.kind === 'erase_stroke') {
				for (const raw of j.points) {
					const pt = this.resolveStrokePt(raw);
					total += Math.hypot(pt.x - cx, pt.y - cy);
					cx = pt.x;
					cy = pt.y;
				}
			} else {
				const pt = this.getJobAnchor(j);
				total += Math.hypot(pt.x - cx, pt.y - cy);
				cx = pt.x;
				cy = pt.y;
			}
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
			this.agents = [];
			this.active = false;
			this.isAutonomousRun = false;
			this.stopLoop();
			this.canvas.hidden = true;
			this.waxEngine.pruneOrphanEraserRecords();
			this.callbacks?.onComplete?.();

			// Comedic Wave 2: if Wave 1 left stubborn wax smudges or pooled drip-bottom beads behind,
			// pause 1.15s in quiet museum silence... then send out a tiny detail-inspector!
			const moreWater = (this.waterEngine?.getWetSpots().length ?? 0) > 0;
			const moreStrokes = this.waxEngine.getStrokePaths().length > 0;
			const moreDrips = (this.pigmentMelt?.getUncleanedCount() ?? 0) > 0;
			if (this.currentWave === 1 && (this.pendingResidues.length > 0 || moreWater || moreDrips)) {
				this.residueTimer = window.setTimeout(() => {
					this.residueTimer = null;
					if (document.body.classList.contains('is-modal-open')) return;
					if (
						this.pendingResidues.length > 0 ||
						(this.waterEngine?.getWetSpots().length ?? 0) > 0 ||
						(this.pigmentMelt?.getUncleanedCount() ?? 0) > 0
					) {
						this.startResidueInspectorWave();
					}
				}, 1150);
			} else if (moreStrokes || moreWater || moreDrips) {
				// If visitor dumped water or scribbled mid-Wave 2, dispatch again shortly
				this.residueTimer = window.setTimeout(() => {
					this.residueTimer = null;
					if (!document.body.classList.contains('is-modal-open')) {
						this.startCleanup(true);
					}
				}, 1400);
			} else {
				// 100% physically scrubbed clean: prune empty wax tiles & put melt engine cleanly to 0% CPU sleep
				this.waxEngine.pruneEmptyTiles();
				this.pigmentMelt?.sleepIfClean();
			}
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
				a.isWalking = false;
				a.isScrubbing = false;
				a.isMopping = false;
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
				a.isWalking = true;
				a.isScrubbing = false;
				a.isMopping = false;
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
				const job = a.jobs[a.jobIndex];
				if (!job) {
					a.phase = 'returning';
					a.phaseTime = 0;
					a.isScrubbing = false;
					a.isMopping = false;
					a.isWalking = true;
					continue;
				}

				if (job.kind === 'erase_stroke') {
					a.isMopping = false;
					let rawPt = job.points[job.pointIndex];

					// If a drip crept slightly further before this helper arrived, follow its live extension!
					if (!rawPt && job.isDrip && job.dripId !== undefined && this.pigmentMelt) {
						const livePts = this.pigmentMelt.getDripPoints(job.dripId);
						if (livePts && livePts.length > job.points.length) {
							for (let k = job.points.length; k < livePts.length; k++) {
								job.points.push({ ...livePts[k] });
							}
							rawPt = job.points[job.pointIndex];
						}
					}

					if (!rawPt) {
						// Stroke or drip 100% physically traced & erased — stamp 1 tiny stubborn smudge
						// or pooled drip-bottom bead AFTER finishing so Wave 2 can spot and polish it!
						if (job.leaveResidue && job.points.length > 0) {
							if (job.isDrip) {
								const endPt = job.points[job.points.length - 1];
								const rDx = endPt.dx;
								const rY = endPt.y;
								this.waxEngine.stampPooledBeadResidue(this.waxEngine.getStageCenterX() + rDx, rY, job.pigment);
								this.pendingResidues.push({ dx: rDx, y: rY, pigment: job.pigment });
							} else {
								const pA = job.points[Math.floor((job.points.length - 1) * 0.42)];
								const pB = job.points[Math.min(job.points.length - 1, Math.floor((job.points.length - 1) * 0.42) + 1)];
								const rDx = (pA.dx + pB.dx) * 0.5 + (Math.random() - 0.5) * 6;
								const rY = (pA.y + pB.y) * 0.5 + (Math.random() - 0.5) * 6;
								this.waxEngine.stampResidueSmudge(this.waxEngine.getStageCenterX() + rDx, rY, job.pigment);
								this.pendingResidues.push({ dx: rDx, y: rY, pigment: job.pigment });
							}
						}
						if (job.isDrip && job.dripId !== undefined) {
							this.pigmentMelt?.removeDripRecord(job.dripId);
						} else {
							this.waxEngine.removeStrokeRecord(job.strokeId);
						}
						a.jobIndex++;
						continue;
					}

					const pt = this.resolveStrokePt(rawPt);
					const scrubRad = job.eraseRadius;

					// Stand slightly below/beside the stroke point so the tiny scrubbing hand lands RIGHT ON the wax!
					const desiredFootX = pt.x - a.facing * 9;
					const desiredFootY = pt.y + 13;
					const dx = desiredFootX - a.x;
					const dy = desiredFootY - a.y;
					const dist = Math.hypot(dx, dy);

					if (!job.reachedStart) {
						if (Math.abs(pt.x - a.x) > 4) a.facing = pt.x >= a.x ? 1 : -1;
						const step = Math.min(dist, a.walkSpeed * dt);
						if (dist > 10) {
							a.x += (dx / dist) * step;
							a.y += (dy / dist) * step;
							a.isWalking = true;
							a.isScrubbing = false;
							a.stridePhase += dt * 16.5;
						} else {
							job.reachedStart = true;
							job.lastEraseX = pt.x;
							job.lastEraseY = pt.y;
							this.waxEngine.eraseBrushAt(pt.x, pt.y, scrubRad, true);
							this.pigmentMelt?.absorbAt(pt.x, pt.y, scrubRad);
							this.callbacks?.onScrubTick?.();
							job.pointIndex = Math.min(job.points.length, 1);
						}
					} else {
						// Continuously trace along EVERY segment of the stroke/drip — erasing right under their hand!
						if (Math.abs(pt.x - a.x) > 3) a.facing = pt.x >= a.x ? 1 : -1;
						a.isScrubbing = true;
						a.scrubPhase += dt * 30;

						const step = Math.min(dist, a.scrubSpeed * dt);
						if (dist > 0.5) {
							a.x += (dx / dist) * step;
							a.y += (dy / dist) * step;
							a.isWalking = dist > 4;
							a.stridePhase += dt * 16;
						}

						const handX = a.x + a.facing * 9;
						const handY = a.y - 13;
						const lx = job.lastEraseX ?? handX;
						const ly = job.lastEraseY ?? handY;
						this.waxEngine.eraseSegment(lx, ly, handX, handY, scrubRad);
						this.waxEngine.eraseBrushAt(handX, handY, scrubRad, true);
						this.pigmentMelt?.absorbAt(handX, handY, scrubRad);
						job.lastEraseX = handX;
						job.lastEraseY = handY;
						this.callbacks?.onScrubTick?.();

						if (dist <= 10) {
							this.waxEngine.eraseSegment(lx, ly, pt.x, pt.y, scrubRad);
							this.waxEngine.eraseBrushAt(pt.x, pt.y, scrubRad + 2, true);
							this.pigmentMelt?.absorbAt(pt.x, pt.y, scrubRad + 2);
							job.lastEraseX = pt.x;
							job.lastEraseY = pt.y;
							job.pointIndex++;
						}
					}
					continue;
				}

				if (job.kind === 'scrub_residue') {
					a.isMopping = false;
					const spotX = this.waxEngine.getStageCenterX() + job.dx;
					const desiredFootX = spotX - a.facing * 9;
					const desiredFootY = job.y + 13;
					const dx = desiredFootX - a.x;
					const dy = desiredFootY - a.y;
					const dist = Math.hypot(dx, dy);

					if (dist > 10 && job.holdTime === 0) {
						if (Math.abs(spotX - a.x) > 3) a.facing = spotX >= a.x ? 1 : -1;
						const step = Math.min(dist, a.walkSpeed * dt);
						a.x += (dx / dist) * step;
						a.y += (dy / dist) * step;
						a.isWalking = true;
						a.isScrubbing = false;
						a.stridePhase += dt * 16.5;
					} else {
						// Vigorous thorough circular cloth polish right on the stubborn residue smear!
						a.isWalking = false;
						a.isScrubbing = true;
						a.scrubPhase += dt * 36;
						job.holdTime += dt;
						const sx = spotX + Math.cos(a.scrubPhase) * 5;
						const sy = job.y + Math.sin(a.scrubPhase * 1.3) * 4;
						this.waxEngine.eraseBrushAt(sx, sy, 28, true);
						this.callbacks?.onScrubTick?.();
						if (job.holdTime >= 0.24) {
							this.waxEngine.eraseBrushAt(spotX, job.y, 32, true);
							a.jobIndex++;
						}
					}
					continue;
				}

				if (job.kind === 'mop_water') {
					a.isScrubbing = false;
					const desiredFootX = job.x - a.facing * 10;
					const desiredFootY = job.y + 14;
					const dx = desiredFootX - a.x;
					const dy = desiredFootY - a.y;
					const dist = Math.hypot(dx, dy);

					// Blot gently as they stride across wet paper AND vigorously once on target!
					const handX = a.x + a.facing * 10;
					const handY = a.y - 11;

					if (dist > 18 && job.holdTime === 0) {
						if (Math.abs(job.x - a.x) > 3) a.facing = job.x >= a.x ? 1 : -1;
						const step = Math.min(dist, a.walkSpeed * dt);
						a.x += (dx / dist) * step;
						a.y += (dy / dist) * step;
						a.isWalking = true;
						a.isMopping = true;
						a.stridePhase += dt * 17;
						a.scrubPhase += dt * 22;
						// Dry a continuous path behind their towel while trotting across soggy paper
						if (job.lastMopX !== null && job.lastMopY !== null) {
							this.waterEngine?.mopSegment(job.lastMopX, job.lastMopY, handX, handY, Math.max(85, job.radius * 0.9));
						}
						job.lastMopX = handX;
						job.lastMopY = handY;
					} else {
						// Broad brisk blotting sweep to dry and flatten the wrinkled paper zone!
						a.isWalking = false;
						a.isMopping = true;
						a.scrubPhase += dt * 32;
						job.holdTime += dt;
						const mx = job.x + Math.cos(a.scrubPhase) * Math.min(28, job.radius * 0.35);
						const my = job.y + Math.sin(a.scrubPhase * 1.35) * Math.min(22, job.radius * 0.28);
						if (job.lastMopX !== null && job.lastMopY !== null) {
							this.waterEngine?.mopSegment(job.lastMopX, job.lastMopY, mx, my, Math.max(105, job.radius * 1.15));
						}
						this.waterEngine?.mopAt(mx, my, Math.max(115, job.radius * 1.25));
						job.lastMopX = mx;
						job.lastMopY = my;
						this.callbacks?.onMopTick?.();
						if (job.holdTime >= 0.24) {
							// Final broad blotting press so edges of this cell dry & un-wrinkle cleanly
							this.waterEngine?.mopAt(job.x, job.y, Math.max(135, job.radius * 1.45));
							this.waterEngine?.removeWetSpot(job.spotId);
							a.jobIndex++;
						}
					}
					continue;
				}

				if (job.kind === 'straighten') {
					a.isScrubbing = false;
					a.isMopping = false;
					const targetX = job.x - a.facing * 18;
					const targetY = job.y + 12;
					const wdx = targetX - a.x;
					const wdy = targetY - a.y;
					const wDist = Math.hypot(wdx, wdy);

					if (wDist > 14 && a.shoveTimer === 0) {
						if (Math.abs(job.x - a.x) > 3) a.facing = job.x >= a.x ? 1 : -1;
						a.isWalking = true;
						const step = Math.min(wDist, Math.max(380, a.walkSpeed * 1.15) * dt);
						a.x += (wdx / wDist) * step;
						a.y += (wdy / wDist) * step;
						a.stridePhase += dt * 16.5;
					} else {
						a.isWalking = false;
						if (a.shoveTimer === 0) {
							this.typeEngine.straightenWord(job.wordId);
						}
						a.shoveTimer += dt;
						if (a.shoveTimer >= 0.24) {
							a.shoveTimer = 0;
							a.jobIndex++;
						}
					}
				}
				continue;
			}

			if (a.phase === 'returning') {
				a.isScrubbing = false;
				a.isMopping = false;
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
					const step = Math.min(dist, Math.max(420, a.walkSpeed * 1.2) * dt);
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

		const visible = this.agents
			.filter((a) => a.phase !== 'done' && a.phaseTime >= 0)
			.sort((a, b) => a.y - b.y);

		for (const a of visible) {
			const cx = a.x - sx;
			const cy = a.y - sy;
			if (cx < -64 || cx > this.viewW + 64 || cy < -64 || cy > this.viewH + 64) continue;

			ctx.save();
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

	private computePose(a: CaretakerAgent): ArticulatedPose {
		const f = a.facing;
		const crouch = Math.max(0, 1 - a.emerge) * 4.5;
		const stride = a.isWalking ? Math.sin(a.stridePhase) : 0;
		const strideCos = a.isWalking ? Math.cos(a.stridePhase) : 1;
		const walkBob = a.isWalking ? Math.abs(stride) * 1.45 : 0;
		const shove = a.shoveTimer > 0 ? Math.sin((a.shoveTimer / 0.24) * Math.PI) : 0;
		const working = a.isScrubbing || a.isMopping;

		const torsoAngle =
			(working ? 0.24 : a.isWalking ? 0.11 : 0.04) * f +
			shove * 0.22 * f +
			crouch * 0.06 * f;

		const hipY = -15.5 + crouch * 0.65 - walkBob;
		const hip: Vec2 = { x: 0, y: hipY };

		const torsoLen = 12.2 - crouch * 0.22;
		const shoulder: Vec2 = {
			x: hip.x + Math.sin(torsoAngle) * torsoLen,
			y: hip.y - Math.cos(torsoAngle) * torsoLen,
		};

		const headTilt = working ? 0.22 * f : shove * 0.1 * f;
		const head: Vec2 = {
			x: shoulder.x + Math.sin(torsoAngle + headTilt * 0.5) * 4.8,
			y: shoulder.y - Math.cos(torsoAngle + headTilt * 0.5) * 4.8,
		};

		const solveLeg = (phaseSign: number): { knee: Vec2; foot: Vec2; grounded: number } => {
			if (!a.isWalking) {
				const stanceSpread = working || shove > 0 ? 3.2 : 1.8;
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
			const lift = Math.max(0, Math.cos(legPhase));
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

		let frontElbow: Vec2;
		let frontHand: Vec2;
		let backElbow: Vec2;
		let backHand: Vec2;

		if (shove > 0) {
			const reach = 9.5 + shove * 4.5;
			frontElbow = { x: shoulder.x + f * (reach * 0.52), y: shoulder.y + 1.8 };
			frontHand = { x: shoulder.x + f * reach, y: shoulder.y - 0.6 - shove * 1.4 };
			backElbow = { x: shoulder.x + f * (reach * 0.46), y: shoulder.y + 2.8 };
			backHand = { x: shoulder.x + f * (reach * 0.92), y: shoulder.y + 0.4 - shove * 1.2 };
		} else if (working) {
			const sx = Math.cos(a.scrubPhase) * (a.isMopping ? 4.8 : 3.8);
			const sy = Math.sin(a.scrubPhase * 1.4) * (a.isMopping ? 2.8 : 2.2);
			frontHand = {
				x: shoulder.x + f * 9.8 + sx,
				y: shoulder.y + (a.isMopping ? 10.5 : 6.4) + sy,
			};
			frontElbow = {
				x: (shoulder.x + frontHand.x) * 0.5 - f * 1.4,
				y: (shoulder.y + frontHand.y) * 0.5 + 1.8,
			};
			backElbow = { x: shoulder.x - f * 2.6, y: shoulder.y + 4.8 };
			backHand = { x: shoulder.x - f * 4.2, y: shoulder.y + 9.2 };
		} else {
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

	private drawPersonShadow(ctx: CanvasRenderingContext2D, pose: ArticulatedPose, scale: number, emerge: number): void {
		const alphaScale = Math.max(0.25, emerge);
		const passes = [
			{ alpha: 0.085 * alphaScale, extraW: 1.5, offX: 0.8, offY: 1.0 },
			{ alpha: 0.135 * alphaScale, extraW: 0, offX: 0, offY: 0.4 },
		];

		for (const pass of passes) {
			ctx.save();
			ctx.transform(1, 0, 0.62, 0.34, pass.offX * scale, (1.1 + pass.offY) * scale);
			ctx.scale(scale, scale);
			ctx.strokeStyle = `rgba(17, 15, 13, ${pass.alpha.toFixed(3)})`;
			ctx.fillStyle = `rgba(17, 15, 13, ${pass.alpha.toFixed(3)})`;
			ctx.lineCap = 'round';
			ctx.lineJoin = 'round';

			ctx.lineWidth = 2.7 + pass.extraW;
			ctx.beginPath();
			ctx.moveTo(pose.hip.x, pose.hip.y);
			ctx.lineTo(pose.backKnee.x, pose.backKnee.y);
			ctx.lineTo(pose.backFoot.x, pose.backFoot.y);
			ctx.moveTo(pose.hip.x, pose.hip.y);
			ctx.lineTo(pose.frontKnee.x, pose.frontKnee.y);
			ctx.lineTo(pose.frontFoot.x, pose.frontFoot.y);
			ctx.stroke();

			ctx.lineWidth = 5.4 + pass.extraW;
			ctx.beginPath();
			ctx.moveTo(pose.hip.x, pose.hip.y + 1.5);
			ctx.lineTo(pose.shoulder.x, pose.shoulder.y);
			ctx.stroke();

			ctx.lineWidth = 2.0 + pass.extraW * 0.7;
			ctx.beginPath();
			ctx.moveTo(pose.shoulder.x, pose.shoulder.y + 1);
			ctx.lineTo(pose.backElbow.x, pose.backElbow.y);
			ctx.lineTo(pose.backHand.x, pose.backHand.y);
			ctx.moveTo(pose.shoulder.x, pose.shoulder.y + 1);
			ctx.lineTo(pose.frontElbow.x, pose.frontElbow.y);
			ctx.lineTo(pose.frontHand.x, pose.frontHand.y);
			ctx.stroke();

			ctx.beginPath();
			ctx.ellipse(pose.head.x, pose.head.y, 2.9 + pass.extraW * 0.4, 3.2 + pass.extraW * 0.4, 0, 0, Math.PI * 2);
			ctx.fill();
			ctx.restore();
		}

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

	private drawMiniaturePerson(ctx: CanvasRenderingContext2D, a: CaretakerAgent, cx: number, cy: number): void {
		const s = a.scale;
		const f = a.facing;
		const w = a.wardrobe;
		const pose = this.computePose(a);

		ctx.save();
		ctx.translate(cx, cy);

		this.drawPersonShadow(ctx, pose, s, a.emerge);

		ctx.scale(s, s);
		ctx.lineCap = 'round';
		ctx.lineJoin = 'round';

		// Back arm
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

		// Studio coat torso
		ctx.save();
		ctx.translate(pose.hip.x, pose.hip.y);
		ctx.rotate(pose.torsoAngle);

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

		// Neck & head
		ctx.strokeStyle = w.skin;
		ctx.lineWidth = 1.65;
		ctx.beginPath();
		ctx.moveTo(pose.shoulder.x, pose.shoulder.y - 0.5);
		ctx.lineTo(pose.head.x, pose.head.y + 2.2);
		ctx.stroke();

		ctx.save();
		ctx.translate(pose.head.x, pose.head.y);
		ctx.rotate(pose.headTilt);

		ctx.beginPath();
		ctx.ellipse(0, 0, 2.75, 3.15, 0, 0, Math.PI * 2);
		ctx.fillStyle = w.skin;
		ctx.fill();
		ctx.strokeStyle = 'rgba(24, 20, 16, 0.24)';
		ctx.lineWidth = 0.5;
		ctx.stroke();

		ctx.fillStyle = w.hair;
		ctx.beginPath();
		ctx.arc(-f * 0.35, -0.55, 2.85, Math.PI * 0.92, Math.PI * 2.12);
		ctx.quadraticCurveTo(f * 1.4, -2.1, -f * 2.4, 0.7);
		ctx.closePath();
		ctx.fill();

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

		// Tool in hand: oversized folded towel when mopping water, folded cloth, or miniature gum eraser
		if (a.shoveTimer === 0) {
			ctx.save();
			ctx.translate(pose.frontHand.x, pose.frontHand.y);
			if (a.isMopping || w.carryingCloth) {
				const towelScale = a.isMopping ? 1.35 : 1.0;
				ctx.rotate(f * 0.22 + (a.isScrubbing || a.isMopping ? Math.sin(a.scrubPhase) * 0.3 : 0));
				ctx.fillStyle = a.isMopping ? '#DCD8CA' : '#F2EFE6';
				ctx.strokeStyle = 'rgba(32, 29, 24, 0.44)';
				ctx.lineWidth = 0.65;
				ctx.beginPath();
				ctx.roundRect(-3.4 * towelScale, -2.3 * towelScale, 6.8 * towelScale, 4.6 * towelScale, 1.2);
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

		// Front arm
		ctx.strokeStyle = w.coat;
		ctx.lineWidth = 2.25;
		ctx.beginPath();
		ctx.moveTo(pose.shoulder.x + f * 0.5, pose.shoulder.y + 1.1);
		ctx.lineTo(pose.frontElbow.x, pose.frontElbow.y);
		ctx.lineTo(pose.frontHand.x, pose.frontHand.y);
		ctx.stroke();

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
