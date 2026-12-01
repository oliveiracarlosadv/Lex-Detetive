import { fetchJson } from './common/json';
import { cleanText } from './common/text';
import { checkPublication, DOC_RANK, DocCheck } from './common/doc-match';
import { isValidCnpj, isValidCpf, maskDocument, onlyDigits } from './common/documents';
import { mapDjenItems, nameMatches, norm, query } from './connectors/djen.connector';
import { MANUAL_ENGINES } from './connectors/websearch.connector';
import { FoundProcess, FoundRecord } from './connectors/types';
import { audit, LocalError } from './db';

/**
 * Pesquisa por veículo. Não existe base pública que entregue o dono pela placa, nem a lista de veículos
 * de uma pessoa: o que se pesquisa aqui são publicações oficiais (DJEN e diários municipais) que citam a
 * placa, ou que citam veículos em processos com o nome, além dos caminhos oficiais de consulta.
 */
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
const plateForms = (i: PlateInfo) => [...new Set([i.plate, i.equivalent])];
const plateRegex = (i: PlateInfo) => new RegExp(`(?<![A-Za-z0-9])(?:${plateForms(i).map((p) => `${p.slice(0, 3)}[\\s.-]{0,3}${p.slice(3)}`).join('|')})(?![A-Za-z0-9])`, 'i');

/** Siglas comuns em publicações que parecem placa ("ART 1234", "LEI 9099"). */
const NOT_PLATE = /^(ART|LEI|FLS|NUM|ANO|DIA|MES|CEP|CNH|CPF|RUA|MIL|CEL|TEL|VAL|AIT|INC|OAB|REG|SEI|PGS)$/;
/** Placas citadas num texto. Só vale perto da palavra "placa", para não confundir com siglas e números. */
export function platesIn(text: string): string[] {
  const out = new Set<string>();
  const re = /(?<![A-Za-z0-9])([A-Z]{3})[\s.-]{0,3}(\d[A-J0-9]\d{2})(?![A-Za-z0-9])/g;
  for (const m of text.matchAll(re)) {
    const before = text.slice(Math.max(0, m.index! - 60), m.index!);
    if (NOT_PLATE.test(m[1]) ? /placas?\W{0,3}(n[º°o.]*\W{0,2})?$/i.test(before) : /placas?\b/i.test(before)) out.add(m[1] + m[2]);
  }
  return [...out];
}

/** Trecho do texto em volta do que foi procurado. */
export function excerpt(text: string, re: RegExp, around = 220): string {
  const m = re.exec(text);
  if (!m) return '';
  const a = Math.max(0, m.index - around), b = Math.min(text.length, m.index + m[0].length + around);
  return `${a > 0 ? '…' : ''}${text.slice(a, b).trim()}${b < text.length ? '…' : ''}`;
}

const VEHICLE = /\b(placas?|renavam|renajud|chassi|ve[ií]culos?)\b/i;
export interface VehicleProcess extends FoundProcess { excerpt: string; plates: string[] }
export interface CitedPlate { plate: string; processes: string[]; excerpt: string; date: string; docCheck?: DocCheck }
export interface VehicleLink { title: string; detail: string; url: string; group: 'oficial' | 'internet' }

const readable = (e: any) => (Number(e?.status) === 429 ? 'limite de consultas atingido; aguarde alguns minutos' : Number(e?.status) >= 500 ? 'fonte fora do ar no momento' : 'fonte sem resposta');

export interface VehicleInput { plate?: string; name?: string; document?: string }
function validate(b: VehicleInput) {
  const name = (b.name || '').trim();
  const doc = onlyDigits(b.document);
  const info = b.plate?.trim() ? parsePlate(b.plate) : null;
  if (b.plate?.trim() && !info) throw new LocalError('Placa inválida. Use ABC1234 (antiga) ou ABC1D23 (Mercosul).');
  if (!info && norm(name).split(' ').filter((w) => w.length > 2).length < 2) throw new LocalError('Informe a placa ou o nome completo do proprietário.');
  if (doc && !isValidCpf(doc) && !isValidCnpj(doc)) throw new LocalError('CPF ou CNPJ inválido.');
  return { info, name: info ? '' : name, doc: info ? '' : doc };
}

/** Publicações dos tribunais (DJEN) que citam a placa, ou veículos em processos com o nome. */
export async function searchVehicle(body: VehicleInput) {
  const { info, name, doc } = validate(body);
  const items = new Map<number, any>();
  const notes: string[] = [];
  const texts = new Map<number, string>();
  const textOf = (it: any) => { let t = texts.get(it.id); if (t === undefined) { t = cleanText(it.texto); texts.set(it.id, t); } return t; };
  let done = 0, failed = 0, capped = false, lastError: any;
  const wanted = info ? plateRegex(info) : VEHICLE;
  const runs: { params: Record<string, string>; keep: (it: any) => boolean }[] = info
    ? plateForms(info).flatMap((p) => [p, hyphen(p)]).map((texto) => ({ params: { texto }, keep: (it) => wanted.test(textOf(it)) }))
    : ['placa', 'placas', 'renavam', 'renajud'].map((texto) => ({
        params: { nomeParte: name, texto, dataDisponibilizacaoInicio: new Date(Date.now() - 5 * 365 * 86400000).toISOString().slice(0, 10) },
        keep: (it) => (it.destinatarios || []).some((d: any) => nameMatches(name, d.nome)) && wanted.test(textOf(it)),
      }));
  // Duas consultas por vez, com espaço entre elas: rápido sem sobrecarregar a fonte.
  const pages = 2;
  let next = 0, limited = false;
  const lane = async () => {
    while (next < runs.length && !limited) {
      const r = runs[next++];
      try {
        const res = await query(r.params, r.keep, pages);
        if (res.total >= pages * 100) capped = true;
        for (const it of res.items) items.set(it.id, it);
        done++;
      } catch (e: any) { failed++; lastError = e; if (Number(e?.status) === 429) limited = true; }
      await new Promise((ok) => setTimeout(ok, 700));
    }
  };
  await Promise.all([lane(), lane()]);
  failed = runs.length - done;
  await audit('pesquisa.veiculo', undefined, undefined, { placa: info?.plate, nome: name || undefined, documento: doc ? maskDocument(doc) : undefined });
  if (!done) throw new LocalError(`DJEN: ${readable(lastError)}. Tente novamente em instantes.`);

  const list = [...items.values()];
  const byNumber = new Map<string, any[]>();
  for (const it of list) { const n = it.numeroprocessocommascara || it.numero_processo; byNumber.set(onlyDigits(n), [...(byNumber.get(onlyDigits(n)) || []), it]); }
  const processes: VehicleProcess[] = mapDjenItems(list, doc ? (it) => checkPublication(it.texto || '', name, doc) : undefined).map((p) => {
    const its = byNumber.get(onlyDigits(p.number)) || [];
    const all = [...new Set(its.flatMap((it) => platesIn(textOf(it))))];
    // Mostra de preferência a publicação mais recente que traz uma placa.
    its.sort((a, b) => Number(platesIn(textOf(b)).length > 0) - Number(platesIn(textOf(a)).length > 0) || (a.data_disponibilizacao < b.data_disponibilizacao ? 1 : -1));
    const src = its[0] ? textOf(its[0]) : '';
    const focus = info ? wanted : /placas?\b/i.test(src) ? /placas?\b/i : wanted;
    return { ...p, excerpt: excerpt(src, focus), plates: info ? all.filter((x) => !plateForms(info).includes(x)) : all };
  });
  processes.sort((a, b) => (DOC_RANK[a.docCheck?.status || 'nao_informado'] - DOC_RANK[b.docCheck?.status || 'nao_informado'])
    || Number(b.plates.length > 0) - Number(a.plates.length > 0) || ((a.movements[0]?.date || '') < (b.movements[0]?.date || '') ? 1 : -1));

  const cited = new Map<string, CitedPlate>();
  if (!info) for (const p of processes) for (const plate of p.plates) {
    const prev = cited.get(plate);
    if (prev) { if (!prev.processes.includes(p.number)) prev.processes.push(p.number); }
    else {
      const it = (byNumber.get(onlyDigits(p.number)) || []).find((x) => platesIn(textOf(x)).includes(plate));
      cited.set(plate, { plate, processes: [p.number], date: it?.data_disponibilizacao || '', excerpt: it ? excerpt(textOf(it), plateRegex({ plate, kind: 'antiga', equivalent: plate })) : '', docCheck: p.docCheck });
    }
  }
  if (failed) notes.push(`${failed} de ${runs.length} consultas ficaram sem resposta: o resultado pode estar incompleto`);
  if (capped) notes.push('há muitas publicações; foram lidas as mais recentes');
  return {
    plate: info, name: name || undefined, processes, plates: [...cited.values()],
    message: [`${list.length} publicação(ões) em ${processes.length} processo(s)`, ...notes].join(' · ') + '.',
    links: vehicleLinks(info, name),
  };
}

/** Diários oficiais municipais (Querido Diário): servidor lento, consultado à parte. */
export async function searchVehicleGazettes(body: VehicleInput): Promise<{ records: FoundRecord[]; message: string }> {
  const { info, name } = validate(body);
  const term = info ? plateForms(info).flatMap((p) => [`"${p}"`, `"${hyphen(p)}"`]).join(' | ') : `"${name.replace(/"/g, '')}" + (placa | placas | renavam)`;
  const url = `https://api.queridodiario.org.br/gazettes?querystring=${encodeURIComponent(term)}&excerpt_size=500&number_of_excerpts=8&size=30&sort_by=descending_date`;
  let data: any;
  for (let i = 0; ; i++) {
    try { data = await fetchJson(url, { timeoutMs: 45000 }); break; }
    catch (e: any) {
      if (i >= 2 || (e.status && e.status < 500)) throw new LocalError(`Diários municipais: ${readable(e)}. Você pode tentar de novo em alguns minutos.`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  const hits = (data?.gazettes || []).flatMap((g: any): FoundRecord[] => {
    // O servidor casa os termos na edição inteira: só vale o trecho que traz a placa, ou o nome completo e um veículo juntos.
    const good = (g.excerpts || []).map((e: string) => cleanText(e)).filter((e: string) => (info ? plateRegex(info).test(e) : norm(e).includes(norm(name)) && VEHICLE.test(e)));
    return good.length ? [{ title: `Diário Oficial — ${g.territory_name}/${g.state_code}`, detail: good.slice(0, 2).join(' … ').slice(0, 900), date: g.date, url: g.url }] : [];
  });
  return { records: hits, message: hits.length ? `${hits.length} edição(ões) com citação.` : 'Nenhuma citação encontrada.' };
}

export function vehicleLinks(info: PlateInfo | null, name: string): VehicleLink[] {
  const q = info ? plateForms(info).flatMap((p) => [`"${p}"`, `"${hyphen(p)}"`]).join(' OR ') : `"${name}" (placa OR veículo OR renavam OR leilão)`;
  const official: VehicleLink[] = info ? [
    { group: 'oficial', title: 'Roubo e furto — Sinesp Cidadão', detail: 'Aplicativo do governo federal (pede conta gov.br): pela placa mostra marca/modelo, ano, cor, final do chassi e restrição de roubo ou furto. Não mostra o dono.', url: 'https://www.gov.br/pt-br/servicos/consultar-veiculo' },
    { group: 'oficial', title: 'Validar placa Mercosul — Senatran', detail: 'Confere fabricante, estampador, marca/modelo e ano. Pede o número de série do QR Code da placa.', url: 'https://www.gov.br/pt-br/servicos/consultar-online-os-dados-de-placa-veicular' },
    { group: 'oficial', title: 'Veículo de carga — ANTT (RNTRC)', detail: 'Escolha "Por Veículo". Consulta pública do registro de transportadores de carga.', url: 'https://consultapublica.antt.gov.br/Site/ConsultaRNTRC.aspx' },
  ] : [
    { group: 'oficial', title: 'Transportador de carga — ANTT (RNTRC)', detail: 'Escolha "Por Transportador" e informe CPF/CNPJ ou RNTRC. Consulta pública do registro de transportadores de carga.', url: 'https://consultapublica.antt.gov.br/Site/ConsultaRNTRC.aspx' },
    { group: 'oficial', title: 'Veículos do próprio titular — Senatran', detail: 'Só o dono, com o próprio acesso (gov.br ou certificado digital), vê a lista dos veículos em seu nome. Útil para pedir ao cliente.', url: 'https://www.gov.br/pt-br/servicos/consultar-online-dados-de-seus-veiculos' },
  ];
  return [...official, ...MANUAL_ENGINES.map((e): VehicleLink => ({ group: 'internet', title: e.name, detail: info ? 'Busca pronta pela placa (formatos antigo e Mercosul).' : 'Busca pronta pelo nome junto de placa, veículo, Renavam ou leilão.', url: e.url(q) }))];
}
