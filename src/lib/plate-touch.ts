/*
 * Gives the lead photograph a little physical weight: it leans away from the
 * pointer, gives under a finger, and settles back on a soft spring.
 *
 * Only the inner sheet moves. The button around it belongs to the wax engine
 * (crew lifts, wet buckle), and the sheet lies flat whenever there is crayon,
 * water or crew on it so marks never slide off the picture.
 */
const LEAN_DEG = 2.4;
const PRESS_DEG = 4.2;
const STIFFNESS = 110;
const DAMPING = 11.5;

export function mountPlateTouch(plate: HTMLElement): void {
	const sheet = plate.querySelector<HTMLElement>('.lux-hero__sheet');
	if (!sheet) return;

	const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
	const main = document.getElementById('main');

	// [tilt x, tilt y, lift]
	const pos = [0, 0, 0];
	const vel = [0, 0, 0];
	const target = [0, 0, 0];
	let raf = 0;
	let last = 0;
	let pressed = false;

	const mustLieFlat = () =>
		reduced.matches ||
		plate.classList.contains('has-wax-marks') ||
		plate.classList.contains('is-peeled') ||
		main?.classList.contains('is-paper-wet') ||
		['is-crayon-active', 'is-holding-crayon', 'is-modal-open'].some((c) => document.body.classList.contains(c));

	function rest() {
		pressed = false;
		target.fill(0);
		wake();
	}

	function lean(e: PointerEvent) {
		if (mustLieFlat()) return rest();
		const r = plate.getBoundingClientRect();
		const nx = Math.max(-1, Math.min(1, ((e.clientX - r.left) / r.width) * 2 - 1));
		const ny = Math.max(-1, Math.min(1, ((e.clientY - r.top) / r.height) * 2 - 1));
		const deg = pressed ? PRESS_DEG : LEAN_DEG;
		target[0] = -ny * deg;
		target[1] = nx * deg;
		target[2] = pressed ? 0.2 : 1;
		wake();
	}

	function wake() {
		if (raf) return;
		last = performance.now();
		raf = requestAnimationFrame(step);
	}

	function step(now: number) {
		if (mustLieFlat()) target.fill(0);
		const dt = Math.min(0.032, (now - last) / 1000);
		last = now;
		let moving = false;
		for (let i = 0; i < 3; i++) {
			vel[i] += ((target[i] - pos[i]) * STIFFNESS - vel[i] * DAMPING) * dt;
			pos[i] += vel[i] * dt;
			if (Math.abs(target[i] - pos[i]) > 0.004 || Math.abs(vel[i]) > 0.02) moving = true;
		}
		const [rx, ry, lift] = pos;
		sheet!.style.transform = `perspective(1500px) translateZ(${(lift * 12).toFixed(2)}px) rotateX(${rx.toFixed(3)}deg) rotateY(${ry.toFixed(3)}deg)`;
		sheet!.style.setProperty('--shade-x', `${(-ry * 2.2).toFixed(2)}px`);
		sheet!.style.setProperty('--shade-y', `${(rx * 2.2 + lift * 8).toFixed(2)}px`);
		if (moving) {
			raf = requestAnimationFrame(step);
			return;
		}
		raf = 0;
		if (target.every((t) => t === 0)) {
			pos.fill(0);
			vel.fill(0);
			sheet!.style.transform = '';
			sheet!.style.removeProperty('--shade-x');
			sheet!.style.removeProperty('--shade-y');
		}
	}

	plate.addEventListener('pointermove', lean, { passive: true });
	plate.addEventListener(
		'pointerdown',
		(e) => {
			pressed = true;
			lean(e);
		},
		{ passive: true }
	);
	plate.addEventListener('pointerup', (e) => {
		pressed = false;
		if (e.pointerType === 'mouse') lean(e);
		else rest();
	});
	plate.addEventListener('pointerleave', rest);
	plate.addEventListener('pointercancel', rest);
}
