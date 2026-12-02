import { fetchJson } from './common/json';
import { cleanText } from './common/text';
import { checkPublication, DOC_RANK, DocCheck } from './common/doc-match';
import { isValidCnpj, isValidCpf, maskDocument, onlyDigits } from './common/documents';
import { mapDjenItems, nameMatches, norm, query } from './connectors/djen.connector';
import { MANUAL_ENGINES } from './connectors/websearch.connector';
import { Connector, FoundProcess, FoundRecord } from './connectors/types';
import { audit, LocalError } from './db';
import { excerpt, hyphen, normalizeRenavam, parsePlate, PlateInfo, plateForms, plateRegex, platesIn, renavamRegex } from './common/vehicle-text';
export { parsePlate, platesIn } from './common/vehicle-text';

/**
 * Pesquisa por veículo. Não existe base pública que entregue o dono pela placa, nem a lista de veículos
 * de uma pessoa: o que se pesquisa aqui são publicações oficiais (DJEN e diários municipais) que citam a
 * placa, ou que citam veículos em processos com o nome, além dos caminhos oficiais de consulta.
 */
const VEHICLE = /\b(placas?|renavam|renajud|chassi|ve[ií]culos?)\b/i;
export interface VehicleProcess extends FoundProcess { excerpt: string; plates: string[] }
export interface CitedPlate { plate: string; processes: string[]; excerpt: string; date: string; docCheck?: DocCheck }
export interface VehicleLink { title: string; detail: string; url: string; group: 'oficial' | 'internet' }

const readable = (e: any) => (Number(e?.status) === 429 ? 'limite de consultas atingido; aguarde alguns minutos' : Number(e?.status) >= 500 ? 'fonte fora do ar no momento' : 'fonte sem resposta');

/** Formas de escrever a placa (com e sem hífen, antiga e Mercosul) ou o Renavam (com e sem zeros). */
export function keyForms(info: PlateInfo | null, ren: string | null): string[] {
  if (info) return plateForms(info).flatMap((p) => [p, hyphen(p)]);
  return ren ? [...new Set([ren, ren.replace(/^0+/, '')])] : [];
}

export interface VehicleInput { plate?: string; name?: string; document?: string }
function validate(b: VehicleInput) {
  const name = (b.name || '').trim();
  const doc = onlyDigits(b.document);
  const raw = (b.plate || '').trim();
  // O campo da placa também aceita o Renavam (só números).
  const isNumber = /^[\d.\s-]+$/.test(raw);
  const ren = raw && isNumber ? normalizeRenavam(raw) : null;
  if (raw && isNumber && !ren) throw new LocalError('Renavam inválido. Confira os 11 números (os antigos têm 9).');
  const info = raw && !isNumber ? parsePlate(raw) : null;
  if (raw && !isNumber && !info) throw new LocalError('Placa inválida. Use ABC1234 (antiga) ou ABC1D23 (Mercosul).');
  if (!raw && norm(name).split(' ').filter((w) => w.length > 2).length < 2) throw new LocalError('Informe a placa ou o nome completo do proprietário.');
  if (doc && !isValidCpf(doc) && !isValidCnpj(doc)) throw new LocalError('CPF ou CNPJ inválido.');
  return { info, ren, name: raw ? '' : name, doc: raw ? '' : doc };
}

/** Publicações dos tribunais (DJEN) que citam a placa, ou veículos em processos com o nome. */
export async function searchVehicle(body: VehicleInput) {
  const { info, ren, name, doc } = validate(body);
  const items = new Map<number, any>();
  const notes: string[] = [];
  const texts = new Map<number, string>();
  const textOf = (it: any) => { let t = texts.get(it.id); if (t === undefined) { t = cleanText(it.texto); texts.set(it.id, t); } return t; };
  let done = 0, failed = 0, capped = false, lastError: any;
  const wanted = info ? plateRegex(info) : ren ? renavamRegex(ren) : VEHICLE;
  const runs: { params: Record<string, string>; keep: (it: any) => boolean }[] = info || ren
    ? keyForms(info, ren).map((texto) => ({ params: { texto }, keep: (it) => wanted.test(textOf(it)) }))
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
  await audit('pesquisa.veiculo', undefined, undefined, { placa: info?.plate, renavam: ren || undefined, nome: name || undefined, documento: doc ? maskDocument(doc) : undefined });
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
    const focus = info || ren ? wanted : /placas?\b/i.test(src) ? /placas?\b/i : wanted;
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
    plate: info, renavam: ren || undefined, name: name || undefined, processes, plates: [...cited.values()],
    message: [`${list.length} publicação(ões) em ${processes.length} processo(s)`, ...notes].join(' · ') + '.',
    links: vehicleLinks(info, name, ren),
  };
}

/** Diários oficiais municipais (Querido Diário): servidor lento, consultado à parte. */
export async function searchVehicleGazettes(body: VehicleInput): Promise<{ records: FoundRecord[]; message: string }> {
  const { info, ren, name } = validate(body);
  const term = info || ren ? keyForms(info, ren).map((f) => `"${f}"`).join(' | ') : `"${name.replace(/"/g, '')}" + (placa | placas | renavam)`;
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
    const good = (g.excerpts || []).map((e: string) => cleanText(e)).filter((e: string) => (info ? plateRegex(info).test(e) : ren ? renavamRegex(ren).test(e) : norm(e).includes(norm(name)) && VEHICLE.test(e)));
    return good.length ? [{ title: `Diário Oficial — ${g.territory_name}/${g.state_code}`, detail: good.slice(0, 2).join(' … ').slice(0, 900), date: g.date, url: g.url }] : [];
  });
  return { records: hits, message: hits.length ? `${hits.length} edição(ões) com citação.` : 'Nenhuma citação encontrada.' };
}

export function vehicleLinks(info: PlateInfo | null, name: string, ren?: string | null): VehicleLink[] {
  const q = info || ren ? keyForms(info, ren ?? null).map((f) => `"${f}"`).join(' OR ') : `"${name}" (placa OR veículo OR renavam OR leilão)`;
  const official: VehicleLink[] = ren ? [] : info ? [
    { group: 'oficial', title: 'Roubo e furto — Sinesp Cidadão', detail: 'Aplicativo do governo federal (pede conta gov.br): pela placa mostra marca/modelo, ano, cor, final do chassi e restrição de roubo ou furto. Não mostra o dono.', url: 'https://www.gov.br/pt-br/servicos/consultar-veiculo' },
    { group: 'oficial', title: 'Validar placa Mercosul — Senatran', detail: 'Confere fabricante, estampador, marca/modelo e ano. Pede o número de série do QR Code da placa.', url: 'https://www.gov.br/pt-br/servicos/consultar-online-os-dados-de-placa-veicular' },
    { group: 'oficial', title: 'Veículo de carga — ANTT (RNTRC)', detail: 'Escolha "Por Veículo". Consulta pública do registro de transportadores de carga.', url: 'https://consultapublica.antt.gov.br/Site/ConsultaRNTRC.aspx' },
  ] : [
    { group: 'oficial', title: 'Transportador de carga — ANTT (RNTRC)', detail: 'Escolha "Por Transportador" e informe CPF/CNPJ ou RNTRC. Consulta pública do registro de transportadores de carga.', url: 'https://consultapublica.antt.gov.br/Site/ConsultaRNTRC.aspx' },
    { group: 'oficial', title: 'Veículos do próprio titular — Senatran', detail: 'Só o dono, com o próprio acesso (gov.br ou certificado digital), vê a lista dos veículos em seu nome. Útil para pedir ao cliente.', url: 'https://www.gov.br/pt-br/servicos/consultar-online-dados-de-seus-veiculos' },
  ];
  return [...official, ...MANUAL_ENGINES.map((e): VehicleLink => ({ group: 'internet', title: e.name, detail: ren ? 'Busca pronta pelo Renavam.' : info ? 'Busca pronta pela placa (formatos antigo e Mercosul).' : 'Busca pronta pelo nome junto de placa, veículo, Renavam ou leilão.', url: e.url(q) }))];
}

/**
 * Fonte da Pesquisa geral: publicações dos tribunais que citam a placa ou o Renavam informados.
 * (Os veículos citados nas publicações do nome já saem do DJEN, sem consulta extra.)
 */
export const vehicleConnector: Connector = {
  id: 'veiculos',
  name: 'Veículos — placa e Renavam nas publicações (DJEN)',
  category: 'diarios',
  description: 'Processos cujas publicações citam a placa (antiga ou Mercosul) ou o Renavam informados. O cadastro de proprietários do Detran não é público.',
  capabilities: ['processo'],
  website: 'https://comunica.pje.jus.br/',
  async isEnabled() { return { enabled: true }; },
  appliesTo: (q) => !!(q.plates?.length || q.renavams?.length),
  async search(q) {
    const keys = [
      ...(q.plates || []).map((p) => parsePlate(p)).filter((x): x is PlateInfo => !!x).map((info) => ({ info, ren: null as string | null, re: plateRegex(info) })),
      ...(q.renavams || []).map((r) => normalizeRenavam(r)).filter((x): x is string => !!x).map((ren) => ({ info: null as PlateInfo | null, ren, re: renavamRegex(ren) })),
    ].slice(0, 10);
    // Monitoramento: só as publicações dos últimos 30 dias (mais leve); primeira busca: todo o período.
    const since: Record<string, string> = q.incremental ? { dataDisponibilizacaoInicio: new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10) } : {};
    const items = new Map<number, any>();
    let failed = 0, total = 0, lastError: any;
    for (const k of keys) for (const texto of keyForms(k.info, k.ren)) {
      total++;
      try { for (const it of (await query({ texto, ...since }, (it) => k.re.test(cleanText(it.texto)), q.incremental ? 1 : 2)).items) items.set(it.id, it); }
      catch (e: any) { failed++; lastError = e; if (Number(e?.status) === 429) throw e; }
      await new Promise((ok) => setTimeout(ok, 500));
    }
    if (total && failed === total) throw lastError;
    const processes = mapDjenItems([...items.values()]);
    const label = keys.map((k) => (k.info ? `placa ${hyphen(k.info.plate)}` : `Renavam ${k.ren}`)).join(', ');
    return { ok: true, processes, message: `${items.size} publicação(ões) em ${processes.length} processo(s) citando ${label}${failed ? ` · ${failed} consulta(s) sem resposta` : ''}. Citação não é prova de propriedade.` };
  },
};
