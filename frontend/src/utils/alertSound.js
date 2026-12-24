// Web Audio API loud continuous looping Police Siren synthesizer

let sharedAudioCtx = null;
let sharedLimiter = null;
let activeStopFn = null;

function getAudioContext() {
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) return null;
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    sharedAudioCtx = new AudioContextClass();
    sharedLimiter = null;
  }
  return sharedAudioCtx;
}

function getSharedLimiter(ctx, now) {
  if (!sharedLimiter || sharedLimiter.context !== ctx) {
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.setValueAtTime(-16, now);
    compressor.knee.setValueAtTime(6, now);
    compressor.ratio.setValueAtTime(14, now);
    compressor.attack.setValueAtTime(0.002, now);
    compressor.release.setValueAtTime(0.08, now);
    compressor.connect(ctx.destination);
    sharedLimiter = compressor;
  }
  return sharedLimiter;
}

export function unlockAlertAudio() {
  try {
    const ctx = getAudioContext();
    if (ctx && ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    return ctx;
  } catch (e) {
    return null;
  }
}

export function stopBigWarningSound() {
  if (typeof activeStopFn === 'function') {
    const fn = activeStopFn;
    activeStopFn = null;
    try {
      fn();
    } catch (e) {}
  }
}

/**
 * Plays a VERY LOUD, continuous looping Police Siren ("WEE-OOH WEE-OOH") using Web Audio LFO frequency sweeps.
 * Loops indefinitely until stopBigWarningSound() is called (or after maxDurationMs if loop=false).
 */
export function playBigWarningSound({ loop = true, onStop } = {}) {
  stopBigWarningSound();

  try {
    const ctx = unlockAlertAudio();
    if (!ctx) return () => {};

    const now = ctx.currentTime;

    // Dynamics compressor + high master gain for maximum clean loudness
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.setValueAtTime(-22, now);
    compressor.knee.setValueAtTime(8, now);
    compressor.ratio.setValueAtTime(16, now);
    compressor.attack.setValueAtTime(0.003, now);
    compressor.release.setValueAtTime(0.1, now);

    const masterGain = ctx.createGain();
    masterGain.gain.setValueAtTime(0.01, now);
    masterGain.gain.linearRampToValueAtTime(1.0, now + 0.08);

    // Resonant lowpass filter gives authentic horn/siren speaker punch
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(2800, now);
    filter.Q.setValueAtTime(3.2, now);

    filter.connect(masterGain);
    masterGain.connect(compressor);
    compressor.connect(ctx.destination);

    // Dual detuned siren oscillators (sawtooth + square) for thick loud police horn body
    const osc1 = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    osc1.type = 'sawtooth';
    osc2.type = 'square';

    // Center base pitch ~980 Hz
    osc1.frequency.setValueAtTime(980, now);
    osc2.frequency.setValueAtTime(988, now); // slight chorus detune for huge siren width

    const osc2Gain = ctx.createGain();
    osc2Gain.gain.setValueAtTime(0.6, now);

    osc1.connect(filter);
    osc2.connect(osc2Gain);
    osc2Gain.connect(filter);

    // Primary LFO: classic sweeping Police Wail (540 Hz <-> 1420 Hz every ~1.6s)
    const lfo = ctx.createOscillator();
    const lfoGain = ctx.createGain();
    lfo.type = 'triangle';
    lfo.frequency.setValueAtTime(0.65, now);
    lfoGain.gain.setValueAtTime(440, now);

    lfo.connect(lfoGain);
    lfoGain.connect(osc1.frequency);
    lfoGain.connect(osc2.frequency);

    // Secondary urgency modulation: switches siren sweep speed slightly every few seconds (wail <-> fast yelp)
    const modeInterval = setInterval(() => {
      try {
        if (ctx.state === 'suspended') ctx.resume().catch(() => {});
        const t = ctx.currentTime;
        const fast = Math.floor(t / 4) % 2 === 1;
        lfo.frequency.setTargetAtTime(fast ? 1.45 : 0.65, t, 0.08);
      } catch (e) {}
    }, 1000);

    osc1.start(now);
    osc2.start(now);
    lfo.start(now);

    let autoStopTimer = null;
    if (!loop) {
      autoStopTimer = setTimeout(() => {
        stopBigWarningSound();
      }, 6000);
    }

    const stopNow = () => {
      clearInterval(modeInterval);
      if (autoStopTimer) clearTimeout(autoStopTimer);
      try {
        const t = ctx.currentTime;
        masterGain.gain.cancelScheduledValues(t);
        masterGain.gain.setTargetAtTime(0.0001, t, 0.03);
      } catch (e) {}
      setTimeout(() => {
        [osc1, osc2, lfo].forEach((node) => {
          try { node.stop(); } catch (e) {}
          try { node.disconnect(); } catch (e) {}
        });
        [lfoGain, osc2Gain, filter, masterGain, compressor].forEach((node) => {
          try { node.disconnect(); } catch (e) {}
        });
      }, 80);
      if (typeof onStop === 'function') onStop();
    };

    activeStopFn = stopNow;
    return stopNow;
  } catch (e) {
    console.error('Police siren audio error:', e);
    return () => {};
  }
}

let lastUploadSoundAt = 0;
let lastUploadSoundType = '';

function shouldThrottleUploadSound(type) {
  const nowMs = Date.now();
  if (type === lastUploadSoundType && nowMs - lastUploadSoundAt < 350) {
    return true;
  }
  lastUploadSoundAt = nowMs;
  lastUploadSoundType = type;
  return false;
}

function cleanupAudioNodes(delayMs, nodes) {
  setTimeout(() => {
    nodes.forEach((node) => {
      try { node.disconnect(); } catch (e) {}
    });
  }, delayMs);
}

/**
 * Plays a short, LOUD barcode-scanner style confirmation chirp ("PI-PIP!") on upload success.
 */
export function playUploadSuccessSound() {
  if (shouldThrottleUploadSound('success')) return;
  try {
    const ctx = unlockAlertAudio();
    if (!ctx) return;

    const run = () => {
      const now = ctx.currentTime;
      const out = getSharedLimiter(ctx, now);

      // Two crisp rising barcode scanner chirps: 2350 Hz -> 3150 Hz
      const chirps = [
        { start: 0.0, dur: 0.085, freq: 2350 },
        { start: 0.11, dur: 0.125, freq: 3150 }
      ];

      chirps.forEach(({ start, dur, freq }) => {
        const t0 = now + start;
        const t1 = t0 + dur;

        const oscMain = ctx.createOscillator();
        const oscBody = ctx.createOscillator();
        const gain = ctx.createGain();

        oscMain.type = 'square';
        oscBody.type = 'triangle';
        oscMain.frequency.setValueAtTime(freq, t0);
        oscBody.frequency.setValueAtTime(freq, t0);

        const bodyGain = ctx.createGain();
        bodyGain.gain.setValueAtTime(0.85, t0);

        const mainGain = ctx.createGain();
        mainGain.gain.setValueAtTime(0.55, t0);

        gain.gain.setValueAtTime(0.001, t0);
        gain.gain.linearRampToValueAtTime(0.95, t0 + 0.006);
        gain.gain.setValueAtTime(0.95, Math.max(t0 + 0.01, t1 - 0.02));
        gain.gain.exponentialRampToValueAtTime(0.001, t1);

        oscMain.connect(mainGain);
        oscBody.connect(bodyGain);
        mainGain.connect(gain);
        bodyGain.connect(gain);
        gain.connect(out);

        oscMain.start(t0);
        oscBody.start(t0);
        oscMain.stop(t1 + 0.01);
        oscBody.stop(t1 + 0.01);

        cleanupAudioNodes((start + dur + 0.12) * 1000, [oscMain, oscBody, mainGain, bodyGain, gain]);
      });
    };

    run();
  } catch (e) {
    console.error('Upload success sound error:', e);
  }
}

/**
 * Plays a short, LOUD barcode-scanner style error buzzer ("ERR-BZZZT!") on upload failure.
 */
export function playUploadErrorSound() {
  if (shouldThrottleUploadSound('error')) return;
  try {
    const ctx = unlockAlertAudio();
    if (!ctx) return;

    const run = () => {
      const now = ctx.currentTime;
      const out = getSharedLimiter(ctx, now);

      // Two harsh falling scanner reject buzzes
      const buzzes = [
        { start: 0.0, dur: 0.13, freq: 185 },
        { start: 0.16, dur: 0.22, freq: 135 }
      ];

      buzzes.forEach(({ start, dur, freq }) => {
        const t0 = now + start;
        const t1 = t0 + dur;

        const osc1 = ctx.createOscillator();
        const osc2 = ctx.createOscillator();
        const oscOver = ctx.createOscillator();
        const gain = ctx.createGain();

        osc1.type = 'sawtooth';
        osc2.type = 'square';
        oscOver.type = 'sawtooth';

        osc1.frequency.setValueAtTime(freq, t0);
        osc2.frequency.setValueAtTime(freq + 9, t0); // gritty dissonance
        oscOver.frequency.setValueAtTime(freq * 2.5, t0); // mid-range bite so laptop speakers project loudly

        const overGain = ctx.createGain();
        overGain.gain.setValueAtTime(0.45, t0);

        gain.gain.setValueAtTime(0.001, t0);
        gain.gain.linearRampToValueAtTime(1.0, t0 + 0.008);
        gain.gain.setValueAtTime(0.95, Math.max(t0 + 0.015, t1 - 0.035));
        gain.gain.exponentialRampToValueAtTime(0.001, t1);

        osc1.connect(gain);
        osc2.connect(gain);
        oscOver.connect(overGain);
        overGain.connect(gain);
        gain.connect(out);

        osc1.start(t0);
        osc2.start(t0);
        oscOver.start(t0);
        osc1.stop(t1 + 0.01);
        osc2.stop(t1 + 0.01);
        oscOver.stop(t1 + 0.01);

        cleanupAudioNodes((start + dur + 0.12) * 1000, [osc1, osc2, oscOver, overGain, gain]);
      });
    };

    run();
  } catch (e) {
    console.error('Upload error sound error:', e);
  }
}
