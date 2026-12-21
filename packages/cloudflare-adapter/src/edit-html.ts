import type { HtmlInsert, HtmlInserter } from '@d3-inc/d3-dna-protocol';

/** Streams the page through HTMLRewriter, adding each tag at its anchor in the order the steps gave them. */
export const insertHtmlWithRewriter: HtmlInserter = (response, inserts) => {
  const joined = (anchor: HtmlInsert['at']) =>
    inserts
      .filter((insert) => insert.at === anchor)
      .map((insert) => insert.html)
      .join('');
  return new HTMLRewriter()
    .on('head', {
      element(element) {
        if (joined('head-start')) element.prepend(joined('head-start'), { html: true });

        if (joined('head-end')) element.append(joined('head-end'), { html: true });
      },
    })
    .on('body', {
      element(element) {
        if (joined('body-start')) element.prepend(joined('body-start'), { html: true });

        if (joined('body-end')) element.append(joined('body-end'), { html: true });
      },
    })
    .transform(response);
};
