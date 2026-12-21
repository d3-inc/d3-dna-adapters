import { describe, expect, it } from 'vitest';
import { linkHeaderNamesForbiddenRel, namesForbiddenRel } from './link-rel';

describe('namesForbiddenRel', () => {
  it('finds a forbidden relation among others, whatever its case', () => {
    expect(namesForbiddenRel('alternate Stylesheet')).toBe(true);
    expect(namesForbiddenRel('alternate describedby')).toBe(false);
  });
});

describe('linkHeaderNamesForbiddenRel', () => {
  it('refuses a forbidden rel on any link of the value, quoted, bare or extended', () => {
    expect(linkHeaderNamesForbiddenRel('</a>; rel=alternate, </b.css>; rel="stylesheet"')).toBe(true);
    expect(linkHeaderNamesForbiddenRel('</b.js>; REL = preload')).toBe(true);
    expect(linkHeaderNamesForbiddenRel("</b.js>; rel*=UTF-8''modulepreload")).toBe(true);
  });

  it('reads the relation, never the target', () => {
    expect(linkHeaderNamesForbiddenRel('</canonical/import.css>; rel="alternate"')).toBe(false);
  });
});
