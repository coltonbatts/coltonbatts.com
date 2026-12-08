import type { WaxPaperEngine } from './engine';
import type { CrayonFloorPhysics, FloorObstacle } from './floor-physics';
import type { KnockableTypeEngine } from './knockable-type';
import type { CleanableDripPath, PigmentMeltEngine } from './pigment-melt';
import type { WaterSpillEngine } from './water-spill';
import {
	RappelRig,
	drawRappelHarness,
	renderRappelRig,
} from './rappel-rig';
import {
	LADDER_MAX_LENGTH,
	LADDER_RUNG_SPACING,
	LadderRig,
	drawCarriedLadder,
	renderLadderRig,
} from './ladder-rig';
import {
	WorldGravityGeometry,
	type WorldAnchor,
	type WorldLedge,
	type WorldLedgeMaterial,
} from './world-gravity';

interface ClusteredDripMember {
	id: number;
	minY: number;
	maxY: number;
	endDx: number;
	endY: number;
	pigment: string;
	leaveResidue: boolean;
	removed: boolean;
}

interface DampFootprint {
	x: number;
	y: number;
	angle: number;
	life: number;
	maxLife: number;
	r: number;
	g: number;
	b: number;
	tinted: boolean;
}

interface WringFleck {
	x: number;
	y: number;
	vx: number;
	vy: number;
	r: number;
	g: number;
	b: number;
	size: number;
	life: number;
	maxLife: number;
}

interface VerletClothNode {
	x: number;
	y: number;
	px: number;
	py: number;
}

function parseHexRgb(hex: string): { r: number; g: number; b: number } {
	const clean = hex.replace('#', '');
	const num = Number.parseInt(clean, 16);
	if (Number.isNaN(num)) return { r: 120, g: 112, b: 102 };
	return {
		r: (num >> 16) & 255,
		g: (num >> 8) & 255,
		b: num & 255,
	};
}

function mixRgb(
	a: { r: number; g: number; b: number },
	b: { r: number; g: number; b: number },
	t: number
): string {
	const r = Math.round(a.r + (b.r - a.r) * t);
	const g = Math.round(a.g + (b.g - a.g) * t);
	const bl = Math.round(a.b + (b.b - a.b) * t);
	return `rgb(${r}, ${g}, ${bl})`;
}

export interface CaretakerCallbacks {
	onPrintLift?: (lifting: boolean) => void;
	onScrubTick?: () => void;
	onMopTick?: () => void;
	onFootstep?: (material: WorldLedgeMaterial) => void;
	onLandingThud?: (impactSpeed: number) => void;
	onPitonClip?: () => void;
	onRopeZip?: (speed01: number) => void;
	onRopeWhip?: () => void;
	onLadderPlant?: () => void;
	onLadderCreak?: () => void;
	onLadderFold?: () => void;
	onComplete?: () => void;
}

export interface CaretakerOptions {
	canvas: HTMLCanvasElement;
	waxEngine: WaxPaperEngine;
	typeEngine: KnockableTypeEngine;
	waterEngine?: WaterSpillEngine;
	pigmentMelt?: PigmentMeltEngine;
	floorPhysics?: CrayonFloorPhysics;
	worldGravity?: WorldGravityGeometry;
	reducedMotion: boolean;
	callbacks?: CaretakerCallbacks;
}

type HelperJob =
	| {
			kind: 'erase_stroke';
			strokeId: number;
			sourceStrokeId?: number | null;
			dripId?: number;
			clusterDrips?: ClusteredDripMember[];
			isDrip: boolean;
			bottomUp?: boolean;
			eraseRadius: number;
			pigment: string;
			points: Array<{ dx: number; y: number }>;
			pointIndex: number;
			reachedStart: boolean;
			leaveResidue: boolean;
			residueDx?: number;
			residueY?: number;
			lastEraseX: number | null;
			lastEraseY: number | null;
	  }
	| {
			kind: 'scrub_residue';
			dx: number;
			y: number;
			pigment: string;
			holdTime: number;
	  }
	| {
			kind: 'mop_water';
			spotId: number;
			x: number;
			y: number;
			radius: number;
			sweepHalfW: number;
			sweepHalfH: number;
			sweepWaypoints: Vec2[];
			waypointIndex: number;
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

type AgentPhase =
	| 'peeking'
	| 'hopping_out'
	| 'gathering'
	| 'working'
	| 'returning'
	| 'tucking'
	| 'done';

/**
 * Gravity-aware physical locomotion states:
 * - 'grounded': feet locked firmly onto a WorldLedge (or live viewport floor).
 * - 'crouch_jump': 3-4 frame anticipation crouch before launching a hop, drop, or crayon vault.
 * - 'airborne': true vertical gravity (vy += GRAVITY * dt) with knee tuck & landing squash.
 * - 'ledge_working': standing firmly on a ledge/floor while reaching up (tiptoes) or down over a lip.
 * - 'wall_transit': isolated Phase 3/4 vertical-transit adapter for out-of-reach mid-wall space.
 */
type LocomotionState =
	| 'grounded'
	| 'crouch_jump'
	| 'airborne'
	| 'ledge_working'
	| 'rappelling'
	| 'climbing_ladder'
	| 'wall_transit';

type RappelMode = 'descend_to_ledge' | 'mid_wall_work' | 'ascend_to_anchor';
type LadderMode = 'climb_to_ledge' | 'mid_wall_work' | 'climb_down';

type VerticalTransitDirection = 'down' | 'up' | 'lateral';

/**
 * Explicit vertical-transit plan structure.
 * Phase 3 replaces `direction === 'down'` with Verlet Rappelling Down from `WorldAnchor`s.
 * Phase 4 replaces `direction === 'up'` with Propping & Climbing a Ladder Up from a ledge/floor.
 */
interface VerticalTransitPlan {
	direction: VerticalTransitDirection;
	targetX: number;
	targetY: number;
	targetLedgeId: string | null;
	originLedgeId: string | null;
	allowLedgeSnap: boolean;
	climbPhase: number;
	/** True when transiting specifically to execute mid-wall scrubbing rather than reaching another ledge */
	midWallWork: boolean;
}

interface PrintPortal {
	el: HTMLElement;
	figure: HTMLElement;
	liftCurrent: number;
	liftTarget: number;
	tiltSide: number;
	activeCount: number;
	liftedSoundPlayed: boolean;
	baseLeft: number;
	baseTop: number;
	baseBottom: number;
	baseWidth: number;
	baseHeight: number;
}

interface WardrobeBase {
	coat: string;
	coatLight: string;
	coatShade: string;
	trousers: string;
	trousersLight: string;
	trousersBack: string;
	skin: string;
	skinLight: string;
	skinShade: string;
	hair: string;
	hairSheen: string;
	hairStyle: 'cropped' | 'bun' | 'tousled';
	hasApron: boolean;
	carryingCloth: boolean;
}

interface Wardrobe extends WardrobeBase {
	backSleeveLight: string;
	backSleeveMid: string;
	backSleeveDark: string;
	backLegLight: string;
	backLegDark: string;
	neckShade: string;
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
	backFootAngle: number;
	frontKnee: Vec2;
	frontFoot: Vec2;
	frontFootAngle: number;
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
	homeLedgeId: string | null;
	x: number;
	y: number;
	vx: number;
	vy: number;
	facing: -1 | 1;
	scale: number;
	phase: AgentPhase;
	phaseTime: number;
	gatherX: number;
	gatherDuration: number;
	gatherLookDir: -1 | 1;
	exitPortal: PrintPortal | null;
	exitLedgeId: string | null;
	exitX: number;
	exitY: number;
	exitMarginSide: -1 | 1;
	stridePhase: number;
	lastFootstepStep: number;
	scrubPhase: number;
	shoveTimer: number;
	wringTimer: number;
	wringDuration: number;
	isScrubbing: boolean;
	isMopping: boolean;
	isWalking: boolean;
	jobs: HelperJob[];
	jobIndex: number;
	walkSpeed: number;
	scrubSpeed: number;
	emerge: number;
	stainR: number;
	stainG: number;
	stainB: number;
	stainAlpha: number;
	footprintCarry: number;
	footprintSide: -1 | 1;
	wetFootprintsRemaining: number;
	lastWalkMopX: number | null;
	lastWalkMopY: number | null;

	// All-World Gravity Locomotion State
	locoState: LocomotionState;
	currentLedgeId: string | null;
	currentLedgeY: number;
	currentLedgeMaterial: WorldLedgeMaterial;
	landingSquash: number;
	crouchTimer: number;
	crouchDuration: number;
	pendingJumpVx: number;
	pendingJumpVy: number;
	pendingJumpIgnoreLedgeId: string | null;
	pendingJumpTargetLedgeId: string | null;
	ignoreLedgeId: string | null;
	ignoreLedgeTimer: number;
	airTargetLedgeId: string | null;
	airGoalY: number;
	floorHopCooldown: number;
	heightOffSurface: number;
	reachOffsetY: number;
	hasActiveReachTarget: boolean;
	reachTargetX: number;
	reachTargetY: number;
	transitPlan: VerticalTransitPlan | null;
	waypointTimer: number;
	lastWaypointKey: string;
	bestWaypointDist: number;
	noProgressTimer: number;
	rigCooldownTimer: number;
	lastExitedLedgeId: string | null;
	lastExitedLedgeTimer: number;
	ridingCrayonId: string | null;

	// Phase 3 Real-Physics Verlet Rappelling State
	rappelRig: RappelRig | null;
	rappelMode: RappelMode | null;
	rappelTargetLedgeId: string | null;
	rappelTimer: number;
	rappelStepPhase: number;

	// Phase 4 Portable Archival Wooden Studio Ladder State
	ladderRig: LadderRig | null;
	ladderMode: LadderMode | null;
	ladderTargetLedgeId: string | null;
	ladderHeightFrac: number;
	ladderClimbPhase: number;
	ladderLastRungStep: number;
	ladderTimer: number;
	ladderCarryTimer: number;

	// Gravity-driven 3-node mini Verlet cloth tail (world/document coordinates)
	clothTail: [VerletClothNode, VerletClothNode, VerletClothNode];
	clothTailInit: boolean;
}

const PRINT_SELECTORS = '.lux-hero__plate-btn, .lux-print__trigger';

// Crisp miniature-scale vertical gravity (1450-1650 px/s^2)
const GRAVITY = 1560;
const MAX_REACH_UP = 62;
const MAX_REACH_DOWN = 34;
const MAX_UPWARD_HOP_HEIGHT = 68;
const MAX_GAP_LEAP_DIST = 148;
const RAPPEL_DROP_THRESHOLD = 105;
const RAPPEL_SWING_REACH_X = 118;
const LADDER_HORIZ_REACH_X = 68;

// Warm upper-left museum skylight & cool-umber studio shadow anchors
const WARM_SKYLIGHT = { r: 255, g: 250, b: 238 };
const COOL_UMBER_SHADOW = { r: 40, g: 34, b: 28 };

const WARDROBE_BASES: readonly WardrobeBase[] = [
	{
		coat: '#EAE5DA',
		coatLight: '#F7F4EC',
		coatShade: '#B9B09E',
		trousers: '#272522',
		trousersLight: '#433F39',
		trousersBack: '#171614',
		skin: '#DFBFA6',
		skinLight: '#F2D9C5',
		skinShade: '#AD886E',
		hair: '#221E1A',
		hairSheen: '#52493F',
		hairStyle: 'cropped',
		hasApron: false,
		carryingCloth: false,
	},
	{
		coat: '#34322E',
		coatLight: '#504C45',
		coatShade: '#1C1B18',
		trousers: '#1E1D1B',
		trousersLight: '#36332E',
		trousersBack: '#121110',
		skin: '#C89F82',
		skinLight: '#E1BBA0',
		skinShade: '#966F55',
		hair: '#1B1815',
		hairSheen: '#4A4138',
		hairStyle: 'bun',
		hasApron: true,
		carryingCloth: true,
	},
	{
		coat: '#786E5F',
		coatLight: '#978C7A',
		coatShade: '#4F473C',
		trousers: '#23211E',
		trousersLight: '#3E3A34',
		trousersBack: '#141311',
		skin: '#D6B398',
		skinLight: '#ECD0B9',
		skinShade: '#A27E65',
		hair: '#2E221A',
		hairSheen: '#634C3B',
		hairStyle: 'tousled',
		hasApron: false,
		carryingCloth: false,
	},
];

// Precompute all directional limb/neck shaded colors once at module init (zero per-frame parseHexRgb/mixRgb churn)
const WARDROBES: readonly Wardrobe[] = WARDROBE_BASES.map((w) => ({
	...w,
	backSleeveLight: mixRgb(parseHexRgb(w.coat), COOL_UMBER_SHADOW, 0.22),
	backSleeveMid: mixRgb(parseHexRgb(w.coatShade), COOL_UMBER_SHADOW, 0.18),
	backSleeveDark: mixRgb(parseHexRgb(w.coatShade), COOL_UMBER_SHADOW, 0.42),
	backLegLight: mixRgb(parseHexRgb(w.trousersBack), WARM_SKYLIGHT, 0.14),
	backLegDark: '#0C0B0A',
	neckShade: mixRgb(parseHexRgb(w.skinShade), COOL_UMBER_SHADOW, 0.35),
}));

/**
 * Miniature articulated Preiser-scale gallery preparators grounded in real vertical
 * gallery-wall gravity. They walk strictly along live DOM ledges (mounted photograph
 * frames, editorial hairline rules, sticky header lip) and the viewport floor, hop
 * cleanly over dropped floor crayons, drop between ledges with anticipation crouches,
 * landing squash, and height-detached shadows, and carry a gravity-driven 3-node
 * Verlet linen blotting cloth.
 *
 * Out-of-reach mid-wall vertical transitions route cleanly through `planVerticalTransit()`
 * so Phase 3 (Verlet Rappelling Down) and Phase 4 (Propping & Climbing a Ladder Up)
 * drop directly into the architecture without disturbing ledge locomotion or cleanup.
 */
export class GalleryCaretakers {
	private readonly canvas: HTMLCanvasElement;
	private readonly ctx: CanvasRenderingContext2D | null;
	private readonly waxEngine: WaxPaperEngine;
	private readonly typeEngine: KnockableTypeEngine;
	private readonly waterEngine?: WaterSpillEngine;
	private readonly pigmentMelt?: PigmentMeltEngine;
	private readonly floorPhysics?: CrayonFloorPhysics;
	private readonly worldGravity: WorldGravityGeometry;
	private readonly ownsWorldGravity: boolean;
	private readonly callbacks?: CaretakerCallbacks;

	private reducedMotion: boolean;
	private portals: PrintPortal[] = [];
	private agents: CaretakerAgent[] = [];
	private recoilingRigs: Array<{ rig: RappelRig; scale: number }> = [];
	private foldingLadders: Array<{ rig: LadderRig }> = [];
	private footprints: DampFootprint[] = [];
	private wringFlecks: WringFleck[] = [];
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
	private followupWaveCount = 0;
	private nextAgentId = 1;

	constructor(options: CaretakerOptions) {
		this.canvas = options.canvas;
		this.ctx = options.canvas.getContext('2d');
		this.waxEngine = options.waxEngine;
		this.typeEngine = options.typeEngine;
		this.waterEngine = options.waterEngine;
		this.pigmentMelt = options.pigmentMelt;
		this.floorPhysics = options.floorPhysics;
		this.reducedMotion = options.reducedMotion;
		this.callbacks = options.callbacks;

		if (options.worldGravity) {
			this.worldGravity = options.worldGravity;
			this.ownsWorldGravity = false;
		} else {
			this.worldGravity = new WorldGravityGeometry({
				getFloorYClient: this.floorPhysics ? () => this.floorPhysics!.getFloorY() : undefined,
			});
			this.ownsWorldGravity = true;
		}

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
					baseLeft: 0,
					baseTop: 0,
					baseBottom: 0,
					baseWidth: 0,
					baseHeight: 0,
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

	/** Expose WorldGravityGeometry for Phase 3/4 rigging & inspection */
	public getWorldGravity(): WorldGravityGeometry {
		return this.worldGravity;
	}

	/**
	 * Cross-system physical impulse hook (e.g. from WaterSpillEngine splash impacts).
	 * If a Wash water cascade hits a rappelling caretaker, they brace and get pushed
	 * into a genuine Verlet pendulum swing on their climbing line!
	 */
	public applyExternalImpulse(clientX: number, clientY: number, vx: number, vy: number): void {
		if (!this.active || this.reducedMotion) return;
		const docX = clientX + window.scrollX;
		const docY = clientY + window.scrollY;

		for (const a of this.agents) {
			if (a.phase === 'done' || a.phaseTime < 0) continue;
			const dx = a.x - docX;
			const dy = a.y - 14 * a.scale - docY;
			const dist = Math.hypot(dx, dy);
			if (dist > 175) continue;

			const falloff = Math.max(0.25, 1 - dist / 175);
			if (a.locoState === 'rappelling' && a.rappelRig) {
				const pushDir = Math.abs(vx) > 25 ? Math.sign(vx) : dx >= 0 ? 1 : -1;
				const impX = (vx * 1.15 + pushDir * 165) * falloff;
				const impY = Math.min(180, Math.max(-40, vy * 0.45)) * falloff;
				a.rappelRig.applyImpulse(impX, impY, true);
			} else if (a.locoState === 'climbing_ladder' && a.ladderRig) {
				const pushDir = Math.abs(vx) > 25 ? Math.sign(vx) : dx >= 0 ? 1 : -1;
				const imp = (vx * 0.22 + pushDir * 36) * falloff;
				a.ladderRig.applyFlexImpulse(imp, true);
			}
		}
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

		// Lazily refresh live DOM ledges, portal rects & rigging anchors right as cleanup begins (0% idle CPU)
		this.worldGravity.refresh();
		this.refreshPortalRects();

		this.isAutonomousRun = autonomous;
		if (!autonomous) {
			this.currentWave = 1;
			this.followupWaveCount = 0;
		} else if (this.followupWaveCount === 0) {
			this.currentWave = 1;
		}

		const rawJobs: HelperJob[] = [];
		// Single thorough pass: never leave intentional smudges for a second wave
		const dripResidueIds = new Set<number>();

		for (let i = 0; i < paths.length; i++) {
			const p = paths[i];
			if (p.points.length === 0) continue;
			const simplified = this.simplifyStrokePoints(p.points);
			// Always trace strokes from top to bottom (gravity-natural cleaning direction)
			if (simplified.length > 1 && simplified[0].y > simplified[simplified.length - 1].y) {
				simplified.reverse();
			}
			rawJobs.push({
				kind: 'erase_stroke',
				strokeId: p.id,
				sourceStrokeId: p.id,
				isDrip: false,
				eraseRadius: Math.max(40, p.eraseRadius ?? 40),
				pigment: p.pigment,
				points: simplified,
				pointIndex: 0,
				reachedStart: false,
				leaveResidue: false,
				lastEraseX: null,
				lastEraseY: null,
			});
		}

		const clusteredDripJobs = this.buildClusteredDripJobs(dripPaths, dripResidueIds);
		for (const dj of clusteredDripJobs) {
			rawJobs.push(dj);
		}

		if (hasResidues) {
			for (const r of this.pendingResidues) {
				rawJobs.push({ kind: 'scrub_residue', dx: r.dx, y: r.y, pigment: r.pigment, holdTime: 0 });
			}
			this.pendingResidues = [];
		}

		for (const spot of wetSpots) {
			const sw = spot.sweepHalfW ?? 34;
			const sh = spot.sweepHalfH ?? 24;
			const sweepWaypoints = this.buildMopSweepWaypoints(spot.x, spot.y, sw, sh, spot.peakX, spot.peakY)
				.sort((a, b) => a.y - b.y);
			rawJobs.push({
				kind: 'mop_water',
				spotId: spot.id,
				x: spot.x,
				y: spot.y,
				radius: Math.min(82, Math.max(62, spot.radius)),
				sweepHalfW: sw,
				sweepHalfH: sh,
				sweepWaypoints,
				waypointIndex: 0,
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

		this.pigmentMelt?.syncMarkedPrintElements();
		const mobile = window.innerWidth <= 768;
		const totalComplexity = paths.length * 2 + dripPaths.length + wetSpots.length + displacedWords.length;
		const desiredCount =
			totalComplexity >= 12 ? (mobile ? 2 : 3) : totalComplexity >= 4 ? 2 : 1;

		this.dispatchWave(rawJobs, desiredCount, false);
		return true;
	}

	/** Downsample dense pointer vertices into clean ~28px working steps so caretakers move smoothly */
	private simplifyStrokePoints(pts: ReadonlyArray<{ dx: number; y: number }>): Array<{ dx: number; y: number }> {
		if (pts.length <= 2) return pts.map((pt) => ({ ...pt }));
		const out: Array<{ dx: number; y: number }> = [{ ...pts[0] }];
		let last = pts[0];
		for (let i = 1; i < pts.length - 1; i++) {
			const cur = pts[i];
			if (Math.hypot(cur.dx - last.dx, cur.y - last.y) >= 28) {
				out.push({ ...cur });
				last = cur;
			}
		}
		const end = pts[pts.length - 1];
		if (Math.hypot(end.dx - last.dx, end.y - last.y) >= 8 || out.length === 1) {
			out.push({ ...end });
		}
		return out;
	}

	private buildMopSweepWaypoints(
		cx: number,
		cy: number,
		halfW: number,
		halfH: number,
		peakX?: number,
		peakY?: number
	): Vec2[] {
		const docW = document.documentElement.clientWidth || window.innerWidth;
		const clampX = (v: number) => Math.max(6, Math.min(docW - 6, v));
		const clampY = (v: number) => Math.max(58, v);
		const px = clampX(peakX ?? cx);
		const py = clampY(peakY ?? cy);
		if (halfW < 26 && halfH < 22) {
			return [{ x: px, y: py }];
		}
		const dx = Math.max(28, Math.min(78, halfW * 0.92));
		const dy = Math.max(22, Math.min(48, halfH * 0.85));
		return [
			{ x: clampX(cx - dx), y: clampY(cy - dy * 0.55) },
			{ x: clampX(cx + dx), y: clampY(cy - dy * 0.15) },
			{ x: px, y: py },
		];
	}

	private startResidueInspectorWave(): void {
		if (this.active || this.reducedMotion) return;
		this.worldGravity.refresh();
		this.refreshPortalRects();

		const spots = this.pendingResidues.splice(0, this.pendingResidues.length);
		const jobs: HelperJob[] = spots.map((s) => ({
			kind: 'scrub_residue',
			dx: s.dx,
			y: s.y,
			pigment: s.pigment,
			holdTime: 0,
		}));

		const wetSpots = this.waterEngine?.getWetSpots() ?? [];
		for (const spot of wetSpots) {
			const sw = spot.sweepHalfW ?? 28;
			const sh = spot.sweepHalfH ?? 20;
			jobs.push({
				kind: 'mop_water',
				spotId: spot.id,
				x: spot.x,
				y: spot.y,
				radius: Math.min(78, Math.max(60, spot.radius)),
				sweepHalfW: sw,
				sweepHalfH: sh,
				sweepWaypoints: this.buildMopSweepWaypoints(spot.x, spot.y, sw, sh, spot.peakX, spot.peakY),
				waypointIndex: 0,
				holdTime: 0,
				lastMopX: null,
				lastMopY: null,
			});
		}

		const leftoverDrips = this.pigmentMelt?.getCleanableDripPaths() ?? [];
		const clusteredLeftover = this.buildClusteredDripJobs(leftoverDrips, new Set<number>());
		for (const dj of clusteredLeftover) {
			jobs.push(dj);
		}

		if (jobs.length === 0) return;

		this.currentWave = 2;
		const inspectorCount = jobs.length >= 6 ? 2 : 1;
		this.dispatchWave(jobs, inspectorCount, true);
	}

	private dispatchWave(rawJobs: HelperJob[], desiredCount: number, forceClothWardrobe: boolean): void {
		const strokeJobs = rawJobs.filter(
			(j): j is Extract<HelperJob, { kind: 'erase_stroke' }> => j.kind === 'erase_stroke' && !j.isDrip
		);
		const dripJobs = rawJobs.filter(
			(j): j is Extract<HelperJob, { kind: 'erase_stroke' }> => j.kind === 'erase_stroke' && j.isDrip
		);
		const otherJobs = rawJobs.filter((j) => j.kind !== 'erase_stroke');

		// Bundle each stroke with its child drips, ordered top-to-bottom (stroke first, then drips below it)
		const coupledDripSet = new Set<HelperJob>();
		const workUnits: HelperJob[][] = [];

		for (const sj of strokeJobs) {
			const children = dripJobs.filter((dj) => dj.sourceStrokeId === sj.strokeId && !coupledDripSet.has(dj));
			for (const c of children) coupledDripSet.add(c);
			children.sort((a, b) => this.getJobAnchor(a).y - this.getJobAnchor(b).y);
			workUnits.push([sj, ...children]);
		}

		for (const dj of dripJobs) {
			if (!coupledDripSet.has(dj)) {
				workUnits.push([dj]);
			}
		}

		for (const oj of otherJobs) {
			workUnits.push([oj]);
		}

		// Partition into clean non-overlapping horizontal lanes so crew members don't cross paths
		workUnits.sort((a, b) => this.getJobAnchor(a[0]).x - this.getJobAnchor(b[0]).x);

		const agentCount = Math.max(1, Math.min(desiredCount, workUnits.length));
		const buckets: HelperJob[][] = Array.from({ length: agentCount }, () => []);

		for (let i = 0; i < workUnits.length; i++) {
			const bIdx = Math.min(agentCount - 1, Math.floor((i * agentCount) / Math.max(1, workUnits.length)));
			buckets[bIdx].push(...workUnits[i]);
		}

		this.agents = [];
		for (const p of this.portals) {
			p.activeCount = 0;
			p.liftTarget = 0;
			p.liftedSoundPlayed = false;
		}

		const mobile = window.innerWidth <= 768;
		const docW = document.documentElement.clientWidth || window.innerWidth;
		const floorLedge = this.worldGravity.getFloorLedge();
		const allAnchors = rawJobs.map((j) => this.getJobAnchor(j));
		const topmostJobY = allAnchors.reduce((m, pt) => Math.min(m, pt.y), Infinity);
		const topBandAnchors = allAnchors.filter((pt) => pt.y <= topmostJobY + 140);
		const topCentroidX =
			topBandAnchors.reduce((s, pt) => s + pt.x, 0) / Math.max(1, topBandAnchors.length);

		// Pick ONE shared upper staging point so the crew arrives together at the top of the work!
		const sharedPortal = this.findUpperCleanPortal(topCentroidX, topmostJobY);
		let sharedLedge: WorldLedge;
		let sharedMarginSide: -1 | 1 = topCentroidX < docW * 0.5 ? -1 : 1;
		let sharedBaseX: number;
		let sharedBaseY: number;

		if (sharedPortal) {
			sharedBaseY = sharedPortal.baseBottom;
			const bias = topCentroidX >= sharedPortal.baseLeft + sharedPortal.baseWidth * 0.5 ? 0.68 : 0.32;
			sharedBaseX = sharedPortal.baseLeft + sharedPortal.baseWidth * bias;
			sharedPortal.tiltSide = bias >= 0.5 ? 1 : -1;
			sharedLedge =
				this.worldGravity.findNearestLedgeAt(sharedBaseX, sharedBaseY, 20) ?? {
					id: 'portal_lip_shared',
					kind: 'photo_bottom',
					y: sharedBaseY,
					left: Math.max(8, sharedPortal.baseLeft),
					right: Math.min(docW - 8, sharedPortal.baseLeft + sharedPortal.baseWidth),
					material: 'photo_frame',
				};
		} else {
			// Find a solid ledge at or just above the topmost mark (e.g. header lip or top hairline/photo)
			const edgeX = sharedMarginSide === -1 ? 18 : docW - 18;
			sharedLedge =
				this.findUpperStagingLedge(topCentroidX, topmostJobY) ??
				this.worldGravity.findNearestLedgeAt(edgeX, Math.max(window.scrollY + 64, topmostJobY - 24), 120) ??
				floorLedge;
			sharedBaseX =
				sharedMarginSide === -1
					? Math.max(-18, sharedLedge.left - 18)
					: Math.min(docW + 18, sharedLedge.right + 18);
			sharedBaseY = sharedLedge.y;
		}

		const pageIsWetOrDripping =
			Boolean(this.waterEngine?.hasWater()) ||
			dripJobs.length > 0 ||
			rawJobs.some((j) => j.kind === 'mop_water');

		const activeBuckets = buckets.filter((b) => b.length > 0);
		const crewCount = activeBuckets.length;

		// Compute neat side-by-side huddle X positions along the shared staging ledge
		const ledgePad = Math.min(18, (sharedLedge.right - sharedLedge.left) * 0.15);
		const huddleCenterRaw = sharedPortal
			? sharedBaseX
			: sharedMarginSide === -1
				? sharedLedge.left + 32
				: sharedLedge.right - 32;
		const huddleCenterX = Math.max(
			sharedLedge.left + ledgePad + crewCount * 10,
			Math.min(sharedLedge.right - ledgePad - crewCount * 10, huddleCenterRaw)
		);

		for (let i = 0; i < crewCount; i++) {
			const jobs = activeBuckets[i];
			const scale = mobile ? 0.86 : 0.96 + (i % 2) * 0.05;

			const homeX = sharedPortal
				? Math.max(
						sharedPortal.baseLeft + 16,
						Math.min(sharedPortal.baseLeft + sharedPortal.baseWidth - 16, sharedBaseX + (i - (crewCount - 1) * 0.5) * 14)
					)
				: sharedBaseX;
			const homeY = sharedBaseY;

			if (sharedPortal) {
				sharedPortal.activeCount++;
				sharedPortal.liftTarget = 1;
			}

			// Each worker's huddle spot (spaced 20px apart so they look like a coordinated crew)
			const gatherOffset = (i - (crewCount - 1) * 0.5) * 20;
			const gatherX = Math.max(
				sharedLedge.left + 12,
				Math.min(sharedLedge.right - 12, huddleCenterX + gatherOffset)
			);

			const orderedJobs = this.orderJobsTopToBottom(jobs, gatherX, homeY);
			const totalDist = this.measureJobsDistance(orderedJobs, gatherX, homeY);

			// Calm, deliberate gallery-preparator pace (never frantic)
			const walkSpeed = Math.max(160, Math.min(215, totalDist / 5.2));
			const scrubSpeed = Math.max(130, Math.min(172, totalDist / 6.2));

			const baseWardrobe = forceClothWardrobe
				? WARDROBES[1]
				: WARDROBES[(i + this.nextAgentId) % WARDROBES.length];
			const hasWetOrDripJob =
				pageIsWetOrDripping ||
				orderedJobs.some((j) => j.kind === 'mop_water' || (j.kind === 'erase_stroke' && j.isDrip));
			const wardrobe: Wardrobe =
				hasWetOrDripJob || forceClothWardrobe ? { ...baseWardrobe, carryingCloth: true } : baseWardrobe;

			const firstJobPt = this.getJobAnchor(orderedJobs[0]);
			const gatherLookDir: -1 | 1 =
				crewCount > 1
					? i < crewCount - 1
						? 1
						: -1
					: firstJobPt.x >= gatherX
						? 1
						: -1;

			const initStride = Math.random() * Math.PI * 2;
			const startY = homeY - (sharedPortal ? 4 : 0);

			this.agents.push({
				id: this.nextAgentId++,
				wardrobe,
				portal: sharedPortal,
				marginSide: sharedMarginSide,
				homeX,
				homeY,
				homeLedgeId: sharedLedge.id,
				x: homeX,
				y: startY,
				vx: 0,
				vy: 0,
				facing: firstJobPt.x >= homeX ? 1 : -1,
				scale,
				phase: 'peeking',
				phaseTime: -i * 0.16,
				gatherX,
				gatherDuration: crewCount > 1 ? 0.62 : 0.34,
				gatherLookDir,
				exitPortal: null,
				exitLedgeId: null,
				exitX: homeX,
				exitY: homeY,
				exitMarginSide: sharedMarginSide,
				stridePhase: initStride,
				lastFootstepStep: Math.floor(initStride / Math.PI),
				scrubPhase: 0,
				shoveTimer: 0,
				wringTimer: 0,
				wringDuration: 0.18,
				isScrubbing: false,
				isMopping: false,
				isWalking: false,
				jobs: orderedJobs,
				jobIndex: 0,
				walkSpeed,
				scrubSpeed,
				emerge: 0,
				stainR: 242,
				stainG: 239,
				stainB: 230,
				stainAlpha: 0,
				footprintCarry: 0,
				footprintSide: i % 2 === 0 ? 1 : -1,
				wetFootprintsRemaining: 0,
				lastWalkMopX: null,
				lastWalkMopY: null,

				locoState: 'grounded',
				currentLedgeId: sharedLedge.id,
				currentLedgeY: sharedLedge.y,
				currentLedgeMaterial: sharedLedge.material,
				landingSquash: 0,
				crouchTimer: 0,
				crouchDuration: 0.068,
				pendingJumpVx: 0,
				pendingJumpVy: 0,
				pendingJumpIgnoreLedgeId: null,
				pendingJumpTargetLedgeId: null,
				ignoreLedgeId: null,
				ignoreLedgeTimer: 0,
				airTargetLedgeId: null,
				airGoalY: sharedLedge.y,
				floorHopCooldown: 0,
				heightOffSurface: 0,
				reachOffsetY: -16,
				hasActiveReachTarget: false,
				reachTargetX: homeX,
				reachTargetY: homeY - 16,
				transitPlan: null,
				waypointTimer: 0,
				lastWaypointKey: '',
				bestWaypointDist: Infinity,
				noProgressTimer: 0,
				rigCooldownTimer: 0,
				lastExitedLedgeId: null,
				lastExitedLedgeTimer: 0,
				ridingCrayonId: null,

				rappelRig: null,
				rappelMode: null,
				rappelTargetLedgeId: null,
				rappelTimer: 0,
				rappelStepPhase: initStride,

				ladderRig: null,
				ladderMode: null,
				ladderTargetLedgeId: null,
				ladderHeightFrac: 0,
				ladderClimbPhase: 0,
				ladderLastRungStep: 0,
				ladderTimer: 0,
				ladderCarryTimer: 0,

				clothTail: [
					{ x: homeX, y: startY - 14, px: homeX, py: startY - 14 },
					{ x: homeX, y: startY - 11, px: homeX, py: startY - 11 },
					{ x: homeX, y: startY - 8, px: homeX, py: startY - 8 },
				],
				clothTailInit: false,
			});
		}

		if (this.agents.length === 0) return;

		this.active = true;
		this.canvas.hidden = false;
		this.configureCanvas();
		this.startLoop();
	}

	/** Politely recall autonomous helpers back beneath the nearest print or edge if visitor starts drawing again */
	public recallPolitely(): void {
		this.followupWaveCount = 0;
		if (this.residueTimer !== null) {
			window.clearTimeout(this.residueTimer);
			this.residueTimer = null;
		}
		if (!this.active) return;
		for (const a of this.agents) {
			if (
				a.phase === 'working' ||
				a.phase === 'hopping_out' ||
				a.phase === 'peeking' ||
				a.phase === 'gathering'
			) {
				this.assignNearestExit(a);
				a.phase = 'returning';
				a.phaseTime = 0;
				a.isScrubbing = false;
				a.isMopping = false;
				a.wringTimer = 0;
				a.hasActiveReachTarget = false;
				a.transitPlan = null;
				a.jobs = [];
				if (a.locoState === 'climbing_ladder' && a.ladderRig) {
					a.ladderMode = 'climb_down';
				}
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
		this.footprints = [];
		this.wringFlecks = [];
		this.recoilingRigs = [];
		this.foldingLadders = [];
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
		if (this.ownsWorldGravity) {
			this.worldGravity.destroy();
		}
		this.resetAllPortalsImmediate();
		this.stopLoop();
		this.agents = [];
		this.recoilingRigs = [];
		this.foldingLadders = [];
		this.footprints = [];
		this.wringFlecks = [];
		this.active = false;
	}

	private buildClusteredDripJobs(
		dripPaths: CleanableDripPath[],
		dripResidueIds: ReadonlySet<number>
	): HelperJob[] {
		const valid = dripPaths.filter((d) => d.points.length > 0);
		if (valid.length === 0) return [];

		interface DripMeta {
			drip: CleanableDripPath;
			meanDx: number;
			minDx: number;
			maxDx: number;
		}

		const metas: DripMeta[] = valid.map((drip) => {
			let sumDx = 0;
			let minDx = Infinity;
			let maxDx = -Infinity;
			for (const pt of drip.points) {
				sumDx += pt.dx;
				if (pt.dx < minDx) minDx = pt.dx;
				if (pt.dx > maxDx) maxDx = pt.dx;
			}
			return {
				drip,
				meanDx: sumDx / drip.points.length,
				minDx,
				maxDx,
			};
		});

		metas.sort((a, b) => a.meanDx - b.meanDx);

		interface DripCluster {
			members: DripMeta[];
			minDx: number;
			maxDx: number;
			minY: number;
			maxY: number;
		}

		const clusters: DripCluster[] = [];
		for (const m of metas) {
			let joined: DripCluster | null = null;
			for (const c of clusters) {
				const nextMinDx = Math.min(c.minDx, m.minDx);
				const nextMaxDx = Math.max(c.maxDx, m.maxDx);
				const horizSpan = nextMaxDx - nextMinDx;
				const centerDist = Math.abs(m.meanDx - (c.minDx + c.maxDx) * 0.5);
				const vertOverlap = m.drip.minY <= c.maxY + 54 && m.drip.maxY >= c.minY - 54;
				if (centerDist <= 24 && horizSpan <= 46 && vertOverlap) {
					joined = c;
					break;
				}
			}
			if (joined) {
				joined.members.push(m);
				joined.minDx = Math.min(joined.minDx, m.minDx);
				joined.maxDx = Math.max(joined.maxDx, m.maxDx);
				joined.minY = Math.min(joined.minY, m.drip.minY);
				joined.maxY = Math.max(joined.maxY, m.drip.maxY);
			} else {
				clusters.push({
					members: [m],
					minDx: m.minDx,
					maxDx: m.maxDx,
					minY: m.drip.minY,
					maxY: m.drip.maxY,
				});
			}
		}

		const jobs: HelperJob[] = [];

		for (const c of clusters) {
			if (c.members.length === 1) {
				const d = c.members[0].drip;
				// Keep drips oriented strictly top-to-bottom (gravity-natural cleaning)
				const rawPts = this.simplifyStrokePoints(d.points);
				if (rawPts.length > 1 && rawPts[0].y > rawPts[rawPts.length - 1].y) {
					rawPts.reverse();
				}
				const bottomPt = rawPts[rawPts.length - 1];
				jobs.push({
					kind: 'erase_stroke',
					strokeId: -d.id,
					sourceStrokeId: d.sourceStrokeId,
					dripId: d.id,
					isDrip: true,
					bottomUp: false,
					eraseRadius: Math.max(30, d.eraseRadius),
					pigment: d.pigment,
					points: rawPts,
					pointIndex: 0,
					reachedStart: false,
					leaveResidue: dripResidueIds.has(d.id),
					residueDx: bottomPt.dx,
					residueY: bottomPt.y,
					lastEraseX: null,
					lastEraseY: null,
				});
				continue;
			}

			const corridorPts: Array<{ dx: number; y: number }> = [];
			const totalSpanY = Math.max(12, c.maxY - c.minY);
			const steps = Math.max(2, Math.ceil(totalSpanY / 24));
			let maxHalfSpread = 0;
			let maxMemberRad = 30;

			const sampleDxAtY = (pts: Array<{ dx: number; y: number }>, y: number): number | null => {
				if (pts.length === 0) return null;
				if (pts.length === 1) return Math.abs(pts[0].y - y) <= 22 ? pts[0].dx : null;
				let bestDx: number | null = null;
				let bestDy = Infinity;
				for (let k = 0; k < pts.length - 1; k++) {
					const p0 = pts[k];
					const p1 = pts[k + 1];
					const lo = Math.min(p0.y, p1.y);
					const hi = Math.max(p0.y, p1.y);
					if (y >= lo - 2 && y <= hi + 2) {
						const t = Math.abs(p1.y - p0.y) > 0.5 ? (y - p0.y) / (p1.y - p0.y) : 0.5;
						return p0.dx + (p1.dx - p0.dx) * Math.max(0, Math.min(1, t));
					}
					const dy = Math.abs(p0.y - y);
					if (dy < bestDy && dy <= 18) {
						bestDy = dy;
						bestDx = p0.dx;
					}
				}
				return bestDx;
			};

			for (let s = 0; s <= steps; s++) {
				// Top-to-bottom sweep down the drip corridor
				const y = c.minY + (totalSpanY * s) / steps;
				let loDx = Infinity;
				let hiDx = -Infinity;
				for (const m of c.members) {
					if (m.drip.eraseRadius > maxMemberRad) maxMemberRad = m.drip.eraseRadius;
					const dx = sampleDxAtY(m.drip.points, y);
					if (dx !== null) {
						if (dx < loDx) loDx = dx;
						if (dx > hiDx) hiDx = dx;
					}
				}
				if (loDx <= hiDx) {
					const halfSpread = (hiDx - loDx) * 0.5;
					if (halfSpread > maxHalfSpread) maxHalfSpread = halfSpread;
					corridorPts.push({ dx: (loDx + hiDx) * 0.5, y });
				} else {
					corridorPts.push({ dx: (c.minDx + c.maxDx) * 0.5, y });
				}
			}

			const clusterMembers: ClusteredDripMember[] = c.members.map((m) => {
				const lastPt = m.drip.points[m.drip.points.length - 1];
				return {
					id: m.drip.id,
					minY: m.drip.minY,
					maxY: m.drip.maxY,
					endDx: lastPt.dx,
					endY: lastPt.y,
					pigment: m.drip.pigment,
					leaveResidue: dripResidueIds.has(m.drip.id),
					removed: false,
				};
			});

			const primarySourceStroke =
				c.members.find((m) => m.drip.sourceStrokeId !== null)?.drip.sourceStrokeId ?? null;
			const wideEraseRadius = Math.max(maxMemberRad, Math.ceil(maxHalfSpread + 26));
			jobs.push({
				kind: 'erase_stroke',
				strokeId: -c.members[0].drip.id,
				sourceStrokeId: primarySourceStroke,
				dripId: c.members[0].drip.id,
				clusterDrips: clusterMembers,
				isDrip: true,
				bottomUp: false,
				eraseRadius: wideEraseRadius,
				pigment: c.members[0].drip.pigment,
				points: corridorPts,
				pointIndex: 0,
				reachedStart: false,
				leaveResidue: false,
				lastEraseX: null,
				lastEraseY: null,
			});
		}

		return jobs;
	}

	private absorbClothPigment(a: CaretakerAgent, pigmentHex: string, strength: number): void {
		const rgb = parseHexRgb(pigmentHex);
		const amt = Math.max(0.05, Math.min(0.62, strength * 1.45));
		if (a.stainAlpha < 0.04) {
			a.stainR = rgb.r;
			a.stainG = rgb.g;
			a.stainB = rgb.b;
			a.stainAlpha = Math.min(0.94, 0.42 + amt * 0.95);
			return;
		}
		const wNew = amt / (a.stainAlpha * 0.45 + amt);
		const wOld = 1 - wNew;
		a.stainR = Math.max(12, Math.min(252, a.stainR * wOld + rgb.r * wNew));
		a.stainG = Math.max(12, Math.min(252, a.stainG * wOld + rgb.g * wNew));
		a.stainB = Math.max(12, Math.min(252, a.stainB * wOld + rgb.b * wNew));
		a.stainAlpha = Math.min(0.95, a.stainAlpha + amt * 0.65);
	}

	private maybeDropDampFootprint(a: CaretakerAgent, dx: number, dy: number, step: number): void {
		if (!this.waterEngine || step <= 0.1 || a.locoState === 'airborne') return;
		const wet = this.waterEngine.sampleWetness(a.x, a.y);
		if (wet > 0.22) {
			if (a.wetFootprintsRemaining < 2) {
				a.wetFootprintsRemaining = 3;
			}
		} else if (a.wetFootprintsRemaining <= 0) {
			return;
		}

		a.footprintCarry += step;
		if (a.footprintCarry < 14.5) return;
		a.footprintCarry = 0;

		if (wet <= 0.22) {
			a.wetFootprintsRemaining--;
		}

		const dist = Math.max(0.001, Math.hypot(dx, dy));
		const perpX = -dy / dist;
		const perpY = dx / dist;
		const side = a.footprintSide;
		a.footprintSide = side === 1 ? -1 : 1;

		const hasPigment = a.stainAlpha > 0.16;
		const fpR = hasPigment ? Math.round(a.stainR * 0.8 + 46 * 0.2) : 64;
		const fpG = hasPigment ? Math.round(a.stainG * 0.8 + 52 * 0.2) : 58;
		const fpB = hasPigment ? Math.round(a.stainB * 0.8 + 44 * 0.2) : 48;

		if (this.footprints.length >= 28) {
			this.footprints.shift();
		}
		this.footprints.push({
			x: a.x + perpX * 2.3 * side,
			y: a.y + perpY * 2.3 * side,
			angle: Math.atan2(dy, dx),
			life: 1.4,
			maxLife: 1.4,
			r: fpR,
			g: fpG,
			b: fpB,
			tinted: hasPigment,
		});
	}

	private blotFootprintsNear(pageX: number, pageY: number, radiusPx: number): void {
		for (let i = this.footprints.length - 1; i >= 0; i--) {
			const fp = this.footprints[i];
			if (Math.hypot(fp.x - pageX, fp.y - pageY) <= radiusPx) {
				this.footprints.splice(i, 1);
			}
		}
	}

	private spawnClothWringFlecks(a: CaretakerAgent): void {
		const handX = a.x + a.facing * 9 * a.scale;
		const handY = a.y - 16 * a.scale;
		const hasStain = a.stainAlpha > 0.14;
		const r = hasStain ? Math.round(a.stainR) : 210;
		const g = hasStain ? Math.round(a.stainG) : 206;
		const b = hasStain ? Math.round(a.stainB) : 196;
		for (let k = 0; k < 4; k++) {
			const ang = -Math.PI * 0.7 + (k / 3) * Math.PI * 0.85 + (Math.random() - 0.5) * 0.25;
			const spd = 28 + Math.random() * 44;
			this.wringFlecks.push({
				x: handX + (Math.random() - 0.5) * 4,
				y: handY + (Math.random() - 0.5) * 3,
				vx: Math.cos(ang) * spd * a.facing,
				vy: Math.sin(ang) * spd - 12,
				r,
				g,
				b,
				size: 1.3 + Math.random() * 1.1,
				life: 0.22 + Math.random() * 0.12,
				maxLife: 0.34,
			});
		}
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

	/**
	 * Order every job in a worker's lane strictly top-to-bottom by horizontal elevation bands
	 * (~95px tall, matching a natural ledge/working tier). Within each band, sweep smoothly
	 * from the worker's current X so there is zero vertical ping-ponging or wasted walking.
	 */
	private orderJobsTopToBottom(jobs: HelperJob[], startX: number, startY: number): HelperJob[] {
		if (jobs.length <= 1) return [...jobs];

		const BAND_H = 95;
		const withMeta = jobs.map((job) => {
			const pt = this.getJobAnchor(job);
			return { job, x: pt.x, y: pt.y, band: Math.floor(pt.y / BAND_H) };
		});

		const bands = new Map<number, typeof withMeta>();
		for (const item of withMeta) {
			const list = bands.get(item.band);
			if (list) list.push(item);
			else bands.set(item.band, [item]);
		}

		const sortedBandKeys = Array.from(bands.keys()).sort((a, b) => a - b);
		const ordered: HelperJob[] = [];
		let cx = startX;
		let cy = startY;

		for (const key of sortedBandKeys) {
			const group = bands.get(key)!;
			while (group.length > 0) {
				let bestIdx = 0;
				let bestScore = Infinity;
				for (let i = 0; i < group.length; i++) {
					const g = group[i];
					// Strongly prefer staying on the current elevation while sweeping horizontally
					const score = Math.abs(g.x - cx) + Math.abs(g.y - cy) * 0.65;
					if (score < bestScore) {
						bestScore = score;
						bestIdx = i;
					}
				}
				const chosen = group.splice(bestIdx, 1)[0];
				if (chosen.job.kind === 'erase_stroke' && !chosen.job.isDrip && chosen.job.points.length > 1) {
					const first = this.resolveStrokePt(chosen.job.points[0]);
					const last = this.resolveStrokePt(chosen.job.points[chosen.job.points.length - 1]);
					// Only reverse nearly horizontal strokes to match sweep direction; keep vertical strokes top-down!
					if (
						Math.abs(last.y - first.y) <= 34 &&
						Math.hypot(last.x - cx, last.y - cy) < Math.hypot(first.x - cx, first.y - cy)
					) {
						chosen.job.points.reverse();
					}
				}
				ordered.push(chosen.job);
				if (chosen.job.kind === 'erase_stroke' && chosen.job.points.length > 0) {
					const endPt = this.resolveStrokePt(chosen.job.points[chosen.job.points.length - 1]);
					cx = endPt.x;
					cy = endPt.y;
				} else {
					cx = chosen.x;
					cy = chosen.y;
				}
			}
		}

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
			} else if (j.kind === 'mop_water') {
				for (const wp of j.sweepWaypoints) {
					total += Math.hypot(wp.x - cx, wp.y - cy);
					cx = wp.x;
					cy = wp.y;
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

	private refreshPortalRects(): void {
		const sx = window.scrollX;
		const sy = window.scrollY;
		for (const p of this.portals) {
			const r = p.el.getBoundingClientRect();
			p.baseLeft = r.left + sx;
			p.baseTop = r.top + sy;
			p.baseBottom = r.bottom + sy;
			p.baseWidth = r.width;
			p.baseHeight = r.height;
		}
	}

	/** Find a clean print portal at or above `topJobY` so the crew can stage from the top down */
	private findUpperCleanPortal(docX: number, topJobY: number): PrintPortal | null {
		const stageCx = this.waxEngine.getStageCenterX();
		let best: PrintPortal | null = null;
		let bestScore = Infinity;

		for (const p of this.portals) {
			if (p.baseWidth <= 0 || p.baseHeight <= 0) continue;
			const left = p.baseLeft;
			const top = p.baseTop;
			const right = p.baseLeft + p.baseWidth;
			const bottom = p.baseBottom;

			if (this.waxEngine.hasMarksInRect(left, top, right, bottom, 16)) continue;
			if (this.pigmentMelt?.hasDripsInRect(left, top, right, bottom, 16)) continue;
			let hasResidueOnPrint = false;
			for (const res of this.pendingResidues) {
				const rx = stageCx + res.dx;
				if (rx >= left - 16 && rx <= right + 16 && res.y >= top - 16 && res.y <= bottom + 16) {
					hasResidueOnPrint = true;
					break;
				}
			}
			if (hasResidueOnPrint) continue;

			// Only stage from a portal whose bottom lip is at/above the top work (or within 80px below)
			if (bottom > topJobY + 80) continue;
			const px = left + p.baseWidth * 0.5;
			const dyAbove = Math.max(0, topJobY - bottom);
			if (dyAbove > 420) continue;
			const score = dyAbove * 0.85 + Math.abs(docX - px) * 0.55;
			if (score < bestScore) {
				bestScore = score;
				best = p;
			}
		}
		return best;
	}

	/** Find the best walkable upper ledge at or just above `topJobY` for top-down crew staging */
	private findUpperStagingLedge(targetX: number, topJobY: number): WorldLedge | null {
		let best: WorldLedge | null = null;
		let bestScore = Infinity;
		const minY = Math.max(40, window.scrollY + 42);

		for (const l of this.worldGravity.getLedges()) {
			if (l.y < minY) continue;
			if (l.y > topJobY + 55) continue;
			if (l.right - l.left < 60) continue;
			const dyAbove = Math.max(0, topJobY - l.y);
			if (dyAbove > 320) continue;
			const clampedX = Math.max(l.left, Math.min(l.right, targetX));
			const dx = Math.abs(targetX - clampedX);
			const score = dyAbove * 0.8 + dx * 0.6;
			if (score < bestScore) {
				bestScore = score;
				best = l;
			}
		}
		return best;
	}

	/**
	 * Choose the closest natural exit on or near the worker's current level so they walk off
	 * quietly after finishing their top-to-bottom sweep instead of climbing back up the whole page.
	 */
	private assignNearestExit(a: CaretakerAgent): void {
		const docW = document.documentElement.clientWidth || window.innerWidth;
		const curLedge =
			this.worldGravity.getLedgeById(a.currentLedgeId) ??
			this.worldGravity.findNearestLedgeAt(a.x, a.y, 48) ??
			this.worldGravity.getFloorLedge();

		// Release previous portal claim if switching portals
		const prevPortal = a.exitPortal ?? a.portal;

		// Check if a clean print portal sits comfortably near our current elevation (within ±120px)
		const nearPortal = this.findNearestCleanPortal(a.x, a.y);
		if (nearPortal && Math.abs(nearPortal.baseBottom - a.y) <= 120 && Math.abs(nearPortal.baseLeft + nearPortal.baseWidth * 0.5 - a.x) <= 280) {
			if (prevPortal && prevPortal !== nearPortal) {
				prevPortal.activeCount = Math.max(0, prevPortal.activeCount - 1);
				if (prevPortal.activeCount === 0) prevPortal.liftTarget = 0;
			}
			if (nearPortal !== prevPortal) {
				nearPortal.activeCount++;
			}
			const sideBias = a.x >= nearPortal.baseLeft + nearPortal.baseWidth * 0.5 ? 0.72 : 0.28;
			nearPortal.liftTarget = 1;
			nearPortal.tiltSide = sideBias >= 0.5 ? 1 : -1;
			a.exitPortal = nearPortal;
			a.portal = nearPortal;
			a.exitX = nearPortal.baseLeft + nearPortal.baseWidth * sideBias;
			a.exitY = nearPortal.baseBottom;
			a.exitLedgeId = this.worldGravity.findNearestLedgeAt(a.exitX, a.exitY, 18)?.id ?? curLedge.id;
			return;
		}

		// Otherwise walk quietly off the nearer page margin on the current (or nearest lower) ledge
		if (prevPortal) {
			prevPortal.activeCount = Math.max(0, prevPortal.activeCount - 1);
			if (prevPortal.activeCount === 0) prevPortal.liftTarget = 0;
		}
		a.exitPortal = null;
		a.portal = null;
		a.exitLedgeId = curLedge.id;
		const distLeft = Math.abs(a.x - curLedge.left);
		const distRight = Math.abs(curLedge.right - a.x);
		a.exitMarginSide = distLeft <= distRight ? -1 : 1;
		a.exitX = a.exitMarginSide === -1 ? Math.max(8, curLedge.left + 6) : Math.min(docW - 8, curLedge.right - 6);
		a.exitY = curLedge.y;
	}

	private findNearestCleanPortal(docX: number, docY: number): PrintPortal | null {
		const stageCx = this.waxEngine.getStageCenterX();
		let best: PrintPortal | null = null;
		let bestDist = Infinity;

		for (const p of this.portals) {
			if (p.baseWidth <= 0 || p.baseHeight <= 0) continue;
			const left = p.baseLeft;
			const top = p.baseTop;
			const right = p.baseLeft + p.baseWidth;
			const bottom = p.baseBottom;

			if (this.waxEngine.hasMarksInRect(left, top, right, bottom, 16)) continue;
			if (this.pigmentMelt?.hasDripsInRect(left, top, right, bottom, 16)) continue;
			let hasResidueOnPrint = false;
			for (const res of this.pendingResidues) {
				const rx = stageCx + res.dx;
				if (rx >= left - 16 && rx <= right + 16 && res.y >= top - 16 && res.y <= bottom + 16) {
					hasResidueOnPrint = true;
					break;
				}
			}
			if (hasResidueOnPrint) continue;

			const px = left + p.baseWidth * 0.5;
			const py = bottom;
			const dist = Math.hypot(docX - px, docY - py);
			if (dist < bestDist) {
				bestDist = dist;
				best = p;
			}
		}
		return best && bestDist < 950 ? best : null;
	}

	private handleResize = (): void => {
		this.worldGravity.invalidate();
		if (!this.active) return;
		this.refreshPortalRects();
		this.configureCanvas();
	};

	private configureCanvas(): void {
		const w = document.documentElement.clientWidth || window.innerWidth;
		const h = window.innerHeight;
		const dpr = Math.min(window.devicePixelRatio || 1, 1.75);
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

		for (let i = this.footprints.length - 1; i >= 0; i--) {
			this.footprints[i].life -= dt;
			if (this.footprints[i].life <= 0) {
				this.footprints.splice(i, 1);
			}
		}

		for (let i = this.wringFlecks.length - 1; i >= 0; i--) {
			const fl = this.wringFlecks[i];
			fl.life -= dt;
			if (fl.life <= 0) {
				this.wringFlecks.splice(i, 1);
				continue;
			}
			fl.vy += 420 * dt;
			fl.x += fl.vx * dt;
			fl.y += fl.vy * dt;
		}

		for (let i = this.recoilingRigs.length - 1; i >= 0; i--) {
			const rec = this.recoilingRigs[i];
			rec.rig.step(dt, rec.rig.harnessNode.x, rec.rig.harnessNode.y, 0);
			if (rec.rig.state === 'done') {
				this.recoilingRigs.splice(i, 1);
			}
		}

		for (let i = this.foldingLadders.length - 1; i >= 0; i--) {
			const fl = this.foldingLadders[i];
			fl.rig.step(dt);
			if (fl.rig.state === 'done') {
				this.foldingLadders.splice(i, 1);
			}
		}

		this.render();

		const anyPortalLifted = this.portals.some((p) => p.liftCurrent > 0.008 || p.liftTarget > 0);
		if (
			!anyAgentAlive &&
			!anyPortalLifted &&
			this.footprints.length === 0 &&
			this.wringFlecks.length === 0 &&
			this.recoilingRigs.length === 0 &&
			this.foldingLadders.length === 0
		) {
			this.resetAllPortalsImmediate();
			this.agents = [];
			this.active = false;
			this.isAutonomousRun = false;
			this.stopLoop();
			this.canvas.hidden = true;
			this.waxEngine.pruneOrphanEraserRecords();
			this.pigmentMelt?.syncMarkedPrintElements();
			this.callbacks?.onComplete?.();

			const moreWater = (this.waterEngine?.getWetSpots().length ?? 0) > 0;
			const moreStrokes = this.waxEngine.getStrokePaths().length > 0;
			const moreDrips = (this.pigmentMelt?.getUncleanedCount() ?? 0) > 0;
			// Single thorough pass: only dispatch a follow-up if the visitor drew something new mid-cleanup
			if ((moreStrokes || moreDrips || moreWater) && this.followupWaveCount < 1) {
				this.followupWaveCount++;
				this.residueTimer = window.setTimeout(() => {
					this.residueTimer = null;
					if (!document.body.classList.contains('is-modal-open')) {
						this.startCleanup(true);
					}
				}, 1800);
			} else {
				this.followupWaveCount = 0;
				this.waxEngine.pruneEmptyTiles();
				this.pigmentMelt?.sleepIfClean();
			}
			if (!moreStrokes && !moreDrips && this.pendingResidues.length === 0) {
				this.waxEngine.pruneEmptyTiles();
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

	/* ==========================================================================
	 * ALL-WORLD GRAVITY LOCOMOTION & PHASE 3/4 VERTICAL-TRANSIT ADAPTER
	 * ========================================================================== */

	/**
	 * Fire a whisper-quiet material-aware micro footstep whenever stridePhase crosses a foot plant.
	 */
	private advanceStrideAndFootsteps(a: CaretakerAgent, deltaPhase: number): void {
		a.stridePhase += deltaPhase;
		if (a.locoState === 'grounded' || a.locoState === 'ledge_working') {
			const stepNum = Math.floor(a.stridePhase / Math.PI);
			if (stepNum !== a.lastFootstepStep) {
				a.lastFootstepStep = stepNum;
				this.callbacks?.onFootstep?.(a.currentLedgeMaterial);
			}
		}
	}

	/**
	 * Keep a grounded agent locked tightly onto their live WorldLedge (or top of a resting
	 * floor crayon when scrubbing a mark directly above it).
	 */
	private syncGroundedLedge(a: CaretakerAgent): WorldLedge | null {
		if (a.ridingCrayonId && this.floorPhysics) {
			const obs = this.floorPhysics.getFloorObstacles().find((o) => o.id === a.ridingCrayonId);
			if (obs && !obs.isMoving) {
				const sx = window.scrollX;
				const sy = window.scrollY;
				const ox = obs.x + sx;
				const oy = obs.y + sy;
				const topY = oy - obs.halfH + 2;
				const left = ox - obs.halfW + 4;
				const right = ox + obs.halfW - 4;
				if (right > left + 6 && a.x >= left - 6 && a.x <= right + 6) {
					a.y = topY;
					a.currentLedgeY = topY;
					a.currentLedgeMaterial = 'floor';
					a.heightOffSurface = 0;
					return {
						id: `crayon_obs_${obs.id}`,
						kind: 'viewport_floor',
						y: topY,
						left,
						right,
						material: 'floor',
					};
				}
			}
			// Crayon moved away or agent stepped off its edge -> drop cleanly onto floor!
			a.ridingCrayonId = null;
			this.enterAirborne(a, a.facing * 65, -45, null, 'viewport_floor');
			return null;
		}

		let ledge = this.worldGravity.getLedgeById(a.currentLedgeId);
		if (!ledge) {
			ledge = this.worldGravity.findNearestLedgeAt(a.x, a.y, 18);
			if (ledge) {
				a.currentLedgeId = ledge.id;
			}
		}
		if (ledge) {
			a.y = ledge.y;
			a.currentLedgeY = ledge.y;
			a.currentLedgeMaterial = ledge.material;
			a.heightOffSurface = 0;
		}
		return ledge;
	}

	/**
	 * Compute ballistic launch velocities to jump/drop cleanly from `(a.x, a.y)` onto `(landX, landY)`,
	 * optionally preceded by a crisp 3-4 frame anticipation crouch.
	 */
	private initiateBallisticJump(
		a: CaretakerAgent,
		landX: number,
		landY: number,
		targetLedgeId: string | null,
		ignoreLedgeId: string | null,
		crouchSec: number,
		minArcClearance: number
	): void {
		const dy = landY - a.y;
		let arcUp: number;
		if (dy > 10) {
			// Dropping downward off a ledge: subtle forward hop-off when clearing a gap, gentle step-off straight down
			const horizDist = Math.abs(landX - a.x);
			arcUp = horizDist > 34 ? Math.max(minArcClearance, 16) : Math.max(minArcClearance, 5);
		} else {
			// Level gap leap or upward step-up: clear the target ledge cleanly
			arcUp = Math.max(minArcClearance, -dy + 15);
		}

		const vy = -Math.sqrt(2 * GRAVITY * Math.max(3, arcUp));
		const disc = vy * vy + 2 * GRAVITY * dy;
		const flightTime = (-vy + Math.sqrt(Math.max(1, disc))) / GRAVITY;
		const vx = Math.max(-360, Math.min(360, (landX - a.x) / Math.max(0.14, flightTime)));

		if (Math.abs(landX - a.x) > 4) {
			a.facing = landX >= a.x ? 1 : -1;
		}

		a.transitPlan = null;
		a.hasActiveReachTarget = false;
		a.isScrubbing = false;
		a.isMopping = false;
		a.isWalking = false;
		a.airGoalY = landY;

		if (crouchSec > 0.005) {
			a.locoState = 'crouch_jump';
			a.crouchDuration = crouchSec;
			a.crouchTimer = crouchSec;
			a.pendingJumpVx = vx;
			a.pendingJumpVy = vy;
			a.pendingJumpIgnoreLedgeId = ignoreLedgeId;
			a.pendingJumpTargetLedgeId = targetLedgeId;
		} else {
			this.enterAirborne(a, vx, vy, ignoreLedgeId, targetLedgeId);
		}
	}

	private enterAirborne(
		a: CaretakerAgent,
		vx: number,
		vy: number,
		ignoreLedgeId: string | null,
		targetLedgeId: string | null
	): void {
		a.locoState = 'airborne';
		a.vx = vx;
		a.vy = vy;
		a.ignoreLedgeId = ignoreLedgeId;
		a.ignoreLedgeTimer = ignoreLedgeId ? 0.14 : 0;
		a.airTargetLedgeId = targetLedgeId;
		a.currentLedgeId = null;
		a.ridingCrayonId = null;
		a.isWalking = false;
		a.isScrubbing = false;
		a.isMopping = false;
		a.hasActiveReachTarget = false;
	}

	/**
	 * Step active anticipation crouch or true ballistic vertical gravity (`vy += GRAVITY * dt`).
	 * Returns `true` if the agent is currently in crouch_jump or airborne (owning this frame's motion).
	 */
	private stepBallisticState(a: CaretakerAgent, dt: number): boolean {
		if (a.locoState === 'crouch_jump') {
			this.syncGroundedLedge(a);
			a.crouchTimer -= dt;
			if (a.crouchTimer <= 0) {
				this.enterAirborne(
					a,
					a.pendingJumpVx,
					a.pendingJumpVy,
					a.pendingJumpIgnoreLedgeId,
					a.pendingJumpTargetLedgeId
				);
			}
			return true;
		}

		if (a.locoState !== 'airborne') return false;

		const docW = Math.max(320, document.documentElement.clientWidth || window.innerWidth);
		const prevY = a.y;

		if (a.ignoreLedgeTimer > 0) {
			a.ignoreLedgeTimer = Math.max(0, a.ignoreLedgeTimer - dt);
			if (a.ignoreLedgeTimer <= 0) {
				a.ignoreLedgeId = null;
			}
		}

		a.vy += GRAVITY * dt;
		a.x = Math.max(10, Math.min(docW - 10, a.x + a.vx * dt));
		a.y += a.vy * dt;

		// Check landing onto any solid horizontal ledge (or target resting floor crayon) while descending
		if (a.vy >= 0) {
			let landed: WorldLedge | null = null;
			let landedCrayonId: string | null = null;

			// If intentionally hopping up onto a resting floor crayon to scrub a mark right above it, catch its top surface!
			if (a.airTargetLedgeId && a.airTargetLedgeId.startsWith('crayon_obs_') && this.floorPhysics) {
				const targetObsId = a.airTargetLedgeId.slice('crayon_obs_'.length);
				const obs = this.floorPhysics.getFloorObstacles().find((o) => o.id === targetObsId);
				if (obs && !obs.isMoving) {
					const ox = obs.x + window.scrollX;
					const oy = obs.y + window.scrollY;
					const topY = oy - obs.halfH + 2;
					const left = ox - obs.halfW + 4;
					const right = ox + obs.halfW - 4;
					if (a.x >= left - 8 && a.x <= right + 8 && prevY <= topY + 8 && a.y >= topY - 1) {
						landedCrayonId = obs.id;
						landed = {
							id: a.airTargetLedgeId,
							kind: 'viewport_floor',
							y: topY,
							left,
							right,
							material: 'floor',
						};
					}
				}
			}

			if (!landed) {
				const ledges = this.worldGravity.getLedges();
				for (const ledge of ledges) {
					if (a.ignoreLedgeId && ledge.id === a.ignoreLedgeId) continue;
					if (a.x < ledge.left - 5 || a.x > ledge.right + 5) continue;
					if (prevY <= ledge.y + 7 && a.y >= ledge.y - 1) {
						landed = ledge;
						break;
					}
				}
			}

			// Safety floor catch: never fall infinitely past the viewport floor unless descending to a lower off-screen goal
			const floorLedge = this.worldGravity.getFloorLedge();
			if (!landed && a.y >= floorLedge.y && a.airGoalY <= floorLedge.y + 24) {
				landed = floorLedge;
			}

			// Document bottom safety floor catch (when scrolled up and cleaning marks lower down the page)
			const docBottomY = Math.max(floorLedge.y, document.documentElement.scrollHeight - 14);
			if (!landed && a.y >= docBottomY) {
				landed = {
					id: 'doc_bottom_safety',
					kind: 'viewport_floor',
					y: docBottomY,
					left: 8,
					right: docW - 8,
					material: 'floor',
				};
			}

			if (landed) {
				const impactSpeed = a.vy;
				a.y = landed.y;
				a.x = Math.max(landed.left + 4, Math.min(landed.right - 4, a.x));
				a.vx = 0;
				a.vy = 0;
				a.locoState = 'grounded';
				a.currentLedgeId = landed.id;
				a.currentLedgeY = landed.y;
				a.currentLedgeMaterial = landed.material;
				a.ridingCrayonId = landedCrayonId;
				a.ignoreLedgeId = null;
				a.ignoreLedgeTimer = 0;
				a.airTargetLedgeId = null;
				a.heightOffSurface = 0;
				// Crisp 3-4 frame cushioned knee-bend landing squash proportional to impact velocity!
				a.landingSquash = Math.min(1, Math.max(0.28, (impactSpeed - 110) / 520));
				if (impactSpeed > 155) {
					this.callbacks?.onLandingThud?.(impactSpeed);
				}
				return true;
			}
		}

		// Update live height above the nearest surface directly beneath feet for detached 3D cast shadow
		const surfaceBelow = this.worldGravity.findLedgeBelow(a.x, a.y - 2, 360);
		a.heightOffSurface = surfaceBelow ? Math.max(0, surfaceBelow.y - a.y) : 160;
		return true;
	}

	/**
	 * Floor obstacle awareness: when a grounded caretaker walks along the viewport floor,
	 * detect resting dropped crayons to cleanly vault over them, or rolling/falling crayons
	 * to perform a nimble reflex evade hop!
	 */
	private maybeHopOverFloorCrayon(
		a: CaretakerAgent,
		desiredX: number,
		floorYDoc: number
	): boolean {
		if (!this.floorPhysics || a.currentLedgeId !== 'viewport_floor') return false;
		const obstacles = this.floorPhysics.getFloorObstacles();
		if (obstacles.length === 0) return false;

		const sx = window.scrollX;
		const sy = window.scrollY;
		const dir = desiredX >= a.x ? 1 : -1;
		const moveDist = Math.abs(desiredX - a.x);

		// 1. Reflex evade hop for rolling or falling crayons sliding toward the caretaker!
		for (const obs of obstacles) {
			if (!obs.isMoving) continue;
			const ox = obs.x + sx;
			const oy = obs.y + sy;
			const obsBottom = oy + obs.halfH;
			if (obsBottom < floorYDoc - 68) continue;

			const dx = ox - a.x;
			const headingToward = obs.vx * dx < -12 || Math.abs(dx) < obs.halfW + 16;
			if (headingToward && Math.abs(dx) < obs.halfW + 76) {
				const evadeDir = Math.abs(obs.vx) > 30 ? (obs.vx > 0 ? -1 : 1) : dx >= 0 ? -1 : 1;
				const clearH = Math.min(64, Math.max(32, floorYDoc - (oy - obs.halfH) + 18));
				const vy = -Math.sqrt(2 * GRAVITY * clearH);
				const vx = evadeDir * Math.max(175, Math.min(280, Math.abs(obs.vx) * 0.45 + 165));
				a.facing = evadeDir;
				a.floorHopCooldown = 0.28;
				a.airGoalY = floorYDoc;
				this.enterAirborne(a, vx, vy, 'viewport_floor', 'viewport_floor');
				return true;
			}
		}

		// 2. Clean athletic vault over resting floor crayons (or nimble hop up onto one if target sits right above it!)
		if (a.floorHopCooldown > 0 || moveDist < 8) return false;

		let nearestBlocking: { obs: FloorObstacle; ox: number; oy: number; distAhead: number } | null = null;
		for (const obs of obstacles) {
			const ox = obs.x + sx;
			const oy = obs.y + sy;
			const obsBottom = oy + obs.halfH;
			if (obsBottom < floorYDoc - 34) continue;

			const obsLeft = ox - obs.halfW;
			const obsRight = ox + obs.halfW;
			const distAhead = dir > 0 ? obsLeft - a.x : a.x - obsRight;

			// Trigger jump just before reaching the crayon's leading edge (or if currently overlapping)
			const wantsCrossOrMount = dir > 0 ? desiredX > obsLeft - 4 : desiredX < obsRight + 4;
			if (wantsCrossOrMount && distAhead <= 28 && distAhead >= -(obs.halfW * 1.45)) {
				if (!nearestBlocking || distAhead < nearestBlocking.distAhead) {
					nearestBlocking = { obs, ox, oy, distAhead };
				}
			}
		}

		if (!nearestBlocking) return false;

		const { obs, ox, oy } = nearestBlocking;
		const obsLeft = ox - obs.halfW;
		const obsRight = ox + obs.halfW;
		const obsTop = oy - obs.halfH + 2;
		const crayonHeight = Math.max(16, floorYDoc - obsTop);
		const docW = Math.max(320, document.documentElement.clientWidth || window.innerWidth);

		// Does our target sit DIRECTLY ABOVE this resting crayon?
		// If so, hop cleanly UP ONTO the crayon's top surface instead of endlessly vaulting back and forth!
		const desiredIsAboveCrayon = desiredX >= obsLeft - 4 && desiredX <= obsRight + 4;
		if (desiredIsAboveCrayon) {
			const landX = Math.max(obsLeft + 8, Math.min(obsRight - 8, desiredX));
			a.facing = dir;
			a.floorHopCooldown = 0.22;
			this.initiateBallisticJump(
				a,
				landX,
				obsTop,
				`crayon_obs_${obs.id}`,
				'viewport_floor',
				0.055,
				crayonHeight + 12
			);
			return true;
		}

		// Target is past the far side of the crayon -> crisp ballistic hurdle vault CLEANLY OVER it!
		const apexClearance = Math.min(72, Math.max(32, crayonHeight + 16));
		const vy = -Math.sqrt(2 * GRAVITY * apexClearance);
		const flightTime = (2 * Math.abs(vy)) / GRAVITY;

		const farEdge = dir > 0 ? obsRight + 16 : obsLeft - 16;
		const clampedLandX = Math.max(14, Math.min(docW - 14, farEdge));
		const vx = Math.max(-350, Math.min(350, (clampedLandX - a.x) / Math.max(0.2, flightTime)));

		a.facing = dir;
		a.floorHopCooldown = 0.24;
		a.airGoalY = floorYDoc;
		a.locoState = 'crouch_jump';
		a.crouchDuration = 0.055;
		a.crouchTimer = 0.055;
		a.pendingJumpVx = vx;
		a.pendingJumpVy = vy;
		a.pendingJumpIgnoreLedgeId = 'viewport_floor';
		a.pendingJumpTargetLedgeId = 'viewport_floor';
		a.isWalking = false;
		a.isScrubbing = false;
		a.isMopping = false;
		return true;
	}

	/**
	 * PHASE 3 VERLET RAPPELLING & PHASE 4 VERTICAL-TRANSIT ADAPTER
	 * ------------------------------------------------------------
	 * - `direction === 'down'` initiates a real-physics Verlet climbing line anchored
	 *   cleanly via `worldGravity.findBestRappelAnchor(...)`.
	 * - `direction === 'up'` stays routed cleanly through the existing `wall_transit`
	 *   slot reserved for Phase 4 (Propping & Climbing a Ladder Up).
	 */
	private startRappel(
		a: CaretakerAgent,
		anchor: WorldAnchor,
		mode: RappelMode,
		targetLedgeId: string | null,
		initialGoalX: number
	): void {
		// Release any prior rig cleanly
		if (a.rappelRig) {
			this.releaseRappelRig(a);
		}
		if (Math.abs(initialGoalX - a.x) > 4) {
			a.facing = initialGoalX >= a.x ? 1 : -1;
		}
		const startHarnessX = a.x;
		const startHarnessY = Math.max(anchor.y + 8, a.y - 14.5 * a.scale);

		a.rappelRig = new RappelRig({
			anchor,
			startX: startHarnessX,
			startY: startHarnessY,
			facing: a.facing,
			nodeCount: 12,
		});
		a.rappelMode = mode;
		a.rappelTargetLedgeId = targetLedgeId;
		a.rappelTimer = 0;
		a.rappelStepPhase = a.stridePhase;
		a.locoState = 'rappelling';
		a.currentLedgeId = null;
		a.ridingCrayonId = null;
		a.transitPlan = null;
		a.isWalking = false;
		a.isScrubbing = false;
		a.isMopping = false;
		a.hasActiveReachTarget = false;
		this.callbacks?.onPitonClip?.();
	}

	/**
	 * Snap the piton/hitch free and hand the released climbing line off to `recoilingRigs`
	 * so its crisp 0.24s whip-release plays independently while the caretaker walks on.
	 */
	private releaseRappelRig(a: CaretakerAgent): void {
		const rig = a.rappelRig;
		if (!rig) return;
		rig.beginRecoil(a.x, a.y - 14 * a.scale);
		this.recoilingRigs.push({ rig, scale: a.scale });
		a.rappelRig = null;
		a.rappelMode = null;
		a.rappelTargetLedgeId = null;
		a.rappelTimer = 0;
		this.callbacks?.onRopeWhip?.();
	}

	/**
	 * Step an active Phase 3 Verlet rappel:
	 * - Keeps dynamic anchors (header lip / wall nail) synced on scroll
	 * - Smoothly pays out rope on descent (`descend_to_ledge`), swings laterally on the
	 *   Verlet pendulum during mid-wall scrubbing (`mid_wall_work`), or reels back up to
	 *   the anchor ledge (`ascend_to_anchor`)
	 * - Lands cleanly on lower ledges/floor with whip-release recoil and zero stuck states.
	 */
	private stepRappelState(
		a: CaretakerAgent,
		targetX: number,
		targetY: number,
		dt: number,
		moveSpeed: number,
		allowReachWork: boolean
	): boolean {
		const rig = a.rappelRig;
		if (!rig) {
			a.locoState = 'airborne';
			a.vx = 0;
			a.vy = 0;
			return false;
		}

		a.rappelTimer += dt;
		rig.facing = a.facing;

		// Keep dynamic anchors synced if user scrolls mid-rappel
		if (rig.anchor.kind === 'wall_nail') {
			const nail = this.worldGravity.getAnchors().find((anc) => anc.kind === 'wall_nail');
			if (nail) {
				rig.updateAnchorPosition(nail.x, nail.y);
			}
		} else if (rig.anchor.ledgeId) {
			const ancLedge = this.worldGravity.getLedgeById(rig.anchor.ledgeId);
			if (ancLedge) {
				const clampedAncX = Math.max(ancLedge.left + 8, Math.min(ancLedge.right - 8, rig.anchor.x));
				rig.updateAnchorPosition(clampedAncX, ancLedge.y);
			}
		}

		// Safety failsafe against extreme resize/scroll quirks so no agent can EVER stall mid-rappel
		if (a.rappelTimer > 5.5) {
			const below = this.worldGravity.findLedgeBelow(a.x, a.y - 6, 900) ?? this.worldGravity.getFloorLedge();
			a.x = Math.max(below.left + 8, Math.min(below.right - 8, a.x));
			a.y = below.y;
			a.locoState = 'grounded';
			a.currentLedgeId = below.id;
			a.currentLedgeY = below.y;
			a.currentLedgeMaterial = below.material;
			a.heightOffSurface = 0;
			a.landingSquash = 0.3;
			this.releaseRappelRig(a);
			return false;
		}

		const harnessOffset = 14.5 * a.scale;

		// Helper to land cleanly onto a lower ledge and whip-release the climbing line
		const landOnLedge = (ledge: WorldLedge): void => {
			a.x = Math.max(ledge.left + 6, Math.min(ledge.right - 6, a.x));
			a.y = ledge.y;
			a.vx = 0;
			a.vy = 0;
			a.locoState = 'grounded';
			a.currentLedgeId = ledge.id;
			a.currentLedgeY = ledge.y;
			a.currentLedgeMaterial = ledge.material;
			a.heightOffSurface = 0;
			a.landingSquash = 0.36;
			a.isWalking = false;
			a.isScrubbing = false;
			a.isMopping = false;
			this.callbacks?.onLandingThud?.(220);
			this.releaseRappelRig(a);
		};

		// Decide desired harness target based on current rappelMode
		let desiredHarnessX = rig.anchor.x;
		let desiredHarnessY = rig.anchor.y + 40;
		let destLedge: WorldLedge | null = null;

		if (a.rappelMode === 'descend_to_ledge') {
			destLedge =
				this.worldGravity.getLedgeById(a.rappelTargetLedgeId) ??
				this.worldGravity.findLedgeBelow(a.x, a.y - 4, 900) ??
				this.worldGravity.getFloorLedge();
			const clampedLandX = Math.max(destLedge.left + 10, Math.min(destLedge.right - 10, targetX));
			// Clamp horizontal pull while descending so the rope stays natural and vertical
			desiredHarnessX =
				rig.anchor.x + Math.max(-RAPPEL_SWING_REACH_X, Math.min(RAPPEL_SWING_REACH_X, clampedLandX - rig.anchor.x));
			desiredHarnessY = Math.max(rig.anchor.y + 12, destLedge.y - harnessOffset + 4);
		} else if (a.rappelMode === 'ascend_to_anchor') {
			if (rig.state !== 'ascending' && rig.state !== 'anchoring') {
				rig.beginAscend();
			}
			desiredHarnessX = rig.anchor.x;
			desiredHarnessY = rig.anchor.y + 10;
		} else {
			// 'mid_wall_work': check if target is still cleanly reachable on this rope!
			const horizFromAnchor = Math.abs(targetX - rig.anchor.x);
			const targetAboveAnchor = targetY < rig.anchor.y + 6;

			if (targetAboveAnchor) {
				// Target or return home is back up on the anchor ledge -> smoothly jumar/ascend up the line!
				a.rappelMode = 'ascend_to_anchor';
				rig.beginAscend();
				desiredHarnessX = rig.anchor.x;
				desiredHarnessY = rig.anchor.y + 10;
			} else if (!allowReachWork || horizFromAnchor > RAPPEL_SWING_REACH_X + 8) {
				// Next target is far laterally or we're heading home below -> rappel down to the ledge below & release!
				const below = this.worldGravity.findLedgeBelow(a.x, a.y - 4, 900);
				if (below && (targetY >= a.y - 24 || !allowReachWork)) {
					a.rappelMode = 'descend_to_ledge';
					a.rappelTargetLedgeId = below.id;
					destLedge = below;
					desiredHarnessX = rig.anchor.x + Math.max(-55, Math.min(55, targetX - rig.anchor.x));
					desiredHarnessY = Math.max(rig.anchor.y + 12, below.y - harnessOffset + 4);
				} else {
					a.rappelMode = 'ascend_to_anchor';
					rig.beginAscend();
					desiredHarnessX = rig.anchor.x;
					desiredHarnessY = rig.anchor.y + 10;
				}
			} else {
				// Target is below anchor & within lateral pendulum swing reach -> kick off wall and swing to it!
				const approachDir = Math.abs(targetX - a.x) > 5 ? (targetX >= a.x ? 1 : -1) : a.facing;
				if (Math.abs(targetX - a.x) > 6) {
					a.facing = approachDir;
				}
				desiredHarnessX = targetX - a.facing * 8.5 * a.scale;
				desiredHarnessY = Math.max(rig.anchor.y + 10, targetY - 1.5 * a.scale);

				// Subtle rhythmic lateral reaction impulse while scrubbing/mopping on the rope
				if (a.isScrubbing || a.isMopping) {
					rig.applyImpulse(Math.cos(a.scrubPhase) * 18 * dt * 60 * 0.25, 0, false);
				}
			}
		}

		// Step Verlet climbing line & pendulum physics
		const stepRes = rig.step(dt, desiredHarnessX, desiredHarnessY, moveSpeed);

		// Sync caretaker world coordinates from the live Verlet harness node
		a.x = stepRes.harnessX;
		a.y = stepRes.harnessY + harnessOffset;
		a.isWalking = false;

		// Rhythmic boot-bracing wall-step cadence while paying out or reeling in line
		const vertRate = Math.max(stepRes.payoutSpeed, stepRes.reelSpeed);
		if (vertRate > 24) {
			a.rappelStepPhase += dt * Math.min(18, vertRate * 0.068);
		}
		if (stepRes.payoutSpeed > 45) {
			this.callbacks?.onRopeZip?.(Math.min(1, stepRes.payoutSpeed / 280));
		}

		// Update heightOffSurface for shadow & spatial awareness
		const surfaceBelow = this.worldGravity.findLedgeBelow(a.x, a.y - 2, 380);
		a.heightOffSurface = surfaceBelow ? Math.max(0, surfaceBelow.y - a.y) : 140;

		// Check completion for 'descend_to_ledge'
		if (a.rappelMode === 'descend_to_ledge' && destLedge && rig.state !== 'anchoring') {
			if (a.y >= destLedge.y - 2 || (Math.abs(destLedge.y - a.y) <= 6 && stepRes.payoutSpeed < 10)) {
				landOnLedge(destLedge);
				return false;
			}
		}

		// Check completion for 'ascend_to_anchor'
		if (a.rappelMode === 'ascend_to_anchor' && rig.state !== 'anchoring') {
			if (rig.ropeLength <= 18 || a.y <= rig.anchor.y + harnessOffset + 8) {
				const anchorLedge =
					(rig.anchor.ledgeId ? this.worldGravity.getLedgeById(rig.anchor.ledgeId) : null) ??
					this.worldGravity.findNearestLedgeAt(rig.anchor.x, rig.anchor.y, 32);
				if (anchorLedge) {
					a.x = Math.max(anchorLedge.left + 6, Math.min(anchorLedge.right - 6, rig.anchor.x));
					a.y = anchorLedge.y;
					a.locoState = 'grounded';
					a.currentLedgeId = anchorLedge.id;
					a.currentLedgeY = anchorLedge.y;
					a.currentLedgeMaterial = anchorLedge.material;
					a.heightOffSurface = 0;
					this.releaseRappelRig(a);
					return false;
				}
				// Anchored to wall nail without a direct ledge -> release & route cleanly
				this.releaseRappelRig(a);
				this.enterAirborne(a, 0, -60, null, null);
				return false;
			}
		}

		// Check arrival for 'mid_wall_work'
		if (a.rappelMode === 'mid_wall_work' && rig.state !== 'anchoring' && allowReachWork) {
			// If our boots touch a walkable ledge that can comfortably reach the work target, land & recoil!
			const belowReach = this.worldGravity.findBestLedgeForTarget(
				targetX,
				targetY,
				MAX_REACH_UP,
				MAX_REACH_DOWN
			);
			if (
				belowReach &&
				belowReach.canReach &&
				belowReach.ledge.id !== rig.anchor.ledgeId &&
				Math.abs(belowReach.ledge.y - a.y) <= 10 &&
				a.x >= belowReach.ledge.left - 4 &&
				a.x <= belowReach.ledge.right + 4
			) {
				landOnLedge(belowReach.ledge);
				a.locoState = 'ledge_working';
				a.hasActiveReachTarget = true;
				a.reachTargetX = targetX;
				a.reachTargetY = targetY;
				a.reachOffsetY = targetY - a.y;
				return Math.abs(belowReach.standX - a.x) <= 18;
			}

			const handDist = Math.hypot(targetX - a.x, targetY - (a.y - 13.5 * a.scale));
			if (handDist <= 23) {
				a.hasActiveReachTarget = true;
				a.reachTargetX = targetX;
				a.reachTargetY = targetY;
				a.reachOffsetY = targetY - a.y;
				if (Math.abs(targetX - a.x) > 4) {
					a.facing = targetX >= a.x ? 1 : -1;
				}
				return true;
			}
		}

		return false;
	}

	/**
	 * PHASE 4 PORTABLE ARCHIVAL BEECHWOOD STUDIO LADDER CLIMBING
	 * ----------------------------------------------------------
	 * Plants a physical miniature wooden extension ladder on `baseLedge`, telescopes
	 * it smoothly onto the vertical gallery wall, and transitions the caretaker into
	 * rung-by-rung 4-limb climbing IK (`'climbing_ladder'`).
	 */
	private startLadderClimb(
		a: CaretakerAgent,
		baseLedge: WorldLedge,
		targetX: number,
		topY: number,
		mode: LadderMode,
		targetLedgeId: string | null
	): void {
		if (a.rappelRig) {
			this.releaseRappelRig(a);
		}
		if (a.ladderRig) {
			this.releaseLadderRig(a, 'base');
		}

		const docW = Math.max(320, document.documentElement.clientWidth || window.innerWidth);
		const pad = Math.min(10, Math.max(4, (baseLedge.right - baseLedge.left) * 0.12));
		const minBaseX = Math.max(18, baseLedge.left + pad);
		const maxBaseX = Math.min(docW - 18, baseLedge.right - pad);

		// Choose lean direction so the ladder leans naturally toward targetX without clipping viewport edges
		let leanDir: -1 | 1 = targetX >= a.x ? 1 : -1;
		if (a.x < 48) leanDir = 1;
		else if (a.x > docW - 48) leanDir = -1;

		// Offset base slightly back from targetX so the leaning top rails land cleanly right beside targetX
		const estRise = Math.max(40, Math.min(LADDER_MAX_LENGTH - 12, baseLedge.y - topY));
		const leanRun = Math.min(30, estRise * 0.216);
		const idealBaseX = targetX - leanDir * leanRun * 0.72;
		const baseX = Math.max(minBaseX, Math.min(maxBaseX, idealBaseX));

		a.ladderRig = new LadderRig({
			baseX,
			baseY: baseLedge.y,
			topY,
			leanDir,
			baseLedgeId: baseLedge.id,
			targetLedgeId,
			scale: a.scale,
		});
		a.ladderMode = mode;
		a.ladderTargetLedgeId = targetLedgeId;
		a.ladderHeightFrac = 0;
		a.ladderClimbPhase = 0;
		a.ladderLastRungStep = 0;
		a.ladderTimer = 0;
		a.ladderCarryTimer = 0;
		a.locoState = 'climbing_ladder';
		a.x = baseX;
		a.y = baseLedge.y;
		a.facing = leanDir;
		a.currentLedgeId = baseLedge.id;
		a.currentLedgeY = baseLedge.y;
		a.currentLedgeMaterial = baseLedge.material;
		a.ridingCrayonId = null;
		a.transitPlan = null;
		a.isWalking = false;
		a.isScrubbing = false;
		a.isMopping = false;
		a.hasActiveReachTarget = false;
		a.heightOffSurface = 0;
		this.callbacks?.onLadderPlant?.();
	}

	/**
	 * Smoothly fold & retract the active wooden studio ladder onto the caretaker's shoulder
	 * (handing the 0.20s retraction animation off to `foldingLadders` so zero orphaned ladders ever remain).
	 */
	private releaseLadderRig(a: CaretakerAgent, foldAnchor: 'base' | 'top' = 'base'): void {
		const rig = a.ladderRig;
		if (!rig) return;
		rig.beginFolding(foldAnchor);
		this.foldingLadders.push({ rig });
		a.ladderRig = null;
		a.ladderMode = null;
		a.ladderTargetLedgeId = null;
		a.ladderTimer = 0;
		a.ladderCarryTimer = 1.35;
		this.callbacks?.onLadderFold?.();
	}

	/**
	 * If a target ledge is taller than a single extension ladder span, find the highest reachable
	 * intermediate ledge above `fromLedge` so caretakers climb cleanly in multi-stage ladder hops.
	 */
	private findIntermediateUpLedge(
		fromLedge: WorldLedge,
		destLedge: WorldLedge,
		targetX: number
	): WorldLedge | null {
		const maxClimbRise = LADDER_MAX_LENGTH * 0.92;
		let best: WorldLedge | null = null;
		let bestScore = Infinity;

		for (const l of this.worldGravity.getLedges()) {
			if (l.id === fromLedge.id || l.id === destLedge.id) continue;
			const rise = fromLedge.y - l.y;
			if (rise < 36 || rise > maxClimbRise) continue;
			if (l.y <= destLedge.y + 8) continue;

			const overlapL = Math.max(fromLedge.left, l.left);
			const overlapR = Math.min(fromLedge.right, l.right);
			const horizGap =
				overlapR >= overlapL
					? 0
					: Math.min(Math.abs(fromLedge.right - l.left), Math.abs(l.right - fromLedge.left));
			if (horizGap > 140) continue;

			const distToDestY = l.y - destLedge.y;
			const distToTargetX = Math.abs(Math.max(l.left, Math.min(l.right, targetX)) - targetX);
			const score = distToDestY * 0.8 + horizGap * 1.3 + distToTargetX * 0.5;
			if (score < bestScore) {
				bestScore = score;
				best = l;
			}
		}

		return best;
	}

	/**
	 * Step an active Phase 4 wooden ladder climb:
	 * - Plants & telescopes the beechwood ladder onto the vertical wall (`'planting'`)
	 * - Climbs rung-by-rung with creak foley & subtle wood flex (`'climb_to_ledge'` / `'mid_wall_work'` / `'climb_down'`)
	 * - Supports leaning out from top rungs to scrub strokes/drips/wet patches/crooked words within ~55px
	 * - Steps cleanly off onto an upper ledge or climbs briskly down & folds onto shoulder with zero orphans.
	 */
	private stepLadderState(
		a: CaretakerAgent,
		targetX: number,
		targetY: number,
		dt: number,
		moveSpeed: number,
		allowReachWork: boolean
	): boolean {
		const rig = a.ladderRig;
		if (!rig) {
			a.locoState = 'airborne';
			a.vx = 0;
			a.vy = 0;
			return false;
		}

		a.ladderTimer += dt;

		// Keep dynamic base ledges (`viewport_floor`, `header_lip`) synced on scroll
		if (rig.baseLedgeId) {
			const baseLedge = this.worldGravity.getLedgeById(rig.baseLedgeId);
			if (baseLedge) {
				const clampedBaseX = Math.max(baseLedge.left + 8, Math.min(baseLedge.right - 8, rig.baseX));
				rig.updateBasePosition(clampedBaseX, baseLedge.y);
			}
		}

		rig.step(dt);

		// Helper to step cleanly off onto a walkable ledge and fold the ladder
		const stepOntoLedge = (ledge: WorldLedge, foldAnchor: 'base' | 'top'): void => {
			const exitX = foldAnchor === 'top' ? rig.topX : rig.baseX;
			a.x = Math.max(ledge.left + 6, Math.min(ledge.right - 6, exitX));
			a.y = ledge.y;
			a.vx = 0;
			a.vy = 0;
			a.locoState = 'grounded';
			a.currentLedgeId = ledge.id;
			a.currentLedgeY = ledge.y;
			a.currentLedgeMaterial = ledge.material;
			a.heightOffSurface = 0;
			a.landingSquash = foldAnchor === 'base' ? 0.14 : 0.18;
			a.isWalking = false;
			a.isScrubbing = false;
			a.isMopping = false;
			this.releaseLadderRig(a, foldAnchor);
		};

		// Safety failsafe so no caretaker can EVER stall on a ladder under extreme resize/scroll
		if (a.ladderTimer > 5.0) {
			const fallbackLedge =
				(rig.targetLedgeId ? this.worldGravity.getLedgeById(rig.targetLedgeId) : null) ??
				(rig.baseLedgeId ? this.worldGravity.getLedgeById(rig.baseLedgeId) : null) ??
				this.worldGravity.getFloorLedge();
			stepOntoLedge(fallbackLedge, 'base');
			return false;
		}

		// Planting phase (0.22s): caretaker plants rubber feet & telescopes rails onto the wall
		if (rig.state === 'planting') {
			a.x = rig.baseX;
			a.y = rig.baseY;
			a.facing = rig.leanDir;
			a.heightOffSurface = 0;
			a.isWalking = false;
			a.isScrubbing = false;
			a.isMopping = false;
			return false;
		}

		// Determine desired climb height fraction based on active LadderMode
		let desiredFrac = a.ladderHeightFrac;
		let destLedge: WorldLedge | null = null;
		let climbSpeed = Math.max(158, moveSpeed * 0.72);

		if (a.ladderMode === 'climb_to_ledge') {
			destLedge = this.worldGravity.getLedgeById(a.ladderTargetLedgeId);
			if (!destLedge) {
				a.ladderMode = 'climb_down';
				desiredFrac = 0;
			} else {
				rig.setTargetTopY(destLedge.y - 4);
				desiredFrac = rig.getHeightFracForY(destLedge.y);
			}
		} else if (a.ladderMode === 'climb_down') {
			desiredFrac = 0;
			climbSpeed = Math.max(195, moveSpeed * 0.88);
		} else {
			// 'mid_wall_work': check if target stays inside this ladder's vertical corridor (~55px horizontal reach)
			const clampedTargetFrac = rig.getHeightFracForY(targetY + 14 * a.scale);
			const ladderPtAtTarget = rig.getPointAlongLadder(clampedTargetFrac);
			const horizFromLadder = Math.abs(targetX - ladderPtAtTarget.x);
			const targetBelowBase = targetY > rig.baseY - 6;
			const targetTooHigh = rig.baseY - (targetY - 18) > LADDER_MAX_LENGTH + 20;

			if (!allowReachWork || horizFromLadder > LADDER_HORIZ_REACH_X + 8 || targetBelowBase || targetTooHigh) {
				a.ladderMode = 'climb_down';
				desiredFrac = 0;
				climbSpeed = Math.max(195, moveSpeed * 0.88);
			} else {
				// Smoothly telescope taller if mid-wall stroke/drip continues upward
				if (targetY - 18 < rig.topY + 4 && rig.baseY - (targetY - 18) <= LADDER_MAX_LENGTH) {
					rig.setTargetTopY(targetY - 18);
				}
				const desiredFootY = Math.min(rig.baseY - 4, targetY + 14.5 * a.scale);
				desiredFrac = rig.getHeightFracForY(desiredFootY);
			}
		}

		// Pause climbing briefly while bracing from a Wash water splash
		const braceScale = rig.splashBraceTimer > 0.12 ? 0.25 : 1.0;
		const fracDiff = desiredFrac - a.ladderHeightFrac;
		const ladderLen = Math.max(36, rig.currentLength);
		const maxFracStep = (climbSpeed * braceScale * dt) / ladderLen;

		if (Math.abs(fracDiff) > 0.004) {
			const stepFrac = Math.sign(fracDiff) * Math.min(Math.abs(fracDiff), maxFracStep);
			a.ladderHeightFrac = Math.max(0, Math.min(1, a.ladderHeightFrac + stepFrac));
			const movedPx = Math.abs(stepFrac) * ladderLen;
			a.ladderClimbPhase += (movedPx / LADDER_RUNG_SPACING) * Math.PI * (stepFrac >= 0 ? 1 : -1);

			const rungStep = Math.floor(Math.abs(a.ladderClimbPhase) / Math.PI);
			if (rungStep !== a.ladderLastRungStep) {
				a.ladderLastRungStep = rungStep;
				this.callbacks?.onLadderCreak?.();
				rig.applyFlexImpulse(rig.leanDir * (stepFrac >= 0 ? 4.8 : -3.8), false);
			}
		}

		// Sync caretaker world position onto the live flexing wooden ladder!
		const pos = rig.getPointAlongLadder(a.ladderHeightFrac);
		a.x = pos.x;
		a.y = pos.y;
		a.isWalking = false;
		a.heightOffSurface = Math.max(0, rig.baseY - a.y);

		// Check completion for 'climb_to_ledge'
		if (a.ladderMode === 'climb_to_ledge' && destLedge) {
			if (a.ladderHeightFrac >= desiredFrac - 0.035 || a.y <= destLedge.y + 5) {
				stepOntoLedge(destLedge, 'top');
				return false;
			}
			a.facing = rig.leanDir;
			return false;
		}

		// Check completion for 'climb_down'
		if (a.ladderMode === 'climb_down') {
			if (a.ladderHeightFrac <= 0.035) {
				const baseLedge =
					(rig.baseLedgeId ? this.worldGravity.getLedgeById(rig.baseLedgeId) : null) ??
					this.worldGravity.findNearestLedgeAt(rig.baseX, rig.baseY, 32) ??
					this.worldGravity.getFloorLedge();
				stepOntoLedge(baseLedge, 'base');
				return false;
			}
			a.facing = rig.leanDir;
			return false;
		}

		// Check arrival for 'mid_wall_work'
		if (a.ladderMode === 'mid_wall_work' && allowReachWork) {
			const vertErr = Math.abs(a.ladderHeightFrac - desiredFrac) * ladderLen;
			const horizErr = Math.abs(targetX - a.x);
			if (vertErr <= 11 && horizErr <= LADDER_HORIZ_REACH_X + 6) {
				a.hasActiveReachTarget = true;
				a.reachTargetX = targetX;
				a.reachTargetY = targetY;
				a.reachOffsetY = targetY - a.y;
				if (Math.abs(targetX - a.x) > 4) {
					a.facing = targetX >= a.x ? 1 : -1;
				}
				if (a.isScrubbing || a.isMopping) {
					rig.applyFlexImpulse(Math.cos(a.scrubPhase) * 1.9 * dt * 60 * 0.22, false);
				}
				return true;
			}
			a.facing = rig.leanDir;
		}

		return false;
	}

	private planVerticalTransit(
		a: CaretakerAgent,
		targetX: number,
		targetY: number,
		direction: VerticalTransitDirection,
		targetLedgeId: string | null,
		midWallWork: boolean,
		allowLedgeSnap = true
	): void {
		// Phase 3: Route downward vertical transit into real-physics Verlet Rappelling!
		if (direction === 'down' && allowLedgeSnap) {
			const fromLedge = this.worldGravity.getLedgeById(a.currentLedgeId);
			const anchor = this.worldGravity.findBestRappelAnchor(targetX, a.y, fromLedge);
			const mode: RappelMode = targetLedgeId ? 'descend_to_ledge' : 'mid_wall_work';
			this.startRappel(a, anchor, mode, targetLedgeId, targetX);
			return;
		}

		// Phase 4: Route upward vertical transit into Portable Archival Wooden Studio Ladders!
		if (direction === 'up' && allowLedgeSnap) {
			const fromLedge =
				this.worldGravity.getLedgeById(a.currentLedgeId) ??
				this.worldGravity.findNearestLedgeAt(a.x, a.y, 24);
			if (fromLedge) {
				const mode: LadderMode = targetLedgeId ? 'climb_to_ledge' : 'mid_wall_work';
				const topY = targetLedgeId ? targetY - 4 : targetY - 18;
				this.startLadderClimb(a, fromLedge, targetX, topY, mode, targetLedgeId);
				return;
			}
		}

		const originLedgeId = a.currentLedgeId;
		a.locoState = 'wall_transit';
		a.currentLedgeId = null;
		a.ridingCrayonId = null;
		a.transitPlan = {
			direction,
			targetX,
			targetY,
			targetLedgeId,
			originLedgeId,
			allowLedgeSnap,
			climbPhase: a.stridePhase,
			midWallWork,
		};
	}

	/**
	 * Step the temporary Phase 2 wall-brace vertical transit slot.
	 * Moves orthogonally/cleanly without sloppy diagonal zero-G floating, and hands back
	 * to real gravity the instant a target ledge is reached or mid-wall work completes.
	 */
	private stepWallTransit(
		a: CaretakerAgent,
		workTargetX: number,
		workTargetY: number,
		footGoalX: number,
		footGoalY: number,
		dt: number,
		speed: number,
		allowReachWork: boolean
	): boolean {
		const plan = a.transitPlan;
		if (!plan) {
			a.locoState = 'airborne';
			a.vy = 0;
			a.vx = 0;
			return false;
		}

		// If we are transiting to reach a specific destination ledge, check if we arrived on it!
		if (plan.targetLedgeId) {
			const destLedge = this.worldGravity.getLedgeById(plan.targetLedgeId);
			if (destLedge) {
				plan.targetY = destLedge.y;
				plan.targetX = Math.max(destLedge.left + 8, Math.min(destLedge.right - 8, plan.targetX));
			}
		} else if (plan.midWallWork) {
			// Dynamically track live moving target while mid-wall scrubbing/tracing
			plan.targetX = footGoalX;
			plan.targetY = footGoalY;
		}

		const dx = plan.targetX - a.x;
		const dy = plan.targetY - a.y;
		const dist = Math.hypot(dx, dy);

		// If we were transiting to a ledge and arrived, snap firmly grounded!
		if (plan.targetLedgeId && dist <= 12) {
			const destLedge = this.worldGravity.getLedgeById(plan.targetLedgeId);
			if (destLedge) {
				a.x = Math.max(destLedge.left + 6, Math.min(destLedge.right - 6, plan.targetX));
				a.y = destLedge.y;
				a.locoState = 'grounded';
				a.currentLedgeId = destLedge.id;
				a.currentLedgeY = destLedge.y;
				a.currentLedgeMaterial = destLedge.material;
				a.heightOffSurface = 0;
				a.transitPlan = null;
				return false;
			}
		}

		// If a DIFFERENT walkable ledge can physically reach the ACTUAL work target (workTargetY, not footGoalY!)
		// and sits right by our feet, snap cleanly onto it! Never snap back onto `originLedgeId`.
		if (plan.midWallWork && plan.allowLedgeSnap && allowReachWork) {
			const near = this.worldGravity.findBestLedgeForTarget(workTargetX, workTargetY, MAX_REACH_UP, MAX_REACH_DOWN);
			if (
				near &&
				near.canReach &&
				near.ledge.id !== plan.originLedgeId &&
				Math.abs(near.ledge.y - a.y) <= 14 &&
				a.x >= near.ledge.left - 4 &&
				a.x <= near.ledge.right + 4
			) {
				a.y = near.ledge.y;
				a.x = Math.max(near.ledge.left + 6, Math.min(near.ledge.right - 6, a.x));
				a.locoState = 'ledge_working';
				a.currentLedgeId = near.ledge.id;
				a.currentLedgeY = near.ledge.y;
				a.currentLedgeMaterial = near.ledge.material;
				a.heightOffSurface = 0;
				a.transitPlan = null;
				return Math.abs(near.standX - a.x) <= 16;
			}
		}

		// Mid-wall arrival check
		if (plan.midWallWork && dist <= 12) {
			a.x = plan.targetX;
			a.y = plan.targetY;
			a.isWalking = false;
			const surfaceBelow = this.worldGravity.findLedgeBelow(a.x, a.y - 2, 340);
			a.heightOffSurface = surfaceBelow ? Math.max(0, surfaceBelow.y - a.y) : 140;
			return true;
		}

		// Orthogonal wall-brace locomotion: climb/descend vertically first when going up/down,
		// so transit never looks like casual diagonal zero-G spider floating!
		const climbSpeed = Math.max(205, speed * 0.96);
		const step = Math.min(dist, climbSpeed * dt);
		let moveX = 0;
		let moveY = 0;

		if (plan.direction === 'up' || plan.direction === 'down') {
			if (Math.abs(dy) > 8) {
				moveY = Math.sign(dy) * Math.min(Math.abs(dy), step);
				const rem = step - Math.abs(moveY);
				if (rem > 0.1 && Math.abs(dx) > 1) {
					moveX = Math.sign(dx) * Math.min(Math.abs(dx), rem);
				}
			} else if (Math.abs(dx) > 0.5) {
				moveX = Math.sign(dx) * Math.min(Math.abs(dx), step);
			}
		} else if (dist > 0.5) {
			moveX = (dx / dist) * step;
			moveY = (dy / dist) * step;
		}

		a.x += moveX;
		a.y += moveY;
		if (Math.abs(moveX) > 1.2) {
			a.facing = moveX >= 0 ? 1 : -1;
		}
		a.isWalking = step > 0.5;
		a.stridePhase += dt * 13.5;
		plan.climbPhase += dt * 13.5;

		const surfaceBelow = this.worldGravity.findLedgeBelow(a.x, a.y - 2, 340);
		a.heightOffSurface = surfaceBelow ? Math.max(0, surfaceBelow.y - a.y) : 140;

		return plan.midWallWork && Math.hypot(plan.targetX - a.x, plan.targetY - a.y) <= 13;
	}

	/**
	 * Release a caretaker from mid-wall transit back into real vertical gravity whenever
	 * their mid-wall task finishes and they have open air beneath them.
	 */
	private dropToNearestLedgeIfFloating(a: CaretakerAgent, biasX?: number): boolean {
		if (a.locoState !== 'wall_transit') return false;
		const below = this.worldGravity.findLedgeBelow(a.x, a.y - 2, 650);
		if (!below) return false;
		if (below.y - a.y <= 14) {
			a.y = below.y;
			a.locoState = 'grounded';
			a.currentLedgeId = below.id;
			a.currentLedgeY = below.y;
			a.currentLedgeMaterial = below.material;
			a.heightOffSurface = 0;
			a.transitPlan = null;
			return true;
		}
		const targetX = biasX !== undefined ? Math.max(below.left + 8, Math.min(below.right - 8, biasX)) : a.x;
		const clampedLandX = a.x + Math.max(-95, Math.min(95, targetX - a.x));
		const safeLandX = Math.max(below.left + 8, Math.min(below.right - 8, clampedLandX));
		this.initiateBallisticJump(a, safeLandX, below.y, below.id, null, 0, 4);
		return true;
	}

	/**
	 * Core gravity-grounded navigator: guides `a` strictly via walkable horizontal ledges,
	 * ballistic ledge-to-ledge drops, crayon hops, and the isolated Phase 3/4 vertical-transit
	 * adapter to reach `(targetX, targetY)`.
	 *
	 * Returns `true` when `a` is physically in working position to act on `(targetX, targetY)`.
	 */
	private navigateToWorkTarget(
		a: CaretakerAgent,
		targetX: number,
		targetY: number,
		dt: number,
		moveSpeed: number,
		allowReachWork: boolean,
		waypointKey: string
	): boolean {
		// Track real distance progress so no oscillation or layout edge case can EVER stall an agent!
		const curDistToTarget = Math.hypot(targetX - a.x, targetY - a.y);
		if (a.lastWaypointKey !== waypointKey) {
			a.lastWaypointKey = waypointKey;
			a.waypointTimer = 0;
			a.bestWaypointDist = curDistToTarget;
			a.noProgressTimer = 0;
		} else {
			a.waypointTimer += dt;
			if (curDistToTarget < a.bestWaypointDist - 8) {
				a.bestWaypointDist = curDistToTarget;
				a.noProgressTimer = 0;
			} else {
				a.noProgressTimer += dt;
			}
		}

		// 1. Complete active ballistic jump / anticipation crouch first
		if (this.stepBallisticState(a, dt)) {
			return false;
		}

		// 1b. Complete or update active Phase 3 Verlet Rappel
		if (a.locoState === 'rappelling') {
			return this.stepRappelState(a, targetX, targetY, dt, moveSpeed, allowReachWork);
		}

		// 1c. Complete or update active Phase 4 Wooden Studio Ladder Climb
		if (a.locoState === 'climbing_ladder') {
			return this.stepLadderState(a, targetX, targetY, dt, moveSpeed, allowReachWork);
		}

		// Tight progress failsafe: if genuinely stuck with zero distance progress for > 2.4s (or > 5.5s total),
		// immediately switch to direct wall transit instead of pacing or looping.
		const maxWaypointSec = allowReachWork ? 5.5 : 6.5;
		const stalled = a.noProgressTimer > 2.4 || a.waypointTimer > maxWaypointSec;
		if (stalled && !(a.locoState === 'wall_transit' && a.transitPlan && !a.transitPlan.allowLedgeSnap)) {
			if (a.rappelRig) {
				this.releaseRappelRig(a);
			}
			if (a.ladderRig) {
				this.releaseLadderRig(a, 'base');
			}
			const approachDir = targetX >= a.x ? 1 : -1;
			const dir: VerticalTransitDirection =
				targetY > a.y + 8 ? 'down' : targetY < a.y - 8 ? 'up' : 'lateral';
			this.planVerticalTransit(
				a,
				allowReachWork ? targetX - approachDir * 9 : targetX,
				allowReachWork ? targetY + 13 : targetY,
				dir,
				null,
				true,
				false
			);
		}

		// 2. Complete or update active Phase 3/4 vertical transit
		if (a.locoState === 'wall_transit') {
			const approachDir = Math.abs(targetX - a.x) > 4 ? (targetX >= a.x ? 1 : -1) : a.facing;
			const desiredFootX = allowReachWork ? targetX - approachDir * 9 : targetX;
			const desiredFootY = allowReachWork ? targetY + 13 : targetY;
			const reached = this.stepWallTransit(
				a,
				targetX,
				targetY,
				desiredFootX,
				desiredFootY,
				dt,
				moveSpeed,
				allowReachWork
			);
			if (reached && allowReachWork) {
				a.hasActiveReachTarget = true;
				a.reachTargetX = targetX;
				a.reachTargetY = targetY;
				a.reachOffsetY = targetY - a.y;
			}
			return reached;
		}

		// 3. Grounded or ledge_working on a real WorldLedge (or resting floor crayon top)
		const currentLedge = this.syncGroundedLedge(a);
		if (!currentLedge) {
			this.enterAirborne(a, 0, 0, null, null);
			return false;
		}

		// If perched atop a resting floor crayon and target moved horizontally off the crayon, hop cleanly down to floor!
		if (a.ridingCrayonId && (targetX < currentLedge.left - 18 || targetX > currentLedge.right + 18 || targetY < currentLedge.y - MAX_REACH_UP - 6)) {
			const floorLedge = this.worldGravity.getFloorLedge();
			const dir = targetX >= a.x ? 1 : -1;
			const dropLandX = dir > 0 ? currentLedge.right + 14 : currentLedge.left - 14;
			const docW = Math.max(320, document.documentElement.clientWidth || window.innerWidth);
			a.ridingCrayonId = null;
			this.initiateBallisticJump(
				a,
				Math.max(12, Math.min(docW - 12, dropLandX)),
				floorLedge.y,
				'viewport_floor',
				currentLedge.id,
				0.04,
				8
			);
			return false;
		}

		const pad = Math.min(8, (currentLedge.right - currentLedge.left) * 0.12);
		const ledgeMinX = currentLedge.left + pad;
		const ledgeMaxX = currentLedge.right - pad;

		// Helper for grounded horizontal walking along `currentLedge` (with floor crayon awareness!)
		const walkAlongCurrentLedge = (destX: number, walkSpd: number): boolean => {
			const clampedDest = Math.max(ledgeMinX, Math.min(ledgeMaxX, destX));
			const dx = clampedDest - a.x;
			if (Math.abs(dx) <= 4) {
				a.x = clampedDest;
				a.isWalking = false;
				return true;
			}

			if (Math.abs(dx) > 6) {
				a.facing = dx >= 0 ? 1 : -1;
			}

			// Check for resting or rolling floor crayons before stepping forward on the floor!
			if (
				currentLedge.id === 'viewport_floor' &&
				this.maybeHopOverFloorCrayon(a, clampedDest, currentLedge.y)
			) {
				return false;
			}

			const step = Math.min(Math.abs(dx), walkSpd * dt);
			const dir = Math.sign(dx);
			a.x = Math.max(ledgeMinX, Math.min(ledgeMaxX, a.x + dir * step));
			a.y = currentLedge.y;
			a.locoState = 'grounded';
			a.isWalking = true;
			this.advanceStrideAndFootsteps(a, dt * 15.5);
			this.maybeDropDampFootprint(a, dir * step, 0, step);

			// Blot damp paper wake while trotting with linen cloth
			if (a.wardrobe.carryingCloth && this.waterEngine?.hasWater()) {
				const hx = a.x + a.facing * 9;
				const hy = a.y - 10;
				if (a.lastWalkMopX !== null && a.lastWalkMopY !== null && Math.hypot(hx - a.lastWalkMopX, hy - a.lastWalkMopY) < 88) {
					this.waterEngine.mopSegment(a.lastWalkMopX, a.lastWalkMopY, hx, hy, 60);
				} else {
					this.waterEngine.mopAt(hx, hy, 60);
				}
				this.blotFootprintsNear(hx, hy, 48);
				a.lastWalkMopX = hx;
				a.lastWalkMopY = hy;
			}

			return Math.abs(clampedDest - a.x) <= 6;
		};

		// Case A: Can we stand right on `currentLedge` and physically reach `(targetX, targetY)`?
		if (allowReachWork) {
			const verticalDelta = currentLedge.y - targetY; // >0 = above feet, <0 = below lip
			const inVertReach = verticalDelta >= -MAX_REACH_DOWN && verticalDelta <= MAX_REACH_UP;
			const horizGapFromLedge = Math.abs(targetX - Math.max(ledgeMinX, Math.min(ledgeMaxX, targetX)));

			if (inVertReach && horizGapFromLedge <= 26) {
				// Stable approach X without facing-flip oscillation!
				const distToTargetX = Math.abs(targetX - a.x);
				if (distToTargetX <= 16) {
					a.locoState = 'ledge_working';
					a.isWalking = false;
					a.y = currentLedge.y;
					a.reachOffsetY = targetY - a.y;
					a.hasActiveReachTarget = true;
					a.reachTargetX = targetX;
					a.reachTargetY = targetY;
					if (distToTargetX > 4) {
						a.facing = targetX >= a.x ? 1 : -1;
					}
					return true;
				}
				const approachDir = targetX >= a.x ? 1 : -1;
				const standX = Math.max(ledgeMinX, Math.min(ledgeMaxX, targetX - approachDir * 9));
				const arrivedX = walkAlongCurrentLedge(standX, moveSpeed);
				if (arrivedX || Math.abs(a.x - standX) <= 12) {
					a.locoState = 'ledge_working';
					a.y = currentLedge.y;
					a.reachOffsetY = targetY - a.y;
					a.hasActiveReachTarget = true;
					a.reachTargetX = targetX;
					a.reachTargetY = targetY;
					if (Math.abs(targetX - a.x) > 4) {
						a.facing = targetX >= a.x ? 1 : -1;
					}
					return true;
				}
				return false;
			}
		} else {
			// Exact ledge destination (e.g. returning home to a portal lip or margin ledge)
			if (
				Math.abs(currentLedge.y - targetY) <= 14 &&
				targetX >= currentLedge.left - 24 &&
				targetX <= currentLedge.right + 24
			) {
				const arrivedX = walkAlongCurrentLedge(targetX, moveSpeed);
				return arrivedX || Math.abs(a.x - targetX) <= 14;
			}
		}

		// Case B: Find the best walkable ledge for `(targetX, targetY)`
		a.hasActiveReachTarget = false;
		const match = this.worldGravity.findBestLedgeForTarget(
			targetX,
			targetY,
			allowReachWork ? MAX_REACH_UP : 16,
			allowReachWork ? MAX_REACH_DOWN : 16
		);

		const isOscillatingBack =
			match !== null &&
			a.lastExitedLedgeTimer > 0 &&
			match.ledge.id === a.lastExitedLedgeId;

		if (match && match.canReach && match.ledge.id !== currentLedge.id && !isOscillatingBack) {
			const destLedge = match.ledge;
			const dy = destLedge.y - currentLedge.y;

			// B1. GOING DOWN -> Tall drops (dy > 105px) anchor & Verlet rappel; short drops stay nimble hops!
			if (dy > 8) {
				const stepLedge = this.worldGravity.findNextStepDownLedge(currentLedge, match.standX, destLedge.y) ?? destLedge;
				const stepDy = stepLedge.y - currentLedge.y;

				if (stepDy > RAPPEL_DROP_THRESHOLD) {
					const anchor = this.worldGravity.findBestRappelAnchor(match.standX, currentLedge.y, currentLedge);
					const anchorWalkX = Math.max(ledgeMinX, Math.min(ledgeMaxX, anchor.x));
					if (Math.abs(a.x - anchorWalkX) > 10) {
						walkAlongCurrentLedge(anchorWalkX, moveSpeed);
						return false;
					}
					a.lastExitedLedgeId = currentLedge.id;
					a.lastExitedLedgeTimer = 1.25;
					this.startRappel(a, anchor, 'descend_to_ledge', stepLedge.id, match.standX);
					return false;
				}

				const ovL = Math.max(ledgeMinX, stepLedge.left + 8);
				const ovR = Math.min(ledgeMaxX, stepLedge.right - 8);

				let launchX: number;
				let landX: number;
				if (ovL <= ovR) {
					// Direct vertical overlap: walk to aligned spot and hop straight down!
					launchX = Math.max(ovL, Math.min(ovR, match.standX));
					landX = launchX;
				} else {
					// Offset ledge below: walk to the near edge of currentLedge and arc down onto stepLedge
					launchX = stepLedge.left > currentLedge.right ? ledgeMaxX : ledgeMinX;
					landX = Math.max(stepLedge.left + 10, Math.min(stepLedge.right - 10, match.standX));
					// Clamp horizontal arc distance so jump looks physically believable
					const maxHoriz = Math.max(95, Math.min(185, Math.sqrt(Math.max(10, stepLedge.y - currentLedge.y)) * 12));
					if (Math.abs(landX - launchX) > maxHoriz) {
						landX = launchX + Math.sign(landX - launchX) * maxHoriz;
						landX = Math.max(stepLedge.left + 8, Math.min(stepLedge.right - 8, landX));
					}
				}

				if (Math.abs(a.x - launchX) > 10) {
					walkAlongCurrentLedge(launchX, moveSpeed);
					return false;
				}

				a.lastExitedLedgeId = currentLedge.id;
				a.lastExitedLedgeTimer = 1.25;
				this.initiateBallisticJump(a, landX, stepLedge.y, stepLedge.id, currentLedge.id, 0.068, 8);
				return false;
			}

			// B2. ROUGHLY LEVEL ACROSS A GAP (e.g. between 2-column `.lux-instrument` cards) -> Nimble gap leap!
			if (Math.abs(dy) <= 16) {
				const launchX = destLedge.left > currentLedge.right ? ledgeMaxX : ledgeMinX;
				const nearDestX = destLedge.left > currentLedge.right ? destLedge.left + 10 : destLedge.right - 10;
				const gap = Math.abs(nearDestX - launchX);

				if (Math.abs(a.x - launchX) > 10) {
					walkAlongCurrentLedge(launchX, moveSpeed);
					return false;
				}

				if (gap <= MAX_GAP_LEAP_DIST) {
					a.lastExitedLedgeId = currentLedge.id;
					a.lastExitedLedgeTimer = 1.25;
					this.initiateBallisticJump(a, nearDestX, destLedge.y, destLedge.id, currentLedge.id, 0.072, 22);
					return false;
				}

				// Wide gap: drop to a lower connecting ledge if available, else clean transit
				const lower = this.worldGravity.findLedgeBelow(launchX, currentLedge.y + 8, 220, currentLedge.id);
				if (lower) {
					const landX = Math.max(lower.left + 10, Math.min(lower.right - 10, launchX));
					a.lastExitedLedgeId = currentLedge.id;
					a.lastExitedLedgeTimer = 1.25;
					this.initiateBallisticJump(a, landX, lower.y, lower.id, currentLedge.id, 0.068, 8);
					return false;
				}
				this.planVerticalTransit(a, match.standX, destLedge.y, 'lateral', destLedge.id, false);
				return false;
			}

			// B3. GOING UP -> Agile upward hop if within jump height, else short studio ladder (capped at 245px)!
			const upDist = currentLedge.y - destLedge.y;
			const climbDest =
				upDist > LADDER_MAX_LENGTH * 0.92
					? this.findIntermediateUpLedge(currentLedge, destLedge, match.standX)
					: destLedge;
			if (!climbDest) {
				// Too tall for a realistic studio ladder and no intermediate ledge -> transit cleanly
				this.planVerticalTransit(a, match.standX, destLedge.y, 'up', destLedge.id, false, false);
				return false;
			}
			const climbUpDist = currentLedge.y - climbDest.y;
			const landX = Math.max(climbDest.left + 8, Math.min(climbDest.right - 8, match.standX));
			const alignX = Math.max(ledgeMinX, Math.min(ledgeMaxX, landX));

			if (climbUpDist > MAX_UPWARD_HOP_HEIGHT || Math.abs(landX - alignX) > 110) {
				a.ladderCarryTimer = Math.max(a.ladderCarryTimer, 0.35);
			}

			if (Math.abs(a.x - alignX) > 12) {
				walkAlongCurrentLedge(alignX, moveSpeed);
				return false;
			}

			if (climbUpDist <= MAX_UPWARD_HOP_HEIGHT && Math.abs(landX - a.x) <= 110) {
				a.lastExitedLedgeId = currentLedge.id;
				a.lastExitedLedgeTimer = 1.25;
				this.initiateBallisticJump(a, landX, climbDest.y, climbDest.id, currentLedge.id, 0.078, climbUpDist + 14);
				return false;
			}

			a.lastExitedLedgeId = currentLedge.id;
			a.lastExitedLedgeTimer = 1.25;
			this.startLadderClimb(a, currentLedge, landX, climbDest.y - 4, 'climb_to_ledge', climbDest.id);
			return false;
		}

		// Case C: Target sits in blank mid-wall space beyond reach of any walkable ledge!
		// Maximize real ledge walking & ledge-to-ledge gravity drops first, then invoke the Phase 3/4 adapter.
		if (targetY > currentLedge.y + MAX_REACH_DOWN) {
			// Can we step down to an intermediate ledge that brings us closer to targetY first?
			const stepLedge = this.worldGravity.findNextStepDownLedge(currentLedge, targetX, targetY);
			if (stepLedge && stepLedge.y > currentLedge.y + 12 && stepLedge.y < targetY - MAX_REACH_DOWN) {
				const stepDy = stepLedge.y - currentLedge.y;
				if (stepDy > RAPPEL_DROP_THRESHOLD) {
					const anchor = this.worldGravity.findBestRappelAnchor(targetX, currentLedge.y, currentLedge);
					const anchorWalkX = Math.max(ledgeMinX, Math.min(ledgeMaxX, anchor.x));
					if (Math.abs(a.x - anchorWalkX) > 10) {
						walkAlongCurrentLedge(anchorWalkX, moveSpeed);
						return false;
					}
					this.startRappel(a, anchor, 'descend_to_ledge', stepLedge.id, targetX);
					return false;
				}
				const ovL = Math.max(ledgeMinX, stepLedge.left + 8);
				const ovR = Math.min(ledgeMaxX, stepLedge.right - 8);
				const launchX =
					ovL <= ovR
						? Math.max(ovL, Math.min(ovR, targetX))
						: stepLedge.left > currentLedge.right
							? ledgeMaxX
							: ledgeMinX;
				if (Math.abs(a.x - launchX) > 10) {
					walkAlongCurrentLedge(launchX, moveSpeed);
					return false;
				}
				const landX = Math.max(stepLedge.left + 8, Math.min(stepLedge.right - 8, targetX));
				const clampedLandX = launchX + Math.max(-145, Math.min(145, landX - launchX));
				this.initiateBallisticJump(
					a,
					Math.max(stepLedge.left + 8, Math.min(stepLedge.right - 8, clampedLandX)),
					stepLedge.y,
					stepLedge.id,
					currentLedge.id,
					0.068,
					8
				);
				return false;
			}

			// Walk directly above the mid-wall mark along currentLedge, then anchor & Verlet Rappel down!
			const anchor = this.worldGravity.findBestRappelAnchor(targetX, currentLedge.y, currentLedge);
			const alignX = Math.max(ledgeMinX, Math.min(ledgeMaxX, anchor.x));
			if (Math.abs(a.x - alignX) > 12) {
				walkAlongCurrentLedge(alignX, moveSpeed);
				return false;
			}
			this.startRappel(a, anchor, 'mid_wall_work', null, targetX);
			return false;
		}

		// Target is above currentLedge beyond reach -> carry ladder underneath, plant & climb up!
		const isAboveReach = targetY < currentLedge.y - MAX_REACH_UP;
		const alignX = Math.max(ledgeMinX, Math.min(ledgeMaxX, targetX));

		// If currentLedge does not extend underneath targetX (e.g. narrow photo lip vs margin stroke),
		// drop or rappel down to a wider ledge below (such as the viewport floor) so we can plant a ladder directly underneath!
		if (isAboveReach && Math.abs(targetX - alignX) > LADDER_HORIZ_REACH_X) {
			const lowerLedge = this.worldGravity.findLedgeBelow(alignX, currentLedge.y + 8, 700, currentLedge.id);
			if (lowerLedge && targetX >= lowerLedge.left - LADDER_HORIZ_REACH_X && targetX <= lowerLedge.right + LADDER_HORIZ_REACH_X) {
				if (Math.abs(a.x - alignX) > 12) {
					walkAlongCurrentLedge(alignX, moveSpeed);
					return false;
				}
				const dropDy = lowerLedge.y - currentLedge.y;
				if (dropDy > RAPPEL_DROP_THRESHOLD) {
					const anchor = this.worldGravity.findBestRappelAnchor(alignX, currentLedge.y, currentLedge);
					this.startRappel(a, anchor, 'descend_to_ledge', lowerLedge.id, alignX);
				} else {
					const landX = Math.max(lowerLedge.left + 10, Math.min(lowerLedge.right - 10, alignX));
					this.initiateBallisticJump(a, landX, lowerLedge.y, lowerLedge.id, currentLedge.id, 0.068, 8);
				}
				return false;
			}
		}

		if (isAboveReach) {
			a.ladderCarryTimer = Math.max(a.ladderCarryTimer, 0.35);
		}
		if (Math.abs(a.x - alignX) > 12) {
			walkAlongCurrentLedge(alignX, moveSpeed);
			return false;
		}
		if (isAboveReach) {
			const neededRise = currentLedge.y - (targetY - 18);
			if (neededRise > LADDER_MAX_LENGTH) {
				// Target is higher than a studio ladder can reach from here -> transit cleanly
				this.planVerticalTransit(a, targetX - a.facing * 9, targetY + 13, 'up', null, true, false);
				return false;
			}
			this.startLadderClimb(a, currentLedge, targetX, targetY - 18, 'mid_wall_work', null);
			return false;
		}

		// Target is roughly level vertically with currentLedge but horizontally past its edge:
		// drop/rappel down to a wider ledge below (e.g. viewport floor) instead of floating laterally!
		const widerBelow = this.worldGravity.findLedgeBelow(alignX, currentLedge.y + 8, 700, currentLedge.id);
		if (widerBelow) {
			const dropDy = widerBelow.y - currentLedge.y;
			if (dropDy > RAPPEL_DROP_THRESHOLD) {
				const anchor = this.worldGravity.findBestRappelAnchor(alignX, currentLedge.y, currentLedge);
				this.startRappel(a, anchor, 'descend_to_ledge', widerBelow.id, alignX);
			} else {
				const landX = Math.max(widerBelow.left + 10, Math.min(widerBelow.right - 10, alignX));
				this.initiateBallisticJump(a, landX, widerBelow.y, widerBelow.id, currentLedge.id, 0.068, 8);
			}
			return false;
		}

		this.planVerticalTransit(
			a,
			allowReachWork ? targetX - a.facing * 9 : targetX,
			allowReachWork ? targetY + 13 : targetY,
			'lateral',
			null,
			allowReachWork
		);
		return false;
	}

	/** Update the lightweight 3-node gravity-driven Verlet cloth tail for a helper's linen rag */
	private stepVerletClothTail(a: CaretakerAgent, dt: number): void {
		const pose = this.computePose(a);
		const s = a.scale;
		const f = a.facing;

		// Pin node 0 to the trailing lower corner of the folded linen cloth held in frontHand
		const anchorX = a.x + (pose.frontHand.x - f * 2.4) * s;
		const anchorY = a.y + (pose.frontHand.y + 1.8) * s;

		const nodes = a.clothTail;
		const segLen = 3.15 * s;

		if (!a.clothTailInit || Math.hypot(nodes[0].x - anchorX, nodes[0].y - anchorY) > 65) {
			for (let i = 0; i < 3; i++) {
				nodes[i].x = anchorX - f * i * 0.6 * s;
				nodes[i].y = anchorY + i * segLen;
				nodes[i].px = nodes[i].x;
				nodes[i].py = nodes[i].y;
			}
			a.clothTailInit = true;
			return;
		}

		// Pin root node to live cloth hand corner
		nodes[0].px = nodes[0].x;
		nodes[0].py = nodes[0].y;
		nodes[0].x = anchorX;
		nodes[0].y = anchorY;

		const dtSq = dt * dt;
		const drag = 0.87;
		const clothGravity = 980;
		// Crisp shake whip impulse when wringing out the rag!
		const wringWhip =
			a.wringTimer > 0
				? Math.sin((1 - a.wringTimer / Math.max(0.05, a.wringDuration)) * Math.PI * 6) * 2600 * f
				: 0;

		for (let i = 1; i < 3; i++) {
			const n = nodes[i];
			const vx = (n.x - n.px) * drag;
			const vy = (n.y - n.py) * drag;
			n.px = n.x;
			n.py = n.y;
			n.x += vx + wringWhip * dtSq * i;
			n.y += vy + clothGravity * dtSq;
		}

		// 3 constraint iterations for crisp damp-linen drape without rubbery stretching
		for (let iter = 0; iter < 3; iter++) {
			for (let i = 0; i < 2; i++) {
				const p0 = nodes[i];
				const p1 = nodes[i + 1];
				const dx = p1.x - p0.x;
				const dy = p1.y - p0.y;
				const d = Math.hypot(dx, dy) || 0.0001;
				const diff = (d - segLen) / d;
				if (i === 0) {
					p1.x -= dx * diff;
					p1.y -= dy * diff;
				} else {
					p0.x += dx * diff * 0.35;
					p0.y += dy * diff * 0.35;
					p1.x -= dx * diff * 0.65;
					p1.y -= dy * diff * 0.65;
				}
			}
		}
	}

	private stepAgents(dt: number): boolean {
		let alive = false;

		for (const a of this.agents) {
			if (a.phase === 'done') continue;
			alive = true;

			// Decay cushioned landing squash & floor hop cooldown
			if (a.landingSquash > 0) {
				a.landingSquash = Math.max(0, a.landingSquash - dt * 9.5);
			}
			if (a.floorHopCooldown > 0) {
				a.floorHopCooldown = Math.max(0, a.floorHopCooldown - dt);
			}
			if (a.ladderCarryTimer > 0) {
				a.ladderCarryTimer = Math.max(0, a.ladderCarryTimer - dt);
			}
			if (a.rigCooldownTimer > 0) {
				a.rigCooldownTimer = Math.max(0, a.rigCooldownTimer - dt);
			}
			if (a.lastExitedLedgeTimer > 0) {
				a.lastExitedLedgeTimer = Math.max(0, a.lastExitedLedgeTimer - dt);
				if (a.lastExitedLedgeTimer <= 0) {
					a.lastExitedLedgeId = null;
				}
			}

			if (a.portal) {
				a.homeY = a.portal.baseBottom;
			}
			if (a.exitPortal) {
				a.exitY = a.exitPortal.baseBottom;
			}

			a.phaseTime += dt;
			if (a.phaseTime < 0) continue;

			if (a.phase === 'peeking') {
				a.isWalking = false;
				a.isScrubbing = false;
				a.isMopping = false;
				const dur = a.portal ? 0.24 : 0.2;
				const p = Math.min(1, a.phaseTime / dur);
				a.emerge = p * 0.52;
				if (a.portal) {
					a.x = a.homeX;
					a.y = a.homeY - 4 + p * 4;
				} else {
					const inset = a.marginSide === -1 ? 24 : -24;
					a.x = a.homeX + inset * p;
					a.y = a.homeY;
				}
				if (p >= 1) {
					a.phase = 'hopping_out';
					a.phaseTime = 0;
				}
				this.stepVerletClothTail(a, dt);
				continue;
			}

			if (a.phase === 'hopping_out') {
				a.isWalking = true;
				a.isScrubbing = false;
				a.isMopping = false;
				const dur = 0.24;
				const p = Math.min(1, a.phaseTime / dur);
				a.emerge = 0.52 + p * 0.48;
				if (a.portal) {
					// Step crisply out onto the photo bottom frame lip (grounded!)
					a.y = a.homeY;
					const stepTarget = a.homeX + Math.max(-14, Math.min(14, a.gatherX - a.homeX));
					a.x = a.homeX + (stepTarget - a.homeX) * p;
					if (Math.abs(stepTarget - a.homeX) > 2) {
						a.facing = stepTarget >= a.homeX ? 1 : -1;
					}
					a.heightOffSurface = 0;
				} else {
					const homeLedge = this.worldGravity.getLedgeById(a.homeLedgeId) ?? this.worldGravity.getFloorLedge();
					const targetInsetX = a.marginSide === -1 ? homeLedge.left + 18 : homeLedge.right - 18;
					const startX = a.homeX + (a.marginSide === -1 ? 24 : -24);
					a.x = startX + (targetInsetX - startX) * p;
					a.y = homeLedge.y;
					a.facing = a.marginSide === -1 ? 1 : -1;
					a.currentLedgeId = homeLedge.id;
					a.currentLedgeY = homeLedge.y;
					a.currentLedgeMaterial = homeLedge.material;
					a.heightOffSurface = 0;
				}
				this.advanceStrideAndFootsteps(a, dt * 13.5);
				if (p >= 1) {
					a.emerge = 1;
					a.phase = 'gathering';
					a.phaseTime = 0;
					a.locoState = 'grounded';
					const ledge = this.worldGravity.findNearestLedgeAt(a.x, a.y, 18) ?? this.worldGravity.getFloorLedge();
					a.currentLedgeId = ledge.id;
					a.currentLedgeY = ledge.y;
					a.currentLedgeMaterial = ledge.material;
					a.y = ledge.y;
					a.waypointTimer = 0;
					a.lastWaypointKey = '';
					a.bestWaypointDist = Infinity;
					a.noProgressTimer = 0;
				}
				this.stepVerletClothTail(a, dt);
				continue;
			}

			if (a.phase === 'gathering') {
				// Calm crew huddle on the upper staging ledge: walk to huddle spot, glance at teammates/mess, then begin!
				const dx = a.gatherX - a.x;
				if (Math.abs(dx) > 4) {
					const step = Math.min(Math.abs(dx), 145 * dt);
					a.facing = dx >= 0 ? 1 : -1;
					a.x += Math.sign(dx) * step;
					a.isWalking = true;
					a.isScrubbing = false;
					a.isMopping = false;
					this.advanceStrideAndFootsteps(a, dt * 13.0);
					// Hold huddle timer gently while walking into position
					a.phaseTime = Math.min(a.phaseTime, a.gatherDuration * 0.25);
				} else {
					a.x = a.gatherX;
					a.isWalking = false;
					a.isScrubbing = false;
					a.isMopping = false;
					const firstJob = a.jobs[0];
					const firstPt = firstJob ? this.getJobAnchor(firstJob) : { x: a.x, y: a.y + 40 };
					if (a.phaseTime < a.gatherDuration * 0.55) {
						a.facing = a.gatherLookDir;
					} else if (Math.abs(firstPt.x - a.x) > 8) {
						a.facing = firstPt.x >= a.x ? 1 : -1;
					}
				}

				if (a.phaseTime >= a.gatherDuration) {
					a.phase = 'working';
					a.phaseTime = 0;
					a.waypointTimer = 0;
					a.lastWaypointKey = '';
					a.bestWaypointDist = Infinity;
					a.noProgressTimer = 0;
					// Release upper portal lift once everyone has stepped out and started working
					if (a.portal) {
						a.portal.activeCount = Math.max(0, a.portal.activeCount - 1);
						if (a.portal.activeCount === 0) {
							a.portal.liftTarget = 0;
						}
						a.portal = null;
					}
				}
				this.stepVerletClothTail(a, dt);
				continue;
			}

			if (a.phase === 'working') {
				if (a.wringTimer > 0) {
					a.isWalking = false;
					a.isScrubbing = false;
					a.isMopping = false;
					a.wringTimer = Math.max(0, a.wringTimer - dt);
					this.stepVerletClothTail(a, dt);
					continue;
				}

				const job = a.jobs[a.jobIndex];
				if (!job) {
					// Glance around for any remaining un-dried wet patch before heading home
					if (
						a.wardrobe.carryingCloth &&
						this.waterEngine?.hasWater() &&
						!this.waterEngine.isPouring() &&
						a.jobs.length < 28
					) {
						const claimed: Vec2[] = [];
						for (const other of this.agents) {
							if (other === a || other.phase !== 'working') continue;
							const oj = other.jobs[other.jobIndex];
							if (oj && oj.kind === 'mop_water') {
								claimed.push({ x: oj.x, y: oj.y });
							}
						}
						const extraSpot = this.waterEngine.findNearestRemainingWetPatch(a.x, a.y, claimed);
						if (extraSpot) {
							const sw = extraSpot.sweepHalfW ?? 20;
							const sh = extraSpot.sweepHalfH ?? 18;
							a.jobs.push({
								kind: 'mop_water',
								spotId: extraSpot.id,
								x: extraSpot.x,
								y: extraSpot.y,
								radius: Math.min(78, Math.max(64, extraSpot.radius)),
								sweepHalfW: sw,
								sweepHalfH: sh,
								sweepWaypoints: this.buildMopSweepWaypoints(
									extraSpot.x,
									extraSpot.y,
									sw,
									sh,
									extraSpot.peakX,
									extraSpot.peakY
								),
								waypointIndex: 0,
								holdTime: 0,
								lastMopX: a.lastWalkMopX,
								lastMopY: a.lastWalkMopY,
							});
							this.stepVerletClothTail(a, dt);
							continue;
						}
					}

					// Pick the closest natural exit on or near the worker's current level
					this.assignNearestExit(a);

					// If finishing a mid-wall job in open air, drop naturally under gravity onto the nearest ledge below!
					if (a.locoState === 'wall_transit') {
						this.dropToNearestLedgeIfFloating(a, a.exitX);
					} else if (a.locoState === 'rappelling' && a.rappelRig) {
						if (a.exitY <= a.rappelRig.anchor.y + 24) {
							a.rappelMode = 'ascend_to_anchor';
							a.rappelRig.beginAscend();
						} else {
							const below = this.worldGravity.findLedgeBelow(a.x, a.y - 4, 900);
							a.rappelMode = 'descend_to_ledge';
							a.rappelTargetLedgeId = below?.id ?? 'viewport_floor';
						}
					} else if (a.locoState === 'climbing_ladder' && a.ladderRig) {
						a.ladderMode = 'climb_down';
					}

					a.phase = 'returning';
					a.phaseTime = 0;
					a.isScrubbing = false;
					a.isMopping = false;
					a.isWalking = true;
					a.hasActiveReachTarget = false;
					a.transitPlan = null;
					this.stepVerletClothTail(a, dt);
					continue;
				}

				if (job.kind === 'erase_stroke') {
					a.isMopping = false;

					if (!job.reachedStart && job.isDrip && job.bottomUp && this.pigmentMelt) {
						if (job.clusterDrips && job.clusterDrips.length > 0) {
							let lowestLiveY = job.points[0]?.y ?? -Infinity;
							let lowestDx = job.points[0]?.dx ?? 0;
							let extended = false;
							for (const member of job.clusterDrips) {
								if (member.removed) continue;
								const livePts = this.pigmentMelt.getDripPoints(member.id);
								if (livePts && livePts.length > 0) {
									const tip = livePts[livePts.length - 1];
									if (tip.y > member.maxY + 4) {
										member.maxY = tip.y;
										member.endDx = tip.dx;
										member.endY = tip.y;
									}
									if (tip.y > lowestLiveY + 4) {
										lowestLiveY = tip.y;
										lowestDx = tip.dx;
										extended = true;
									}
								}
							}
							if (extended) {
								const curStart = job.points[0];
								const span = lowestLiveY - curStart.y;
								const extraSteps = Math.max(1, Math.ceil(span / 16));
								const prepended: Array<{ dx: number; y: number }> = [];
								for (let s = 0; s < extraSteps; s++) {
									const t = s / extraSteps;
									prepended.push({
										dx: lowestDx + (curStart.dx - lowestDx) * t,
										y: lowestLiveY + (curStart.y - lowestLiveY) * t,
									});
								}
								job.points.unshift(...prepended);
							}
						} else if (job.dripId !== undefined) {
							const livePts = this.pigmentMelt.getDripPoints(job.dripId);
							if (livePts && livePts.length > 0) {
								const liveBottom = livePts[livePts.length - 1];
								const curStart = job.points[0];
								if (curStart && liveBottom.y > curStart.y + 4) {
									job.points = [...livePts].reverse();
									job.residueDx = liveBottom.dx;
									job.residueY = liveBottom.y;
								}
							}
						}
					}

					const rawPt = job.points[job.pointIndex];

					if (!rawPt) {
						const cxStage = this.waxEngine.getStageCenterX();
						if (job.clusterDrips && job.clusterDrips.length > 0) {
							for (const member of job.clusterDrips) {
								if (member.removed) continue;
								member.removed = true;
								if (member.leaveResidue) {
									this.waxEngine.stampPooledBeadResidue(cxStage + member.endDx, member.endY, member.pigment);
									this.pendingResidues.push({ dx: member.endDx, y: member.endY, pigment: member.pigment });
								}
								this.pigmentMelt?.removeDripRecord(member.id);
							}
						} else {
							if (job.leaveResidue && job.points.length > 0) {
								if (job.isDrip) {
									const rDx = job.residueDx ?? job.points[0].dx;
									const rY = job.residueY ?? job.points[0].y;
									this.waxEngine.stampPooledBeadResidue(cxStage + rDx, rY, job.pigment);
									this.pendingResidues.push({ dx: rDx, y: rY, pigment: job.pigment });
								} else {
									const pA = job.points[Math.floor((job.points.length - 1) * 0.42)];
									const pB = job.points[Math.min(job.points.length - 1, Math.floor((job.points.length - 1) * 0.42) + 1)];
									const rDx = (pA.dx + pB.dx) * 0.5 + (Math.random() - 0.5) * 6;
									const rY = (pA.y + pB.y) * 0.5 + (Math.random() - 0.5) * 6;
									this.waxEngine.stampResidueSmudge(cxStage + rDx, rY, job.pigment);
									this.pendingResidues.push({ dx: rDx, y: rY, pigment: job.pigment });
								}
							}
							if (job.isDrip && job.dripId !== undefined) {
								this.pigmentMelt?.removeDripRecord(job.dripId);
							} else {
								this.waxEngine.removeStrokeRecord(job.strokeId);
							}
						}

						this.pigmentMelt?.syncMarkedPrintElements();
						a.jobIndex++;
						a.hasActiveReachTarget = false;

						const nextJob = a.jobs[a.jobIndex];
						if (a.locoState === 'wall_transit') {
							// Drop cleanly under real gravity onto a ledge between disconnected jobs!
							const nextAnchor = nextJob ? this.getJobAnchor(nextJob) : { x: a.homeX, y: a.homeY };
							if (Math.hypot(nextAnchor.x - a.x, nextAnchor.y - a.y) > 90) {
								this.dropToNearestLedgeIfFloating(a, nextAnchor.x);
							}
						} else if (a.locoState === 'rappelling' && a.rappelRig) {
							const nextAnchor = nextJob ? this.getJobAnchor(nextJob) : { x: a.homeX, y: a.homeY };
							const withinSwing =
								nextJob &&
								Math.abs(nextAnchor.x - a.rappelRig.anchor.x) <= RAPPEL_SWING_REACH_X &&
								nextAnchor.y >= a.rappelRig.anchor.y + 6;
							if (!withinSwing) {
								if (nextAnchor.y <= a.rappelRig.anchor.y + 18) {
									a.rappelMode = 'ascend_to_anchor';
									a.rappelRig.beginAscend();
								} else {
									const below = this.worldGravity.findLedgeBelow(a.x, a.y - 4, 900);
									a.rappelMode = 'descend_to_ledge';
									a.rappelTargetLedgeId = below?.id ?? 'viewport_floor';
								}
							}
						} else if (a.locoState === 'climbing_ladder' && a.ladderRig) {
							const nextAnchor = nextJob ? this.getJobAnchor(nextJob) : { x: a.homeX, y: a.homeY };
							const nextFrac = a.ladderRig.getHeightFracForY(nextAnchor.y + 14 * a.scale);
							const ptOnLadder = a.ladderRig.getPointAlongLadder(nextFrac);
							const withinCorridor =
								nextJob &&
								Math.abs(nextAnchor.x - ptOnLadder.x) <= LADDER_HORIZ_REACH_X &&
								nextAnchor.y < a.ladderRig.baseY - 8 &&
								a.ladderRig.baseY - nextAnchor.y <= LADDER_MAX_LENGTH;
							if (!withinCorridor) {
								a.ladderMode = 'climb_down';
							}
						}

						if (a.wardrobe.carryingCloth && job.points.length >= 5 && nextJob && a.locoState !== 'airborne') {
							a.wringDuration = 0.16;
							a.wringTimer = 0.16;
							this.spawnClothWringFlecks(a);
						}
						this.stepVerletClothTail(a, dt);
						continue;
					}

					const pt = this.resolveStrokePt(rawPt);
					const scrubRad = job.eraseRadius;
					const wpKey = `stroke:${a.jobIndex}:${job.pointIndex}:${job.reachedStart ? 1 : 0}`;

					if (!job.reachedStart) {
						a.isScrubbing = false;
						const inReach = this.navigateToWorkTarget(a, pt.x, pt.y, dt, a.walkSpeed, true, wpKey);
						if (inReach) {
							job.reachedStart = true;
							job.lastEraseX = pt.x;
							job.lastEraseY = pt.y;
							a.lastWalkMopX = pt.x;
							a.lastWalkMopY = pt.y;
							this.waxEngine.eraseBrushAt(pt.x, pt.y, scrubRad, true);
							this.pigmentMelt?.absorbAt(pt.x, pt.y, scrubRad);
							if (this.waterEngine?.hasWater()) {
								this.waterEngine.mopAt(pt.x, pt.y, 64);
								this.blotFootprintsNear(pt.x, pt.y, 50);
							}
							this.absorbClothPigment(a, job.pigment, 0.24);
							this.callbacks?.onScrubTick?.();
							job.pointIndex = Math.min(job.points.length, 1);
						}
					} else {
						const inReach = this.navigateToWorkTarget(a, pt.x, pt.y, dt, a.scrubSpeed, true, wpKey);
						const ladderReadyToWork =
							a.locoState !== 'climbing_ladder' ||
							(a.ladderMode === 'mid_wall_work' && a.ladderRig?.state === 'propped');
						const nearWorkPt =
							inReach ||
							(ladderReadyToWork && Math.hypot(a.x - pt.x, a.y - pt.y) < (a.locoState === 'climbing_ladder' ? 62 : 110));

						if (a.locoState !== 'airborne' && a.locoState !== 'crouch_jump' && nearWorkPt) {
							a.isScrubbing = true;
							a.scrubPhase += dt * 20;
							const handX = a.hasActiveReachTarget ? pt.x : a.x + a.facing * 9;
							const handY = a.hasActiveReachTarget ? pt.y : a.y - 13;
							const lx = job.lastEraseX ?? handX;
							const ly = job.lastEraseY ?? handY;

							// Smoothly scrub right along the segment when within working range
							if (Math.hypot(handX - lx, handY - ly) < 96) {
								this.waxEngine.eraseSegment(lx, ly, handX, handY, scrubRad);
								if (this.waterEngine?.hasWater()) {
									this.waterEngine.mopSegment(lx, ly, handX, handY, 64);
								}
							}
							this.waxEngine.eraseBrushAt(handX, handY, scrubRad, true);
							this.pigmentMelt?.absorbAt(handX, handY, scrubRad);
							if (this.waterEngine?.hasWater()) {
								this.waterEngine.mopAt(handX, handY, 64);
								this.blotFootprintsNear(handX, handY, 50);
							}
							this.absorbClothPigment(a, job.pigment, dt * 0.95);
							job.lastEraseX = handX;
							job.lastEraseY = handY;
							a.lastWalkMopX = handX;
							a.lastWalkMopY = handY;
							this.callbacks?.onScrubTick?.();

							if (job.clusterDrips) {
								const cxStage = this.waxEngine.getStageCenterX();
								for (const member of job.clusterDrips) {
									if (member.removed) continue;
									const passed = job.bottomUp ? handY <= member.minY - 6 : handY >= member.maxY + 8;
									if (passed) {
										member.removed = true;
										this.absorbClothPigment(a, member.pigment, 0.24);
										if (member.leaveResidue) {
											this.waxEngine.stampPooledBeadResidue(cxStage + member.endDx, member.endY, member.pigment);
											this.pendingResidues.push({ dx: member.endDx, y: member.endY, pigment: member.pigment });
										}
										this.pigmentMelt?.removeDripRecord(member.id);
									}
								}
							}

							if (inReach) {
								this.waxEngine.eraseSegment(lx, ly, pt.x, pt.y, scrubRad);
								this.waxEngine.eraseBrushAt(pt.x, pt.y, scrubRad + 2, true);
								this.pigmentMelt?.absorbAt(pt.x, pt.y, scrubRad + 2);
								job.lastEraseX = pt.x;
								job.lastEraseY = pt.y;
								job.pointIndex++;
							}
						} else if (a.locoState !== 'airborne' && a.locoState !== 'crouch_jump') {
							a.isScrubbing = false;
						}
					}
					this.stepVerletClothTail(a, dt);
					continue;
				}

				if (job.kind === 'scrub_residue') {
					a.isMopping = false;
					const spotX = this.waxEngine.getStageCenterX() + job.dx;
					const wpKey = `residue:${a.jobIndex}`;
					const inReach =
						job.holdTime > 0
							? true
							: this.navigateToWorkTarget(a, spotX, job.y, dt, a.walkSpeed, true, wpKey);

					if (inReach) {
						a.isWalking = false;
						a.isScrubbing = true;
						a.scrubPhase += dt * 30;
						a.hasActiveReachTarget = true;
						a.reachTargetX = spotX;
						a.reachTargetY = job.y;
						a.reachOffsetY = job.y - a.y;
						job.holdTime += dt;
						const sx = spotX + Math.cos(a.scrubPhase) * 5.5;
						const sy = job.y + Math.sin(a.scrubPhase) * 4.5;
						this.waxEngine.eraseBrushAt(sx, sy, 30, true);
						this.absorbClothPigment(a, job.pigment, dt * 1.15);
						this.callbacks?.onScrubTick?.();
						if (job.holdTime >= 0.42) {
							this.waxEngine.eraseBrushAt(spotX, job.y, 34, true);
							a.hasActiveReachTarget = false;
							a.jobIndex++;
						}
					} else {
						a.isScrubbing = false;
					}
					this.stepVerletClothTail(a, dt);
					continue;
				}

				if (job.kind === 'mop_water') {
					a.isScrubbing = false;

					if (
						job.waypointIndex === 0 &&
						job.holdTime === 0 &&
						this.waterEngine &&
						!this.waterEngine.isZoneStillWet(job.x, job.y, Math.max(66, job.sweepHalfW + 32))
					) {
						this.waterEngine.removeWetSpot(job.spotId);
						a.jobIndex++;
						this.stepVerletClothTail(a, dt);
						continue;
					}

					const wp = job.sweepWaypoints[job.waypointIndex];
					if (!wp) {
						this.waterEngine?.removeWetSpot(job.spotId);
						a.jobIndex++;
						this.stepVerletClothTail(a, dt);
						continue;
					}

					const clothRad = Math.min(78, Math.max(64, job.radius));
					const speed = job.waypointIndex === 0 ? a.walkSpeed : a.scrubSpeed * 1.18;
					const wpKey = `mop:${a.jobIndex}:${job.waypointIndex}`;
					const inReach = this.navigateToWorkTarget(a, wp.x, wp.y, dt, speed, true, wpKey);
					const ladderReadyToMop =
						a.locoState !== 'climbing_ladder' ||
						(a.ladderMode === 'mid_wall_work' && a.ladderRig?.state === 'propped');
					const nearMopPt =
						inReach ||
						(ladderReadyToMop && Math.hypot(a.x - wp.x, a.y - wp.y) < (a.locoState === 'climbing_ladder' ? 64 : 120));

					if (a.locoState !== 'airborne' && a.locoState !== 'crouch_jump' && nearMopPt) {
						a.isMopping = true;
						a.scrubPhase += dt * 26;
						const baseX = inReach ? wp.x : a.x + a.facing * 10;
						const baseY = inReach ? wp.y : a.y - 10;
						const handX = baseX + Math.cos(a.scrubPhase) * 4.5;
						const handY = baseY + Math.sin(a.scrubPhase * 1.3) * 3.2;

						if (job.lastMopX !== null && job.lastMopY !== null && Math.hypot(handX - job.lastMopX, handY - job.lastMopY) < 96) {
							this.waterEngine?.mopSegment(job.lastMopX, job.lastMopY, handX, handY, clothRad);
						} else if (a.lastWalkMopX !== null && a.lastWalkMopY !== null && Math.hypot(handX - a.lastWalkMopX, handY - a.lastWalkMopY) < 96) {
							this.waterEngine?.mopSegment(a.lastWalkMopX, a.lastWalkMopY, handX, handY, 62);
						}
						this.waterEngine?.mopAt(handX, handY, clothRad);
						this.blotFootprintsNear(handX, handY, 54);
						job.lastMopX = handX;
						job.lastMopY = handY;
						a.lastWalkMopX = handX;
						a.lastWalkMopY = handY;
						this.callbacks?.onMopTick?.();

						if (inReach) {
							this.waterEngine?.mopAt(wp.x, wp.y, clothRad);
							this.blotFootprintsNear(wp.x, wp.y, 54);
							job.waypointIndex++;
							if (job.waypointIndex >= job.sweepWaypoints.length) {
								this.waterEngine?.removeWetSpot(job.spotId);
								a.hasActiveReachTarget = false;
								a.jobIndex++;
							}
						}
					} else if (a.locoState !== 'airborne' && a.locoState !== 'crouch_jump') {
						a.isMopping = false;
					}
					this.stepVerletClothTail(a, dt);
					continue;
				}

				if (job.kind === 'straighten') {
					a.isScrubbing = false;
					a.isMopping = false;
					const wpKey = `type:${a.jobIndex}`;
					const inReach =
						a.shoveTimer > 0
							? true
							: this.navigateToWorkTarget(
									a,
									job.x,
									job.y,
									dt,
									Math.max(240, a.walkSpeed * 1.05),
									true,
									wpKey
								);

					if (inReach) {
						a.isWalking = false;
						if (a.shoveTimer === 0) {
							this.typeEngine.straightenWord(job.wordId);
						}
						a.shoveTimer += dt;
						if (a.shoveTimer >= 0.24) {
							a.shoveTimer = 0;
							a.hasActiveReachTarget = false;
							a.jobIndex++;
						}
					}
				}
				this.stepVerletClothTail(a, dt);
				continue;
			}

			if (a.phase === 'returning') {
				a.isScrubbing = false;
				a.isMopping = false;
				a.hasActiveReachTarget = false;
				if (a.exitPortal) {
					a.exitPortal.liftTarget = 1;
				}

				const exitLedge = this.worldGravity.getLedgeById(a.exitLedgeId);
				const destX = a.exitPortal
					? a.exitX
					: exitLedge
						? a.exitMarginSide === -1
							? exitLedge.left + 8
							: exitLedge.right - 8
						: a.exitX;
				const destY = a.exitPortal ? a.exitY : exitLedge ? exitLedge.y : a.exitY;

				const arrived = this.navigateToWorkTarget(
					a,
					destX,
					destY,
					dt,
					Math.min(230, Math.max(170, a.walkSpeed * 1.04)),
					false,
					`return:${a.id}`
				);

				if (arrived || Math.hypot(destX - a.x, destY - a.y) <= 18) {
					if (a.rappelRig) {
						this.releaseRappelRig(a);
					}
					if (a.ladderRig) {
						this.releaseLadderRig(a, 'base');
					}
					a.phase = 'tucking';
					a.phaseTime = 0;
					a.locoState = 'grounded';
					a.transitPlan = null;
					a.isWalking = false;
				}
				this.stepVerletClothTail(a, dt);
				continue;
			}

			if (a.phase === 'tucking') {
				a.isWalking = false;
				const dur = 0.28;
				const p = Math.min(1, a.phaseTime / dur);
				a.emerge = 1 - p;
				if (a.exitPortal) {
					a.y = a.exitY - p * 12;
				} else {
					const exitLedge = this.worldGravity.getLedgeById(a.exitLedgeId);
					const baseX = exitLedge ? (a.exitMarginSide === -1 ? exitLedge.left + 8 : exitLedge.right - 8) : a.exitX;
					a.x = baseX + (a.exitMarginSide === -1 ? -28 : 28) * p;
				}
				if (p >= 1) {
					a.phase = 'done';
					if (a.exitPortal) {
						a.exitPortal.activeCount = Math.max(0, a.exitPortal.activeCount - 1);
						if (a.exitPortal.activeCount === 0) {
							a.exitPortal.liftTarget = 0;
						}
					}
				}
				this.stepVerletClothTail(a, dt);
			}
		}

		return alive;
	}

	/* ==========================================================================
	 * PREISER H0-SCALE ARCHITECTURAL MINIATURE LOOKDEV & RENDERING
	 * ========================================================================== */

	private render(): void {
		const ctx = this.ctx;
		if (!ctx) return;

		ctx.save();
		ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
		ctx.clearRect(0, 0, this.viewW, this.viewH);

		const sx = window.scrollX;
		const sy = window.scrollY;

		// Damp tinted shoeprints strictly on the caretaker overlay
		for (const fp of this.footprints) {
			const fx = fp.x - sx;
			const fy = fp.y - sy;
			if (fx < -16 || fx > this.viewW + 16 || fy < -16 || fy > this.viewH + 16) continue;
			const t = Math.max(0, fp.life / fp.maxLife);
			const alpha = t * t * (fp.tinted ? 0.36 : 0.26);
			ctx.save();
			ctx.translate(fx, fy);
			ctx.rotate(fp.angle);
			ctx.fillStyle = `rgba(${fp.r}, ${fp.g}, ${fp.b}, ${alpha.toFixed(3)})`;
			ctx.beginPath();
			ctx.ellipse(0.9, 0, 2.7, 1.35, 0, 0, Math.PI * 2);
			ctx.fill();
			ctx.beginPath();
			ctx.ellipse(-1.8, 0, 1.45, 1.05, 0, 0, Math.PI * 2);
			ctx.fill();
			ctx.restore();
		}

		// Transient cloth-wring flecks
		for (const fl of this.wringFlecks) {
			const fx = fl.x - sx;
			const fy = fl.y - sy;
			if (fx < -16 || fx > this.viewW + 16 || fy < -16 || fy > this.viewH + 16) continue;
			const alpha = Math.max(0, fl.life / fl.maxLife) * 0.72;
			ctx.fillStyle = `rgba(${fl.r}, ${fl.g}, ${fl.b}, ${alpha.toFixed(3)})`;
			ctx.beginPath();
			ctx.arc(fx, fy, fl.size, 0, Math.PI * 2);
			ctx.fill();
		}

		// Transient recoiling climbing lines whipping cleanly away after landing
		for (const rec of this.recoilingRigs) {
			renderRappelRig(ctx, rec.rig, sx, sy, rec.scale);
		}

		// Transient folding archival beechwood studio ladders retracting cleanly away
		for (const fl of this.foldingLadders) {
			renderLadderRig(ctx, fl.rig, sx, sy);
		}

		const visible = this.agents
			.filter((a) => a.phase !== 'done' && a.phaseTime >= 0)
			.sort((a, b) => a.y - b.y);

		for (const a of visible) {
			const cx = a.x - sx;
			const cy = a.y - sy;
			if (cx < -72 || cx > this.viewW + 72 || cy < -72 || cy > this.viewH + 72) {
				// Still render climbing line or wooden ladder if its span crosses the viewport
				if (a.rappelRig && a.locoState === 'rappelling') {
					renderRappelRig(ctx, a.rappelRig, sx, sy, a.scale);
				}
				if (a.ladderRig && a.locoState === 'climbing_ladder') {
					renderLadderRig(ctx, a.ladderRig, sx, sy);
				}
				continue;
			}

			if (a.rappelRig && a.locoState === 'rappelling') {
				renderRappelRig(ctx, a.rappelRig, sx, sy, a.scale);
			}
			// Render ladder shadow + wooden rails & rungs strictly behind the climbing caretaker!
			if (a.ladderRig && a.locoState === 'climbing_ladder') {
				renderLadderRig(ctx, a.ladderRig, sx, sy);
			}

			const clipPortal = a.phase === 'tucking' ? a.exitPortal : a.portal;
			ctx.save();
			if (
				clipPortal &&
				(a.phase === 'peeking' ||
					a.phase === 'hopping_out' ||
					a.phase === 'tucking')
			) {
				const clipTop = clipPortal.baseBottom - sy - clipPortal.liftCurrent * 6.5 - 4;
				ctx.beginPath();
				ctx.rect(0, clipTop, this.viewW, Math.max(0, this.viewH - clipTop));
				ctx.clip();
			}

			this.drawMiniaturePerson(ctx, a, cx, cy, sx, sy);
			ctx.restore();
		}

		ctx.restore();
	}

	private computePose(a: CaretakerAgent): ArticulatedPose {
		const f = a.facing;
		const emergeCrouch = Math.max(0, 1 - a.emerge) * 4.2;
		const stride = a.isWalking ? Math.sin(a.stridePhase) : 0;
		const strideCos = a.isWalking ? Math.cos(a.stridePhase) : 1;
		const walkBob = a.isWalking && a.locoState === 'grounded' ? Math.abs(stride) * 1.45 : 0;
		const shove = a.shoveTimer > 0 ? Math.sin((a.shoveTimer / 0.24) * Math.PI) : 0;
		const working = a.isScrubbing || a.isMopping;
		const isGathering = a.phase === 'gathering' && !a.isWalking;
		const isWringing = a.wringTimer > 0;
		const isCrouchJump = a.locoState === 'crouch_jump';
		const isAirborne = a.locoState === 'airborne';
		const isRappelling = a.locoState === 'rappelling';
		const isClimbingLadder = a.locoState === 'climbing_ladder';
		const isWallTransit = a.locoState === 'wall_transit';
		const isLedgeWorking = a.locoState === 'ledge_working' && a.hasActiveReachTarget;
		const rig = a.rappelRig;
		const ladderRig = a.ladderRig;
		const isPlantingLadder = isClimbingLadder && ladderRig?.state === 'planting';
		const ladderSplashBrace = isClimbingLadder && ladderRig ? ladderRig.splashBraceTimer > 0 : false;
		const ladderWorking = isClimbingLadder && !isPlantingLadder && (working || a.shoveTimer > 0);
		const ladderLeanDir = ladderRig ? ladderRig.leanDir : f;
		const rappelSwingAngle = isRappelling && rig ? rig.swingAngle : 0;
		const rappelSwingAmt = isRappelling && rig
			? Math.min(1, Math.abs(rig.swingAngle) * 2.2 + rig.swingSpeed / 160 + (rig.splashBraceTimer > 0 ? 0.5 : 0))
			: 0;
		const rappelPayingOut = isRappelling && rig ? rig.lastPayoutSpeed > 30 : false;
		const rappelAscending = isRappelling && rig ? rig.state === 'ascending' : false;

		// Anticipation crouch progress (0 -> 1) and landing knee-bend squash (1 -> 0)
		const jumpCrouchP = isCrouchJump
			? Math.sin(Math.min(1, 1 - a.crouchTimer / Math.max(0.02, a.crouchDuration)) * Math.PI * 0.78)
			: 0;
		const squash = a.landingSquash;

		// High-reach tiptoe stretch vs low-over-ledge crouch/kneel
		const highReach01 =
			isLedgeWorking && a.reachOffsetY < -24
				? Math.min(1, (-a.reachOffsetY - 24) / 28)
				: 0;
		const lowReach01 =
			isLedgeWorking && a.reachOffsetY > -6
				? Math.min(1, (a.reachOffsetY + 6) / 30)
				: 0;

		const gatherNod = isGathering ? Math.sin(Math.min(1, a.phaseTime / Math.max(0.1, a.gatherDuration)) * Math.PI) * 0.06 : 0;

		const totalCrouch = emergeCrouch + jumpCrouchP * 4.4 + squash * 4.1 + lowReach01 * 5.4;
		const tiptoeLift = highReach01 * 2.5;

		let torsoAngle: number;
		if (isGathering) {
			torsoAngle = (0.04 + gatherNod) * f;
		} else if (isCrouchJump) {
			torsoAngle = (0.34 * jumpCrouchP + 0.08) * f;
		} else if (isAirborne) {
			const airPitch = a.vy < -60 ? 0.22 : a.vy > 120 ? 0.08 : 0.16;
			torsoAngle = airPitch * f;
		} else if (isRappelling) {
			// Unmistakable rappel lean: torso angled ~34-44° backward into the waist harness away from wall!
			const baseLean = working ? -0.58 : rappelAscending ? -0.54 : -0.68;
			const swingLean = Math.max(-0.24, Math.min(0.24, rappelSwingAngle * 0.55));
			torsoAngle = baseLean * f + swingLean;
		} else if (isClimbingLadder) {
			if (isPlantingLadder) {
				// Steady forward lean while planting feet & telescoping wooden rails onto wall
				torsoAngle = 0.16 * f;
			} else if (ladderWorking && a.hasActiveReachTarget) {
				// Lean out cleanly from the top rungs toward the stroke/drip/wet patch while anchored by back hand!
				const reachDx = (a.reachTargetX - a.x) / a.scale;
				const leanOut = Math.max(-0.34, Math.min(0.34, reachDx * 0.012));
				torsoAngle = 0.14 * ladderLeanDir + leanOut;
			} else {
				// Natural ~12° lean matching the 77.5° studio ladder angle + subtle hip weight-shift
				torsoAngle = 0.21 * ladderLeanDir + Math.sin(a.ladderClimbPhase) * 0.045;
			}
		} else if (isWallTransit) {
			torsoAngle = 0.1 * f;
		} else if (isWringing) {
			torsoAngle = 0.08 * f;
		} else {
			torsoAngle =
				(working ? 0.22 : a.isWalking ? 0.14 : 0.04) * f +
				shove * 0.22 * f +
				lowReach01 * 0.36 * f -
				highReach01 * 0.16 * f +
				squash * 0.16 * f +
				emergeCrouch * 0.05 * f;
		}

		const hipY = isRappelling
			? -13.6 + Math.sin(a.rappelStepPhase * 2) * (rappelPayingOut || rappelAscending ? 0.55 : 0.1)
			: isClimbingLadder
				? isPlantingLadder
					? -15.2
					: -14.6 + Math.sin(a.ladderClimbPhase * 2) * (ladderWorking ? 0.15 : 0.65)
				: -15.6 +
					totalCrouch * 0.68 -
					walkBob -
					tiptoeLift +
					(isAirborne ? -1.4 : 0);
		const hipX = isRappelling
			? -f * 2.4
			: isClimbingLadder && !isPlantingLadder
				? -ladderLeanDir * 1.2 + Math.sin(a.ladderClimbPhase) * (ladderWorking ? 0.2 : 0.72)
				: 0;
		const hip: Vec2 = { x: hipX, y: hipY };

		const torsoLen = 12.2 - totalCrouch * 0.12 + highReach01 * 0.9;
		const shoulder: Vec2 = {
			x: hip.x + Math.sin(torsoAngle) * torsoLen,
			y: hip.y - Math.cos(torsoAngle) * torsoLen,
		};

		let headTilt: number;
		if (isGathering) {
			// Calm downward glance/nod toward the work area while gathering with the crew
			headTilt = (0.14 + Math.sin(Math.min(1, a.phaseTime / Math.max(0.1, a.gatherDuration)) * Math.PI) * 0.14) * f;
		} else if (isAirborne) {
			headTilt = (a.vy > 90 ? 0.28 : -0.1) * f;
		} else if (isRappelling) {
			// Head counter-tilts forward toward the wall/work mark while body leans back into harness
			headTilt = (working ? 0.54 : rappelAscending ? -0.25 : 0.44) * f;
		} else if (isClimbingLadder) {
			if (isPlantingLadder) {
				headTilt = -0.32 * f; // Looking up as the top rails kiss the wall
			} else if (ladderWorking) {
				headTilt = 0.14 * f;
			} else {
				const goingDown = a.ladderMode === 'climb_down';
				headTilt = (goingDown ? 0.34 : -0.28) * f;
			}
		} else if (highReach01 > 0.1) {
			headTilt = -0.34 * highReach01 * f;
		} else if (lowReach01 > 0.1) {
			headTilt = 0.38 * lowReach01 * f;
		} else {
			headTilt = (working ? 0.2 : 0) * f + shove * 0.1 * f;
		}

		const head: Vec2 = {
			x: shoulder.x + Math.sin(torsoAngle + headTilt * 0.5) * 4.85,
			y: shoulder.y - Math.cos(torsoAngle + headTilt * 0.5) * 4.85,
		};

		// Solve articulated legs for airborne knee tuck, wall brace, tiptoes, crouch/squash, and walking stride
		const solveLeg = (
			phaseSign: number
		): { knee: Vec2; foot: Vec2; footAngle: number; grounded: number } => {
			if (isAirborne) {
				// Crisp athletic mid-air tuck & bicycle: knees tucked cleanly up over crayons, extending before impact!
				const isFront = phaseSign > 0;
				const descending = Math.max(0, Math.min(1, (a.vy - 60) / 360));
				const tuckPhase = Math.sin(a.stridePhase * 0.65 + (isFront ? 0 : Math.PI));
				const thighAng = isFront
					? (0.72 - descending * 0.42 + tuckPhase * 0.12) * f
					: (-0.36 + descending * 0.22 - tuckPhase * 0.1) * f;
				const kneeBend = isFront
					? (1.15 - descending * 0.72) * f
					: (0.85 - descending * 0.55) * f;
				const thighLen = 8.0;
				const shinLen = 7.7;
				const knee: Vec2 = {
					x: hip.x + Math.sin(thighAng) * thighLen,
					y: hip.y + Math.cos(thighAng) * thighLen,
				};
				const shinAng = thighAng - kneeBend;
				const foot: Vec2 = {
					x: knee.x + Math.sin(shinAng) * shinLen,
					y: Math.min(-2.2, knee.y + Math.cos(shinAng) * shinLen),
				};
				return {
					knee,
					foot,
					footAngle: (isFront ? 0.22 : 0.34) * f * (1 - descending * 0.6),
					grounded: 0,
				};
			}

			if (isRappelling) {
				// Wall-braced rappel stance: knees bent forward, boots braced flat against the vertical paper wall!
				// Subtle alternating stepping while paying out/reeling in, or slight tuck/dangle during wide pendulum swings.
				const isFront = phaseSign > 0;
				const stepCycle = a.rappelStepPhase + (isFront ? 0 : Math.PI);
				const movingVert = rappelPayingOut || rappelAscending;
				const stepWave = movingVert ? Math.sin(stepCycle) : 0;
				const stepLift = movingVert ? Math.max(0, Math.cos(stepCycle)) : 0;

				// Wide pendulum swing lifts & tucks boots slightly off the paper wall
				const swingTuck = Math.min(1, rappelSwingAmt);
				const footWallX = f * (4.8 - swingTuck * 2.2 - stepLift * 1.4 + (isFront ? 0.9 : -0.6));
				const footWallY = (isFront ? -2.2 : 0.4) + stepWave * 2.3 - swingTuck * 2.4;

				const knee: Vec2 = {
					x: hip.x + f * (5.2 - swingTuck * 1.1 + (isFront ? 0.8 : -0.5)),
					y: hip.y + (footWallY - hip.y) * 0.36 - 1.4 - swingTuck * 1.3,
				};
				const foot: Vec2 = { x: footWallX, y: footWallY };
				// Tilt sole to press flat against the vertical wall when braced, relax when swinging free
				const footAngle = (-0.42 + swingTuck * 0.52) * f;
				return {
					knee,
					foot,
					footAngle,
					grounded: Math.max(0, 0.82 * (1 - swingTuck * 0.85)),
				};
			}

			if (isClimbingLadder && !isPlantingLadder) {
				// True 4-limb foot-over-foot ladder rung climbing IK!
				const isFront = phaseSign > 0;
				const rungStep = a.ladderClimbPhase + (isFront ? 0 : Math.PI);
				const stepLift = ladderWorking ? (isFront ? 0.48 : 0.0) : Math.max(0, Math.sin(rungStep));
				const footRungY = ladderWorking
					? isFront
						? -4.6
						: 0.2
					: -stepLift * 5.8;
				const footRungX = (isFront ? 1.65 : -1.65) + ladderLeanDir * (0.6 + stepLift * 0.9);
				const kneeBendOut = 3.2 + stepLift * 1.9;
				const knee: Vec2 = {
					x: hip.x + ladderLeanDir * kneeBendOut + (isFront ? 0.7 : -0.7),
					y: hip.y + (footRungY - hip.y) * 0.46 - stepLift * 1.6,
				};
				return {
					knee,
					foot: { x: footRungX, y: footRungY },
					footAngle: (0.12 - stepLift * 0.18) * ladderLeanDir,
					grounded: Math.max(0.25, 1 - stepLift * 0.7),
				};
			}

			if (isWallTransit) {
				// Rhythmic vertical wall-brace stepping (not zero-G swimming!)
				const climbPhase = (a.transitPlan?.climbPhase ?? a.stridePhase) + (phaseSign < 0 ? Math.PI : 0);
				const stepLift = Math.max(0, Math.sin(climbPhase));
				const footX = phaseSign * 2.2 * f;
				const footY = -stepLift * 3.8;
				const knee: Vec2 = {
					x: hip.x + f * (2.6 + stepLift * 1.8),
					y: hip.y + (footY - hip.y) * 0.46 - stepLift * 1.4,
				};
				return {
					knee,
					foot: { x: footX, y: footY },
					footAngle: 0.18 * f,
					grounded: 0.25,
				};
			}

			if (!a.isWalking) {
				const stanceSpread =
					working || shove > 0 || isCrouchJump || squash > 0.15 || lowReach01 > 0.1
						? 3.4 + squash * 0.9 + jumpCrouchP * 0.7
						: 1.9;
				const footX = phaseSign * stanceSpread * f;
				const kneeFlare = totalCrouch * 0.52 + 0.8;
				const kneeX = hip.x + footX * 0.55 + f * kneeFlare;
				const kneeY = hip.y + (0 - hip.y) * 0.48 + totalCrouch * 0.26;
				const footAngle = highReach01 > 0.15 ? 0.28 * highReach01 * f : 0;
				return {
					knee: { x: kneeX, y: kneeY },
					foot: { x: footX, y: highReach01 > 0.15 ? -tiptoeLift * 0.55 : 0 },
					footAngle,
					grounded: Math.max(0.45, 1 - highReach01 * 0.45),
				};
			}

			const legPhase = a.stridePhase + (phaseSign < 0 ? Math.PI : 0);
			const swing = Math.sin(legPhase);
			const lift = Math.max(0, Math.cos(legPhase));
			const thighAngle = swing * 0.48 * f + 0.06 * f;
			const kneeBend = (0.14 + lift * 0.58 + totalCrouch * 0.07) * f;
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
				y: Math.min(0, footRawY - lift * 1.45),
			};
			const grounded = Math.max(0, 1 - Math.abs(foot.y) / 3.2);
			return {
				knee,
				foot,
				footAngle: lift * 0.24 * f,
				grounded,
			};
		};

		const frontLeg = solveLeg(1);
		const backLeg = solveLeg(-1);

		let frontElbow: Vec2;
		let frontHand: Vec2;
		let backElbow: Vec2;
		let backHand: Vec2;

		if (isCrouchJump) {
			// Arms swung back in anticipation of spring launch
			frontElbow = { x: shoulder.x - f * (2.2 + jumpCrouchP * 2.4), y: shoulder.y + 4.4 };
			frontHand = { x: shoulder.x - f * (3.6 + jumpCrouchP * 4.2), y: shoulder.y + 7.2 - jumpCrouchP * 1.2 };
			backElbow = { x: shoulder.x - f * (3.0 + jumpCrouchP * 2.0), y: shoulder.y + 4.2 };
			backHand = { x: shoulder.x - f * (5.2 + jumpCrouchP * 3.8), y: shoulder.y + 6.8 - jumpCrouchP * 1.4 };
		} else if (isAirborne) {
			// Dynamic mid-air arm counterbalance (reaching forward/out for balance!)
			const liftArm = a.vy > 40 ? -3.4 : -1.2;
			frontElbow = { x: shoulder.x + f * 4.8, y: shoulder.y + 1.8 + liftArm * 0.5 };
			frontHand = { x: shoulder.x + f * 9.4, y: shoulder.y + 1.2 + liftArm };
			backElbow = { x: shoulder.x - f * 4.2, y: shoulder.y + 1.6 + liftArm * 0.6 };
			backHand = { x: shoulder.x - f * 8.2, y: shoulder.y + 0.6 + liftArm * 1.1 };
		} else if (isRappelling) {
			// Back hand firmly grips the belay/brake line near waist/hip (feeding rope out during descent)
			const feedJitter = rappelPayingOut ? Math.sin(a.rappelStepPhase * 2.2) * 1.2 : 0;
			const jumarReach = rappelAscending ? Math.sin(a.rappelStepPhase) * 2.2 : 0;
			if (rappelAscending) {
				// Both hands hauling/jumaring up the vertical climbing line above chest
				backHand = { x: hip.x + f * 2.4, y: shoulder.y - 3.6 + jumarReach };
				backElbow = { x: (shoulder.x + backHand.x) * 0.5 - f * 2.2, y: (shoulder.y + backHand.y) * 0.5 + 1.8 };
			} else {
				backHand = {
					x: hip.x + f * 1.8 - f * feedJitter * 0.35,
					y: hip.y - 1.2 + feedJitter,
				};
				backElbow = {
					x: (shoulder.x + backHand.x) * 0.5 - f * 2.6,
					y: (shoulder.y + backHand.y) * 0.5 + 1.6,
				};
			}

			// Front hand reaches into the wall with the linen cloth to wipe strokes/drips/wet patches!
			if (working) {
				const sx = Math.cos(a.scrubPhase) * (a.isMopping ? 4.6 : 3.6);
				const sy = Math.sin(a.scrubPhase * 1.4) * (a.isMopping ? 2.6 : 2.1);
				if (a.hasActiveReachTarget) {
					const relX = (a.reachTargetX - a.x) / a.scale;
					const relY = (a.reachTargetY - a.y) / a.scale;
					const dxArm = relX - shoulder.x;
					const dyArm = relY - shoulder.y;
					const armDist = Math.hypot(dxArm, dyArm) || 0.001;
					const clampedDist = Math.min(13.8, Math.max(5.5, armDist));
					frontHand = {
						x: shoulder.x + (dxArm / armDist) * clampedDist + sx * 0.72,
						y: shoulder.y + (dyArm / armDist) * clampedDist + sy * 0.72,
					};
				} else {
					frontHand = {
						x: shoulder.x + f * 10.6 + sx,
						y: shoulder.y + 3.2 + sy,
					};
				}
				frontElbow = {
					x: (shoulder.x + frontHand.x) * 0.5 - f * 1.1,
					y: (shoulder.y + frontHand.y) * 0.5 + 1.9,
				};
			} else if (rappelAscending) {
				frontHand = { x: hip.x + f * 2.6, y: shoulder.y - 5.2 - jumarReach };
				frontElbow = { x: (shoulder.x + frontHand.x) * 0.5 + f * 1.8, y: (shoulder.y + frontHand.y) * 0.5 + 1.4 };
			} else {
				// Steady guide hand lightly steadying against the wall / holding folded cloth ready
				frontHand = {
					x: shoulder.x + f * 9.2,
					y: shoulder.y + 3.0 - (rig && rig.splashBraceTimer > 0 ? 2.8 : 0),
				};
				frontElbow = {
					x: (shoulder.x + frontHand.x) * 0.5 - f * 0.9,
					y: (shoulder.y + frontHand.y) * 0.5 + 2.2,
				};
			}
		} else if (isClimbingLadder) {
			if (isPlantingLadder) {
				// Both hands firmly gripping & guiding the two beechwood side rails upward onto the wall
				frontHand = { x: shoulder.x + f * 6.8, y: shoulder.y - 2.4 };
				frontElbow = { x: shoulder.x + f * 3.1, y: shoulder.y + 1.8 };
				backHand = { x: shoulder.x + f * 4.2, y: shoulder.y - 3.6 };
				backElbow = { x: shoulder.x + f * 1.2, y: shoulder.y + 1.4 };
			} else if (ladderSplashBrace) {
				// Wash water splash hit! Both hands lock tightly onto the wooden rails to brace
				frontHand = { x: shoulder.x + ladderLeanDir * 3.6, y: shoulder.y - 4.2 };
				frontElbow = { x: shoulder.x + ladderLeanDir * 4.4, y: shoulder.y + 1.2 };
				backHand = { x: shoulder.x - ladderLeanDir * 2.8, y: shoulder.y - 3.6 };
				backElbow = { x: shoulder.x - ladderLeanDir * 3.4, y: shoulder.y + 1.5 };
			} else if (ladderWorking) {
				// Back hand anchors firmly onto the wooden ladder rail at shoulder height
				backHand = { x: -ladderLeanDir * 2.4, y: shoulder.y - 2.6 };
				backElbow = {
					x: (shoulder.x + backHand.x) * 0.5 - f * 1.8,
					y: (shoulder.y + backHand.y) * 0.5 + 1.9,
				};

				// Front hand leans out with the folded linen cloth to scrub/blot/straighten!
				const sx = Math.cos(a.scrubPhase) * (a.isMopping ? 4.6 : 3.6);
				const sy = Math.sin(a.scrubPhase * 1.4) * (a.isMopping ? 2.6 : 2.1);
				if (a.hasActiveReachTarget) {
					const relX = (a.reachTargetX - a.x) / a.scale;
					const relY = (a.reachTargetY - a.y) / a.scale;
					const dxArm = relX - shoulder.x;
					const dyArm = relY - shoulder.y;
					const armDist = Math.hypot(dxArm, dyArm) || 0.001;
					const clampedDist = Math.min(14.5, Math.max(5.5, armDist));
					frontHand = {
						x: shoulder.x + (dxArm / armDist) * clampedDist + sx * 0.72,
						y: shoulder.y + (dyArm / armDist) * clampedDist + sy * 0.72,
					};
				} else {
					frontHand = { x: shoulder.x + f * 10.4 + sx, y: shoulder.y + 1.8 + sy };
				}
				frontElbow = {
					x: (shoulder.x + frontHand.x) * 0.5 - f * 1.1,
					y: (shoulder.y + frontHand.y) * 0.5 + 1.7,
				};
			} else {
				// Contralateral hand-over-hand climbing locked onto actual ladder rungs!
				// Front arm moves in antiphase with front leg (natural human ladder climbing)
				const frontArmLift = Math.max(0, Math.sin(a.ladderClimbPhase + Math.PI));
				const backArmLift = Math.max(0, Math.sin(a.ladderClimbPhase));
				frontHand = {
					x: 2.35 + ladderLeanDir * 1.4,
					y: shoulder.y - 2.4 - frontArmLift * 5.2,
				};
				frontElbow = {
					x: shoulder.x + 3.4 + ladderLeanDir * 0.8,
					y: (shoulder.y + frontHand.y) * 0.5 + 2.2,
				};
				backHand = {
					x: -2.35 + ladderLeanDir * 1.1,
					y: shoulder.y - 2.4 - backArmLift * 5.2,
				};
				backElbow = {
					x: shoulder.x - 3.2 + ladderLeanDir * 0.6,
					y: (shoulder.y + backHand.y) * 0.5 + 2.2,
				};
			}
		} else if (isWringing) {
			const wp = 1 - a.wringTimer / Math.max(0.05, a.wringDuration);
			const snap = Math.sin(wp * Math.PI * 4) * 2.8;
			frontHand = { x: shoulder.x + f * (8.4 + snap * 0.45), y: shoulder.y + 4.4 + snap };
			frontElbow = { x: shoulder.x + f * 3.6, y: shoulder.y + 4.6 + snap * 0.3 };
			backHand = { x: shoulder.x + f * (6.2 - snap * 0.35), y: shoulder.y + 5.2 - snap * 0.7 };
			backElbow = { x: shoulder.x + f * 2.2, y: shoulder.y + 5.6 };
		} else if (isGathering) {
			// Relaxed, natural standing arms while crew gathers and sizes up the job
			frontElbow = { x: shoulder.x + f * 2.4, y: shoulder.y + 5.1 };
			frontHand = { x: shoulder.x + f * 4.0, y: shoulder.y + 9.0 };
			backElbow = { x: shoulder.x - f * 2.0, y: shoulder.y + 5.2 };
			backHand = { x: shoulder.x - f * 2.8, y: shoulder.y + 9.2 };
		} else if (shove > 0) {
			const reach = 9.5 + shove * 4.5;
			frontElbow = { x: shoulder.x + f * (reach * 0.52), y: shoulder.y + 1.8 };
			frontHand = { x: shoulder.x + f * reach, y: shoulder.y - 0.6 - shove * 1.4 };
			backElbow = { x: shoulder.x + f * (reach * 0.46), y: shoulder.y + 2.8 };
			backHand = { x: shoulder.x + f * (reach * 0.92), y: shoulder.y + 0.4 - shove * 1.2 };
		} else if (working) {
			const sx = Math.cos(a.scrubPhase) * (a.isMopping ? 4.8 : 3.8);
			const sy = Math.sin(a.scrubPhase * 1.4) * (a.isMopping ? 2.8 : 2.2);

			if (isLedgeWorking) {
				// True physical IK-ish reach toward the target mark (up on tiptoes or leaning down over a ledge lip!)
				const relX = (a.reachTargetX - a.x) / a.scale;
				const relY = (a.reachTargetY - a.y) / a.scale;
				const dxArm = relX - shoulder.x;
				const dyArm = relY - shoulder.y;
				const maxArm = 13.5;
				const armDist = Math.hypot(dxArm, dyArm) || 0.001;
				const clampedDist = Math.min(maxArm, Math.max(5.5, armDist));
				frontHand = {
					x: shoulder.x + (dxArm / armDist) * clampedDist + sx * 0.72,
					y: shoulder.y + (dyArm / armDist) * clampedDist + sy * 0.72,
				};
				frontElbow = {
					x: (shoulder.x + frontHand.x) * 0.5 - f * 1.3,
					y: (shoulder.y + frontHand.y) * 0.5 + (highReach01 > 0.3 ? 1.2 : 1.8),
				};

				// Opposite arm counterbalances backward/upward when leaning low over a ledge lip!
				backElbow = {
					x: shoulder.x - f * (2.8 + lowReach01 * 3.2),
					y: shoulder.y + 4.6 - lowReach01 * 3.8,
				};
				backHand = {
					x: shoulder.x - f * (4.4 + lowReach01 * 5.2),
					y: shoulder.y + 8.8 - lowReach01 * 6.8,
				};
			} else {
				frontHand = {
					x: shoulder.x + f * 9.8 + sx,
					y: shoulder.y + (a.isMopping ? 10.2 : 6.4) + sy,
				};
				frontElbow = {
					x: (shoulder.x + frontHand.x) * 0.5 - f * 1.4,
					y: (shoulder.y + frontHand.y) * 0.5 + 1.8,
				};
				backElbow = { x: shoulder.x - f * 2.6, y: shoulder.y + 4.8 };
				backHand = { x: shoulder.x - f * 4.2, y: shoulder.y + 9.2 };
			}
		} else {
			const armSwing = a.isWalking ? -stride * 0.45 : 0;
			if (a.wardrobe.carryingCloth && a.isWalking) {
				frontElbow = { x: shoulder.x + f * 4.6, y: shoulder.y + 3.4 };
				frontHand = {
					x: shoulder.x + f * (9.2 + strideCos * 0.6),
					y: shoulder.y + 4.4 - Math.abs(stride) * 0.7,
				};
			} else {
				const frontUpperAngle = (0.34 + armSwing * 0.5) * f;
				frontElbow = {
					x: shoulder.x + Math.sin(frontUpperAngle) * 5.6,
					y: shoulder.y + Math.cos(frontUpperAngle) * 5.6,
				};
				frontHand = {
					x: frontElbow.x + f * (4.2 + strideCos * 0.4),
					y: frontElbow.y + 2.2,
				};
			}

			const backUpperAngle = (-0.24 - armSwing * 0.85 - squash * 0.35) * f;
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
			backFootAngle: backLeg.footAngle,
			frontKnee: frontLeg.knee,
			frontFoot: frontLeg.foot,
			frontFootAngle: frontLeg.footAngle,
			backElbow,
			backHand,
			frontElbow,
			frontHand,
			footBackGrounded: backLeg.grounded,
			footFrontGrounded: frontLeg.grounded,
		};
	}

	/**
	 * Draw an anatomically tapered limb segment (thigh -> knee, knee -> cuff, shoulder -> elbow -> cuff)
	 * shaded purely with directional upper-left museum skylight (ZERO flat cartoon outlines!).
	 */
	private drawTaperedLimb(
		ctx: CanvasRenderingContext2D,
		ax: number,
		ay: number,
		bx: number,
		by: number,
		r0: number,
		r1: number,
		lightColor: string,
		midColor: string,
		_shadeColor: string
	): void {
		const dx = bx - ax;
		const dy = by - ay;
		const len = Math.hypot(dx, dy);
		if (len < 0.05) return;

		const nx = -dy / len;
		const ny = dx / len;
		const ang = Math.atan2(ny, nx);

		ctx.fillStyle = midColor;
		ctx.beginPath();
		ctx.moveTo(ax + nx * r0, ay + ny * r0);
		ctx.lineTo(bx + nx * r1, by + ny * r1);
		ctx.arc(bx, by, r1, ang, ang + Math.PI, false);
		ctx.lineTo(ax - nx * r0, ay - ny * r0);
		ctx.arc(ax, ay, r0, ang + Math.PI, ang, false);
		ctx.closePath();
		ctx.fill();

		// Fast upper-left skylight highlight edge strip (eliminates ~10 CanvasGradient allocations per caretaker/frame)
		const lightDot = nx * -0.65 + ny * -0.76;
		const gSign = lightDot >= 0 ? 1 : -1;
		const lnx = nx * gSign;
		const lny = ny * gSign;
		ctx.strokeStyle = lightColor;
		ctx.lineWidth = Math.max(0.45, Math.min(r0, r1) * 0.52);
		ctx.lineCap = 'round';
		ctx.beginPath();
		ctx.moveTo(ax + lnx * (r0 * 0.58), ay + lny * (r0 * 0.58));
		ctx.lineTo(bx + lnx * (r1 * 0.58), by + lny * (r1 * 0.58));
		ctx.stroke();
	}

	/**
	 * 3D height-aware skylight cast shadow + grounded shoe ambient occlusion.
	 * When grounded: crisp dark AO under each planted shoe sole + directional wall/ledge shadow.
	 * When airborne: shadow physically detaches down-right proportional to `heightOffSurface`,
	 * softening and spreading slightly until snapping crisp again on landing!
	 */
	private drawPersonShadow(
		ctx: CanvasRenderingContext2D,
		a: CaretakerAgent,
		pose: ArticulatedPose,
		scale: number
	): void {
		const alphaScale = Math.max(0.25, a.emerge);
		const heightPx = Math.max(0, a.heightOffSurface);
		const isAirborne = heightPx > 1.5;
		const hNorm = Math.min(1, heightPx / 135);

		// Special case: Detached Preiser Wall Shadow when rappelling!
		// The figure leans ~7-10px out from the vertical paper wall while their boot soles press flat
		// against the paper, so the skylight shadow offsets down-right at the head/torso and tightens
		// cleanly toward the braced boots.
		if (a.locoState === 'rappelling') {
			const offX = 7.4 * scale;
			const offY = 8.8 * scale;
			const bootOffX = 2.1 * scale;
			const bootOffY = 2.6 * scale;
			const passes = [
				{ alpha: 0.068 * alphaScale, extraW: 2.0, mult: 1.08 },
				{ alpha: 0.125 * alphaScale, extraW: 0.6, mult: 0.98 },
			];
			for (const pass of passes) {
				ctx.save();
				ctx.scale(scale, scale);
				ctx.strokeStyle = `rgba(22, 18, 14, ${pass.alpha.toFixed(3)})`;
				ctx.fillStyle = `rgba(22, 18, 14, ${pass.alpha.toFixed(3)})`;
				ctx.lineCap = 'round';
				ctx.lineJoin = 'round';

				const ox = (offX / scale) * pass.mult;
				const oy = (offY / scale) * pass.mult;
				const box = (bootOffX / scale) * pass.mult;
				const boy = (bootOffY / scale) * pass.mult;

				// Legs connecting detached hip shadow to tighter wall-braced boot shadows
				ctx.lineWidth = 2.5 + pass.extraW;
				ctx.beginPath();
				ctx.moveTo(pose.hip.x + ox * 0.85, pose.hip.y + oy * 0.85);
				ctx.lineTo(pose.backKnee.x + (ox + box) * 0.45, pose.backKnee.y + (oy + boy) * 0.45);
				ctx.lineTo(pose.backFoot.x + box, pose.backFoot.y + boy);
				ctx.moveTo(pose.hip.x + ox * 0.85, pose.hip.y + oy * 0.85);
				ctx.lineTo(pose.frontKnee.x + (ox + box) * 0.45, pose.frontKnee.y + (oy + boy) * 0.45);
				ctx.lineTo(pose.frontFoot.x + box, pose.frontFoot.y + boy);
				ctx.stroke();

				// Torso leaning out into harness
				ctx.lineWidth = 5.4 + pass.extraW;
				ctx.beginPath();
				ctx.moveTo(pose.hip.x + ox * 0.85, pose.hip.y + oy * 0.85);
				ctx.lineTo(pose.shoulder.x + ox, pose.shoulder.y + oy);
				ctx.stroke();

				// Arms
				ctx.lineWidth = 1.9 + pass.extraW * 0.6;
				ctx.beginPath();
				ctx.moveTo(pose.shoulder.x + ox, pose.shoulder.y + oy);
				ctx.lineTo(pose.backElbow.x + ox * 0.92, pose.backElbow.y + oy * 0.92);
				ctx.lineTo(pose.backHand.x + ox * 0.85, pose.backHand.y + oy * 0.85);
				ctx.moveTo(pose.shoulder.x + ox, pose.shoulder.y + oy);
				ctx.lineTo(pose.frontElbow.x + ox * 0.65, pose.frontElbow.y + oy * 0.65);
				ctx.lineTo(pose.frontHand.x + box * 1.1, pose.frontHand.y + boy * 1.1);
				ctx.stroke();

				// Head shadow furthest from wall
				ctx.beginPath();
				ctx.ellipse(
					pose.head.x + ox * 1.06,
					pose.head.y + oy * 1.06,
					2.9 + pass.extraW * 0.35,
					3.2 + pass.extraW * 0.35,
					0,
					0,
					Math.PI * 2
				);
				ctx.fill();
				ctx.restore();
			}

			// Tight AO contact smudges directly behind the paper-braced boot soles
			ctx.save();
			ctx.scale(scale, scale);
			const shoes = [
				{ pt: pose.backFoot, g: pose.footBackGrounded },
				{ pt: pose.frontFoot, g: pose.footFrontGrounded },
			];
			for (const sh of shoes) {
				if (sh.g <= 0.08) continue;
				ctx.beginPath();
				ctx.ellipse(sh.pt.x + a.facing * 1.2, sh.pt.y + 0.6, 1.35, 2.2 * sh.g, 0, 0, Math.PI * 2);
				ctx.fillStyle = `rgba(17, 14, 11, ${(0.24 * sh.g * alphaScale).toFixed(3)})`;
				ctx.fill();
			}
			ctx.restore();
			return;
		}

		// Special case: Height-aware Detached Wall Shadow when climbing a propped studio ladder!
		// Offset widens lower on the ladder (further off the wall) and tightens toward the top rungs!
		if (a.locoState === 'climbing_ladder' && a.ladderRig && a.ladderRig.state !== 'planting') {
			const offFactor = 1 - Math.min(0.85, a.ladderHeightFrac * 0.82);
			const offX = (2.8 + 6.4 * offFactor) * scale;
			const offY = (3.2 + 7.4 * offFactor) * scale;
			const passes = [
				{ alpha: 0.062 * alphaScale, extraW: 1.9, mult: 1.07 },
				{ alpha: 0.118 * alphaScale, extraW: 0.5, mult: 0.98 },
			];
			for (const pass of passes) {
				ctx.save();
				ctx.scale(scale, scale);
				ctx.strokeStyle = `rgba(22, 18, 14, ${pass.alpha.toFixed(3)})`;
				ctx.fillStyle = `rgba(22, 18, 14, ${pass.alpha.toFixed(3)})`;
				ctx.lineCap = 'round';
				ctx.lineJoin = 'round';

				const ox = (offX / scale) * pass.mult;
				const oy = (offY / scale) * pass.mult;

				ctx.lineWidth = 2.4 + pass.extraW;
				ctx.beginPath();
				ctx.moveTo(pose.hip.x + ox, pose.hip.y + oy);
				ctx.lineTo(pose.backKnee.x + ox * 0.95, pose.backKnee.y + oy * 0.95);
				ctx.lineTo(pose.backFoot.x + ox * 0.9, pose.backFoot.y + oy * 0.9);
				ctx.moveTo(pose.hip.x + ox, pose.hip.y + oy);
				ctx.lineTo(pose.frontKnee.x + ox * 0.95, pose.frontKnee.y + oy * 0.95);
				ctx.lineTo(pose.frontFoot.x + ox * 0.9, pose.frontFoot.y + oy * 0.9);
				ctx.stroke();

				ctx.lineWidth = 5.2 + pass.extraW;
				ctx.beginPath();
				ctx.moveTo(pose.hip.x + ox, pose.hip.y + oy);
				ctx.lineTo(pose.shoulder.x + ox * 0.92, pose.shoulder.y + oy * 0.92);
				ctx.stroke();

				ctx.lineWidth = 1.85 + pass.extraW * 0.55;
				ctx.beginPath();
				ctx.moveTo(pose.shoulder.x + ox * 0.92, pose.shoulder.y + oy * 0.92);
				ctx.lineTo(pose.backElbow.x + ox * 0.9, pose.backElbow.y + oy * 0.9);
				ctx.lineTo(pose.backHand.x + ox * 0.85, pose.backHand.y + oy * 0.85);
				ctx.moveTo(pose.shoulder.x + ox * 0.92, pose.shoulder.y + oy * 0.92);
				ctx.lineTo(pose.frontElbow.x + ox * 0.88, pose.frontElbow.y + oy * 0.88);
				ctx.lineTo(pose.frontHand.x + ox * 0.8, pose.frontHand.y + oy * 0.8);
				ctx.stroke();

				ctx.beginPath();
				ctx.ellipse(
					pose.head.x + ox * 0.9,
					pose.head.y + oy * 0.9,
					2.85 + pass.extraW * 0.32,
					3.15 + pass.extraW * 0.32,
					0,
					0,
					Math.PI * 2
				);
				ctx.fill();
				ctx.restore();
			}
			return;
		}

		// 1. Subtle proximity shadow cast directly onto the gallery wall behind the Preiser figure
		const wallOffX = (2.1 + hNorm * 4.5) * scale;
		const wallOffY = (2.6 + hNorm * 5.2) * scale;
		const wallAlpha = (0.095 - hNorm * 0.042) * alphaScale;
		if (wallAlpha > 0.015) {
			ctx.save();
			ctx.translate(wallOffX, wallOffY);
			ctx.scale(scale * (1 + hNorm * 0.08), scale * (1 + hNorm * 0.06));
			ctx.fillStyle = `rgba(24, 20, 16, ${wallAlpha.toFixed(3)})`;
			ctx.strokeStyle = `rgba(24, 20, 16, ${wallAlpha.toFixed(3)})`;
			ctx.lineCap = 'round';
			ctx.lineJoin = 'round';
			ctx.lineWidth = 4.6 + hNorm * 1.4;
			ctx.beginPath();
			ctx.moveTo(pose.hip.x, pose.hip.y + 1);
			ctx.lineTo(pose.shoulder.x, pose.shoulder.y);
			ctx.stroke();
			ctx.beginPath();
			ctx.ellipse(pose.head.x, pose.head.y, 2.8 + hNorm * 0.5, 3.1 + hNorm * 0.5, 0, 0, Math.PI * 2);
			ctx.fill();
			ctx.restore();
		}

		// 2. Ground / ledge projected shadow (physically detaches down-right when airborne!)
		const detachX = Math.min(46, heightPx * 0.32);
		const detachY = Math.min(140, heightPx);
		const spread = 1 + hNorm * 0.34;
		const groundFade = 1 - hNorm * 0.58;

		const passes = [
			{
				alpha: 0.082 * alphaScale * groundFade,
				extraW: 1.6 + hNorm * 2.2,
				offX: 1.0 + detachX,
				offY: 1.0 + detachY,
			},
			{
				alpha: 0.145 * alphaScale * groundFade,
				extraW: hNorm * 1.1,
				offX: detachX * 0.96,
				offY: 0.35 + detachY,
			},
		];

		for (const pass of passes) {
			if (pass.alpha <= 0.01) continue;
			ctx.save();
			ctx.transform(
				spread,
				0,
				0.58 + hNorm * 0.14,
				0.3 + hNorm * 0.06,
				pass.offX,
				pass.offY
			);
			ctx.scale(scale, scale);
			ctx.strokeStyle = `rgba(22, 18, 14, ${pass.alpha.toFixed(3)})`;
			ctx.fillStyle = `rgba(22, 18, 14, ${pass.alpha.toFixed(3)})`;
			ctx.lineCap = 'round';
			ctx.lineJoin = 'round';

			ctx.lineWidth = 2.4 + pass.extraW;
			ctx.beginPath();
			ctx.moveTo(pose.hip.x, pose.hip.y);
			ctx.lineTo(pose.backKnee.x, pose.backKnee.y);
			ctx.lineTo(pose.backFoot.x, pose.backFoot.y);
			ctx.moveTo(pose.hip.x, pose.hip.y);
			ctx.lineTo(pose.frontKnee.x, pose.frontKnee.y);
			ctx.lineTo(pose.frontFoot.x, pose.frontFoot.y);
			ctx.stroke();

			ctx.lineWidth = 5.2 + pass.extraW;
			ctx.beginPath();
			ctx.moveTo(pose.hip.x, pose.hip.y + 1.5);
			ctx.lineTo(pose.shoulder.x, pose.shoulder.y);
			ctx.stroke();

			ctx.lineWidth = 1.9 + pass.extraW * 0.6;
			ctx.beginPath();
			ctx.moveTo(pose.shoulder.x, pose.shoulder.y + 1);
			ctx.lineTo(pose.backElbow.x, pose.backElbow.y);
			ctx.lineTo(pose.backHand.x, pose.backHand.y);
			ctx.moveTo(pose.shoulder.x, pose.shoulder.y + 1);
			ctx.lineTo(pose.frontElbow.x, pose.frontElbow.y);
			ctx.lineTo(pose.frontHand.x, pose.frontHand.y);
			ctx.stroke();

			ctx.beginPath();
			ctx.ellipse(pose.head.x, pose.head.y, 2.8 + pass.extraW * 0.35, 3.1 + pass.extraW * 0.35, 0, 0, Math.PI * 2);
			ctx.fill();
			ctx.restore();
		}

		// 3. Crisp dark ambient-occlusion contact shadows directly under each planted shoe sole!
		if (!isAirborne) {
			ctx.save();
			ctx.scale(scale, scale);
			const shoes = [
				{ pt: pose.backFoot, g: pose.footBackGrounded },
				{ pt: pose.frontFoot, g: pose.footFrontGrounded },
			];
			for (const sh of shoes) {
				if (sh.g <= 0.05) continue;
				const g2 = sh.g * sh.g;
				ctx.beginPath();
				ctx.ellipse(sh.pt.x + a.facing * 0.65, 0.75, 2.55 * sh.g + 0.55, 0.95, 0, 0, Math.PI * 2);
				ctx.fillStyle = `rgba(17, 14, 11, ${(0.34 * g2 * alphaScale).toFixed(3)})`;
				ctx.fill();
			}
			ctx.restore();
		} else if (hNorm < 0.88) {
			// Soft detached elliptical drop shadow spot on the landing surface directly below the jumper
			const spotAlpha = (1 - hNorm) * (1 - hNorm) * 0.19 * alphaScale;
			ctx.save();
			ctx.translate(detachX, detachY + 0.8);
			ctx.scale(scale, scale);
			ctx.beginPath();
			ctx.ellipse(0, 0, 4.4 * spread, 1.35 * spread, 0, 0, Math.PI * 2);
			ctx.fillStyle = `rgba(17, 14, 11, ${spotAlpha.toFixed(3)})`;
			ctx.fill();
			ctx.restore();
		}
	}

	/**
	 * Preiser H0-Scale Architectural Miniature Renderer:
	 * - Zero cartoon ink outlines.
	 * - Tapered anatomical limbs & sculpted shoes.
	 * - Directional upper-left museum skylight shading & cool-umber lower-right flanks.
	 * - Tailored studio coat/apron with ambient occlusion under chin, arms, and coat hem.
	 * - Gravity-driven 3-node Verlet hanging stained linen cloth tail!
	 */
	private drawMiniaturePerson(
		ctx: CanvasRenderingContext2D,
		a: CaretakerAgent,
		cx: number,
		cy: number,
		sx: number,
		sy: number
	): void {
		const s = a.scale;
		const f = a.facing;
		const w = a.wardrobe;
		const pose = this.computePose(a);

		ctx.save();
		ctx.translate(cx, cy);

		// 3D height-aware cast shadow & grounded shoe AO
		this.drawPersonShadow(ctx, a, pose, s);

		ctx.scale(s, s);

		// Back arm (precomputed ~22% deeper shade for natural 3D depth separation without ink outlines)
		this.drawTaperedLimb(
			ctx,
			pose.shoulder.x - f * 0.65,
			pose.shoulder.y + 1.15,
			pose.backElbow.x,
			pose.backElbow.y,
			1.24,
			0.94,
			w.backSleeveLight,
			w.backSleeveMid,
			w.backSleeveDark
		);
		this.drawTaperedLimb(
			ctx,
			pose.backElbow.x,
			pose.backElbow.y,
			pose.backHand.x,
			pose.backHand.y,
			0.92,
			0.72,
			w.backSleeveLight,
			w.backSleeveMid,
			w.backSleeveDark
		);
		this.drawSculptedHand(ctx, pose.backHand.x, pose.backHand.y, w.skin, w.skinShade);

		// Back leg (tapered thigh -> knee -> trouser cuff) & sculpted leather shoe
		this.drawTaperedLimb(
			ctx,
			pose.hip.x - f * 0.45,
			pose.hip.y,
			pose.backKnee.x,
			pose.backKnee.y,
			1.58,
			1.12,
			w.backLegLight,
			w.trousersBack,
			w.backLegDark
		);
		this.drawTaperedLimb(
			ctx,
			pose.backKnee.x,
			pose.backKnee.y,
			pose.backFoot.x,
			pose.backFoot.y - 0.9,
			1.08,
			0.82,
			w.backLegLight,
			w.trousersBack,
			w.backLegDark
		);
		this.drawSculptedShoe(ctx, pose.backFoot.x, pose.backFoot.y, f, pose.backFootAngle, '#171513', '#2E2A25');

		// Front leg (tapered thigh -> knee -> trouser cuff) & sculpted leather shoe
		this.drawTaperedLimb(
			ctx,
			pose.hip.x + f * 0.45,
			pose.hip.y,
			pose.frontKnee.x,
			pose.frontKnee.y,
			1.66,
			1.16,
			w.trousersLight,
			w.trousers,
			w.trousersBack
		);
		this.drawTaperedLimb(
			ctx,
			pose.frontKnee.x,
			pose.frontKnee.y,
			pose.frontFoot.x,
			pose.frontFoot.y - 0.9,
			1.12,
			0.86,
			w.trousersLight,
			w.trousers,
			w.trousersBack
		);
		this.drawSculptedShoe(ctx, pose.frontFoot.x, pose.frontFoot.y, f, pose.frontFootAngle, '#24211D', '#4A433B');

		// Tailored studio smock / coat torso with directional upper-left museum skylight shading
		ctx.save();
		ctx.translate(pose.hip.x, pose.hip.y);
		ctx.rotate(pose.torsoAngle);

		// Slight coat-hem flare when airborne or sprinting
		const hemFlare = a.locoState === 'airborne' ? 0.65 : a.isWalking ? 0.25 : 0;

		const coatGrad = ctx.createLinearGradient(-3.6, -12.5, 3.8, 2.2);
		coatGrad.addColorStop(0, w.coatLight);
		coatGrad.addColorStop(0.52, w.coat);
		coatGrad.addColorStop(1, w.coatShade);

		ctx.beginPath();
		ctx.moveTo(-2.65, -12.2);
		ctx.quadraticCurveTo(0, -13.5, 2.65, -12.2);
		ctx.quadraticCurveTo(3.25 + hemFlare * 0.3, -5.2, 3.65 + hemFlare, 1.5);
		ctx.quadraticCurveTo(0, 2.45, -3.65 - hemFlare, 1.5);
		ctx.quadraticCurveTo(-3.25 - hemFlare * 0.3, -5.2, -2.65, -12.2);
		ctx.closePath();
		ctx.fillStyle = coatGrad;
		ctx.fill();

		// Soft ambient occlusion shadow under the coat hem & trailing shadow flank (zero ink stroke!)
		ctx.save();
		ctx.clip();
		const hemAo = ctx.createLinearGradient(0, -0.8, 0, 2.5);
		hemAo.addColorStop(0, 'rgba(28, 23, 18, 0)');
		hemAo.addColorStop(1, 'rgba(28, 23, 18, 0.26)');
		ctx.fillStyle = hemAo;
		ctx.fillRect(-5, -1, 10, 4);

		// Subtle directional lapel / seam fold along chest
		ctx.fillStyle = 'rgba(28, 23, 18, 0.14)';
		ctx.beginPath();
		ctx.moveTo(f * 0.7, -12.6);
		ctx.lineTo(f * 1.35, -7.2);
		ctx.lineTo(f * 0.65, -7.6);
		ctx.closePath();
		ctx.fill();

		// Subtle collar rim catching upper-left skylight
		ctx.fillStyle = w.coatLight;
		ctx.beginPath();
		ctx.ellipse(-0.4, -12.4, 2.1, 0.75, -0.15, 0, Math.PI * 2);
		ctx.fill();

		// Soft ambient occlusion pocket tucked under front shoulder/arm
		const armAo = ctx.createRadialGradient(f * 0.9, -9.2, 0.4, f * 0.9, -8.8, 3.4);
		armAo.addColorStop(0, 'rgba(24, 20, 16, 0.22)');
		armAo.addColorStop(1, 'rgba(24, 20, 16, 0)');
		ctx.fillStyle = armAo;
		ctx.fillRect(-4, -12.5, 8, 8);
		ctx.restore();

		// Woven conservator's linen apron (shaded purely with fabric light/shadow, zero cartoon outline)
		if (w.hasApron) {
			const apronGrad = ctx.createLinearGradient(-2.5, -9.5, 3.4, 3.0);
			apronGrad.addColorStop(0, '#F5F2E8');
			apronGrad.addColorStop(0.58, '#E4DFD3');
			apronGrad.addColorStop(1, '#BEB6A5');

			ctx.fillStyle = apronGrad;
			ctx.beginPath();
			ctx.moveTo(f * 0.15, -9.3);
			ctx.lineTo(f * 2.95, -9.0);
			ctx.lineTo(f * 3.35 + hemFlare * 0.4 * f, 2.9);
			ctx.quadraticCurveTo(f * 1.4, 3.4, -f * 0.55, 2.7);
			ctx.closePath();
			ctx.fill();

			// Waist tie shadow crease
			ctx.fillStyle = 'rgba(34, 29, 23, 0.16)';
			ctx.fillRect(-0.8, -2.5, 3.9, 0.65);
		}
		ctx.restore();

		// Waist climbing harness & brushed-steel figure-8 descender when rappelling
		if (a.locoState === 'rappelling') {
			drawRappelHarness(ctx, pose.hip.x, pose.hip.y, pose.torsoAngle, f);
		}

		// Compact folded beechwood studio ladder carried diagonally across the back shoulder
		if (
			a.ladderCarryTimer > 0 &&
			a.locoState !== 'climbing_ladder' &&
			a.locoState !== 'rappelling' &&
			a.phase !== 'peeking' &&
			a.phase !== 'tucking'
		) {
			drawCarriedLadder(ctx, pose.shoulder.x, pose.shoulder.y, pose.torsoAngle, f);
		}

		// Tapered neck with chin cast ambient-occlusion shadow
		this.drawTaperedLimb(
			ctx,
			pose.shoulder.x,
			pose.shoulder.y - 0.6,
			pose.head.x,
			pose.head.y + 2.1,
			0.92,
			0.82,
			w.skin,
			w.skinShade,
			w.neckShade
		);

		// Sculpted head & multi-shape hair with upper-left skylight sheen (ZERO cartoon outline!)
		ctx.save();
		ctx.translate(pose.head.x, pose.head.y);
		ctx.rotate(pose.headTilt);

		const headGrad = ctx.createRadialGradient(-1.1, -1.2, 0.35, 0.25, 0.35, 3.6);
		headGrad.addColorStop(0, w.skinLight);
		headGrad.addColorStop(0.55, w.skin);
		headGrad.addColorStop(1, w.skinShade);

		ctx.beginPath();
		ctx.ellipse(0, 0, 2.75, 3.15, 0, 0, Math.PI * 2);
		ctx.fillStyle = headGrad;
		ctx.fill();

		// Soft sculpted nose bridge hint on profile side
		ctx.fillStyle = w.skinLight;
		ctx.beginPath();
		ctx.ellipse(f * 2.35, 0.15, 0.6, 0.85, f * 0.15, 0, Math.PI * 2);
		ctx.fill();

		// Subtle under-brow / cheekbone shadow modulation
		ctx.fillStyle = 'rgba(54, 38, 28, 0.14)';
		ctx.beginPath();
		ctx.ellipse(f * 1.15, 1.35, 1.45, 0.85, -f * 0.15, 0, Math.PI * 2);
		ctx.fill();

		// Multi-shape sculpted hair mass + warm top-left skylight crown sheen
		const hairGrad = ctx.createRadialGradient(-1.0, -2.0, 0.3, 0, -0.3, 3.9);
		hairGrad.addColorStop(0, w.hairSheen);
		hairGrad.addColorStop(0.45, w.hair);
		hairGrad.addColorStop(1, '#12100E');
		ctx.fillStyle = hairGrad;

		// Primary crown silhouette
		ctx.beginPath();
		ctx.arc(-f * 0.35, -0.58, 2.9, Math.PI * 0.9, Math.PI * 2.12);
		ctx.quadraticCurveTo(f * 1.45, -2.05, -f * 2.45, 0.72);
		ctx.closePath();
		ctx.fill();

		// Side temple & nape lock
		ctx.beginPath();
		ctx.ellipse(-f * 1.8, -0.05, 1.38, 2.2, f * 0.16, 0, Math.PI * 2);
		ctx.fill();

		// Distinct sculpted hair silhouette per caretaker
		if (w.hairStyle === 'bun') {
			ctx.beginPath();
			ctx.arc(-f * 3.25, -1.05, 1.42, 0, Math.PI * 2);
			ctx.fill();
			ctx.fillStyle = w.hairSheen;
			ctx.beginPath();
			ctx.ellipse(-f * 3.45, -1.5, 0.65, 0.42, -0.35, 0, Math.PI * 2);
			ctx.fill();
		} else if (w.hairStyle === 'tousled') {
			ctx.beginPath();
			ctx.arc(f * 0.88, -2.6, 1.18, 0, Math.PI * 2);
			ctx.arc(-f * 1.35, -2.35, 1.05, 0, Math.PI * 2);
			ctx.fill();
		} else {
			ctx.beginPath();
			ctx.ellipse(f * 0.35, -2.55, 1.7, 0.85, -f * 0.12, 0, Math.PI * 2);
			ctx.fill();
		}

		// Subtle warm top-left skylight hair-crown sheen crescent
		ctx.fillStyle = 'rgba(255, 248, 232, 0.18)';
		ctx.beginPath();
		ctx.ellipse(-0.9, -2.35, 1.35, 0.48, -0.38, 0, Math.PI * 2);
		ctx.fill();

		ctx.restore();

		// Tool in hand: folded linen blotting cloth WITH 3-node gravity-driven Verlet tail, or sculpted gum eraser!
		if (a.shoveTimer === 0) {
			if (a.isMopping || w.carryingCloth) {
				this.drawVerletBlottingCloth(ctx, a, pose, sx, sy);
			} else {
				ctx.save();
				ctx.translate(pose.frontHand.x, pose.frontHand.y);
				ctx.rotate(f * -0.4 + (a.isScrubbing ? Math.sin(a.scrubPhase) * 0.34 : 0));

				// Sculpted pink-beige archival gum eraser with paper sleeve (no cartoon outline!)
				const erGrad = ctx.createLinearGradient(-2.0, -3.9, 2.2, 3.9);
				erGrad.addColorStop(0, '#F3DFD6');
				erGrad.addColorStop(0.55, '#E4C9BC');
				erGrad.addColorStop(1, '#B89A8D');
				ctx.fillStyle = erGrad;
				ctx.beginPath();
				ctx.roundRect(-2.0, -3.9, 4.0, 7.8, 0.85);
				ctx.fill();

				if (a.stainAlpha > 0.04) {
					ctx.fillStyle = `rgba(${Math.round(a.stainR)},${Math.round(a.stainG)},${Math.round(a.stainB)},${(a.stainAlpha * 0.58).toFixed(3)})`;
					ctx.beginPath();
					ctx.roundRect(-1.95, -3.85, 3.9, 2.4, 0.6);
					ctx.fill();
				}

				const sleeveGrad = ctx.createLinearGradient(-2.0, -0.8, 2.0, 3.0);
				sleeveGrad.addColorStop(0, '#FAF8F2');
				sleeveGrad.addColorStop(1, '#D2CCC0');
				ctx.fillStyle = sleeveGrad;
				ctx.fillRect(-2.0, -0.75, 4.0, 3.7);
				ctx.restore();
			}
		}

		// Front arm (tapered upper sleeve -> elbow -> tapered cuff, directional skylight shading)
		this.drawTaperedLimb(
			ctx,
			pose.shoulder.x + f * 0.5,
			pose.shoulder.y + 1.1,
			pose.frontElbow.x,
			pose.frontElbow.y,
			1.34,
			1.02,
			w.coatLight,
			w.coat,
			w.coatShade
		);
		this.drawTaperedLimb(
			ctx,
			pose.frontElbow.x,
			pose.frontElbow.y,
			pose.frontHand.x,
			pose.frontHand.y,
			1.0,
			0.78,
			w.coatLight,
			w.coat,
			w.coatShade
		);
		this.drawSculptedHand(ctx, pose.frontHand.x, pose.frontHand.y, w.skinLight, w.skinShade);

		ctx.restore();
	}

	/**
	 * Render the folded, pigment-stained archival linen blotting cloth WITH its gravity-driven
	 * 3-node Verlet hanging corner/tail trailing behind movement, lifting during drops, and
	 * whipping crisply when wrung!
	 */
	private drawVerletBlottingCloth(
		ctx: CanvasRenderingContext2D,
		a: CaretakerAgent,
		pose: ArticulatedPose,
		sx: number,
		sy: number
	): void {
		const f = a.facing;
		const s = a.scale;
		const towelScale = a.isMopping ? 1.3 : 1.16;

		// 1. Gravity-driven 3-node Verlet hanging cloth corner/tail in local scaled coordinates
		const n0 = a.clothTail[0];
		const n1 = a.clothTail[1];
		const n2 = a.clothTail[2];

		const p0x = (n0.x - a.x) / s;
		const p0y = (n0.y - a.y) / s;
		const p1x = (n1.x - a.x) / s;
		const p1y = (n1.y - a.y) / s;
		const p2x = (n2.x - a.x) / s;
		const p2y = (n2.y - a.y) / s;

		// Build a soft tapered linen ribbon along the 3 Verlet nodes
		const dx01 = p1x - p0x;
		const dy01 = p1y - p0y;
		const len01 = Math.hypot(dx01, dy01) || 1;
		const perp0x = -dy01 / len01;
		const perp0y = dx01 / len01;

		const dx12 = p2x - p1x;
		const dy12 = p2y - p1y;
		const len12 = Math.hypot(dx12, dy12) || 1;
		const perp1x = -dy12 / len12;
		const perp1y = dx12 / len12;

		const w0 = 2.6 * towelScale;
		const w1 = 2.0 * towelScale;
		const w2 = 1.15 * towelScale;

		const tailGrad = ctx.createLinearGradient(p0x - 2, p0y - 1, p2x + 2, p2y + 2);
		tailGrad.addColorStop(0, a.isMopping ? '#E5E0CE' : '#F3EFE4');
		tailGrad.addColorStop(1, a.isMopping ? '#BFB7A2' : '#D5CEBD');

		ctx.save();
		ctx.beginPath();
		ctx.moveTo(p0x + perp0x * w0, p0y + perp0y * w0);
		ctx.quadraticCurveTo(p1x + perp1x * w1, p1y + perp1y * w1, p2x + perp1x * w2, p2y + perp1y * w2);
		ctx.quadraticCurveTo(p2x + (dx12 / len12) * 1.1, p2y + (dy12 / len12) * 1.1, p2x - perp1x * w2, p2y - perp1y * w2);
		ctx.quadraticCurveTo(p1x - perp1x * w1, p1y - perp1y * w1, p0x - perp0x * w0, p0y - perp0y * w0);
		ctx.closePath();
		ctx.fillStyle = tailGrad;
		ctx.fill();

		// Carry vivid absorbed mineral pigment down into the hanging damp Verlet tail!
		if (a.stainAlpha > 0.04) {
			ctx.save();
			ctx.clip();
			const sr = Math.round(a.stainR);
			const sg = Math.round(a.stainG);
			const sb = Math.round(a.stainB);
			const tailStain = ctx.createLinearGradient(p0x, p0y, p2x, p2y);
			tailStain.addColorStop(0, `rgba(${sr},${sg},${sb},${Math.min(0.88, a.stainAlpha * 0.85).toFixed(3)})`);
			tailStain.addColorStop(1, `rgba(${Math.round(sr * 0.72)},${Math.round(sg * 0.72)},${Math.round(sb * 0.72)},${(a.stainAlpha * 0.62).toFixed(3)})`);
			ctx.fillStyle = tailStain;
			ctx.fill();
			ctx.restore();
		}
		ctx.restore();

		// 2. Main folded linen pad gripped in frontHand (warm skylight shaded, zero heavy cartoon outline)
		ctx.save();
		ctx.translate(pose.frontHand.x, pose.frontHand.y);
		const wringSnap =
			a.wringTimer > 0
				? Math.sin((1 - a.wringTimer / Math.max(0.05, a.wringDuration)) * Math.PI * 4) * 0.65
				: 0;
		ctx.rotate(f * 0.22 + (a.isScrubbing || a.isMopping ? Math.sin(a.scrubPhase) * 0.3 : 0) + wringSnap);

		const rx = -3.9 * towelScale;
		const ry = -2.4 * towelScale;
		const rw = 7.8 * towelScale;
		const rh = 4.9 * towelScale;

		const clothGrad = ctx.createLinearGradient(rx, ry, rx + rw, ry + rh);
		clothGrad.addColorStop(0, a.isMopping ? '#EFECE0' : '#FAF8F1');
		clothGrad.addColorStop(0.55, a.isMopping ? '#E1DCC8' : '#EFEBE0');
		clothGrad.addColorStop(1, a.isMopping ? '#BFB7A0' : '#CEC7B6');

		ctx.beginPath();
		ctx.roundRect(rx, ry, rw, rh, 1.35);
		ctx.fillStyle = clothGrad;
		ctx.fill();

		// Saturated absorbed pigment blotch across the working face of the cloth
		if (a.stainAlpha > 0.04) {
			const sr = Math.round(a.stainR);
			const sg = Math.round(a.stainG);
			const sb = Math.round(a.stainB);
			const darkR = Math.max(0, Math.round(sr * 0.68));
			const darkG = Math.max(0, Math.round(sg * 0.68));
			const darkB = Math.max(0, Math.round(sb * 0.68));

			ctx.save();
			ctx.clip();
			const stainGrad = ctx.createRadialGradient(
				f * 1.0 * towelScale,
				0.5 * towelScale,
				0.5,
				f * 0.4 * towelScale,
				0.2 * towelScale,
				5.4 * towelScale
			);
			stainGrad.addColorStop(0, `rgba(${sr},${sg},${sb},${Math.min(0.95, a.stainAlpha * 1.12).toFixed(3)})`);
			stainGrad.addColorStop(0.68, `rgba(${sr},${sg},${sb},${Math.min(0.88, a.stainAlpha * 0.92).toFixed(3)})`);
			stainGrad.addColorStop(0.92, `rgba(${darkR},${darkG},${darkB},${(a.stainAlpha * 0.68).toFixed(3)})`);
			stainGrad.addColorStop(1, `rgba(${sr},${sg},${sb},0)`);
			ctx.fillStyle = stainGrad;
			ctx.fillRect(rx - 1, ry - 1, rw + 2, rh + 2);
			ctx.restore();
		}

		// Subtle folded linen fabric crease (interior depth only, no dark cartoon outline)
		ctx.fillStyle = 'rgba(38, 32, 24, 0.16)';
		ctx.fillRect(rx + 0.9, -0.25, rw - 1.8, 0.55);

		ctx.restore();
		void sx;
		void sy;
	}

	private drawSculptedHand(
		ctx: CanvasRenderingContext2D,
		x: number,
		y: number,
		lightColor: string,
		shadeColor: string
	): void {
		const grad = ctx.createRadialGradient(x - 0.35, y - 0.4, 0.15, x, y, 1.35);
		grad.addColorStop(0, lightColor);
		grad.addColorStop(1, shadeColor);
		ctx.fillStyle = grad;
		ctx.beginPath();
		ctx.arc(x, y, 1.12, 0, Math.PI * 2);
		ctx.fill();
	}

	/**
	 * Sculpted miniature leather shoe with distinct heel, arch cutout, vamp slope, toe box,
	 * and top-left museum skylight leather highlight.
	 */
	private drawSculptedShoe(
		ctx: CanvasRenderingContext2D,
		x: number,
		y: number,
		facing: -1 | 1,
		angle: number,
		baseColor: string,
		sheenColor: string
	): void {
		ctx.save();
		ctx.translate(x, y);
		ctx.rotate(angle);
		if (facing < 0) ctx.scale(-1, 1);

		const grad = ctx.createLinearGradient(-1.2, -1.7, 2.6, 0.2);
		grad.addColorStop(0, sheenColor);
		grad.addColorStop(0.55, baseColor);
		grad.addColorStop(1, '#0E0D0C');

		// Sculpted shoe silhouette (heel -> arch -> ball -> rounded toe box -> vamp -> ankle collar)
		ctx.fillStyle = grad;
		ctx.beginPath();
		ctx.moveTo(-1.35, -1.25);
		ctx.lineTo(-1.35, 0);
		ctx.lineTo(-0.35, 0);
		ctx.quadraticCurveTo(0.2, -0.32, 0.75, 0);
		ctx.lineTo(2.45, 0);
		ctx.quadraticCurveTo(3.05, -0.1, 2.95, -0.68);
		ctx.quadraticCurveTo(2.65, -1.35, 1.35, -1.45);
		ctx.lineTo(0.45, -1.75);
		ctx.lineTo(-0.95, -1.65);
		ctx.closePath();
		ctx.fill();

		// Delicate top-left skylight sheen on leather toe vamp
		ctx.fillStyle = 'rgba(255, 248, 232, 0.22)';
		ctx.beginPath();
		ctx.ellipse(1.55, -0.95, 0.75, 0.24, 0.18, 0, Math.PI * 2);
		ctx.fill();

		ctx.restore();
	}
}
