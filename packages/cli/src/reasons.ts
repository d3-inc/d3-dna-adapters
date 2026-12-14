export const REASON_TEXT: ReadonlyMap<string, string> = new Map([
  ['robots_blocks_agents', 'robots.txt blocks AI agents'],
  ['content_signal_blocks_agents', 'Content-Signal says search=no or ai-input=no to AI agents'],
  ['robots_unreadable', 'Agents get a challenge or an error instead of robots.txt'],
  ['unreachable', 'No answer, or an error'],
  ['payment_required', 'Agents get in after paying'],
  ['challenged', 'A bot challenge stops agents'],
  ['blocked_for_bots', 'Agents get a different page from the one people get'],
  ['blocked_for_everyone', 'The site refused a verified agent and a regular browser'],
  ['not_signed', 'The home page moved to another site, so signed access was not checked'],
  ['no_sitemap', 'No working sitemap that lists a page on the site'],
  ['broken_links', 'A sitemap link answers 404, 410 or a server error'],
  ['sitemap_unreachable', 'The sitemap gave no answer'],
  ['links_unanswered', 'None of the sitemap links tried answered'],
  ['no_llms_txt', '/llms.txt is missing, empty, a web page, or redirects off the site'],
  ['llms_txt_unreachable', '/llms.txt gave no answer'],
  ['needs_javascript', 'The home page needs JavaScript to read'],
  ['consent_wall', 'A consent wall hides the home page'],
  ['page_too_long', 'The home page is too large to judge'],
]);

export const CHECK_LABELS: ReadonlyMap<string, string> = new Map([
  ['rules', 'Allowed in'],
  ['reach', 'Gets in'],
  ['find', 'Can find'],
  ['read', 'Can read'],
]);
