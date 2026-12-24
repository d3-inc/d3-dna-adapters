import type { HtmlTag } from '../types';

/** Only a script DNA serves may be added to a page. */
export const SCRIPT_SOURCE_PREFIX = '/.well-known/d3/';

/**
 * One tag from the closed list, rendered with every value escaped; a JSON block can never close its own script. A
 * path is written with the site's origin, because a page's `<base>` would point it at another host.
 */
export function renderTag(tag: HtmlTag, siteOrigin: string): string {
  const attrs = Object.entries(tag.attrs ?? {})
    .map(([name, raw]) => {
      const value = (name === 'src' || name === 'href') && raw.startsWith('/') ? siteOrigin + raw : raw;
      return value === '' ? ` ${name}` : ` ${name}="${escapeAttribute(value)}"`;
    })
    .join('');
  switch (tag.tag) {
    case 'script':
      return `<script${attrs}></script>`;
    case 'json':
      return `<script type="application/ld+json"${attrs}>${escapeJsonForScript(tag.json)}</script>`;
    default:
      return `<${tag.tag}${attrs}>`;
  }
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeJsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}
