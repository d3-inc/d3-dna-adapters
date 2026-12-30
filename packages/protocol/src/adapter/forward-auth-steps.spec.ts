import { describe, expect, it } from 'vitest';
import type { ResponseStep } from '../types';
import { appendedLinks, forwardAuthResponseSlots, isLinkAppend } from './forward-auth-steps';

const LINK = '</.well-known/poppy.json>; rel="alternate"';
const HTML_200 = { status: [200], type: ['text/html'] };

describe('forwardAuthResponseSlots', () => {
  it('puts each kind of step in a numbered slot of its own, in order', () => {
    expect(
      forwardAuthResponseSlots([
        { do: 'header.append', name: 'link', value: LINK, when: HTML_200 },
        { do: 'header.set', name: 'x-robots-tag', value: 'noai' },
        { do: 'header.set', name: 'x-tag', value: 'b' },
        { do: 'header.remove', name: 'x-powered-by' },
      ])
    ).toEqual({
      'x-d3-append-1-name': 'link',
      'x-d3-append-1-value': LINK,
      'x-d3-append-1-when': 'html-200',
      'x-d3-set-1-name': 'x-robots-tag',
      'x-d3-set-1-value': 'noai',
      'x-d3-set-2-name': 'x-tag',
      'x-d3-set-2-value': 'b',
      'x-d3-remove-1-name': 'x-powered-by',
    });
  });

  it('leaves out a step past the last slot, a condition no slot has, and a step that edits no header', () => {
    const steps: ResponseStep[] = [
      { do: 'header.set', name: 'x-a', value: '1' },
      { do: 'header.set', name: 'x-b', value: '1' },
      { do: 'header.set', name: 'x-c', value: '1' },
      { do: 'header.append', name: 'x-d', value: '1', when: { status: [404] } },
      { do: 'header.append', name: 'x-e', value: '1', when: { status: [200, 404], type: ['text/html'] } },
      { do: 'relay', to: 'llms' },
      { do: 'unread' },
    ];

    expect(Object.values(forwardAuthResponseSlots(steps) ?? {})).toEqual(['x-a', '1', 'x-b', '1']);
  });

  it.each<[string, ResponseStep]>([
    ['past the last slot', { do: 'header.set', name: 'x-c', value: '1', must: true }],
    [
      'with a condition no slot has',
      { do: 'header.append', name: 'x-d', value: '1', must: true, when: { status: [404] } },
    ],
    ['that edits no header', { do: 'relay', to: 'llms', onFail: 'error' }],
    ['this contract does not know', { do: 'unread', must: true }],
  ])('refuses a required step %s, since the proxy could not answer 502 for it', (_, step) => {
    const full: ResponseStep[] = [
      { do: 'header.set', name: 'x-a', value: '1' },
      { do: 'header.set', name: 'x-b', value: '1' },
    ];

    expect(forwardAuthResponseSlots([...full, step])).toBeNull();
  });

  it('carries nothing for no steps', () => {
    expect(forwardAuthResponseSlots([])).toEqual({});
  });
});

describe('a build that only adds a link', () => {
  it('runs an append on link with no condition, and nothing else', () => {
    expect(isLinkAppend({ do: 'header.append', name: 'link', value: LINK })).toBe(true);
    expect(isLinkAppend({ do: 'header.append', name: 'link', value: LINK, when: {} })).toBe(false);
    expect(isLinkAppend({ do: 'header.append', name: 'link', value: LINK, when: HTML_200 })).toBe(false);
    expect(isLinkAppend({ do: 'header.set', name: 'link', value: LINK })).toBe(false);
    expect(isLinkAppend({ do: 'header.append', name: 'x-tag', value: 'a' })).toBe(false);
  });

  it('joins several links into one header value, and has none for no links', () => {
    expect(
      appendedLinks([
        { do: 'header.append', name: 'link', value: '</a>; rel="alternate"' },
        { do: 'header.set', name: 'x-tag', value: 'a' },
        { do: 'header.append', name: 'link', value: '</b>; rel="alternate"' },
      ])
    ).toBe('</a>; rel="alternate", </b>; rel="alternate"');
    expect(appendedLinks([{ do: 'header.set', name: 'x-tag', value: 'a' }])).toBeUndefined();
  });
});
