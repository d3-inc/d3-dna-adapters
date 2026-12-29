import { describe, expect, it } from 'vitest';
import { adapterNameFor } from './adapter-name';

describe('adapterNameFor', () => {
  it('names the packed version', () => {
    expect(adapterNameFor('0.15.0')).toBe('lambda-edge:0.15.0');
  });

  it('still names its type in a build nobody packed', () => {
    expect(adapterNameFor(undefined)).toBe('lambda-edge:0.0.0');
  });
});
