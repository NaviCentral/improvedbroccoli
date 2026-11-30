import { describe, expect, it } from 'vitest';
import { opacityPercent, opaqueHex, parseColor, parseHexField, resolveHexDraft, toSavedHex, withOpacityOf, withOpacityPercent } from './color-value';

describe('toSavedHex', () => {
  it('reads each accepted form', () => {
    expect(toSavedHex('#abc')).toBe('#aabbcc');
    expect(toSavedHex('#a1b2c3')).toBe('#a1b2c3');
    expect(toSavedHex('#a1b2c380')).toBe('#a1b2c380');
    expect(toSavedHex('rgb(10, 20, 30)')).toBe('#0a141e');
    expect(toSavedHex('rgba(10, 20, 30, 1)')).toBe('#0a141e');
    expect(toSavedHex('rgba(10,20,30,0.5)')).toBe('#0a141e80');
  });

  it('writes lower case and drops a fully opaque alpha', () => {
    expect(toSavedHex('#A1B2C3')).toBe('#a1b2c3');
    expect(toSavedHex('#A1B2C3FF')).toBe('#a1b2c3');
    expect(toSavedHex('#A1B2C3Fe')).toBe('#a1b2c3fe');
    expect(toSavedHex('RGB(255, 0, 0)')).toBe('#ff0000');
  });

  it('rounds the alpha to two hex digits', () => {
    expect(toSavedHex('rgba(0, 0, 0, 0.25)')).toBe('#00000040');
    expect(toSavedHex('rgba(0, 0, 0, 0.4)')).toBe('#00000066');
    expect(toSavedHex('rgba(0, 0, 0, 0)')).toBe('#00000000');
    expect(toSavedHex('rgba(0, 0, 0, .5)')).toBe('#00000080');
  });

  it('gives null for what is not a colour', () => {
    for (const junk of ['', 'red', '#12', '#12345', '#1234567', '#gggggg', 'rgb(1, 2)', 'rgb(256, 0, 0)', 'rgba(0, 0, 0, 1.5)', 'rgb(1 2 3)', 'rgba(0,0,0,-1)']) {
      expect(toSavedHex(junk)).toBeNull();
    }
  });

  it('rounds fractional channels', () => {
    expect(toSavedHex('rgb(10.5, 20.4, 30.6)')).toBe('#0b141f');
  });

  it('reads a bare three-digit hex without the #', () => {
    expect(toSavedHex('abc')).toBe('#aabbcc');
  });

  it('trims the text around a colour', () => {
    expect(toSavedHex('  #ff0000 ')).toBe('#ff0000');
  });
});

describe('opacity helpers', () => {
  it('reads the opacity as a whole percent', () => {
    expect(opacityPercent('#ff0000')).toBe(100);
    expect(opacityPercent('#ff000080')).toBe(50);
    expect(opacityPercent('#ff000000')).toBe(0);
    expect(opacityPercent('nonsense')).toBe(100);
  });

  it('sets the opacity from a percent, clamped', () => {
    expect(withOpacityPercent('#ff0000', 50)).toBe('#ff000080');
    expect(withOpacityPercent('#ff000080', 100)).toBe('#ff0000');
    expect(withOpacityPercent('#ff0000', 0)).toBe('#ff000000');
    expect(withOpacityPercent('#ff0000', 150)).toBe('#ff0000');
    expect(withOpacityPercent('#ff0000', -5)).toBe('#ff000000');
    expect(withOpacityPercent('junk', 50)).toBeNull();
  });

  it('round-trips every whole percent', () => {
    for (let p = 0; p <= 100; p++) expect(opacityPercent(withOpacityPercent('#ff0000', p) as string)).toBe(p);
  });

  it('reads the ends of the alpha range as 100 and 0', () => {
    expect(opacityPercent('#ff0000fe')).toBe(100);
    expect(opacityPercent('#ff000001')).toBe(0);
  });

  it('counts a percent that is not a number as fully opaque', () => {
    expect(withOpacityPercent('#ff000080', Number.NaN)).toBe('#ff0000');
  });

  it('keeps the opacity of the colour replaced', () => {
    expect(withOpacityOf('#00ff00', '#ff000080')).toBe('#00ff0080');
    expect(withOpacityOf('#00ff00', '#ff0000')).toBe('#00ff00');
    expect(withOpacityOf('#00ff00', 'junk')).toBe('#00ff00');
    expect(withOpacityOf('junk', '#ff0000')).toBeNull();
  });

  it('names the colour without its opacity', () => {
    expect(opaqueHex('#FF000080')).toBe('#ff0000');
    expect(opaqueHex('rgba(1, 2, 3, 0.5)')).toBe('#010203');
    expect(opaqueHex('x')).toBeNull();
  });
});

describe('parseHexField', () => {
  it('takes six or eight digits, with or without the #', () => {
    expect(parseHexField('#FF0000')).toBe('#ff0000');
    expect(parseHexField('ff000080')).toBe('#ff000080');
    expect(parseHexField(' #ff0000ff ')).toBe('#ff0000');
  });

  it('refuses the short form and anything else', () => {
    for (const bad of ['#f00', '#ff00', 'rgb(1, 2, 3)', '#ff00000', '']) expect(parseHexField(bad)).toBeNull();
  });
});

describe('resolveHexDraft', () => {
  it('applies a valid new colour and shows its saved form', () => {
    expect(resolveHexDraft('#00FF00', '#ff0000')).toEqual({ apply: '#00ff00', draft: '#00ff00' });
    expect(resolveHexDraft('00ff0080', '#ff0000')).toEqual({ apply: '#00ff0080', draft: '#00ff0080' });
    expect(resolveHexDraft('ff000080', '#ff0000')).toEqual({ apply: '#ff000080', draft: '#ff000080' });
  });

  it('keeps the current opacity for six digits and sets it for eight, as a swatch keeps it', () => {
    expect(resolveHexDraft('#00ff00', '#ff000080')).toEqual({ apply: '#00ff0080', draft: '#00ff0080' });
    expect(resolveHexDraft('#00ff00ff', '#ff000080')).toEqual({ apply: '#00ff00', draft: '#00ff00' });
    expect(resolveHexDraft('#ff0000', '#ff000080')).toEqual({ apply: null, draft: '#ff000080' });
  });

  it('applies nothing for the same colour, however it is typed', () => {
    for (const same of ['#ff0000', 'FF0000', ' #Ff0000 ', '#ff0000ff']) {
      expect(resolveHexDraft(same, '#ff0000')).toEqual({ apply: null, draft: '#ff0000' });
    }
  });

  it('reverts text that is not a colour', () => {
    for (const bad of ['', '#f00', '#ff00', '#ff00000', 'red', '#gggggg']) {
      expect(resolveHexDraft(bad, '#ff0000')).toEqual({ apply: null, draft: '#ff0000' });
    }
  });
});

describe('parseColor', () => {
  it('gives the channels', () => {
    expect(parseColor('#0a141e80')).toEqual({ r: 10, g: 20, b: 30, a: 128 });
    expect(parseColor('rgb(10, 20, 30)')).toEqual({ r: 10, g: 20, b: 30, a: 255 });
  });
});
