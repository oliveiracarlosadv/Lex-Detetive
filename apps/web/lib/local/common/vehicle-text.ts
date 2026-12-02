import { onlyDigits } from './documents';

/** Placas e Renavam citados nos textos das publicações (sem consultas extras). */
export interface PlateInfo { plate: string; kind: 'antiga' | 'mercosul'; equivalent: string }

/** Placa antiga (ABC1234) ou Mercosul (ABC1C34): a 5ª posição troca número por letra (0=A … 9=J). */
export function parsePlate(value?: string | null): PlateInfo | null {
  const p = (value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^[A-Z]{3}\d[A-Z0-9]\d{2}$/.test(p)) return null;
  const c = p[4];
  if (/\d/.test(c)) return { plate: p, kind: 'antiga', equivalent: p.slice(0, 4) + 'ABCDEFGHIJ'[Number(c)] + p.slice(5) };
  const i = 'ABCDEFGHIJ'.indexOf(c);
  return { plate: p, kind: 'mercosul', equivalent: i >= 0 ? p.slice(0, 4) + i + p.slice(5) : p };
}

export const hyphen = (p: string) => `${p.slice(0, 3)}-${p.slice(3)}`;
export const plateForms = (i: PlateInfo) => [...new Set([i.plate, i.equivalent])];
export const plateRegex = (i: PlateInfo) => new RegExp(`(?<![A-Za-z0-9])(?:${plateForms(i).map((p) => `${p.slice(0, 3)}[\\s.-]{0,3}${p.slice(3)}`).join('|')})(?![A-Za-z0-9])`, 'i');

/** Renavam: 11 dígitos (os antigos, com 9, ganham zeros à esquerda) e dígito verificador. */
export function normalizeRenavam(value?: string | null): string | null {
  const d = onlyDigits(value);
  if (d.length < 9 || d.length > 11) return null;
  const r = d.padStart(11, '0');
  if (/^0+$/.test(r)) return null;
  const sum = [...r.slice(0, 10)].reduce((s, ch, i) => s + Number(ch) * Number('3298765432'[i]), 0);
  const dv = (sum * 10) % 11;
  return (dv === 10 ? 0 : dv) === Number(r[10]) ? r : null;
}
/** Encontra o Renavam escrito com ou sem zeros à esquerda e com pontuação. */
export const renavamRegex = (r: string) => new RegExp(`(?<!\\d)0*${r.replace(/^0+/, '').split('').join('[.\\s-]?')}(?!\\d)`);

/** Siglas comuns em publicações que parecem placa ("ART 1234", "LEI 9099"). */
const NOT_PLATE = /^(ART|LEI|FLS|NUM|ANO|DIA|MES|CEP|CNH|CPF|RUA|MIL|CEL|TEL|VAL|AIT|INC|OAB|REG|SEI|PGS)$/;
const PLATE_RE = /(?<![A-Za-z0-9])([A-Z]{3})[\s.-]{0,3}(\d[A-J0-9]\d{2})(?![A-Za-z0-9])/g;
const RENAVAM_RE = /renavam\W{0,12}(?:n[º°o.]*\W{0,4})?(\d[\d.\s-]{7,14}\d)/gi;

/** Placas com a posição no texto. Só vale perto da palavra "placa", para não confundir com siglas e números. */
function platesAt(text: string) {
  const out: { plate: string; at: number }[] = [];
  for (const m of text.matchAll(PLATE_RE)) {
    const before = text.slice(Math.max(0, m.index! - 60), m.index!);
    if (NOT_PLATE.test(m[1]) ? /placas?\W{0,3}(n[º°o.]*\W{0,2})?$/i.test(before) : /placas?\b/i.test(before)) out.push({ plate: m[1] + m[2], at: m.index! });
  }
  return out;
}
export const platesIn = (text: string) => [...new Set(platesAt(text).map((p) => p.plate))];

/** Trecho do texto em volta de uma posição. */
export function excerptAt(text: string, at: number, len = 0, around = 220) {
  const a = Math.max(0, at - around), b = Math.min(text.length, at + len + around);
  return `${a > 0 ? '…' : ''}${text.slice(a, b).trim()}${b < text.length ? '…' : ''}`;
}
export function excerpt(text: string, re: RegExp, around = 220): string {
  const m = re.exec(text);
  return m ? excerptAt(text, m.index, m[0].length, around) : '';
}

export interface FoundVehicle { plate?: string; renavam?: string; excerpt: string }

/** Veículos citados: cada placa (com o Renavam escrito perto dela, se houver) e os Renavam soltos. */
export function vehiclesIn(text: string): FoundVehicle[] {
  if (!/placa|renavam/i.test(text)) return [];
  const plates = platesAt(text);
  const renavams: { renavam: string; at: number }[] = [];
  for (const m of text.matchAll(RENAVAM_RE)) { const r = normalizeRenavam(m[1]); if (r) renavams.push({ renavam: r, at: m.index! }); }
  // Cada Renavam fica com a placa mais próxima (até ~220 caracteres); o que sobra aparece sozinho.
  const owner = renavams.map((r) => {
    let best = -1, dist = 220;
    plates.forEach((p, i) => { const d = Math.abs(r.at - p.at); if (d < dist) { dist = d; best = i; } });
    return best;
  });
  const out = new Map<string, FoundVehicle>();
  plates.forEach((p, i) => {
    const ri = owner.indexOf(i);
    const renavam = ri >= 0 ? renavams[ri].renavam : undefined;
    const v = out.get(p.plate);
    if (v) { v.renavam ||= renavam; return; }
    out.set(p.plate, { plate: p.plate, renavam, excerpt: excerptAt(text, p.at, 7) });
  });
  renavams.forEach((r, i) => {
    if (owner[i] >= 0 || [...out.values()].some((v) => v.renavam === r.renavam)) return;
    out.set(`R${r.renavam}`, { renavam: r.renavam, excerpt: excerptAt(text, r.at, 20) });
  });
  return [...out.values()];
}

/** Junta listas de veículos sem repetir placa/Renavam. */
export function mergeVehicles(a: FoundVehicle[] = [], b: FoundVehicle[] = []) {
  const out = [...a];
  for (const v of b) {
    const same = out.find((x) => (v.plate && x.plate === v.plate) || (v.renavam && x.renavam === v.renavam));
    if (!same) out.push({ ...v });
    else { same.plate ||= v.plate; same.renavam ||= v.renavam; }
  }
  return out;
}
