import { describe, expect, it } from 'vitest';
import { readCheckBody, type CheckBody } from './check-body';
import { EXAMPLE_CHECK_BODY, exampleCheckBody } from './fixtures';
import { fixLines, reasonText, renderReport, reportUrl } from './render';

const bodyOf = (text: string) => readCheckBody(JSON.parse(text)) as CheckBody;

describe('renderReport', () => {
  it('prints the real answer for example.com', () => {
    expect(renderReport(bodyOf(EXAMPLE_CHECK_BODY), { colour: false })).toBe(
      [
        'example.com',
        'Score: 80/100',
        'Ready: no',
        '',
        '  Allowed in  pass',
        '  Gets in     pass',
        '  Can find    fail  No working sitemap that lists a page on the site',
        '  Can read    pass',
        '',
        'Checked: 2026-12-14T14:05:54.377Z (new check)',
        'Report: https://ai.d3.com/check?domain=example.com&utm_source=cli',
        'Docs: https://ai.d3.com/docs/api/readiness',
        '',
      ].join('\n')
    );
  });

  it('prints a Fix line for each fix, under the reason of the failing check', () => {
    const body = exampleCheckBody((b) => {
      b.readiness.checks[2].fixes = ['Publish a sitemap and name it in robots.txt', 'Publish /llms.txt'];
    });
    expect(renderReport(bodyOf(body), { colour: false })).toContain(
      [
        '  Can find    fail  No working sitemap that lists a page on the site',
        '                    Fix: Publish a sitemap and name it in robots.txt',
        '                    Fix: Publish /llms.txt',
        '  Can read    pass',
      ].join('\n')
    );
  });

  it('prints a body with no fixes, as the API sent before them, the same as one with empty fixes', () => {
    const withoutFixes = renderReport(bodyOf(EXAMPLE_CHECK_BODY), { colour: false });
    const emptyFixes = exampleCheckBody((b) => {
      for (const check of b.readiness.checks) check.fixes = [];
    });
    expect(withoutFixes).not.toContain('Fix:');
    expect(renderReport(bodyOf(emptyFixes), { colour: false })).toBe(withoutFixes);
  });

  it('says a cached check is cached and how to get a fresh one', () => {
    const report = renderReport(
      bodyOf(
        exampleCheckBody((b) => {
          b.cached = true;
        })
      ),
      { colour: false }
    );
    expect(report).toContain(
      'Checked: 2026-12-14T14:05:54.377Z (cached, up to an hour old. Set D3_API_KEY and add --fresh for a new check)'
    );
  });

  it('prints a null score as none', () => {
    const body = exampleCheckBody((b) => {
      b.readiness.score = null;
    });
    expect(renderReport(bodyOf(body), { colour: false })).toContain(
      'Score: none, the site could not be judged'
    );
  });

  it('prints a ready site', () => {
    const body = exampleCheckBody((b) => {
      b.readiness.ready = true;
      b.readiness.score = 100;
      b.readiness.checks[2] = { id: 'find', state: 'pass', reason: null };
    });
    const report = renderReport(bodyOf(body), { colour: false });
    expect(report).toContain('Score: 100/100\nReady: yes');
  });

  it('colours each state when colour is on', () => {
    const report = renderReport(bodyOf(EXAMPLE_CHECK_BODY), { colour: true });
    expect(report).toContain('\u001b[1mexample.com\u001b[0m');
    expect(report).toContain('\u001b[32mpass\u001b[0m');
    expect(report).toContain('\u001b[31mfail\u001b[0m');
  });

  it('prints no escape codes when colour is off', () => {
    expect(renderReport(bodyOf(EXAMPLE_CHECK_BODY), { colour: false })).not.toContain('\u001b');
  });

  it('prints a check it does not know by its id and state', () => {
    const body = exampleCheckBody((b) => {
      b.readiness.checks.push({ id: 'pay', state: 'fail', reason: 'no_price' });
    });
    expect(renderReport(bodyOf(body), { colour: false })).toContain('  pay         fail  no_price');
  });

  it('strips terminal control characters a site could plant in its agent names', () => {
    const body = exampleCheckBody((b) => {
      b.readiness.checks[0] = {
        id: 'rules',
        state: 'fail',
        reason: 'robots_blocks_agents',
        blockedAgents: ['Evil\u001b[2JBot'],
      };
    });
    const report = renderReport(bodyOf(body), { colour: false });
    expect(report).not.toContain('\u001b');
    expect(report).toContain('robots.txt blocks AI agents: Evil[2JBot');
  });
});

describe('reasonText', () => {
  it('prints a known code in English', () => {
    expect(reasonText({ id: 'read', state: 'fail', reason: 'needs_javascript' })).toBe(
      'The home page needs JavaScript to read'
    );
  });

  it('prints a code it does not know as the code', () => {
    expect(reasonText({ id: 'find', state: 'fail', reason: 'sitemap_on_fire' })).toBe('sitemap_on_fire');
  });

  it('does not read a code from the object prototype', () => {
    expect(reasonText({ id: 'find', state: 'fail', reason: 'toString' })).toBe('toString');
  });

  it('prints the reason on a pass, as for payment_required', () => {
    expect(reasonText({ id: 'reach', state: 'pass', reason: 'payment_required' })).toBe(
      'Agents get in after paying'
    );
  });

  it('names the blocked agents', () => {
    expect(
      reasonText({
        id: 'rules',
        state: 'fail',
        reason: 'robots_blocks_agents',
        blockedAgents: ['GPTBot', 'ClaudeBot'],
      })
    ).toBe('robots.txt blocks AI agents: GPTBot, ClaudeBot');
  });

  it('says an unknown check with no reason could not be judged', () => {
    expect(reasonText({ id: 'read', state: 'unknown', reason: null })).toBe('Could not be judged');
  });

  it('prints nothing for a plain pass', () => {
    expect(reasonText({ id: 'read', state: 'pass', reason: null })).toBeNull();
  });
});

describe('fixLines', () => {
  it('prints each fix of a failing check', () => {
    expect(
      fixLines({
        id: 'read',
        state: 'fail',
        reason: 'needs_javascript',
        fixes: ['Serve the page text in the HTML'],
      })
    ).toEqual(['Fix: Serve the page text in the HTML']);
  });

  it.each(['pass', 'unknown'])('prints no fix for a check that is %s', (state) => {
    expect(fixLines({ id: 'reach', state, reason: 'payment_required', fixes: ['Lower the price'] })).toEqual(
      []
    );
  });

  it('prints nothing for a check with no fixes', () => {
    expect(fixLines({ id: 'find', state: 'fail', reason: 'no_sitemap' })).toEqual([]);
  });
});

describe('reportUrl', () => {
  it('links the check page for the domain, tagged as from the CLI', () => {
    expect(reportUrl('example.com')).toBe('https://ai.d3.com/check?domain=example.com&utm_source=cli');
  });
});
