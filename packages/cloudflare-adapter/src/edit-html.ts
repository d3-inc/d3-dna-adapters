import type { HtmlInsert, HtmlInserter } from '@d3-inc/d3-dna-protocol';

/** Streams the page through HTMLRewriter, adding each tag at its anchor in the order the steps gave them. */
export const insertHtmlWithRewriter: HtmlInserter = (response, inserts) => {
  const html = htmlByAnchor(inserts);
  return new HTMLRewriter()
    .on('head', {
      element(element) {
        if (html['head-start']) element.prepend(html['head-start'], { html: true });

        if (html['head-end']) element.append(html['head-end'], { html: true });
      },
    })
    .on('body', {
      element(element) {
        if (html['body-start']) element.prepend(html['body-start'], { html: true });

        if (html['body-end']) element.append(html['body-end'], { html: true });
      },
    })
    .transform(response);
};

function htmlByAnchor(inserts: readonly HtmlInsert[]): Record<HtmlInsert['at'], string> {
  const html = { 'head-start': '', 'head-end': '', 'body-start': '', 'body-end': '' };
  for (const insert of inserts) html[insert.at] += insert.html;
  return html;
}
