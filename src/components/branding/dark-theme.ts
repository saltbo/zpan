// Branded colours are chosen for light surfaces. In dark mode the primary and ring
// colours keep their hue but are lifted to a lightness that reads on the dark card,
// as the stock dark theme does with its own lighter blue.

type Rgb = [number, number, number]

// `.dark --color-card` in globals.css, the lightest surface primary text sits on.
const DARK_CARD: Rgb = oklabToLinear(0.27, 0.003 * Math.cos(rad(250)), 0.003 * Math.sin(rad(250)))
// The stock dark theme's primary lightness and button label (`.dark` in globals.css).
const DARK_PRIMARY_LIGHTNESS = 0.76
export const DARK_PRIMARY_FOREGROUND = '#1b1b1b' // oklch(0.22 0 0)
const MIN_CONTRAST = 4.5

function rad(degrees: number) {
  return (degrees * Math.PI) / 180
}

function toLinear(channel: number) {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
}

function toGamma(channel: number) {
  return channel <= 0.0031308 ? channel * 12.92 : 1.055 * channel ** (1 / 2.4) - 0.055
}

function hexToLinear(hex: string): Rgb {
  return [1, 3, 5].map((i) => toLinear(Number.parseInt(hex.slice(i, i + 2), 16) / 255)) as Rgb
}

function linearToOklab([r, g, b]: Rgb): Rgb {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ]
}

function oklabToLinear(L: number, a: number, b: number): Rgb {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ]
}

function inGamut(rgb: Rgb) {
  return rgb.every((channel) => channel >= -1e-6 && channel <= 1 + 1e-6)
}

function luminance([r, g, b]: Rgb) {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(a: Rgb, b: Rgb) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

/** The most saturated in-gamut colour at lightness `L` along the hue of (a, b), up to its chroma. */
function clampChroma(L: number, a: number, b: number): Rgb {
  if (inGamut(oklabToLinear(L, a, b))) return oklabToLinear(L, a, b)
  let lo = 0
  let hi = 1
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2
    if (inGamut(oklabToLinear(L, a * mid, b * mid))) lo = mid
    else hi = mid
  }
  return oklabToLinear(L, a * lo, b * lo)
}

function linearToHex(rgb: Rgb) {
  return `#${rgb
    .map((channel) =>
      Math.round(toGamma(Math.min(1, Math.max(0, channel))) * 255)
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`
}

/** A branded colour lifted, at the same hue, to at least 4.5:1 against the dark card. */
export function darkThemeColor(hex: string) {
  const [L, a, b] = linearToOklab(hexToLinear(hex))
  for (let lightness = Math.max(L, DARK_PRIMARY_LIGHTNESS); lightness < 1; lightness += 0.01) {
    const hexColor = linearToHex(clampChroma(lightness, a, b))
    if (contrast(hexToLinear(hexColor), DARK_CARD) >= MIN_CONTRAST) return hexColor
  }
  return '#ffffff'
}
