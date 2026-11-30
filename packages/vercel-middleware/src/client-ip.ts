import { ipAddress as vercelIpAddress } from '@vercel/functions';

export type IpFn = (request: Request) => string | undefined;

const SINGLE_ADDRESS = /^[0-9A-Fa-f.:]+$/;

/** `CF-Connecting-IP` when it holds one address; anything else is not an address to verify a crawler on. */
export function cloudflareConnectingIp(request: Request): string | undefined {
  const value = request.headers.get('cf-connecting-ip')?.trim();
  return value && SINGLE_ADDRESS.test(value) ? value : undefined;
}

/**
 * Behind Cloudflare's proxy, Vercel sees Cloudflare's edge, so the visitor's address is in `CF-Connecting-IP`.
 * Trusted only on opt-in: whoever reaches the deployment without Cloudflare can send any value.
 */
export function clientIpResolver(trustCloudflare: boolean, platformIp: IpFn = vercelIpAddress): IpFn {
  if (!trustCloudflare) return platformIp;
  return (request) => cloudflareConnectingIp(request) ?? platformIp(request);
}
