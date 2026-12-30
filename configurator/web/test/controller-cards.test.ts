import { describe, expect, it } from 'vitest';
import { nameDisplay, sortEntries } from '../src/ui/controller-cards';
import { withNameTag } from '../src/names';

describe('controller cards and name tags', () => {
  it('shows an untagged name whole, with its initials', () => {
    expect(nameDisplay('Polybar Micro - USK')).toEqual({ base: 'Polybar Micro - USK', badge: 'PM', label: undefined, swatch: undefined, text: undefined });
    expect(nameDisplay('Santroller').badge).toBe('SA');
  });

  it('splits the colour and number tag the Rename card adds', () => {
    const d = nameDisplay(withNameTag('Polybar Micro - USK', { color: 'Red', number: 2 }));
    expect(d).toMatchObject({ base: 'Polybar Micro - USK', badge: '2', label: 'Red 2', swatch: '#e53935', text: '#fff' });
  });

  it('handles colour-only and number-only tags', () => {
    expect(nameDisplay('Polybar Micro - USK - Blue')).toMatchObject({ badge: 'PM', label: 'Blue', swatch: '#1e88e5' });
    expect(nameDisplay('Polybar Micro - USK - 3')).toMatchObject({ badge: '3', label: '3', swatch: undefined });
  });

  it('uses dark text on light colours', () => {
    for (const color of ['White', 'Yellow', 'Silver']) expect(nameDisplay(`Polybar - ${color} 1`).text).toBe('#111');
    for (const color of ['Black', 'Purple', 'Blue']) expect(nameDisplay(`Polybar - ${color} 1`).text).toBe('#fff');
  });

  it('keeps a shortened tagged name readable', () => {
    const long = withNameTag('Polybar Max - Pi Pico Handwire', { color: 'Purple', number: 5 });
    expect(nameDisplay(long)).toMatchObject({ badge: '5', label: 'Purple 5' });
  });

  it('groups identical controllers and orders them by tag', () => {
    const names = ['Polybar Micro - USK - Blue 1', 'Riffstick', 'Polybar Micro - USK - Red 2', 'Polybar Micro - USK', 'Polybar Micro - USK - Red 1'];
    expect(sortEntries(names.map((name) => ({ name }))).map((e) => e.name)).toEqual([
      'Polybar Micro - USK',
      'Polybar Micro - USK - Red 1',
      'Polybar Micro - USK - Red 2',
      'Polybar Micro - USK - Blue 1',
      'Riffstick',
    ]);
  });
});
