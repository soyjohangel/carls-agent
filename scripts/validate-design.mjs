import { readFile, writeFile } from 'node:fs/promises';
import { parsePalette, paletteJsonSchema } from '../packages/design/dist/index.js';
const palette = parsePalette(JSON.parse(await readFile(new URL('../palette.json', import.meta.url), 'utf8')));
await writeFile(new URL('../packages/design/palette.schema.json', import.meta.url), JSON.stringify(paletteJsonSchema(), null, 2) + '\n');
for (const [name, theme] of Object.entries(palette.themes)) {
  const luminance = hex => { const rgb = [1,3,5].map(i => parseInt(hex.slice(i,i+2),16)/255).map(v => v <= .04045 ? v/12.92 : ((v+.055)/1.055)**2.4); return rgb[0]*.2126+rgb[1]*.7152+rgb[2]*.0722; };
  for (const key of ['text','muted','accent','success','warning','danger']) { const a=luminance(theme[key]),b=luminance(theme.background); const ratio=(Math.max(a,b)+.05)/(Math.min(a,b)+.05); if(ratio<4.5) throw new Error(`${name}.${key} contrast ${ratio}`); console.log(`${name}.${key}: ${ratio.toFixed(2)}:1`); }
}
console.log(`Validated ${palette.name}; JSON Schema generated from the same Zod contract.`);
