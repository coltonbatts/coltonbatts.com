export type WorldLedgeKind =
	| 'photo_top'
	| 'photo_bottom'
	| 'hairline'
	| 'header_lip'
	| 'viewport_floor';

export type WorldLedgeMaterial = 'photo_frame' | 'paper_seam' | 'floor';

export interface WorldLedge {
	id: string;
	kind: WorldLedgeKind;
	y: number;
	left: number;
	right: number;
	material: WorldLedgeMaterial;
}

export type WorldAnchorKind = 'photo_corner' | 'header_lip' | 'hairline_edge' | 'wall_nail';

export interface WorldAnchor {
	id: string;
	kind: WorldAnchorKind;
	x: number;
	y: number;
	ledgeId?: string;
}

export interface LedgeTargetMatch {
	ledge: WorldLedge;
	standX: number;
	canReach: boolean;
	verticalDelta: number; // ledge.y - targetY (> 0 means target is above feet; < 0 means target is below ledge lip)
}

export interface WorldGravityOptions {
	getFloorYClient?: () => number;
}

const PHOTO_SELECTORS = '.lux-hero__plate-btn, .lux-print__trigger';
const HAIRLINE_TOP_SELECTORS = '.lux-hero__meta, .lux-ledger, .lux-instrument, .lux-info, .lux-cv__item, .lux-footer';
const HAIRLINE_BOTTOM_SELECTORS = '.lux-ledger__row, .lux-stills__head, .lux-cv__item';
const HEADER_SELECTOR = '.lux-header';
const NAIL_SELECTOR = '[data-wax-nail]';

const KIND_PRIORITY: Record<WorldLedgeKind, number> = {
	photo_top: 4,
	photo_bottom: 4,
	header_lip: 3,
	hairline: 2,
	viewport_floor: 1,
};

/**
 * Lazily refreshed (0% idle CPU) physical geometry & rigging anchor extractor.
 * Turns the live DOM architecture of `index.astro` (mounted photographs, editorial
 * hairline rules, sticky header bottom lip, rusted steel wall nail, and synced
 * viewport floor) into solid horizontal ledges and future Phase 3/4 rigging anchors
 * in document coordinates.
 */
export class WorldGravityGeometry {
	private readonly getFloorYClientFn: () => number;

	private staticLedges: WorldLedge[] = [];
	private staticAnchors: WorldAnchor[] = [];
	private combinedLedges: WorldLedge[] = [];
	private combinedAnchors: WorldAnchor[] = [];
	private headerLedge: WorldLedge | null = null;
	private floorLedge: WorldLedge;

	private dirty = true;
	private lastScrollY = -1;
	private lastScrollX = -1;
	private lastFloorYClient = -1;
	private lastDocW = 0;

	constructor(options: WorldGravityOptions = {}) {
		this.getFloorYClientFn =
			options.getFloorYClient ?? (() => Math.max(120, window.innerHeight - 12));

		const initialW = typeof document !== 'undefined' ? document.documentElement.clientWidth || window.innerWidth : 1280;
		this.floorLedge = {
			id: 'viewport_floor',
			kind: 'viewport_floor',
			y: this.getFloorYDocument(),
			left: 8,
			right: Math.max(40, initialW - 8),
			material: 'floor',
		};

		if (typeof window !== 'undefined') {
			window.addEventListener('resize', this.handleResize, { passive: true });
		}
	}

	/** Mark static DOM geometry stale (rebuilt lazily on the very next query; 0% idle work) */
	public invalidate(): void {
		this.dirty = true;
	}

	/** Force an immediate rebuild of static ledges/anchors + dynamic viewport floor & header lip */
	public refresh(): void {
		this.rebuildStatic();
		this.syncDynamic(true);
	}

	/** Exact document Y of the live floor plane synced with CrayonFloorPhysics */
	public getFloorYDocument(): number {
		if (typeof window === 'undefined') return 720;
		return this.getFloorYClientFn() + window.scrollY;
	}

	public getFloorLedge(): WorldLedge {
		this.ensureFresh();
		return this.floorLedge;
	}

	public getLedges(): readonly WorldLedge[] {
		this.ensureFresh();
		return this.combinedLedges;
	}

	public getAnchors(): readonly WorldAnchor[] {
		this.ensureFresh();
		return this.combinedAnchors;
	}

	public getLedgeById(id: string | null): WorldLedge | null {
		if (!id) return null;
		this.ensureFresh();
		if (id === 'viewport_floor') return this.floorLedge;
		if (this.headerLedge && id === this.headerLedge.id) return this.headerLedge;
		for (const l of this.combinedLedges) {
			if (l.id === id) return l;
		}
		return null;
	}

	/**
	 * Nearest solid walkable ledge directly underneath `(x, y)` for gravity landing.
	 * Pass `excludeId` when stepping off a ledge so the agent clears it cleanly.
	 */
	public findLedgeBelow(
		x: number,
		y: number,
		maxDist = Infinity,
		excludeId?: string | null
	): WorldLedge | null {
		this.ensureFresh();
		let best: WorldLedge | null = null;
		let bestDy = Infinity;

		for (const ledge of this.combinedLedges) {
			if (excludeId && ledge.id === excludeId) continue;
			const dy = ledge.y - y;
			if (dy < -2 || dy > maxDist) continue;
			if (x < ledge.left - 5 || x > ledge.right + 5) continue;
			if (dy < bestDy) {
				bestDy = dy;
				best = ledge;
			}
		}

		return best;
	}

	/**
	 * Find the nearest walkable ledge closely aligned with `(x, y)` (used when snapping
	 * margin-spawned caretakers or checking ledge attachment).
	 */
	public findNearestLedgeAt(x: number, y: number, maxDy = 48): WorldLedge | null {
		this.ensureFresh();
		let best: WorldLedge | null = null;
		let bestScore = Infinity;

		for (const ledge of this.combinedLedges) {
			const dy = Math.abs(ledge.y - y);
			if (dy > maxDy) continue;
			const clampedX = Math.max(ledge.left + 6, Math.min(ledge.right - 6, x));
			const dx = Math.abs(x - clampedX);
			const score = dy + dx * 0.45;
			if (score < bestScore) {
				bestScore = score;
				best = ledge;
			}
		}

		return best;
	}

	/**
	 * Find the best walkable ledge from which a caretaker can physically stand and reach
	 * `(targetX, targetY)` within `[maxReachUp, maxReachDown]`, OR if the mark sits in open
	 * mid-wall space beyond ledge reach, return the best nearby staging ledge above/below it.
	 */
	public findBestLedgeForTarget(
		targetX: number,
		targetY: number,
		maxReachUp = 54,
		maxReachDown = 26
	): LedgeTargetMatch | null {
		this.ensureFresh();
		if (this.combinedLedges.length === 0) return null;

		let bestReachable: LedgeTargetMatch | null = null;
		let bestReachScore = Infinity;

		let bestStaging: LedgeTargetMatch | null = null;
		let bestStageScore = Infinity;

		for (const ledge of this.combinedLedges) {
			const pad = Math.min(8, (ledge.right - ledge.left) * 0.15);
			const standX = Math.max(ledge.left + pad, Math.min(ledge.right - pad, targetX));
			const horizGap = Math.abs(targetX - standX);
			const verticalDelta = ledge.y - targetY; // >0 = target above feet; <0 = target below lip

			const inVertReach = verticalDelta >= -maxReachDown && verticalDelta <= maxReachUp;
			const inHorizReach = horizGap <= 26;

			if (inVertReach && inHorizReach) {
				// Prefer comfortable eye/chest working height (~14-26px above feet) & minimal horizontal stretch
				const comfortPenalty = Math.abs(verticalDelta - 18) * 0.85;
				const edgePenalty = verticalDelta < 0 ? 12 : 0; // slight preference to stand below & reach up vs lean over lip
				const score = comfortPenalty + horizGap * 1.4 + edgePenalty;
				if (score < bestReachScore) {
					bestReachScore = score;
					bestReachable = {
						ledge,
						standX,
						canReach: true,
						verticalDelta,
					};
				}
			} else {
				// Nearest staging ledge (used for gravity drop staging or Phase 3 rappel / Phase 4 ladder base)
				const vertGap =
					verticalDelta > maxReachUp
						? verticalDelta - maxReachUp
						: verticalDelta < -maxReachDown
							? -maxReachDown - verticalDelta
							: 0;
				const score = vertGap + horizGap * 0.9;
				if (score < bestStageScore) {
					bestStageScore = score;
					bestStaging = {
						ledge,
						standX,
						canReach: false,
						verticalDelta,
					};
				}
			}
		}

		return bestReachable ?? bestStaging;
	}

	/**
	 * Find the best intermediate ledge strictly below `currentY` and at or above `targetY`
	 * so caretakers can execute natural multi-step gravity drops down the gallery wall.
	 */
	public findNextStepDownLedge(
		fromLedge: WorldLedge,
		targetX: number,
		targetY: number
	): WorldLedge | null {
		this.ensureFresh();
		let best: WorldLedge | null = null;
		let bestScore = Infinity;

		for (const ledge of this.combinedLedges) {
			if (ledge.id === fromLedge.id) continue;
			if (ledge.y <= fromLedge.y + 8) continue;
			if (ledge.y > targetY + 26) continue;

			// Must be reachable via a reasonable horizontal drop/hop from fromLedge
			const overlapLeft = Math.max(fromLedge.left, ledge.left);
			const overlapRight = Math.min(fromLedge.right, ledge.right);
			const horizGap =
				overlapRight >= overlapLeft
					? 0
					: Math.min(Math.abs(fromLedge.right - ledge.left), Math.abs(ledge.right - fromLedge.left));
			if (horizGap > 150) continue;

			const dy = ledge.y - fromLedge.y;
			const distToTargetX = Math.abs(
				Math.max(ledge.left, Math.min(ledge.right, targetX)) - targetX
			);
			const score = dy * 0.55 + horizGap * 1.6 + distToTargetX * 0.8;
			if (score < bestScore) {
				bestScore = score;
				best = ledge;
			}
		}

		return best;
	}

	/**
	 * Select the most physically believable rigging anchor above `(targetX, fromY)` for
	 * Phase 3 Verlet rappelling.
	 * - Gives a natural preference to the rusted steel wall nail (`[data-wax-nail]`) if it
	 *   sits cleanly above the target within ~90px horizontally.
	 * - When standing on a walkable ledge (`fromLedge`), allows planting a piton directly on
	 *   that ledge lip right above `targetX` (clamped inside `[left + 8, right - 8]`) so the
	 *   climbing line drops straight down the wall instead of an awkward 60° diagonal zip-line.
	 */
	public findBestRappelAnchor(
		targetX: number,
		fromY: number,
		fromLedge: WorldLedge | null
	): WorldAnchor {
		this.ensureFresh();

		const docW = this.lastDocW || Math.max(320, document.documentElement.clientWidth || window.innerWidth);
		const safeMinX = 12;
		const safeMaxX = docW - 12;

		let bestAnchor: WorldAnchor | null = null;
		let bestScore = Infinity;

		// 1. Evaluate direct ledge-lip anchor on `fromLedge` right above `targetX`
		if (fromLedge) {
			const span = fromLedge.right - fromLedge.left;
			const pad = Math.min(8, Math.max(0, span * 0.25));
			const clampedX = Math.max(fromLedge.left + pad, Math.min(fromLedge.right - pad, targetX));
			const dx = Math.abs(clampedX - targetX);
			const anchorKind: WorldAnchorKind =
				fromLedge.kind === 'header_lip'
					? 'header_lip'
					: fromLedge.kind === 'photo_top' || fromLedge.kind === 'photo_bottom'
						? 'photo_corner'
						: 'hairline_edge';

			bestAnchor = {
				id: `lip_${fromLedge.id}_${Math.round(clampedX)}`,
				kind: anchorKind,
				x: clampedX,
				y: fromLedge.y,
				ledgeId: fromLedge.id,
			};
			bestScore = dx * 0.95;
		}

		// 2. Check existing architectural rigging anchors (giving a bonus to the rusted wall nail!)
		for (const anchor of this.combinedAnchors) {
			if (anchor.y > fromY + 14) continue;
			if (anchor.y < fromY - 220) continue;

			const dx = Math.abs(anchor.x - targetX);
			const dy = Math.abs(anchor.y - fromY);

			if (anchor.kind === 'wall_nail') {
				if (dx <= 92 && dy <= 140) {
					// Clove-hitch bonus for the iconic rusted steel wall nail
					const score = dx * 0.55 + dy * 0.18 - 32;
					if (score < bestScore) {
						bestScore = score;
						bestAnchor = anchor;
					}
				}
				continue;
			}

			if (dx <= 68 && dy <= 42) {
				const score = dx * 0.9 + dy * 0.45 - 6;
				if (score < bestScore) {
					bestScore = score;
					bestAnchor = anchor;
				}
			}
		}

		if (bestAnchor) {
			return bestAnchor;
		}

		// 3. Fallback: pick the closest ledge above `fromY` or plant a clean wall piton
		let fallbackLedge: WorldLedge | null = null;
		let fallbackScore = Infinity;
		for (const ledge of this.combinedLedges) {
			if (ledge.y > fromY + 12) continue;
			const pad = Math.min(8, Math.max(0, (ledge.right - ledge.left) * 0.25));
			const cx = Math.max(ledge.left + pad, Math.min(ledge.right - pad, targetX));
			const score = Math.abs(fromY - ledge.y) * 0.7 + Math.abs(cx - targetX) * 1.1;
			if (score < fallbackScore) {
				fallbackScore = score;
				fallbackLedge = ledge;
			}
		}

		if (fallbackLedge) {
			const pad = Math.min(8, Math.max(0, (fallbackLedge.right - fallbackLedge.left) * 0.25));
			const cx = Math.max(fallbackLedge.left + pad, Math.min(fallbackLedge.right - pad, targetX));
			return {
				id: `lip_${fallbackLedge.id}_${Math.round(cx)}`,
				kind:
					fallbackLedge.kind === 'header_lip'
						? 'header_lip'
						: fallbackLedge.kind === 'photo_top' || fallbackLedge.kind === 'photo_bottom'
							? 'photo_corner'
							: 'hairline_edge',
				x: cx,
				y: fallbackLedge.y,
				ledgeId: fallbackLedge.id,
			};
		}

		const clampedX = Math.max(safeMinX, Math.min(safeMaxX, targetX));
		return {
			id: `wall_piton_${Math.round(clampedX)}_${Math.round(fromY)}`,
			kind: 'hairline_edge',
			x: clampedX,
			y: Math.max(48, fromY),
		};
	}

	public destroy(): void {
		if (typeof window !== 'undefined') {
			window.removeEventListener('resize', this.handleResize);
		}
	}

	private handleResize = (): void => {
		this.dirty = true;
	};

	private ensureFresh(): void {
		if (this.dirty) {
			this.rebuildStatic();
			this.syncDynamic(true);
			return;
		}
		this.syncDynamic(false);
	}

	private rebuildStatic(): void {
		if (typeof document === 'undefined' || typeof window === 'undefined') return;

		const sx = window.scrollX;
		const sy = window.scrollY;
		const docW = Math.max(320, document.documentElement.clientWidth || window.innerWidth);
		const minX = 8;
		const maxX = docW - 8;

		const rawLedges: Array<Omit<WorldLedge, 'id'>> = [];
		const anchors: WorldAnchor[] = [];
		let photoIdx = 0;

		// 1. Mounted photographs — top AND bottom solid frame lips + Phase 3/4 corner anchors
		const photos = document.querySelectorAll<HTMLElement>(PHOTO_SELECTORS);
		for (const el of photos) {
			const r = el.getBoundingClientRect();
			if (r.width < 20 || r.height < 20) continue;
			const left = Math.max(minX, Math.min(maxX, r.left + sx));
			const right = Math.max(minX, Math.min(maxX, r.right + sx));
			if (right - left < 18) continue;

			const topY = r.top + sy;
			const bottomY = r.bottom + sy;
			const idx = photoIdx++;

			rawLedges.push({
				kind: 'photo_top',
				y: topY,
				left,
				right,
				material: 'photo_frame',
			});
			rawLedges.push({
				kind: 'photo_bottom',
				y: bottomY,
				left,
				right,
				material: 'photo_frame',
			});

			// Rigging anchors at top-left, top-center, and top-right corners of each mounted print
			anchors.push(
				{ id: `photo_${idx}_tl`, kind: 'photo_corner', x: left + 6, y: topY },
				{ id: `photo_${idx}_tc`, kind: 'photo_corner', x: (left + right) * 0.5, y: topY },
				{ id: `photo_${idx}_tr`, kind: 'photo_corner', x: right - 6, y: topY }
			);
		}

		// 2. Architectural hairline rules (top borders)
		const topRules = document.querySelectorAll<HTMLElement>(HAIRLINE_TOP_SELECTORS);
		for (const el of topRules) {
			const r = el.getBoundingClientRect();
			if (r.width < 24 || r.height < 4) continue;
			const left = Math.max(minX, Math.min(maxX, r.left + sx));
			const right = Math.max(minX, Math.min(maxX, r.right + sx));
			if (right - left < 20) continue;

			rawLedges.push({
				kind: 'hairline',
				y: r.top + sy,
				left,
				right,
				material: 'paper_seam',
			});
		}

		// 3. Architectural hairline rules (bottom borders)
		const bottomRules = document.querySelectorAll<HTMLElement>(HAIRLINE_BOTTOM_SELECTORS);
		for (const el of bottomRules) {
			const r = el.getBoundingClientRect();
			if (r.width < 24 || r.height < 4) continue;
			const left = Math.max(minX, Math.min(maxX, r.left + sx));
			const right = Math.max(minX, Math.min(maxX, r.right + sx));
			if (right - left < 20) continue;

			rawLedges.push({
				kind: 'hairline',
				y: r.bottom + sy,
				left,
				right,
				material: 'paper_seam',
			});
		}

		// Merge & deduplicate nearly identical Y ledges (within 4px) whose spans overlap or nearly touch
		rawLedges.sort((a, b) => a.y - b.y || a.left - b.left);
		const merged: WorldLedge[] = [];

		for (const cand of rawLedges) {
			let absorbed = false;
			for (const existing of merged) {
				if (Math.abs(existing.y - cand.y) <= 4.2) {
					const spansTouch = cand.left <= existing.right + 16 && cand.right >= existing.left - 16;
					if (spansTouch) {
						existing.left = Math.min(existing.left, cand.left);
						existing.right = Math.max(existing.right, cand.right);
						if (KIND_PRIORITY[cand.kind] > KIND_PRIORITY[existing.kind]) {
							existing.kind = cand.kind;
							existing.material = cand.material;
							existing.y = cand.y;
						}
						absorbed = true;
						break;
					}
				}
			}
			if (!absorbed) {
				merged.push({
					id: `${cand.kind}_${merged.length}`,
					kind: cand.kind,
					y: cand.y,
					left: cand.left,
					right: cand.right,
					material: cand.material,
				});
			}
		}

		// Attach hairline edge anchors & link photo corner anchors to their merged ledge IDs
		for (const a of anchors) {
			if (a.kind === 'photo_corner') {
				const match = merged.find(
					(l) => Math.abs(l.y - a.y) <= 5 && a.x >= l.left - 4 && a.x <= l.right + 4
				);
				if (match) a.ledgeId = match.id;
			}
		}
		for (const l of merged) {
			if (l.kind === 'hairline') {
				anchors.push(
					{ id: `${l.id}_l`, kind: 'hairline_edge', x: l.left + 4, y: l.y, ledgeId: l.id },
					{ id: `${l.id}_r`, kind: 'hairline_edge', x: l.right - 4, y: l.y, ledgeId: l.id }
				);
			}
		}

		this.staticLedges = merged;
		this.staticAnchors = anchors;
		this.lastDocW = docW;
		this.dirty = false;
	}

	/**
	 * Refresh scroll-dependent ledges & anchors (sticky header lip, live viewport floor,
	 * and live rusted steel wall nail) in O(1) without touching static DOM elements.
	 */
	private syncDynamic(force: boolean): void {
		if (typeof document === 'undefined' || typeof window === 'undefined') return;

		const sx = window.scrollX;
		const sy = window.scrollY;
		const floorYClient = this.getFloorYClientFn();
		const docW = this.lastDocW || Math.max(320, document.documentElement.clientWidth || window.innerWidth);

		if (
			!force &&
			Math.abs(sy - this.lastScrollY) < 0.5 &&
			Math.abs(sx - this.lastScrollX) < 0.5 &&
			Math.abs(floorYClient - this.lastFloorYClient) < 0.5
		) {
			return;
		}

		this.lastScrollY = sy;
		this.lastScrollX = sx;
		this.lastFloorYClient = floorYClient;

		const minX = 8;
		const maxX = docW - 8;

		// Live viewport floor synced to CrayonFloorPhysics
		this.floorLedge.y = floorYClient + sy;
		this.floorLedge.left = minX;
		this.floorLedge.right = maxX;

		// Live sticky header bottom lip
		const headerEl = document.querySelector<HTMLElement>(HEADER_SELECTOR);
		const dynamicAnchors: WorldAnchor[] = [];
		if (headerEl) {
			const hr = headerEl.getBoundingClientRect();
			if (hr.width > 20 && hr.height > 8) {
				const hLeft = Math.max(minX, Math.min(maxX, hr.left + sx));
				const hRight = Math.max(minX, Math.min(maxX, hr.right + sx));
				const hY = hr.bottom + sy;
				this.headerLedge = {
					id: 'header_lip',
					kind: 'header_lip',
					y: hY,
					left: hLeft,
					right: hRight,
					material: 'paper_seam',
				};

				// Header rigging anchor intervals every ~220px for Phase 3 rappel drop-ins
				const span = hRight - hLeft;
				const count = Math.max(3, Math.round(span / 220) + 1);
				for (let i = 0; i < count; i++) {
					const t = count > 1 ? i / (count - 1) : 0.5;
					dynamicAnchors.push({
						id: `header_lip_${i}`,
						kind: 'header_lip',
						x: hLeft + 18 + (span - 36) * t,
						y: hY,
						ledgeId: 'header_lip',
					});
				}
			} else {
				this.headerLedge = null;
			}
		} else {
			this.headerLedge = null;
		}

		// Live rusted steel wall nail anchor ([data-wax-nail])
		const nailEl = document.querySelector<HTMLElement>(NAIL_SELECTOR);
		if (nailEl) {
			const nr = nailEl.getBoundingClientRect();
			if (nr.width > 0 && nr.height > 0) {
				dynamicAnchors.push({
					id: 'wall_nail',
					kind: 'wall_nail',
					x: nr.left + nr.width * 0.5 + sx,
					y: nr.top + nr.height * 0.5 + sy,
				});
			}
		}

		// Combine ledges sorted top-to-bottom for deterministic queries
		const combined: WorldLedge[] = [...this.staticLedges];
		if (this.headerLedge) combined.push(this.headerLedge);
		combined.push(this.floorLedge);
		combined.sort((a, b) => a.y - b.y);

		this.combinedLedges = combined;
		this.combinedAnchors = [...this.staticAnchors, ...dynamicAnchors];
	}
}
