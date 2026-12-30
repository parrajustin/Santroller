import { describe, expect, it } from 'vitest';
import { MAX_NAME_BYTES, splitNameTag, validateName, withNameTag } from '../src/names';

describe('name tags', () => {
  it('keeps product names that contain " - " whole', () => {
    expect(splitNameTag('Polybar Micro - USK')).toEqual({ base: 'Polybar Micro - USK' });
    expect(splitNameTag('Polybar Micro - Pi Pico')).toEqual({ base: 'Polybar Micro - Pi Pico' });
  });

  it('finds colour, number and colour + number tags', () => {
    expect(splitNameTag('Polybar Micro - USK - Red')).toEqual({ base: 'Polybar Micro - USK', color: 'Red', number: undefined });
    expect(splitNameTag('Polybar Micro - USK - blue 2')).toEqual({ base: 'Polybar Micro - USK', color: 'Blue', number: 2 });
    expect(splitNameTag('Polybar Micro - USK - 3')).toEqual({ base: 'Polybar Micro - USK', color: undefined, number: 3 });
  });

  it('adds, replaces and removes tags', () => {
    expect(withNameTag('Polybar Micro - USK', { color: 'Red' })).toBe('Polybar Micro - USK - Red');
    expect(withNameTag('Polybar Micro - USK - Red', { color: 'Green', number: 2 })).toBe('Polybar Micro - USK - Green 2');
    expect(withNameTag('Polybar Micro - USK - Green 2', {})).toBe('Polybar Micro - USK');
    expect(withNameTag('Santroller', { number: 4 })).toBe('Santroller - 4');
  });

  it('shortens long names so the tagged name still fits', () => {
    const tagged = withNameTag('Polybar Max - Pi Pico Handwire', { color: 'Purple', number: 5 });
    expect(tagged.length).toBeLessThanOrEqual(MAX_NAME_BYTES);
    expect(tagged.endsWith(' - Purple 5')).toBe(true);
    expect(validateName(tagged)).toBeNull();
    expect(splitNameTag(tagged)).toMatchObject({ color: 'Purple', number: 5 });
  });
});
