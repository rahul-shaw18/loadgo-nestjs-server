import { normalizeStartOtp } from './trip-id.util';
describe('normalizeStartOtp', () => {
  it.each([
    ['4821', '4821'],
    [' 4821 ', '4821'],
    [4821, '4821'],
    ['', undefined],
    ['12', undefined],
    ['abcd', undefined],
    ['123456789', undefined],
    [null, undefined],
    [undefined, undefined],
    [{}, undefined],
  ])('%p → %p', (input, expected) => {
    expect(normalizeStartOtp(input)).toBe(expected);
  });
});
