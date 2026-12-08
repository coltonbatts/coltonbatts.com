/**
 * Whisper-quiet procedural Web Audio tactile foley synthesizer.
 * Zero external audio assets; AudioContext is lazily initialized strictly after
 * an explicit user gesture and ramps cleanly to silence when idle.
 */
export class TactileFoleyEngine {
	private ctx: AudioContext | null = null;
	private masterGain: GainNode | null = null;
	private noiseBuffer: AudioBuffer | null = null;
	private muted = false;

	// Continuous wax-on-paper friction channel
	private waxSource: AudioBufferSourceNode | null = null;
	private waxFilter: BiquadFilterNode | null = null;
	private waxGain: GainNode | null = null;
	private waxActive = false;
	private waxIdleTimer: number | null = null;

	// Throttle timestamps so rapid physics micro-contacts stay crisp
	private lastTapAt = 0;
	private lastCreakAt = 0;
	private lastScrubAt = 0;
	private lastMopAt = 0;
	private lastKnockAt = 0;
	private lastRattleAt = 0;
	private lastDripAt = 0;
	private lastTrickleAt = 0;
	private lastSmudgeAt = 0;
	private lastFootstepAt = 0;
	private lastLandingAt = 0;
	private lastPitonAt = 0;
	private lastRopeZipAt = 0;
	private lastRopeWhipAt = 0;
	private lastLadderPlantAt = 0;
	private lastLadderCreakAt = 0;
	private lastLadderFoldAt = 0;

	public isMuted(): boolean {
		return this.muted;
	}

	public setMuted(muted: boolean): void {
		this.muted = muted;
		if (this.masterGain && this.ctx) {
			const now = this.ctx.currentTime;
			this.masterGain.gain.cancelScheduledValues(now);
			this.masterGain.gain.setTargetAtTime(muted ? 0 : 0.24, now, 0.025);
		}
		if (muted) {
			this.endWaxStroke();
		}
	}

	public toggleMuted(): boolean {
		this.setMuted(!this.muted);
		return this.muted;
	}

	/** Call from any pointerdown/keydown gesture to unlock Web Audio cleanly */
	public unlock(): void {
		const ctx = this.ensureContext();
		if (ctx && ctx.state === 'suspended') {
			ctx.resume().catch(() => {
				// Ignore autoplay policy rejections before gesture
			});
		}
	}

	/** Start or wake the continuous dry-paper wax friction hiss */
	public startWaxStroke(isEraser = false): void {
		if (this.muted) return;
		const ctx = this.ensureContext();
		if (!ctx || !this.masterGain || !this.noiseBuffer) return;
		if (ctx.state === 'suspended') {
			ctx.resume().catch(() => {});
		}

		if (!this.waxSource || !this.waxFilter || !this.waxGain) {
			const src = ctx.createBufferSource();
			src.buffer = this.noiseBuffer;
			src.loop = true;

			const filter = ctx.createBiquadFilter();
			filter.type = 'bandpass';
			filter.frequency.value = isEraser ? 1150 : 2150;
			filter.Q.value = isEraser ? 1.15 : 1.55;

			const gain = ctx.createGain();
			gain.gain.value = 0.0001;

			src.connect(filter);
			filter.connect(gain);
			gain.connect(this.masterGain);
			src.start();

			this.waxSource = src;
			this.waxFilter = filter;
			this.waxGain = gain;
		} else {
			const now = ctx.currentTime;
			this.waxFilter.frequency.setTargetAtTime(isEraser ? 1150 : 2150, now, 0.02);
			this.waxFilter.Q.setTargetAtTime(isEraser ? 1.15 : 1.55, now, 0.02);
		}

		this.waxActive = true;
		this.bumpWaxIdleTimer();
	}

	/** Modulate wax friction hiss by stroke velocity (px/ms) */
	public updateWaxStroke(velocityPxPerMs: number, isEraser = false): void {
		if (this.muted) return;
		if (!this.waxActive) {
			this.startWaxStroke(isEraser);
		}
		if (!this.ctx || !this.waxGain || !this.waxFilter) return;

		const now = this.ctx.currentTime;
		const v = Math.min(2.6, Math.max(0, velocityPxPerMs));
		const targetGain = Math.min(0.18, 0.015 + Math.pow(v, 0.72) * (isEraser ? 0.078 : 0.068));
		const baseFreq = isEraser ? 980 + v * 460 : 1850 + v * 920;

		this.waxGain.gain.setTargetAtTime(targetGain, now, 0.022);
		this.waxFilter.frequency.setTargetAtTime(Math.min(4800, baseFreq), now, 0.025);
		this.bumpWaxIdleTimer();
	}

	public endWaxStroke(): void {
		this.waxActive = false;
		if (this.waxIdleTimer !== null) {
			window.clearTimeout(this.waxIdleTimer);
			this.waxIdleTimer = null;
		}
		if (this.ctx && this.waxGain) {
			const now = this.ctx.currentTime;
			this.waxGain.gain.cancelScheduledValues(now);
			this.waxGain.gain.setTargetAtTime(0.0001, now, 0.032);
		}
	}

	/** Gentle woody-wax clack when crayons bounce on floor, collide, or catch in box */
	public playCrayonTap(intensity = 0.5): void {
		if (this.muted) return;
		const nowMs = performance.now();
		if (nowMs - this.lastTapAt < 28) return;
		this.lastTapAt = nowMs;

		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain) return;

		const t = ctx.currentTime;
		const amp = Math.min(1, Math.max(0.08, intensity));
		const pitch = 920 + Math.random() * 520;

		// Short woody wax resonance
		const osc = ctx.createOscillator();
		const oscGain = ctx.createGain();
		osc.type = 'triangle';
		osc.frequency.setValueAtTime(pitch, t);
		osc.frequency.exponentialRampToValueAtTime(pitch * 0.62, t + 0.042);

		oscGain.gain.setValueAtTime(0.0001, t);
		oscGain.gain.linearRampToValueAtTime(amp * 0.19, t + 0.003);
		oscGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.046);

		osc.connect(oscGain);
		oscGain.connect(this.masterGain);
		osc.start(t);
		osc.stop(t + 0.05);

		// Tiny dry click transient
		this.triggerNoiseBurst(ctx, t, 2600 + Math.random() * 900, 2.2, amp * 0.09, 0.024);
	}

	/** Tiny metallic rattle when hovering or nudging the old steel wall nail */
	public playNailRattle(intensity = 0.35): void {
		if (this.muted) return;
		const nowMs = performance.now();
		if (nowMs - this.lastRattleAt < 95) return;
		this.lastRattleAt = nowMs;

		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain) return;

		const t = ctx.currentTime;
		const amp = Math.min(0.85, Math.max(0.1, intensity));
		const freqs = [2420 + Math.random() * 220, 3980 + Math.random() * 340];

		for (let i = 0; i < freqs.length; i++) {
			const osc = ctx.createOscillator();
			const g = ctx.createGain();
			osc.type = 'sine';
			osc.frequency.setValueAtTime(freqs[i], t);
			osc.frequency.exponentialRampToValueAtTime(freqs[i] * 0.94, t + 0.055);
			g.gain.setValueAtTime(0.0001, t);
			g.gain.linearRampToValueAtTime(amp * (i === 0 ? 0.075 : 0.042), t + 0.002);
			g.gain.exponentialRampToValueAtTime(0.0001, t + 0.058);
			osc.connect(g);
			g.connect(this.masterGain);
			osc.start(t);
			osc.stop(t + 0.062);
		}
	}

	/** Incremental dry iron-in-plaster creak while pulling the rusted nail outward */
	public playNailCreak(progress01: number): void {
		if (this.muted) return;
		const nowMs = performance.now();
		if (nowMs - this.lastCreakAt < 72) return;
		this.lastCreakAt = nowMs;

		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain) return;

		const t = ctx.currentTime;
		const p = Math.min(1, Math.max(0, progress01));

		// Gritty plaster grain scrape
		this.triggerNoiseBurst(ctx, t, 1500 + p * 1400, 3.4, 0.08 + p * 0.07, 0.055);

		// Tight metallic strain chirp
		const osc = ctx.createOscillator();
		const g = ctx.createGain();
		osc.type = 'sawtooth';
		const base = 1350 + p * 950 + Math.random() * 140;
		osc.frequency.setValueAtTime(base, t);
		osc.frequency.exponentialRampToValueAtTime(base * 1.18, t + 0.042);

		const filt = ctx.createBiquadFilter();
		filt.type = 'bandpass';
		filt.frequency.value = base * 1.1;
		filt.Q.value = 6.5;

		g.gain.setValueAtTime(0.0001, t);
		g.gain.linearRampToValueAtTime(0.045 + p * 0.045, t + 0.008);
		g.gain.exponentialRampToValueAtTime(0.0001, t + 0.048);

		osc.connect(filt);
		filt.connect(g);
		g.connect(this.masterGain);
		osc.start(t);
		osc.stop(t + 0.052);
	}

	/** Dry plaster pop + subtle iron ping when nail pulls completely free from the wall */
	public playNailPop(): void {
		if (this.muted) return;
		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain) return;

		const t = ctx.currentTime;

		// Dry hollow pop
		const pop = ctx.createOscillator();
		const popGain = ctx.createGain();
		pop.type = 'sine';
		pop.frequency.setValueAtTime(290, t);
		pop.frequency.exponentialRampToValueAtTime(112, t + 0.065);
		popGain.gain.setValueAtTime(0.0001, t);
		popGain.gain.linearRampToValueAtTime(0.28, t + 0.004);
		popGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.075);
		pop.connect(popGain);
		popGain.connect(this.masterGain);
		pop.start(t);
		pop.stop(t + 0.08);

		// Plaster dust scatter
		this.triggerNoiseBurst(ctx, t + 0.005, 2900, 1.4, 0.16, 0.075);

		// Freed iron nail ring
		const ping = ctx.createOscillator();
		const pingGain = ctx.createGain();
		ping.type = 'sine';
		ping.frequency.setValueAtTime(3280, t + 0.004);
		ping.frequency.exponentialRampToValueAtTime(3090, t + 0.11);
		pingGain.gain.setValueAtTime(0.0001, t + 0.004);
		pingGain.gain.linearRampToValueAtTime(0.065, t + 0.008);
		pingGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.12);
		ping.connect(pingGain);
		pingGain.connect(this.masterGain);
		ping.start(t + 0.004);
		ping.stop(t + 0.125);
	}

	/** Hollow cardboard thud when the dropped DRAW box crashes onto the floor */
	public playBoxCrash(): void {
		if (this.muted) return;
		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain) return;

		const t = ctx.currentTime;

		// Low hollow cardboard body thump
		const body = ctx.createOscillator();
		const bodyGain = ctx.createGain();
		body.type = 'triangle';
		body.frequency.setValueAtTime(168, t);
		body.frequency.exponentialRampToValueAtTime(58, t + 0.13);
		bodyGain.gain.setValueAtTime(0.0001, t);
		bodyGain.gain.linearRampToValueAtTime(0.32, t + 0.006);
		bodyGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.14);
		body.connect(bodyGain);
		bodyGain.connect(this.masterGain);
		body.start(t);
		body.stop(t + 0.15);

		// Paperboard slap
		this.triggerNoiseBurst(ctx, t, 780, 0.9, 0.22, 0.095);
	}

	/** Crisp 2-tap muffled gallery-wall hammer thud when re-hanging the nail */
	public playHammerTap(tapIndex: 0 | 1): void {
		if (this.muted) return;
		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain) return;

		const t = ctx.currentTime;
		const seatPitch = tapIndex === 0 ? 185 : 235;
		const metalPitch = tapIndex === 0 ? 1960 : 2340;

		// Wall stud / plaster thump
		const thud = ctx.createOscillator();
		const thudGain = ctx.createGain();
		thud.type = 'sine';
		thud.frequency.setValueAtTime(seatPitch, t);
		thud.frequency.exponentialRampToValueAtTime(64, t + 0.085);
		thudGain.gain.setValueAtTime(0.0001, t);
		thudGain.gain.linearRampToValueAtTime(tapIndex === 0 ? 0.26 : 0.31, t + 0.003);
		thudGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.09);
		thud.connect(thudGain);
		thudGain.connect(this.masterGain);
		thud.start(t);
		thud.stop(t + 0.095);

		// Short dull iron strike click
		const metal = ctx.createOscillator();
		const metalGain = ctx.createGain();
		metal.type = 'triangle';
		metal.frequency.setValueAtTime(metalPitch, t);
		metal.frequency.exponentialRampToValueAtTime(metalPitch * 0.72, t + 0.036);
		metalGain.gain.setValueAtTime(0.0001, t);
		metalGain.gain.linearRampToValueAtTime(0.11, t + 0.002);
		metalGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.04);
		metal.connect(metalGain);
		metalGain.connect(this.masterGain);
		metal.start(t);
		metal.stop(t + 0.044);

		this.triggerNoiseBurst(ctx, t, 1400, 1.5, 0.14, 0.035);
	}

	/** Tiny wooden letterpress block clack when a word is bumped out of alignment */
	public playTypeKnock(intensity = 0.5): void {
		if (this.muted) return;
		const nowMs = performance.now();
		if (nowMs - this.lastKnockAt < 46) return;
		this.lastKnockAt = nowMs;

		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain) return;

		const t = ctx.currentTime;
		const amp = Math.min(0.95, Math.max(0.15, intensity));
		const freq = 620 + Math.random() * 240;

		const osc = ctx.createOscillator();
		const g = ctx.createGain();
		osc.type = 'triangle';
		osc.frequency.setValueAtTime(freq, t);
		osc.frequency.exponentialRampToValueAtTime(freq * 0.52, t + 0.038);
		g.gain.setValueAtTime(0.0001, t);
		g.gain.linearRampToValueAtTime(amp * 0.14, t + 0.003);
		g.gain.exponentialRampToValueAtTime(0.0001, t + 0.042);

		osc.connect(g);
		g.connect(this.masterGain);
		osc.start(t);
		osc.stop(t + 0.045);
	}

	/** Quiet tidy click when a caretaker nudges a crooked word back into alignment */
	public playTypeStraighten(): void {
		if (this.muted) return;
		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain) return;

		const t = ctx.currentTime;
		const osc = ctx.createOscillator();
		const g = ctx.createGain();
		osc.type = 'sine';
		osc.frequency.setValueAtTime(740, t);
		osc.frequency.exponentialRampToValueAtTime(980, t + 0.032);
		g.gain.setValueAtTime(0.0001, t);
		g.gain.linearRampToValueAtTime(0.075, t + 0.004);
		g.gain.exponentialRampToValueAtTime(0.0001, t + 0.042);

		osc.connect(g);
		g.connect(this.masterGain);
		osc.start(t);
		osc.stop(t + 0.046);
	}

	/** Faint archival heavy-paper rustle when a mounted photograph peels up or settles flat */
	public playPaperCurl(lifting: boolean): void {
		if (this.muted) return;
		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain || !this.noiseBuffer) return;

		const t = ctx.currentTime;
		const src = ctx.createBufferSource();
		src.buffer = this.noiseBuffer;

		const filter = ctx.createBiquadFilter();
		filter.type = 'bandpass';
		filter.Q.value = 1.6;
		filter.frequency.setValueAtTime(lifting ? 860 : 1850, t);
		filter.frequency.exponentialRampToValueAtTime(lifting ? 2100 : 720, t + 0.24);

		const gain = ctx.createGain();
		gain.gain.setValueAtTime(0.0001, t);
		gain.gain.linearRampToValueAtTime(lifting ? 0.11 : 0.085, t + 0.06);
		gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.27);

		src.connect(filter);
		filter.connect(gain);
		gain.connect(this.masterGain);
		src.start(t, Math.random() * 0.6, 0.3);
	}

	/** Ultra-soft cloth/eraser brush swish as gallery helpers scrub away wax */
	public playClothScrub(): void {
		if (this.muted) return;
		const nowMs = performance.now();
		if (nowMs - this.lastScrubAt < 165) return;
		this.lastScrubAt = nowMs;

		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain) return;

		const t = ctx.currentTime;
		this.triggerNoiseBurst(ctx, t, 1380 + Math.random() * 480, 1.35, 0.065, 0.095);
	}

	/** Rushing liquid cascade pour from top bar -> broad splash -> trickling droplets -> damp paper crinkle */
	public playWaterPour(): void {
		if (this.muted) return;
		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain || !this.noiseBuffer) return;

		const t = ctx.currentTime;

		// 1. Continuous rushing liquid pour (0.0s -> 0.85s) sweeping bright-to-deep as water fans down the page
		const pour = ctx.createBufferSource();
		pour.buffer = this.noiseBuffer;

		const pourFilter = ctx.createBiquadFilter();
		pourFilter.type = 'bandpass';
		pourFilter.Q.value = 0.9;
		pourFilter.frequency.setValueAtTime(2200, t);
		pourFilter.frequency.exponentialRampToValueAtTime(640, t + 0.55);
		pourFilter.frequency.exponentialRampToValueAtTime(380, t + 0.88);

		const pourGain = ctx.createGain();
		pourGain.gain.setValueAtTime(0.0001, t);
		pourGain.gain.linearRampToValueAtTime(0.32, t + 0.06);
		pourGain.gain.setValueAtTime(0.28, t + 0.42);
		pourGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.92);

		pour.connect(pourFilter);
		pourFilter.connect(pourGain);
		pourGain.connect(this.masterGain);
		pour.start(t, Math.random() * 0.4, 0.98);

		// 2. Crisp splashing water droplets fanning outward
		for (let i = 0; i < 6; i++) {
			const dt = 0.08 + i * 0.11 + Math.random() * 0.035;
			const osc = ctx.createOscillator();
			const g = ctx.createGain();
			const base = 440 + Math.random() * 480;
			osc.type = 'sine';
			osc.frequency.setValueAtTime(base, t + dt);
			osc.frequency.exponentialRampToValueAtTime(base * 1.9, t + dt + 0.045);
			g.gain.setValueAtTime(0.0001, t + dt);
			g.gain.linearRampToValueAtTime(0.075, t + dt + 0.005);
			g.gain.exponentialRampToValueAtTime(0.0001, t + dt + 0.052);
			osc.connect(g);
			g.connect(this.masterGain);
			osc.start(t + dt);
			osc.stop(t + dt + 0.056);
		}

		// 3. Faint damp-rag paper swelling crinkle as the soaked sheet begins cockling
		this.triggerNoiseBurst(ctx, t + 0.62, 1280, 2.2, 0.065, 0.22);
		this.triggerNoiseBurst(ctx, t + 0.86, 940, 1.9, 0.05, 0.26);
	}

	/** Soft damp towel blot / tiny wet squeegee squeak as helpers mop up water puddles */
	public playWetMop(): void {
		if (this.muted) return;
		const nowMs = performance.now();
		if (nowMs - this.lastMopAt < 185) return;
		this.lastMopAt = nowMs;

		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain) return;

		const t = ctx.currentTime;
		this.triggerNoiseBurst(ctx, t, 880 + Math.random() * 340, 1.8, 0.08, 0.11);
	}

	/** Whisper-quiet wet pigment drip / droplet coalescence cue (sparsely throttled) */
	public playPigmentDrip(intensity = 0.45): void {
		if (this.muted) return;
		const nowMs = performance.now();
		if (nowMs - this.lastDripAt < 230) return;
		this.lastDripAt = nowMs;

		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain) return;

		const t = ctx.currentTime;
		const amp = Math.min(0.85, Math.max(0.15, intensity));
		const base = 520 + Math.random() * 320;

		const osc = ctx.createOscillator();
		const g = ctx.createGain();
		osc.type = 'sine';
		osc.frequency.setValueAtTime(base, t);
		osc.frequency.exponentialRampToValueAtTime(base * 1.68, t + 0.038);

		g.gain.setValueAtTime(0.0001, t);
		g.gain.linearRampToValueAtTime(amp * 0.058, t + 0.004);
		g.gain.exponentialRampToValueAtTime(0.0001, t + 0.044);

		osc.connect(g);
		g.connect(this.masterGain);
		osc.start(t);
		osc.stop(t + 0.048);

		// Tiny capillary damp paper hiss accompanying the drop release
		this.triggerNoiseBurst(ctx, t + 0.003, 1550 + Math.random() * 450, 2.4, amp * 0.028, 0.048);
	}

	/** Ultra-subtle damp-paper trickle texture while melted pigment runs slide down cockled valleys */
	public playWetTrickle(): void {
		if (this.muted) return;
		const nowMs = performance.now();
		if (nowMs - this.lastTrickleAt < 580) return;
		this.lastTrickleAt = nowMs;

		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain) return;

		const t = ctx.currentTime;
		this.triggerNoiseBurst(ctx, t, 1180 + Math.random() * 420, 2.6, 0.032, 0.11);
	}

	/** Whisper-quiet wet fingertip smudge swoosh when swiping across active wet pigment */
	public playWetSmudge(intensity = 0.45): void {
		if (this.muted) return;
		const nowMs = performance.now();
		if (nowMs - this.lastSmudgeAt < 135) return;
		this.lastSmudgeAt = nowMs;

		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain) return;

		const t = ctx.currentTime;
		const amp = Math.min(0.85, Math.max(0.18, intensity));
		this.triggerNoiseBurst(ctx, t, 760 + Math.random() * 420, 1.55, amp * 0.075, 0.088);
	}

	/** Delicate miniature leather-sole micro-tap synced to caretaker foot-plants */
	public playFootstep(material: 'photo_frame' | 'paper_seam' | 'floor'): void {
		if (this.muted) return;
		const nowMs = performance.now();
		if (nowMs - this.lastFootstepAt < 76) return;
		this.lastFootstepAt = nowMs;

		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain) return;

		const t = ctx.currentTime;

		if (material === 'photo_frame') {
			// Subtle coated archival-print rim tap
			this.triggerNoiseBurst(ctx, t, 2350 + Math.random() * 520, 2.5, 0.032, 0.022);
			return;
		}

		if (material === 'paper_seam') {
			// Ultra-dry heavy rag-paper edge micro-step
			this.triggerNoiseBurst(ctx, t, 1520 + Math.random() * 420, 2.0, 0.026, 0.025);
			return;
		}

		// 'floor' — muted solid gallery-floor miniature leather-sole tap
		const osc = ctx.createOscillator();
		const g = ctx.createGain();
		const base = 290 + Math.random() * 65;
		osc.type = 'sine';
		osc.frequency.setValueAtTime(base, t);
		osc.frequency.exponentialRampToValueAtTime(125, t + 0.026);
		g.gain.setValueAtTime(0.0001, t);
		g.gain.linearRampToValueAtTime(0.036, t + 0.0025);
		g.gain.exponentialRampToValueAtTime(0.0001, t + 0.03);
		osc.connect(g);
		g.connect(this.masterGain);
		osc.start(t);
		osc.stop(t + 0.034);

		this.triggerNoiseBurst(ctx, t, 1120 + Math.random() * 320, 1.8, 0.024, 0.024);
	}

	/** Soft cushioned miniature boot landing tap after a gravity drop from a ledge */
	public playLandingThud(impactSpeed: number): void {
		if (this.muted) return;
		const nowMs = performance.now();
		if (nowMs - this.lastLandingAt < 92) return;
		this.lastLandingAt = nowMs;

		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain) return;

		const t = ctx.currentTime;
		const intensity = Math.min(1, Math.max(0.16, (impactSpeed - 130) / 560));

		// Cushioned warm leather-boot landing thump
		const osc = ctx.createOscillator();
		const g = ctx.createGain();
		const startFreq = 225 + intensity * 45 + Math.random() * 25;
		osc.type = 'triangle';
		osc.frequency.setValueAtTime(startFreq, t);
		osc.frequency.exponentialRampToValueAtTime(76, t + 0.048);

		g.gain.setValueAtTime(0.0001, t);
		g.gain.linearRampToValueAtTime(0.055 + intensity * 0.068, t + 0.003);
		g.gain.exponentialRampToValueAtTime(0.0001, t + 0.054);

		osc.connect(g);
		g.connect(this.masterGain);
		osc.start(t);
		osc.stop(t + 0.058);

		// Soft leather scuff transient on impact
		this.triggerNoiseBurst(ctx, t + 0.002, 1180 + Math.random() * 340, 1.7, 0.035 + intensity * 0.038, 0.038);
	}

	/** Crisp, tiny metallic piton/carabiner click when anchoring a rappel line */
	public playPitonClip(): void {
		if (this.muted) return;
		const nowMs = performance.now();
		if (nowMs - this.lastPitonAt < 85) return;
		this.lastPitonAt = nowMs;

		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain) return;

		const t = ctx.currentTime;
		const f1 = 2950 + Math.random() * 260;
		const f2 = 4680 + Math.random() * 380;

		for (let i = 0; i < 2; i++) {
			const osc = ctx.createOscillator();
			const g = ctx.createGain();
			const freq = i === 0 ? f1 : f2;
			osc.type = i === 0 ? 'triangle' : 'sine';
			osc.frequency.setValueAtTime(freq, t);
			osc.frequency.exponentialRampToValueAtTime(freq * 0.88, t + 0.032);
			g.gain.setValueAtTime(0.0001, t);
			g.gain.linearRampToValueAtTime(i === 0 ? 0.072 : 0.042, t + 0.002);
			g.gain.exponentialRampToValueAtTime(0.0001, t + 0.036);
			osc.connect(g);
			g.connect(this.masterGain);
			osc.start(t);
			osc.stop(t + 0.04);
		}

		this.triggerNoiseBurst(ctx, t, 3400 + Math.random() * 450, 2.8, 0.036, 0.018);
	}

	/** Delicate soft nylon-through-descender friction whirr while paying out rappel line */
	public playRopeZip(speed01: number): void {
		if (this.muted) return;
		const nowMs = performance.now();
		if (nowMs - this.lastRopeZipAt < 105) return;
		this.lastRopeZipAt = nowMs;

		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain) return;

		const t = ctx.currentTime;
		const s = Math.min(1, Math.max(0.1, speed01));
		const freq = 1480 + s * 980 + Math.random() * 180;
		const peak = 0.018 + s * 0.034;
		this.triggerNoiseBurst(ctx, t, freq, 2.4, peak, 0.078);
	}

	/** Quick subtle cord snap when releasing and coiling the climbing line after landing */
	public playRopeWhip(): void {
		if (this.muted) return;
		const nowMs = performance.now();
		if (nowMs - this.lastRopeWhipAt < 95) return;
		this.lastRopeWhipAt = nowMs;

		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain || !this.noiseBuffer) return;

		const t = ctx.currentTime;
		const src = ctx.createBufferSource();
		src.buffer = this.noiseBuffer;

		const filter = ctx.createBiquadFilter();
		filter.type = 'bandpass';
		filter.Q.value = 1.9;
		filter.frequency.setValueAtTime(920, t);
		filter.frequency.exponentialRampToValueAtTime(2450, t + 0.068);
		filter.frequency.exponentialRampToValueAtTime(1180, t + 0.11);

		const gain = ctx.createGain();
		gain.gain.setValueAtTime(0.0001, t);
		gain.gain.linearRampToValueAtTime(0.068, t + 0.014);
		gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.115);

		src.connect(filter);
		filter.connect(gain);
		gain.connect(this.masterGain);
		src.start(t, Math.random() * 0.8, 0.14);
	}

	/** Warm, tiny hollow wooden tap when rubber ladder feet plant on a ledge/floor */
	public playLadderPlant(): void {
		if (this.muted) return;
		const nowMs = performance.now();
		if (nowMs - this.lastLadderPlantAt < 95) return;
		this.lastLadderPlantAt = nowMs;

		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain) return;

		const t = ctx.currentTime;
		// Hollow oiled beechwood resonant knock
		const osc = ctx.createOscillator();
		const g = ctx.createGain();
		const f0 = 335 + Math.random() * 55;
		osc.type = 'triangle';
		osc.frequency.setValueAtTime(f0, t);
		osc.frequency.exponentialRampToValueAtTime(138, t + 0.044);
		g.gain.setValueAtTime(0.0001, t);
		g.gain.linearRampToValueAtTime(0.068, t + 0.003);
		g.gain.exponentialRampToValueAtTime(0.0001, t + 0.048);
		osc.connect(g);
		g.connect(this.masterGain);
		osc.start(t);
		osc.stop(t + 0.052);

		// Subtle rubber-foot contact thud + crisp wood transient
		this.triggerNoiseBurst(ctx, t, 960 + Math.random() * 240, 2.2, 0.042, 0.032);
	}

	/** Whisper-quiet dry beechwood rung creak synced to climbing steps */
	public playLadderCreak(): void {
		if (this.muted) return;
		const nowMs = performance.now();
		if (nowMs - this.lastLadderCreakAt < 115) return;
		this.lastLadderCreakAt = nowMs;

		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain) return;

		const t = ctx.currentTime;
		const osc = ctx.createOscillator();
		const g = ctx.createGain();
		const base = 580 + Math.random() * 140;
		osc.type = 'sine';
		osc.frequency.setValueAtTime(base, t);
		osc.frequency.exponentialRampToValueAtTime(base * 0.78, t + 0.042);
		g.gain.setValueAtTime(0.0001, t);
		g.gain.linearRampToValueAtTime(0.022, t + 0.008);
		g.gain.exponentialRampToValueAtTime(0.0001, t + 0.046);
		osc.connect(g);
		g.connect(this.masterGain);
		osc.start(t);
		osc.stop(t + 0.05);

		this.triggerNoiseBurst(ctx, t, 1420 + Math.random() * 340, 3.0, 0.018, 0.028);
	}

	/** Crisp subtle wooden clack when folding the ladder back onto the shoulder */
	public playLadderFold(): void {
		if (this.muted) return;
		const nowMs = performance.now();
		if (nowMs - this.lastLadderFoldAt < 110) return;
		this.lastLadderFoldAt = nowMs;

		const ctx = this.getReadyContext();
		if (!ctx || !this.masterGain) return;

		const t = ctx.currentTime;
		// Twin micro-staggered hollow beechwood rail clacks
		const offsets = [0, 0.026];
		for (let i = 0; i < offsets.length; i++) {
			const at = t + offsets[i];
			const osc = ctx.createOscillator();
			const g = ctx.createGain();
			const freq = (i === 0 ? 480 : 560) + Math.random() * 60;
			osc.type = 'triangle';
			osc.frequency.setValueAtTime(freq, at);
			osc.frequency.exponentialRampToValueAtTime(freq * 0.56, at + 0.028);
			g.gain.setValueAtTime(0.0001, at);
			g.gain.linearRampToValueAtTime(i === 0 ? 0.048 : 0.058, at + 0.002);
			g.gain.exponentialRampToValueAtTime(0.0001, at + 0.032);
			osc.connect(g);
			g.connect(this.masterGain);
			osc.start(at);
			osc.stop(at + 0.036);
		}

		this.triggerNoiseBurst(ctx, t + 0.018, 1780 + Math.random() * 320, 2.5, 0.034, 0.024);
	}

	public destroy(): void {
		this.endWaxStroke();
		try {
			this.waxSource?.stop();
		} catch {
			// Ignore
		}
		this.waxSource = null;
		this.waxFilter = null;
		this.waxGain = null;
		if (this.ctx) {
			this.ctx.close().catch(() => {});
			this.ctx = null;
		}
	}

	private bumpWaxIdleTimer(): void {
		if (this.waxIdleTimer !== null) {
			window.clearTimeout(this.waxIdleTimer);
		}
		this.waxIdleTimer = window.setTimeout(() => {
			if (this.ctx && this.waxGain) {
				this.waxGain.gain.setTargetAtTime(0.0001, this.ctx.currentTime, 0.035);
			}
		}, 90);
	}

	private triggerNoiseBurst(
		ctx: AudioContext,
		startTime: number,
		freq: number,
		q: number,
		peakGain: number,
		duration: number
	): void {
		if (!this.noiseBuffer || !this.masterGain) return;
		const src = ctx.createBufferSource();
		src.buffer = this.noiseBuffer;

		const filter = ctx.createBiquadFilter();
		filter.type = 'bandpass';
		filter.frequency.value = freq;
		filter.Q.value = q;

		const gain = ctx.createGain();
		gain.gain.setValueAtTime(0.0001, startTime);
		gain.gain.linearRampToValueAtTime(peakGain, startTime + Math.min(0.008, duration * 0.2));
		gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

		src.connect(filter);
		filter.connect(gain);
		gain.connect(this.masterGain);
		src.start(startTime, Math.random() * 1.1, duration + 0.02);
	}

	private ensureContext(): AudioContext | null {
		if (this.ctx) return this.ctx;
		if (typeof window === 'undefined') return null;

		const AudioCtx =
			window.AudioContext ||
			(window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
		if (!AudioCtx) return null;

		try {
			const ctx = new AudioCtx();
			const master = ctx.createGain();
			master.gain.value = this.muted ? 0 : 0.24;
			master.connect(ctx.destination);

			// Pre-compute 2s soft pink-ish filtered noise buffer once
			const length = Math.floor(ctx.sampleRate * 2);
			const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
			const data = buffer.getChannelData(0);
			let b0 = 0;
			let b1 = 0;
			let b2 = 0;
			for (let i = 0; i < length; i++) {
				const white = Math.random() * 2 - 1;
				b0 = 0.997 * b0 + white * 0.029;
				b1 = 0.985 * b1 + white * 0.032;
				b2 = 0.95 * b2 + white * 0.048;
				data[i] = (b0 + b1 + b2 + white * 0.18) * 1.45;
			}

			this.ctx = ctx;
			this.masterGain = master;
			this.noiseBuffer = buffer;
			return ctx;
		} catch {
			return null;
		}
	}

	private getReadyContext(): AudioContext | null {
		const ctx = this.ensureContext();
		if (!ctx) return null;
		if (ctx.state === 'suspended') {
			ctx.resume().catch(() => {});
		}
		return ctx;
	}
}
