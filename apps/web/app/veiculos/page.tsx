'use client';
import { Suspense, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { toast } from 'sonner';
import { AlertCircle, Car, CheckCircle2, Copy, ExternalLink, Loader2, RefreshCw, Scale, Search, User, XCircle } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Field, Input, Select } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { PageHeader } from '@/components/ui/misc';
import { api } from '@/lib/api';
import { fmtDate, maskInput } from '@/lib/format';
import { cn } from '@/lib/utils';
import { PartiesLines } from '@/components/parties-lines';
import { LinkToClientButton } from '@/components/link-to-client';
import { CourtTag, DocTag } from '@/components/process-tags';

const DETRANS: [string, string][] = [
  ['AC', 'https://www.detran.ac.gov.br/'], ['AL', 'https://www.detran.al.gov.br/'], ['AP', 'https://www.detran.ap.gov.br/'], ['AM', 'https://www.detran.am.gov.br/'],
  ['BA', 'https://www.ba.gov.br/detran/'], ['CE', 'https://www.ce.gov.br/detran/'], ['DF', 'https://www.detran.df.gov.br/'], ['ES', 'https://detran.es.gov.br/'],
  ['GO', 'https://www.detran.go.gov.br/'], ['MA', 'https://www.detran.ma.gov.br/'], ['MT', 'https://www.detran.mt.gov.br/'], ['MS', 'https://www.detran.ms.gov.br/'],
  ['MG', 'https://detran.mg.gov.br/'], ['PA', 'https://www.detran.pa.gov.br/'], ['PB', 'https://www.detran.pb.gov.br/'], ['PR', 'https://www.detran.pr.gov.br/'],
  ['PE', 'https://www.detran.pe.gov.br/'], ['PI', 'https://www.detran.pi.gov.br/'], ['RJ', 'https://www.detran.rj.gov.br/'], ['RN', 'https://www.detran.rn.gov.br/'],
  ['RS', 'https://www.detran.rs.gov.br/'], ['RO', 'https://www.detran.ro.gov.br/'], ['RR', 'https://www.detran.rr.gov.br/'], ['SC', 'https://www.detran.sc.gov.br/'],
  ['SP', 'https://www.detran.sp.gov.br/'], ['SE', 'https://www.detran.se.gov.br/'], ['TO', 'https://www.to.gov.br/detran/'],
];

type Mode = 'placa' | 'nome';
type Gazettes = { state: 'loading' | 'ok' | 'error'; records: any[]; message: string };
const pretty = (p: string) => `${p.slice(0, 3)}-${p.slice(3)}`;
const ext = (href: string, label: string) => <a href={href} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs text-primary hover:underline">{label} <ExternalLink className="size-3" /></a>;

function Vehicles() {
  const [mode, setMode] = useState<Mode>('placa');
  const [plate, setPlate] = useState('');
  const [name, setName] = useState('');
  const [doc, setDoc] = useState('');
  const [uf, setUf] = useState('');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<any>(null);
  const [error, setError] = useState('');
  const [gaz, setGaz] = useState<Gazettes | null>(null);
  const [shown, setShown] = useState(30);
  const [shownPlates, setShownPlates] = useState(10);
  const turn = useRef(0);
  const last = useRef<any>(null);
  const panel = useRef<HTMLDivElement>(null);
  const params = useSearchParams();

  const gazettes = async (body: any, id: number) => {
    setGaz({ state: 'loading', records: [], message: 'Consultando os diários municipais (servidor lento: pode levar até dois minutos)…' });
    try { const r = await api('/vehicles/gazettes', { method: 'POST', body }); if (turn.current === id) setGaz({ state: 'ok', ...r }); }
    catch (e: any) { if (turn.current === id) setGaz({ state: 'error', records: [], message: e.message }); }
  };

  const run = async (m: Mode, values: { plate: string; name: string; doc: string }) => {
    const body = m === 'placa' ? { plate: values.plate } : { name: values.name, document: values.doc || undefined };
    if (m === 'placa' && !values.plate.trim()) { toast.error('Informe a placa ou o Renavam do veículo.'); return; }
    const id = ++turn.current; // uma pesquisa nova descarta as respostas da anterior
    last.current = body;
    setLoading(true); setResult(null); setError(''); setGaz(null); setShown(30); setShownPlates(10);
    if (window.innerWidth < 1024) setTimeout(() => panel.current?.scrollIntoView({ behavior: 'smooth' }), 50); // celular: leva ao resultado
    try {
      const r = await api('/vehicles/search', { method: 'POST', body });
      if (turn.current !== id) return;
      setResult(r);
      gazettes(body, id);
    } catch (e: any) { if (turn.current === id) { setError(e.message); toast.error(e.message); } }
    finally { if (turn.current === id) setLoading(false); }
  };
  // Vindo da Pesquisa ("Pesquisar placa"): já pesquisa a placa recebida.
  useEffect(() => { const p = params.get('placa'); if (p) { setPlate(p); run('placa', { plate: p, name: '', doc: '' }); } }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const openPlate = (p: string) => { setMode('placa'); setPlate(p); run('placa', { plate: p, name, doc }); if (window.innerWidth >= 1024) window.scrollTo({ top: 0 }); };
  const copy = async (p: string) => { try { await navigator.clipboard.writeText(p); toast.success(`Placa ${p} copiada.`); } catch { toast.error('O navegador não permitiu copiar.'); } };
  const maskDoc = (v: string) => maskInput(v.replace(/\D/g, '').length > 11 ? 'cnpj' : 'cpf', v) || '';
  const links = (group: string) => (result?.links || []).filter((l: any) => l.group === group);
  const info = result?.plate;

  return (
    <>
      <PageHeader title="Veículos" description="Pesquise pela placa ou pelo nome do proprietário em publicações oficiais." />
      <div className="grid gap-4 lg:grid-cols-[380px_1fr] lg:grid-rows-[auto_1fr] [&>*]:min-w-0">
        <Card className="h-fit"><CardContent className="pt-5">
            <div className="mb-4 grid grid-cols-2 gap-1 rounded-lg bg-muted p-1">
              {(['placa', 'nome'] as const).map((k) => (
                <button key={k} type="button" aria-pressed={mode === k} onClick={() => setMode(k)} className={cn('flex items-center justify-center gap-2 rounded-md py-1.5 text-sm cursor-pointer', mode === k ? 'bg-card shadow-sm font-medium' : 'text-muted-foreground')}>
                  {k === 'placa' ? <Car className="size-4" /> : <User className="size-4" />}{k === 'placa' ? 'Placa ou Renavam' : 'Nome'}
                </button>
              ))}
            </div>
            <form onSubmit={(e) => { e.preventDefault(); run(mode, { plate, name, doc }); }} className="space-y-3">
              {mode === 'placa' ? (
                <Field label="Placa ou Renavam" hint="Placa antiga ou Mercosul (o app procura nos dois formatos) ou os números do Renavam.">
                  <Input value={plate} onChange={(e) => setPlate(e.target.value.toUpperCase().replace(/[^A-Z0-9.\s-]/g, '').slice(0, 14))} placeholder="ABC1D23" autoCapitalize="characters" autoComplete="off" spellCheck={false} className="font-mono tracking-widest" />
                </Field>
              ) : (
                <>
                  <Field label="Nome completo do proprietário"><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Pessoa ou empresa" autoComplete="off" /></Field>
                  <Field label="CPF ou CNPJ" hint="Opcional. Ajuda a separar pessoas com o mesmo nome."><Input value={doc} onChange={(e) => setDoc(maskDoc(e.target.value))} inputMode="numeric" autoComplete="off" /></Field>
                </>
              )}
              <Button className="w-full" loading={loading}><Search />Pesquisar veículo</Button>
            </form>
          </CardContent></Card>

          <Card className="order-last h-fit lg:order-none lg:col-start-1 lg:row-start-2"><CardHeader><CardTitle className="flex items-center gap-2"><Scale className="size-4 text-gold" />O que dá para saber</CardTitle></CardHeader>
            <CardContent className="space-y-2 text-xs text-muted-foreground">
              <p><strong className="text-foreground">O dono não aparece pela placa.</strong> O cadastro de proprietários (Renavam/Detran) não tem consulta pública por placa ou por nome. O app mostra publicações oficiais que citam o veículo.</p>
              <p><strong className="text-foreground">Citação não é prova de propriedade.</strong> O veículo pode ser de outra parte, ter sido vendido ou estar em garantia de banco.</p>
              <p><strong className="text-foreground">Para confirmar o dono:</strong> em processo, peça ao juiz a pesquisa no Renajud ou ofício ao Detran; fora dele, consulte o Detran do estado sobre certidão a quem tem legítimo interesse; ou peça ao cliente o documento do veículo.</p>
            </CardContent></Card>

        <div ref={panel} className="scroll-mt-20 space-y-4 lg:col-start-2 lg:row-span-2 lg:row-start-1">
          {!result && !loading && !error && <Card><CardContent className="py-16 text-center text-sm text-muted-foreground"><Car className="mx-auto mb-3 size-8 opacity-40" />Informe a placa ou o nome e clique em Pesquisar veículo.</CardContent></Card>}
          {loading && <Card><CardContent className="py-16 text-center text-sm text-muted-foreground"><Loader2 className="mx-auto mb-3 size-6 animate-spin" />Consultando as publicações dos tribunais (DJEN)…{mode === 'nome' && <p className="mt-1 text-xs">Pelo nome pode levar até um minuto.</p>}</CardContent></Card>}
          {error && !loading && <Card><CardContent className="flex flex-wrap items-center gap-3 pt-5 text-sm"><XCircle className="size-5 text-danger" /><span className="flex-1">{error}</span></CardContent></Card>}

          {result && <>
            <Card><CardHeader>
              <div><CardTitle>{info ? `Placa ${pretty(info.plate)}` : result.renavam ? `Renavam ${result.renavam}` : result.name}</CardTitle>
                <CardDescription>{result.renavam ? 'Publicações que citam este Renavam' : info ? <>Formato {info.kind === 'mercosul' ? 'Mercosul' : 'antigo'}{info.equivalent !== info.plate && <> · equivale a {pretty(info.equivalent)}</>}</> : 'Publicações em que o nome é parte e há menção a veículo (últimos 5 anos)'}</CardDescription></div>
              {info && <Button variant="outline" size="sm" onClick={() => copy(info.plate)}><Copy />Copiar placa</Button>}
            </CardHeader>
              <CardContent><ul className="divide-y divide-border text-sm">
                <li className="flex items-start gap-3 py-2"><CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" /><div><div className="font-medium">DJEN — diário dos tribunais</div><div className="text-xs text-muted-foreground">{result.message}</div></div></li>
                {gaz && <li className="flex items-start gap-3 py-2">
                  {gaz.state === 'loading' ? <Loader2 className="mt-0.5 size-4 shrink-0 animate-spin text-muted-foreground" /> : gaz.state === 'ok' ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" /> : <AlertCircle className="mt-0.5 size-4 shrink-0 text-danger" />}
                  <div className="min-w-0 flex-1"><div className="font-medium">Diários oficiais municipais</div><div className="text-xs text-muted-foreground">{gaz.message}</div></div>
                  {gaz.state === 'error' && <Button variant="outline" size="sm" onClick={() => gazettes(last.current, turn.current)}><RefreshCw />Tentar de novo</Button>}
                </li>}
              </ul></CardContent></Card>

            {result.plates.length > 0 && <Card><CardHeader><div><CardTitle>Placas citadas ({result.plates.length})</CardTitle><CardDescription>Citadas nos processos encontrados. Confira o trecho: podem não ser da pessoa pesquisada.</CardDescription></div></CardHeader>
              <CardContent className="space-y-3">{result.plates.slice(0, shownPlates).map((p: any) => (
                <div key={p.plate} className="rounded-lg border border-border p-3 text-sm">
                  <div className="flex flex-wrap items-center gap-2"><Badge tone="gold" className="font-mono">{pretty(p.plate)}</Badge><span className="text-xs text-muted-foreground">{p.processes.length} processo(s) · {p.date ? fmtDate(`${p.date}T12:00:00`) : '—'}</span>{p.docCheck && <DocTag status={p.docCheck.status} found={p.docCheck.found} />}
                    <Button variant="outline" size="sm" className="ml-auto" onClick={() => openPlate(p.plate)}><Search />Pesquisar placa</Button></div>
                  {p.excerpt && <p className="mt-2 break-words text-xs text-muted-foreground">{p.excerpt}</p>}
                </div>))}
                {result.plates.length > shownPlates && <div className="text-center"><Button variant="outline" size="sm" onClick={() => setShownPlates((n) => n + 30)}>Mostrar mais ({result.plates.length - shownPlates} restantes)</Button></div>}
              </CardContent></Card>}

            <Card><CardHeader><div><CardTitle>Processos ({result.processes.length})</CardTitle>{result.processes.length === 0 && <CardDescription>Nenhuma publicação encontrada. Isso não significa que não exista processo ou veículo: há processos em sigilo e publicações sem a placa.</CardDescription>}</div></CardHeader>
              {result.processes.length > 0 && <CardContent className="space-y-3">
                {result.processes.slice(0, shown).map((p: any) => (
                  <div key={p.number} className="rounded-lg border border-border p-3 text-sm">
                    <div className="flex flex-wrap items-center gap-2"><span className="font-mono text-xs">{p.number}</span><CourtTag court={p.court} />{p.docCheck && <DocTag status={p.docCheck.status} found={p.docCheck.found} />}{p.plates.map((x: string) => <button key={x} type="button" onClick={() => openPlate(x)} title="Pesquisar esta placa" className="cursor-pointer"><Badge tone="gold" className="font-mono">{pretty(x)}</Badge></button>)}</div>
                    <div className="mt-1 text-xs text-muted-foreground">{[p.className, p.organ, p.movements[0] && `última publicação em ${fmtDate(p.movements[0].date)}`].filter(Boolean).join(' · ')}</div>
                    <PartiesLines parties={p.parties} />
                    {p.excerpt && <p className="mt-2 break-words rounded-md bg-muted p-2 text-xs">{p.excerpt}</p>}
                    <div className="mt-2 flex flex-wrap items-center gap-4"><LinkToClientButton number={p.number} variant="link" parties={p.parties} document={result.name ? doc : undefined} />{p.url && ext(p.url, 'Ver publicação')}</div>
                  </div>))}
                {result.processes.length > shown && <div className="text-center"><Button variant="outline" size="sm" onClick={() => setShown((n) => n + 30)}>Mostrar mais ({result.processes.length - shown} restantes)</Button></div>}
              </CardContent>}</Card>

            {!!gaz?.records.length && <Card><CardHeader><CardTitle>Diários municipais ({gaz.records.length})</CardTitle></CardHeader><CardContent className="space-y-3">
              {gaz.records.map((r: any, i: number) => <div key={i} className="rounded-lg border border-border p-3 text-sm"><div className="flex flex-wrap items-center gap-2"><span className="font-medium">{r.title}</span><span className="text-xs text-muted-foreground">{fmtDate(`${r.date}T12:00:00`)}</span></div><p className="mt-1 break-words text-xs text-muted-foreground">{r.detail}</p>{r.url && ext(r.url, 'Abrir diário')}</div>)}
            </CardContent></Card>}

            <Card><CardHeader><div><CardTitle>Consultas oficiais</CardTitle><CardDescription>Abrem no site do órgão, que pode pedir login ou confirmação.</CardDescription></div></CardHeader><CardContent className="space-y-3">
              {links('oficial').map((l: any) => <div key={l.title} className="rounded-lg border border-border p-3 text-sm"><div className="font-medium">{l.title}</div><p className="my-1 text-xs text-muted-foreground">{l.detail}</p>{ext(l.url, 'Abrir')}</div>)}
              <div className="rounded-lg border border-border p-3 text-sm"><div className="font-medium">Detran do estado</div><p className="my-1 text-xs text-muted-foreground">Débitos, multas e restrições. Os dados pedidos variam; em geral, placa e Renavam.</p>
                <div className="flex flex-wrap items-center gap-3"><Select className="h-9 w-36" value={uf} onChange={(e) => setUf(e.target.value)} aria-label="Estado do Detran"><option value="">Escolha a UF</option>{DETRANS.map(([u]) => <option key={u}>{u}</option>)}</Select>{uf && ext(DETRANS.find(([u]) => u === uf)![1], `Abrir Detran ${uf}`)}</div></div>
            </CardContent></Card>

            <Card><CardHeader><div><CardTitle>Buscas prontas na internet</CardTitle><CardDescription>{links('internet')[0]?.detail}</CardDescription></div></CardHeader><CardContent className="flex flex-wrap gap-4">{links('internet').map((l: any) => <span key={l.title}>{ext(l.url, l.title)}</span>)}</CardContent></Card>
          </>}
        </div>
      </div>
      <p className="mt-6 text-xs text-muted-foreground">Consultas registradas na auditoria. Use apenas para finalidades legítimas, nos termos da LGPD. <Link href="/fontes/" className="underline">Ver fontes e cobertura</Link>.</p>
    </>
  );
}

export default function VehiclesPage() { return <Suspense><Vehicles /></Suspense>; }
