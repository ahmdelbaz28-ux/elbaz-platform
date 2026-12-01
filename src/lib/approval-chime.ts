/**
 * ADMIN ATTENTION CHIME — "signature triple-bell" (2026-12-01 owner directive:
 * "عاوز صوت الاشعارات يكون صوت مميز غير الموجود وصوت واضح لكن احترافي").
 *
 * When someone registers and asks to join, the admin's open clients play a
 * short three-note bell arpeggio + (on supporting phones) a haptic buzz,
 * alongside the toast and the device-level Notification. Generated with the
 * Web Audio API — no binary asset, no licensing, zero bytes on the wire.
 *
 * SOUND DESIGN — why it sounds distinctive, clear and professional:
 *   • A-major rising arpeggio A5 → C♯6 → E6 (880 / 1108.73 / 1318.51 Hz).
 *     A rising major motif reads as "something good needs you" — uplifting,
 *     never the alarm-like minor second the old two-tone implied.
 *   • BELL TIMBRE, not a bare sine: every note layers a soft 2nd harmonic
 *     (+12 dB down) and a faint 3rd (+18 dB down) with exponential decay —
 *     the classic glass-bell spectrum. Pure sines sound like a system beep;
 *     harmonics make it musical and unmistakably deliberate.
 *   • WARMTH: a quiet A4 under the first note gives body without loudness.
 *   • SIGNATURE TAIL: a faint A6 sparkle ~0.4s in ends the phrase with a
 *     shimmer — the "identity" note that separates it from the platform's
 *     other UI sounds.
 *   • DYNAMICS: 8–12 ms attacks, exponential decays, peaks ≤ 0.18 per voice
 *     (sum < 0.6 → no clipping), total phrase ≈ 1.2 s. Clear at phone
 *     volume, never harsh.
 *
 * Autoplay policies: an AudioContext may start suspended until the page has
 * had a user gesture. Admins always interact before a registration can
 * arrive (they logged in), but we still resume() defensively; if the browser
 * still refuses, the chime is silently skipped (the toast + device
 * notification still fire — the sound must never crash the client).
 */

let ctx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  try {
    const AC = globalThis.AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return null;
    ctx ??= new AC();
    if (ctx.state === "suspended") void ctx.resume().catch(() => {});
    return ctx;
  } catch {
    return null;
  }
}

interface BellVoice {
  /** Fundamental frequency in Hz. */
  freq: number;
  /** Offset from phrase start, seconds. */
  at: number;
  /** Decay length, seconds. */
  dur: number;
  /** Peak gain of the fundamental. */
  peak: number;
}

/**
 * One bell voice: sine fundamental + soft 2nd/3rd harmonics, fast attack and
 * exponential decay — the glass-bell spectrum described in the design note.
 */
function bell(ac: AudioContext, { freq, at, dur, peak }: BellVoice): void {
  const t0 = ac.currentTime + at;
  // [multiplier, gainScale] — harmonics ride the SAME envelope, quieter.
  const partials: Array<[number, number]> = [
    [1, 1],
    [2, 0.25],
    [3, 0.08],
  ];
  for (const [mult, scale] of partials) {
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.type = "sine";
    osc.frequency.value = freq * mult;
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(Math.max(peak * scale, 0.0002), t0 + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(gain);
    gain.connect(ac.destination);
    osc.start(t0);
    osc.stop(t0 + dur + 0.05);
  }
}

/**
 * Signature triple-bell (A5 → C♯6 → E6 + A4 warmth + A6 tail). Returns
 * false when the browser refused playback (autoplay policy) — callers treat
 * that as "sound skipped", never as an error.
 */
export function playApprovalChime(): boolean {
  const ac = getAudioContext();
  if (!ac || ac.state === "closed") return false;
  try {
    // Warm body under the phrase (barely audible, adds depth).
    bell(ac, { freq: 440, at: 0, dur: 0.5, peak: 0.05 });
    // The rising A-major motif — the recognizable "you are needed" figure.
    bell(ac, { freq: 880, at: 0, dur: 0.42, peak: 0.16 });
    bell(ac, { freq: 1108.73, at: 0.14, dur: 0.42, peak: 0.15 });
    bell(ac, { freq: 1318.51, at: 0.28, dur: 0.5, peak: 0.14 });
    // Signature sparkle: a soft octave shimmer that closes the phrase.
    bell(ac, { freq: 1760, at: 0.42, dur: 0.55, peak: 0.06 });
    return true;
  } catch {
    return false;
  }
}

/** Haptic buzz on supporting phones (Android Chrome). Best-effort, quiet. */
export function vibrateApproval(): void {
  try {
    navigator.vibrate?.([90, 60, 120]);
  } catch { /* unsupported */ }
}

/** Request device-notification permission from a user gesture. */
export async function requestDeviceNotificationPermission(): Promise<NotificationPermission> {
  if (typeof Notification === "undefined") return "denied";
  try {
    return await Notification.requestPermission();
  } catch {
    return "denied";
  }
}

/**
 * Fire a device-level notification (lock screen / notification shade on
 * mobile). Falls back silently when permission was never granted.
 */
export function showDeviceNotification(title: string, body: string, tag: string): void {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  try {
    new Notification(title, { body, tag, icon: "/icon-192.png", silent: false });
  } catch { /* SW-less environments may throw — non-fatal */ }
}
