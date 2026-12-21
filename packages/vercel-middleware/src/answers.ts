import type { NetworkFacts } from '@d3-inc/d3-dna-protocol';
import { geolocation as vercelGeolocation } from '@vercel/functions';

/** Vercel exposes the country and nothing of the connection; `geolocation()` reads the `x-vercel-ip-country` header. */
export function networkFactsFromVercel(request: Request): NetworkFacts | undefined {
  const country = vercelGeolocation(request).country;
  return country ? { country } : undefined;
}
