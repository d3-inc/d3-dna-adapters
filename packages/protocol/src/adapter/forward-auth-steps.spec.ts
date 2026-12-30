import { describe, expect, it } from 'vitest';
import type { RequestStep, ResponseStep } from '../types';
import {
  appendedLinks,
  forwardAuthRequestSlots,
  forwardAuthResponseSlots,
  isLinkAppend,
} from './forward-auth-steps';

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

  it.each<[string, ResponseStep[], Record<string, string> | null]>([
    [
      'a remove takes the place of the set before it',
      [
        { do: 'header.set', name: 'x-a', value: '1', must: true },
        { do: 'header.remove', name: 'x-a', must: true },
      ],
      { 'x-d3-remove-1-name': 'x-a' },
    ],
    [
      'set, remove and append leave the remove and the append',
      [
        { do: 'header.set', name: 'x-a', value: '1' },
        { do: 'header.remove', name: 'x-a' },
        { do: 'header.append', name: 'x-a', value: '2' },
      ],
      { 'x-d3-remove-1-name': 'x-a', 'x-d3-append-1-name': 'x-a', 'x-d3-append-1-value': '2' },
    ],
    [
      'a set takes the place of an append and a set before it, which frees their slots',
      [
        { do: 'header.append', name: 'x-a', value: '1' },
        { do: 'header.set', name: 'x-a', value: '2' },
        { do: 'header.set', name: 'x-a', value: '3' },
      ],
      { 'x-d3-set-1-name': 'x-a', 'x-d3-set-1-value': '3' },
    ],
    [
      'a remove before a set keeps both, as they run in that order',
      [
        { do: 'header.remove', name: 'x-a' },
        { do: 'header.set', name: 'x-a', value: '1', when: HTML_200 },
      ],
      {
        'x-d3-remove-1-name': 'x-a',
        'x-d3-set-1-name': 'x-a',
        'x-d3-set-1-value': '1',
        'x-d3-set-1-when': 'html-200',
      },
    ],
    [
      'a conditional remove cannot follow a set that always runs',
      [
        { do: 'header.set', name: 'x-a', value: '1' },
        { do: 'header.remove', name: 'x-a', when: HTML_200 },
      ],
      { 'x-d3-set-1-name': 'x-a', 'x-d3-set-1-value': '1' },
    ],
    [
      'the same remove, required',
      [
        { do: 'header.set', name: 'x-a', value: '1' },
        { do: 'header.remove', name: 'x-a', when: HTML_200, must: true },
      ],
      null,
    ],
  ])('ends where the plan does: %s', (_, steps, slots) => {
    expect(forwardAuthResponseSlots(steps)).toEqual(slots);
  });

  it.each(['*', 'content-*'])('never carries %s, a name a proxy reads as a wildcard', (name) => {
    expect(forwardAuthResponseSlots([{ do: 'header.remove', name }])).toEqual({});
    expect(forwardAuthResponseSlots([{ do: 'header.remove', name, must: true }])).toBeNull();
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

describe('forwardAuthRequestSlots', () => {
  it('carries header sets and removes, and leaves out what a proxy config cannot do', () => {
    expect(
      forwardAuthRequestSlots([
        { do: 'header.set', name: 'x-dna-agent', value: 'GPTBot' },
        { do: 'header.append', name: 'x-tag', value: 'a' },
        { do: 'header.remove', name: 'x-debug' },
        { do: 'cookie.remove', name: 'tracking' },
        { do: 'query.remove', name: 'utm_source' },
      ])
    ).toEqual({
      'x-d3-request-set-1-name': 'x-dna-agent',
      'x-d3-request-set-1-value': 'GPTBot',
      'x-d3-request-remove-1-name': 'x-debug',
    });
  });

  it('ends where the plan does: the last of a set and a remove stands', () => {
    expect(
      forwardAuthRequestSlots([
        { do: 'header.set', name: 'x-a', value: '1' },
        { do: 'header.remove', name: 'x-a' },
        { do: 'header.remove', name: 'x-b' },
        { do: 'header.set', name: 'x-b', value: '2' },
      ])
    ).toEqual({
      'x-d3-request-remove-1-name': 'x-a',
      'x-d3-request-set-1-name': 'x-b',
      'x-d3-request-set-1-value': '2',
    });
  });

  it.each<[string, RequestStep]>([
    ['a cookie edit', { do: 'cookie.remove', name: 'tracking', must: true }],
    ['a value beside the visitor’s', { do: 'header.append', name: 'x-tag', value: 'a', must: true }],
    ['a name a proxy reads as a wildcard', { do: 'header.remove', name: 'x-*', must: true }],
    ['a step this contract does not know', { do: 'unread', must: true }],
  ])('refuses %s that is required', (_, step) => {
    expect(forwardAuthRequestSlots([step])).toBeNull();
  });
});
