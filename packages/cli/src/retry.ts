export const MAX_RETRY_WAIT_SECONDS = 60;

const DELAY_SECONDS = /^\d+$/;
const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

export function retryAfterSeconds(header: string | null, now: Date): number | null {
  if (header === null) return null;

  const value = header.trim();
  if (DELAY_SECONDS.test(value)) return Number(value);

  const at = HTTP_DATE.test(value) ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(at)) return null;

  return Math.max(0, Math.ceil((at - now.getTime()) / 1000));
}

export function retryWaitSeconds(header: string | null, now: Date): number | null {
  const seconds = retryAfterSeconds(header, now);
  return seconds !== null && seconds <= MAX_RETRY_WAIT_SECONDS ? seconds : null;
}
