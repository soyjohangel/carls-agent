import { z } from 'zod';
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const theme = z.object({ background: color, surface: color, surfaceRaised: color, text: color, muted: color, border: color, accent: color, accentText: color, success: color, warning: color, danger: color, focus: color }).strict();
export const paletteSchema = z.object({
  schemaVersion: z.literal(1), name: z.string(), direction: z.string(), rationale: z.string(),
  themes: z.object({ dark: theme, light: theme }).strict(),
  typography: z.object({ terminal: z.object({ family: z.string(), fallbacks: z.array(z.string()), size: z.number().positive() }).strict(), web: z.object({ body: z.string(), mono: z.string(), fallbacks: z.array(z.string()) }).strict() }).strict(),
  spacing: z.object({ unit: z.number().positive(), scale: z.array(z.number().nonnegative()) }).strict(),
  radii: z.object({ none: z.number(), small: z.number(), medium: z.number() }).strict(),
  elevation: z.object({ terminal: z.array(z.enum(['base', 'raised', 'overlay'])), webShadow: z.string() }).strict(),
  borders: z.object({ width: z.number(), terminal: z.enum(['separator', 'none']) }).strict(),
  layers: z.object({ base: z.number(), navigation: z.number(), overlay: z.number(), approval: z.number() }).strict(),
  breakpoints: z.object({ compact: z.number(), medium: z.number(), wide: z.number(), containerMax: z.number() }).strict(),
  motion: z.object({ fastMs: z.number(), normalMs: z.number(), easing: z.string(), reducedMotion: z.literal('disable-nonessential') }).strict(),
  components: z.object({ states: z.array(z.enum(['default', 'hover', 'focus', 'active', 'disabled', 'working', 'waiting_approval', 'blocked', 'paused', 'failed', 'completed'])), approval: z.enum(['inline-priority']), diff: z.enum(['additions-success', 'deletions-danger']) }).strict(),
  responsive: z.object({ minimumColumns: z.number(), narrow: z.literal('single-column'), wide: z.literal('history-and-activity') }).strict(),
  accessibility: z.object({ minimumContrast: z.number(), neverColorOnly: z.literal(true), reducedMotion: z.literal(true), focusVisible: z.literal(true) }).strict(),
  restrictions: z.array(z.string()), terminalWebMapping: z.record(z.string(), z.string())
}).strict();
export type Palette = z.infer<typeof paletteSchema>;
export const parsePalette = (value: unknown): Palette => paletteSchema.parse(value);
export function terminalTokens(palette: Palette, themeName: 'dark' | 'light', enabled: boolean): { accent: (s: string) => string; muted: (s: string) => string; danger: (s: string) => string } {
  const theme = palette.themes[themeName];
  const wrap = (hex: string, text: string): string => { if (!enabled) return text; const n = Number.parseInt(hex.slice(1), 16); return `\x1b[38;2;${n >> 16};${(n >> 8) & 255};${n & 255}m${text}\x1b[39m`; };
  return { accent: text => wrap(theme.accent, text), muted: text => wrap(theme.muted, text), danger: text => wrap(theme.danger, text) };
}
export const paletteJsonSchema = (): Record<string, unknown> => z.toJSONSchema(paletteSchema, { target: 'draft-2020-12' });
