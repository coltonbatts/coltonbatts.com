export interface DisplacedWordInfo {
	id: string;
	pageX: number;
	pageY: number;
	width: number;
	height: number;
}

export interface KnockableTypeOptions {
	reducedMotion: boolean;
	onWordKnocked?: (intensity: number) => void;
	onWordStraightened?: () => void;
}

interface WordBody {
	id: string;
	el: HTMLSpanElement;
	container: HTMLElement;
	dx: number;
	dy: number;
	rot: number; // degrees
	vx: number;
	vy: number;
	vRot: number;
	restDx: number;
	restDy: number;
	restRot: number;
	displaced: boolean;
	straightening: boolean;
	lastHitAt: number;
	maxLeftShift: number;
	maxRightShift: number;
}

const TARGET_SELECTORS = [
	'h1.lux-hero__statement',
	'.lux-ledger__title',
	'.lux-instrument__name',
	'.lux-caption__title',
	'.lux-contact__email',
	'.lux-hero__meta a[href^="mailto:"]',
].join(', ');

/**
 * Lazy physical letterpress typography engine.
 * Leaves the resting DOM, kerning, and accessibility tree 100% untouched until
 * a physical impact actually reaches a target heading, title, or email link.
 * Knocked words bounce and settle crooked like bumped wooden letterpress type,
 * strictly clamped inside the viewport (0px horizontal overflow) and ready to be
 * nudged straight again by the gallery caretakers.
 */
export class KnockableTypeEngine {
	private readonly containers: HTMLElement[];
	private readonly activated = new WeakSet<HTMLElement>();
	private readonly words = new Map<string, WordBody>();
	private readonly onWordKnocked?: (intensity: number) => void;
	private readonly onWordStraightened?: () => void;

	private reducedMotion: boolean;
	private nextId = 1;
	private rafId: number | null = null;
	private lastTs = 0;

	constructor(options: KnockableTypeOptions) {
		this.reducedMotion = options.reducedMotion;
		this.onWordKnocked = options.onWordKnocked;
		this.onWordStraightened = options.onWordStraightened;
		this.containers = Array.from(document.querySelectorAll<HTMLElement>(TARGET_SELECTORS));
	}

	public setReducedMotion(reduced: boolean): void {
		this.reducedMotion = reduced;
		if (reduced) {
			this.straightenAll(true);
		}
	}

	/**
	 * Test a physical impulse at viewport coordinates (clientX, clientY) with velocity (vx, vy) px/s.
	 * Lazily wraps only the container(s) that are actually struck.
	 */
	public impactAt(clientX: number, clientY: number, vx: number, vy: number, radius = 34): boolean {
		if (this.reducedMotion) return false;
		const speed = Math.hypot(vx, vy);
		if (speed < 65) return false;

		const now = performance.now();
		let hitAny = false;
		const viewW = document.documentElement.clientWidth || window.innerWidth;

		for (const container of this.containers) {
			const cRect = container.getBoundingClientRect();
			if (cRect.width <= 0 || cRect.height <= 0) continue;
			if (
				clientX + radius < cRect.left ||
				clientX - radius > cRect.right ||
				clientY + radius < cRect.top ||
				clientY - radius > cRect.bottom
			) {
				continue;
			}

			// Lazily split this container's text into physical word tokens on first impact
			if (!this.activated.has(container)) {
				this.activateContainer(container);
			}
		}

		for (const word of this.words.values()) {
			if (now - word.lastHitAt < 110) continue;
			const r = word.el.getBoundingClientRect();
			if (r.width <= 0 || r.height <= 0) continue;

			const cx = r.left + r.width * 0.5;
			const cy = r.top + r.height * 0.5;
			const nearX = Math.max(r.left, Math.min(clientX, r.right));
			const nearY = Math.max(r.top, Math.min(clientY, r.bottom));
			const dist = Math.hypot(clientX - nearX, clientY - nearY);
			if (dist > radius) continue;

			// Compute safe horizontal room so a knocked word never pushes outside 100vw or collides heavily with neighbors
			const baseLeft = r.left - word.dx;
			const baseRight = r.right - word.dx;
			word.maxLeftShift = -Math.max(0, Math.min(9, baseLeft - 10));
			word.maxRightShift = Math.max(0, Math.min(9, viewW - baseRight - 10));

			const intensity = Math.min(1, (speed - 55) / 680);
			const dirX = vx !== 0 ? Math.sign(vx) : cx >= clientX ? 1 : -1;
			const dirY = vy !== 0 ? Math.sign(vy) : cy >= clientY ? 1 : -1;
			const lever = Math.max(-1, Math.min(1, (clientX - cx) / Math.max(14, r.width * 0.5)));

			// Snappy knock velocity
			const kickX = Math.max(-240, Math.min(240, vx * 0.24 + dirX * (38 + intensity * 72)));
			const kickY = Math.max(-210, Math.min(230, vy * 0.2 + dirY * (28 + intensity * 65)));
			const kickRot = Math.max(-190, Math.min(190, (dirX * 48 - lever * 62) * (0.65 + intensity * 0.65)));

			word.vx += kickX;
			word.vy += kickY;
			word.vRot += kickRot;

			// Crooked settled letterpress resting pose (accumulates playfully on repeat nudges, clamped safely)
			const nextRestDx = word.restDx + dirX * (2.2 + intensity * 4.8);
			const nextRestDy = word.restDy + (dirY >= 0 ? 1 : -0.65) * (2.5 + intensity * 7.5);
			const rotStep = (dirX * 3.8 - lever * 4.5 + (Math.random() - 0.5) * 3.2) * (0.7 + intensity * 0.55);
			const nextRestRot = word.restRot + rotStep;

			word.restDx = Math.max(word.maxLeftShift, Math.min(word.maxRightShift, nextRestDx));
			word.restDy = Math.max(-14, Math.min(18, nextRestDy));
			word.restRot = Math.max(-13.5, Math.min(13.5, nextRestRot));
			// Ensure a genuinely noticeable crooked tilt so it reads as playfully bumped
			if (Math.abs(word.restRot) < 2.6) {
				word.restRot = (word.restRot >= 0 ? 1 : -1) * (2.8 + intensity * 3.4);
			}

			word.displaced = true;
			word.straightening = false;
			word.lastHitAt = now;
			word.el.classList.add('is-knocked');
			hitAny = true;
		}

		if (hitAny) {
			this.onWordKnocked?.(Math.min(1, speed / 700));
			this.wake();
		}
		return hitAny;
	}

	public hasDisplacedWords(): boolean {
		for (const w of this.words.values()) {
			if (w.displaced) return true;
		}
		return false;
	}

	public getDisplacedCount(): number {
		let count = 0;
		for (const w of this.words.values()) {
			if (w.displaced) count++;
		}
		return count;
	}

	/** Return document coordinates of every currently knocked/crooked word for gallery caretakers */
	public getDisplacedWords(): DisplacedWordInfo[] {
		const out: DisplacedWordInfo[] = [];
		const sx = window.scrollX;
		const sy = window.scrollY;
		for (const w of this.words.values()) {
			if (!w.displaced) continue;
			const r = w.el.getBoundingClientRect();
			if (r.width <= 0 || r.height <= 0) continue;
			out.push({
				id: w.id,
				pageX: r.left + r.width * 0.5 + sx,
				pageY: r.top + r.height * 0.5 + sy,
				width: r.width,
				height: r.height,
			});
		}
		return out;
	}

	/** Gently push a single knocked word straight back into crisp typographic alignment */
	public straightenWord(id: string): boolean {
		const word = this.words.get(id);
		if (!word || !word.displaced) return false;
		word.restDx = 0;
		word.restDy = 0;
		word.restRot = 0;
		word.straightening = true;
		// Tiny tidy corrective nudge opposite to current tilt
		word.vx += -Math.sign(word.dx || 1) * 18;
		word.vy += -Math.sign(word.dy || 1) * 14;
		word.vRot += -Math.sign(word.rot || 1) * 32;
		this.onWordStraightened?.();
		this.wake();
		return true;
	}

	/** Straighten all knocked words back to zero offset */
	public straightenAll(immediate = false): void {
		let any = false;
		for (const word of this.words.values()) {
			if (!word.displaced && Math.abs(word.dx) < 0.1 && Math.abs(word.dy) < 0.1 && Math.abs(word.rot) < 0.1) {
				continue;
			}
			word.restDx = 0;
			word.restDy = 0;
			word.restRot = 0;
			word.straightening = true;
			if (immediate) {
				word.dx = 0;
				word.dy = 0;
				word.rot = 0;
				word.vx = 0;
				word.vy = 0;
				word.vRot = 0;
				word.displaced = false;
				word.straightening = false;
				word.el.style.transform = '';
				word.el.classList.remove('is-knocked');
			} else {
				any = true;
			}
		}
		if (any) {
			this.wake();
		}
	}

	public destroy(): void {
		if (this.rafId !== null) {
			cancelAnimationFrame(this.rafId);
			this.rafId = null;
		}
		this.straightenAll(true);
	}

	private activateContainer(container: HTMLElement): void {
		this.activated.add(container);

		const isEmailLink = container.matches('.lux-contact__email, a[href^="mailto:"]');
		const walk = (node: Node): void => {
			if (node.nodeType === Node.TEXT_NODE) {
				const text = node.textContent ?? '';
				if (!text.trim()) return;

				const frag = document.createDocumentFragment();
				if (isEmailLink) {
					const span = this.createWordSpan(text.trim(), container);
					frag.appendChild(span);
				} else {
					const parts = text.split(/(\s+)/);
					for (const part of parts) {
						if (!part) continue;
						if (/^\s+$/.test(part)) {
							frag.appendChild(document.createTextNode(part));
						} else {
							frag.appendChild(this.createWordSpan(part, container));
						}
					}
				}
				node.parentNode?.replaceChild(frag, node);
				return;
			}

			if (node.nodeType === Node.ELEMENT_NODE) {
				const el = node as HTMLElement;
				if (el.tagName === 'BR') return;
				const children = Array.from(el.childNodes);
				for (const child of children) {
					walk(child);
				}
			}
		};

		walk(container);
	}

	private createWordSpan(wordText: string, container: HTMLElement): HTMLSpanElement {
		const id = `w-${this.nextId++}`;
		const span = document.createElement('span');
		span.className = 'lux-type-word';
		span.textContent = wordText;
		span.dataset.luxWordId = id;

		this.words.set(id, {
			id,
			el: span,
			container,
			dx: 0,
			dy: 0,
			rot: 0,
			vx: 0,
			vy: 0,
			vRot: 0,
			restDx: 0,
			restDy: 0,
			restRot: 0,
			displaced: false,
			straightening: false,
			lastHitAt: 0,
			maxLeftShift: -16,
			maxRightShift: 16,
		});
		return span;
	}

	private wake(): void {
		if (this.rafId !== null) return;
		this.lastTs = performance.now();
		this.rafId = requestAnimationFrame(this.tick);
	}

	private tick = (ts: number): void => {
		const dt = Math.min(0.032, Math.max(0.004, (ts - this.lastTs) / 1000));
		this.lastTs = ts;

		let anyMoving = false;
		const stiffness = 135;
		const damping = Math.pow(0.8, dt * 60);

		for (const w of this.words.values()) {
			const ex = w.restDx - w.dx;
			const ey = w.restDy - w.dy;
			const er = w.restRot - w.rot;

			const moving =
				Math.abs(ex) > 0.08 ||
				Math.abs(ey) > 0.08 ||
				Math.abs(er) > 0.08 ||
				Math.abs(w.vx) > 0.35 ||
				Math.abs(w.vy) > 0.35 ||
				Math.abs(w.vRot) > 0.45;

			if (!moving) {
				if (w.straightening) {
					w.dx = 0;
					w.dy = 0;
					w.rot = 0;
					w.vx = 0;
					w.vy = 0;
					w.vRot = 0;
					w.displaced = false;
					w.straightening = false;
					w.el.style.transform = '';
					w.el.classList.remove('is-knocked');
				}
				continue;
			}

			anyMoving = true;
			const k = w.straightening ? stiffness * 1.35 : stiffness;
			w.vx = (w.vx + ex * k * dt) * damping;
			w.vy = (w.vy + ey * k * dt) * damping;
			w.vRot = (w.vRot + er * k * dt) * damping;

			w.dx = Math.max(w.maxLeftShift - 6, Math.min(w.maxRightShift + 6, w.dx + w.vx * dt));
			w.dy = Math.max(-22, Math.min(24, w.dy + w.vy * dt));
			w.rot = Math.max(-22, Math.min(22, w.rot + w.vRot * dt));

			w.el.style.transform = `translate3d(${w.dx.toFixed(2)}px, ${w.dy.toFixed(2)}px, 0px) rotate(${w.rot.toFixed(2)}deg)`;
		}

		if (anyMoving) {
			this.rafId = requestAnimationFrame(this.tick);
		} else {
			this.rafId = null;
		}
	};
}
