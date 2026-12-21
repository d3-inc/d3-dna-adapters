/** A sample rate is 1/n with n at most this: the endpoint counts each call a whole number of times. */
export const SAMPLE_RATE_MAX_DENOMINATOR = 1000;

export function countableSampleRate(rate: number): number {
  return 1 / Math.min(Math.round(1 / rate), SAMPLE_RATE_MAX_DENOMINATOR);
}

/** Read off only for `false`, in any case and spacing, or the boolean a platform passed unquoted. */
export function isSwitchedOff(setting: unknown): boolean {
  return String(setting).trim().toLowerCase() === 'false';
}
