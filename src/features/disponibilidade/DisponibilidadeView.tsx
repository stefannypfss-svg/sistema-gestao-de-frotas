import React, { useMemo, useState, useRef, useEffect, useCallback } from 'react';
import { format, addDays, subDays, eachDayOfInterval } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import { Download, X, Clock, AlertTriangle, ChevronDown, ArrowUp, ArrowDown, ArrowUpDown, Info } from 'lucide-react';
import { Equipment, EquipamentoObra, DisponibilidadeRecord, DisponibilidadeStatus, TipoManutencao, SistemaManutencao, SituacaoEquipamento, EventoManutencao } from '../../types';
import { Collection } from '../../hooks/useCollection';
import { useDisponibilidadeLazy } from '../../hooks/useDisponibilidadeLazy';
import { fetchUltimosRegistros, fetchUltimoRegistroAntes } from '../../services';
import { lerHistoricoObra, invalidarHistoricoObra, ResumoHistorico } from '../../services/disponibilidadeHistorico';
import { useEventosManutencaoTodos } from '../../hooks/useEventosManutencaoTodos';
import { construirInfoExclusao, diaMDeveDescontar, periodoMedicaoAtual, periodoMedicaoDoRotulo, PeriodoMedicao } from '../../domain/forecast';
import {
  previewVinculoM,
  reconciliarM,
  definirStatusNaoM,
  salvarHorarioDia,
  liberarApartirDeAmanha,
  eventoSeriaDeletado,
  preencherDiasAutomaticos,
} from '../../services/manutencaoReconciliation';
import { useAuth } from '../../hooks/useAuth';
import { recordChange } from '../../lib/lastChange';
import { PageHeader, Button, FilterSelect, MultiSelectPicker, StateMessage } from '../../components/ui';
import { cn } from '../../lib/utils';
import { MaintenancePopoverFlow, MFlowState } from './MaintenancePopoverFlow';
import { EquipmentHistoryDrawer } from './EquipmentHistoryDrawer';

interface Props {
  equipments: Collection<Equipment>;
  equipamentoObra: Collection<EquipamentoObra>;
}

const STATUS_ORDER: DisponibilidadeStatus[] = ['EO', 'D', 'M', 'PL', 'AO', 'UG', 'V'];

const STATUS_CONFIG: Record<DisponibilidadeStatus, { label: string; bg: string; text: string; ring: string }> = {
  EO: { label: 'Em Operação',     bg: 'bg-green-100',   text: 'text-green-800',   ring: 'ring-green-400' },
  D:  { label: 'Disponível',      bg: 'bg-amber-50',    text: 'text-amber-700',   ring: 'ring-amber-400' },
  M:  { label: 'Manutenção',      bg: 'bg-red-100',     text: 'text-red-700',     ring: 'ring-red-400' },
  PL: { label: 'Proc. Liberação', bg: 'bg-sky-100',     text: 'text-sky-700',     ring: 'ring-sky-400' },
  AO: { label: 'Apoio Oficina',   bg: 'bg-violet-100',  text: 'text-violet-700',  ring: 'ring-violet-400' },
  UG: { label: 'Uso Gerencial',   bg: 'bg-slate-100',   text: 'text-slate-600',   ring: 'ring-slate-400' },
  V:  { label: 'Venda',           bg: 'bg-orange-100',  text: 'text-orange-700',  ring: 'ring-orange-400' },
};

const TODAY = new Date();
const TODAY_STR = format(TODAY, 'yyyy-MM-dd');

/** Período de medição corrente (20 → 19) — base dos defaults de Ano/Mês. */
const PERIODO_ATUAL = periodoMedicaoAtual(TODAY);
const ANO_ROTULO_ATUAL = PERIODO_ATUAL.rotulo.getFullYear();
const MES_ROTULO_ATUAL = PERIODO_ATUAL.rotulo.getMonth() + 1;

const MES_LABELS = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];

/**
 * Início do período de medição corrente. Dele em diante a tela lê os dias
 * normalmente (assinatura); o que é ANTERIOR, pro indicador "desde a obra",
 * vem resumido do servidor (ver `services/disponibilidadeHistorico.ts`).
 */
const INICIO_PERIODO_ATUAL_STR = format(PERIODO_ATUAL.inicio, 'yyyy-MM-dd');

/** "out/26" — mês em que o período de medição termina (o rótulo usado na Previsão). */
function rotuloPeriodo(p: PeriodoMedicao): string {
  return `${MES_LABELS[p.rotulo.getMonth()].toLowerCase()}/${String(p.rotulo.getFullYear()).slice(2)}`;
}

/** Uma coluna fixa de "Disp. %". `chave` a identifica em `indicadores` e na ordenação. */
interface ColunaPct {
  chave: string;
  /** Rótulo curto sob "Disp. %" no cabeçalho. */
  sub: string;
  /** Nome na exportação CSV. */
  nome: string;
  /** Tooltip do cabeçalho. */
  dica: string;
  /** Deslocamento do `sticky`. */
  left: number;
  /** Dias que entram na conta; ausente = "desde a obra" (cada equipamento tem o seu início). */
  dias?: Set<string>;
}

/** Até esse número de meses de medição selecionados, cada um ganha a própria coluna; acima disso, uma só pro conjunto. */
const MAX_COLUNAS_MEDICAO = 3;

/** Janela do lote único do auto-copy — cobre folgas normais (fim de semana,
 * dias sem abrir o sistema) numa leitura só. Equipamento em silêncio por
 * mais tempo que isso cai pro fallback individual, por equipamento. */
const AUTO_COPY_LOOKBACK_DAYS = 14;

/** Manutenção do tipo Avaria ('Sinistro' = grafia legada) — célula mostra "M-AV". */
const ehAvaria = (tipo: string | null) => tipo === 'Avaria' || tipo === 'Sinistro';

export function DisponibilidadeView({ equipments, equipamentoObra }: Props) {
  const { user } = useAuth();
  const userLabel = user?.displayName || user?.email || 'Sistema';

  // Ano e Mês de MEDIÇÃO (o mês é o do dia 19: "out" = 20/09 a 19/10, igual à
  // Previsão). Seleção múltipla; por padrão, o período de medição corrente.
  const [filterAnos, setFilterAnos] = useState<Set<string>>(new Set([String(ANO_ROTULO_ATUAL)]));
  const [filterMesesMedicao, setFilterMesesMedicao] = useState<Set<string>>(new Set([String(MES_ROTULO_ATUAL)]));
  // Esvaziar a seleção volta pro período corrente — a tela nunca fica sem
  // nenhum período em tela (e o picker não exibe "Todos" sem ser verdade).
  const comPadrao = (set: (s: Set<string>) => void, padrao: string) => (next: Set<string>) =>
    set(next.size > 0 ? next : new Set([padrao]));

  const [filterObra, setFilterObra]     = useState('');
  const [filterFamily, setFilterFamily] = useState('');
  const [filterStatus, setFilterStatus] = useState<DisponibilidadeStatus | ''>('');
  const [filterManutencao, setFilterManutencao] = useState<'' | 'sim' | 'nao'>('');
  const [filterSituacao, setFilterSituacao] = useState<SituacaoEquipamento | ''>('');
  const [filterDays, setFilterDays]     = useState<Set<string>>(new Set());
  const [dayPickerOpen, setDayPickerOpen] = useState(false);
  const [sortPct, setSortPct]           = useState<{ col: string; dir: 'asc' | 'desc' } | null>(null);
  // Histórico (antes do período de medição corrente) pro "% desde a obra",
  // resumido no servidor — `histVersao` força refazer após editar um dia antigo.
  const [histBruto, setHistBruto]       = useState<Map<string, ResumoHistorico>>(new Map());
  const [histErro, setHistErro]         = useState<string | null>(null);
  const [histVersao, setHistVersao]     = useState(0);
  const [editing, setEditing]           = useState<{ prefixo: string; date: string } | null>(null);
  const [hoveredRow, setHoveredRow]     = useState<string | null>(null);
  const [timeDraft, setTimeDraft]       = useState<{ horaInicio: string; horaFim: string }>({ horaInicio: '', horaFim: '' });
  const [autoCopyFailed, setAutoCopyFailed] = useState(false);
  const [mFlow, setMFlow]               = useState<MFlowState>(null);
  const [formTipo, setFormTipo]         = useState<TipoManutencao | null>(null);
  const [formSistema, setFormSistema]   = useState<SistemaManutencao | null>(null);
  const [formNota, setFormNota]         = useState('');
  const [liberarPrompt, setLiberarPrompt] = useState<{ prefixo: string; data: string } | null>(null);
  const [historyDrawer, setHistoryDrawer] = useState<{ prefixo: string; descricao: string } | null>(null);
  const [indicadorInfoOpen, setIndicadorInfoOpen] = useState(false);

  const hasCopiedRef = useRef(false);
  const popoverRef   = useRef<HTMLDivElement>(null);
  const dayPickerRef = useRef<HTMLDivElement>(null);
  const indicadorInfoRef = useRef<HTMLDivElement>(null);

  // Leitura pontual da coleção inteira, não filtrada pelo mês em tela: o %
  // de disponibilidade precisa saber o `tipo` (Avaria/Preventiva/...) de
  // qualquer manutenção vinculada, mesmo uma que começou antes do mês
  // aberto — mesmo padrão já usado na tela de Previsão de Receitas.
  const eventosManutencao = useEventosManutencaoTodos();

  /* ── Dados derivados ──────────────────────────────────────────── */

  const activeRegistros = useMemo(
    () => equipamentoObra.items.filter((r) => !r.dataEnvio),
    [equipamentoObra.items],
  );

  const eqMap = useMemo(() => {
    const m = new Map<string, Equipment>();
    equipments.items.forEach((e) => m.set(e.prefixo, e));
    return m;
  }, [equipments.items]);

  const obras = useMemo(
    () => [...new Set(activeRegistros.map((r) => r.obra))].sort(),
    [activeRegistros],
  );

  const families = useMemo(() => {
    const s = new Set<string>();
    activeRegistros.forEach((r) => {
      const f = eqMap.get(r.prefixo)?.familia;
      if (f) s.add(f);
    });
    return [...s].sort();
  }, [activeRegistros, eqMap]);

  /* ── Períodos de medição em tela ──────────────────────────────── */

  // Um período por combinação Ano × Mês marcada (sempre ≥ 1 — ver `comPadrao`),
  // do mais antigo pro mais novo. "Out/2026" = 20/09/2026 a 19/10/2026.
  const periodosSelecionados = useMemo(() => {
    const anos = [...filterAnos].map(Number).sort((a, b) => a - b);
    const meses = [...filterMesesMedicao].map(Number).sort((a, b) => a - b);
    return anos.flatMap((ano) => meses.map((mes) => periodoMedicaoDoRotulo(new Date(ano, mes - 1, 1))));
  }, [filterAnos, filterMesesMedicao]);

  const gruposDeDias = useMemo(
    () => periodosSelecionados.map((p) => ({
      rotulo: rotuloPeriodo(p),
      inicio: p.inicio,
      fim: p.fim,
      dias: eachDayOfInterval({ start: p.inicio, end: p.fim }).map((d) => format(d, 'yyyy-MM-dd')),
    })),
    [periodosSelecionados],
  );

  const days = useMemo(() => gruposDeDias.flatMap((g) => g.dias), [gruposDeDias]);

  // Dias específicos marcados num conjunto de períodos não valem no seguinte.
  const periodosKey = periodosSelecionados.map((p) => format(p.inicio, 'yyyy-MM-dd')).join(',');
  useEffect(() => {
    setFilterDays(new Set());
  }, [periodosKey]);

  /* ── Leitura de disponibilidade ───────────────────────────────── */

  // "Desde a obra": cada equipamento conta a partir da mobilização na obra
  // atual (sem a data, desde o 1º apontamento que existir). Só os dias com
  // apontamento entram, então mobilização ou 1º apontamento dá o mesmo número.
  // Pra não ler meses de documentos, a assinatura cobre só os períodos em tela
  // + o período de medição corrente; o que vem antes é contado no servidor
  // (ver `historicoObra`).
  const inicioObraPorPrefixo = useMemo(() => {
    const m = new Map<string, string>();
    activeRegistros.forEach((r) => m.set(r.prefixo, r.dataMobilizacao?.slice(0, 10) ?? ''));
    return m;
  }, [activeRegistros]);

  const menorData = (...datas: string[]) => datas.reduce((a, b) => (a < b ? a : b));
  const maiorData = (...datas: string[]) => datas.reduce((a, b) => (a > b ? a : b));
  const janelaIni = menorData(days[0], INICIO_PERIODO_ATUAL_STR);
  const janelaFim = maiorData(days[days.length - 1], TODAY_STR);
  const disponibilidade = useDisponibilidadeLazy(janelaIni, janelaFim, userLabel);

  const visibleDays = useMemo(
    () => (filterDays.size > 0 ? days.filter((d) => filterDays.has(d)) : days),
    [days, filterDays],
  );

  // Equipamentos ativos sem data de mobilização — o "desde a obra" deles conta desde o 1º apontamento que existir.
  const semMobilizacao = useMemo(
    () => activeRegistros.filter((r) => !r.dataMobilizacao).map((r) => r.prefixo).sort(),
    [activeRegistros],
  );

  // Histórico anterior ao período de medição corrente, por equipamento, contado
  // no servidor e guardado em memória na sessão (só 2 contagens + os dias M por
  // equipamento — ver `services/disponibilidadeHistorico.ts`).
  const [histPronto, setHistPronto] = useState(false);
  useEffect(() => {
    if (equipamentoObra.loading) return;
    let cancelado = false;
    const pedidos = activeRegistros
      .map((r) => ({ prefixo: r.prefixo, ini: inicioObraPorPrefixo.get(r.prefixo) ?? '' }))
      .filter((p) => p.ini < INICIO_PERIODO_ATUAL_STR);
    lerHistoricoObra(pedidos, INICIO_PERIODO_ATUAL_STR)
      .then((m) => {
        if (cancelado) return;
        setHistBruto(m);
        setHistErro(null);
        setHistPronto(true);
      })
      .catch((e) => {
        console.error(
          '[Disponibilidade] falha ao ler o histórico da obra — provável índice composto (prefixo+status+data) ausente. Ver firestore.indexes.json.',
          e,
        );
        if (!cancelado) setHistErro(e instanceof Error ? e.message : String(e));
      });
    return () => { cancelado = true; };
  }, [activeRegistros, inicioObraPorPrefixo, histVersao, equipamentoObra.loading]);

  // Edição de um dia ANTERIOR ao período corrente: o resumo guardado daquele
  // equipamento deixa de valer. Dias do período corrente já vêm da assinatura.
  const registrarEdicao = useCallback((prefixo: string, data: string) => {
    if (data >= INICIO_PERIODO_ATUAL_STR) return;
    invalidarHistoricoObra(prefixo);
    setHistVersao((v) => v + 1);
  }, []);

  // `reconciliarM` que já avisa a coluna "obra" quando mexe num dia antigo.
  const reconciliarMRegistrando = useCallback(
    async (input: Parameters<typeof reconciliarM>[0]) => {
      const resultado = await reconciliarM(input);
      registrarEdicao(input.prefixo, input.data);
      return resultado;
    },
    [registrarEdicao],
  );

  // Colunas fixas de "Disp. %": filtro, um mês de medição por coluna (até
  // MAX_COLUNAS_MEDICAO; acima disso, uma só pro conjunto) e obra.
  const colunasPct = useMemo<ColunaPct[]>(() => {
    const intervalo = (g: { rotulo: string; inicio: Date; fim: Date }) =>
      `${g.rotulo} (${format(g.inicio, 'dd/MM/yyyy')} a ${format(g.fim, 'dd/MM/yyyy')})`;
    const cols: Omit<ColunaPct, 'left'>[] = [{
      chave: 'filtro',
      sub: 'filtro',
      nome: 'filtro',
      dica: 'Disponibilidade dos dias em tela (filtros de Ano, Mês de medição e Dias)',
      dias: new Set(visibleDays),
    }];
    if (gruposDeDias.length <= MAX_COLUNAS_MEDICAO) {
      gruposDeDias.forEach((g) => cols.push({
        chave: `medicao:${g.rotulo}`,
        sub: g.rotulo,
        nome: `medição ${g.rotulo}`,
        dica: `Disponibilidade do período de medição ${intervalo(g)}, inteiro (ignora o filtro de Dias)`,
        dias: new Set(g.dias),
      }));
    } else {
      cols.push({
        chave: 'medicao',
        sub: `${gruposDeDias.length} períodos`,
        nome: `medição ${gruposDeDias.map((g) => g.rotulo).join(' + ')}`,
        dica: `Disponibilidade dos períodos de medição selecionados, inteiros: ${gruposDeDias.map(intervalo).join(' · ')}`,
        dias: new Set(days),
      });
    }
    cols.push({
      chave: 'obra',
      sub: 'obra',
      nome: 'obra',
      dica: 'Disponibilidade desde a mobilização na obra atual, só nos dias com apontamento',
    });
    return cols.map((c, i) => ({ ...c, left: 288 + 84 * i }));
  }, [visibleDays, gruposDeDias, days]);

  const recordMap = useMemo(() => {
    const m = new Map<string, DisponibilidadeStatus>();
    disponibilidade.items.forEach((r) => m.set(r.id, r.status));
    return m;
  }, [disponibilidade.items]);

  const fullRecordMap = useMemo(() => {
    const m = new Map<string, DisponibilidadeRecord>();
    disponibilidade.items.forEach((r) => m.set(r.id, r));
    return m;
  }, [disponibilidade.items]);

  const filteredRows = useMemo(() => {
    return activeRegistros
      .filter((r) => !filterObra || r.obra === filterObra)
      .filter((r) => !filterFamily || eqMap.get(r.prefixo)?.familia === filterFamily)
      .filter((r) => !filterSituacao || r.situacao === filterSituacao)
      .filter((r) => {
        if (!filterStatus) return true;
        return visibleDays.some((d) => recordMap.get(`${r.prefixo}||${d}`) === filterStatus);
      })
      .filter((r) => {
        if (!filterManutencao) return true;
        const houveM = visibleDays.some((d) => recordMap.get(`${r.prefixo}||${d}`) === 'M');
        return filterManutencao === 'sim' ? houveM : !houveM;
      })
      .sort((a, b) => a.prefixo.localeCompare(b.prefixo));
  }, [activeRegistros, filterObra, filterFamily, filterStatus, filterManutencao, filterSituacao, visibleDays, recordMap, eqMap]);

  // Mesma info de exclusão usada na Previsão de Receitas — decide, por dia
  // M, se a manutenção conta contra o equipamento (ver diaMDeveDescontar).
  const infoExclusao = useMemo(
    () => construirInfoExclusao(disponibilidade.items, eventosManutencao),
    [disponibilidade.items, eventosManutencao],
  );

  // Histórico antigo (antes do período corrente) já em "ok / total" por
  // equipamento: dias EO/AO/UG contados no servidor + dias M que a regra não
  // desconta (Avaria, Preventiva em carência), classificados aqui.
  const historicoObra = useMemo(() => {
    const info = construirInfoExclusao([...histBruto.values()].flatMap((h) => h.diasM), eventosManutencao);
    const out = new Map<string, { ok: number; total: number }>();
    histBruto.forEach((h, prefixo) => {
      const okM = h.diasM.filter((d) => {
        const chave = `${d.prefixo}||${d.data}`;
        return !diaMDeveDescontar(info.tipoEfetivoPorDia.get(chave) ?? null, info.diaBlocoPorDia.get(chave) ?? 1);
      }).length;
      out.set(prefixo, { ok: h.okFixo + okM, total: h.total });
    });
    return out;
  }, [histBruto, eventosManutencao]);

  // Só entram no denominador dias que já têm status lançado — dias futuros
  // (ou ainda não preenchidos) não contam contra o equipamento, senão o %
  // despenca artificialmente pra qualquer mês em andamento.
  //
  // Dentro dos dias com registro: EO/AO/UG sempre contam a favor. Dias M
  // contam a favor também quando a manutenção é Avaria (nunca desconta) ou
  // Preventiva dentro da carência de 3 dias — mesma regra de
  // `diaMDeveDescontar` usada no cálculo de receita.
  //
  // A mesma regra vale pra todas as colunas de %; só muda o conjunto de dias
  // (ver `colunasPct`): os dias em tela, cada mês de medição (20 → 19, como na
  // Previsão) e, na coluna "obra", desde a mobilização do equipamento na obra
  // atual: dias do período corrente em diante vêm da assinatura, os anteriores
  // do resumo do servidor (`historicoObra`).
  // Sem nenhum dia com registro no conjunto, o valor é `null` (exibe "—").
  const indicadores = useMemo(() => {
    type Contagem = { ok: number; total: number };
    const acc = new Map<string, Contagem[]>();
    activeRegistros.forEach((r) => acc.set(r.prefixo, colunasPct.map(() => ({ ok: 0, total: 0 }))));

    disponibilidade.items.forEach((r) => {
      const c = acc.get(r.prefixo);
      if (!c) return;
      const inicioObra = inicioObraPorPrefixo.get(r.prefixo) ?? '';
      // Pra "obra", só do período corrente em diante: o que veio antes (a assinatura
      // pode cobrir um mês mais antigo selecionado) já está no resumo do servidor.
      const pertence = colunasPct.map((col) =>
        col.dias ? col.dias.has(r.data) : r.data >= INICIO_PERIODO_ATUAL_STR && r.data >= inicioObra,
      );
      if (!pertence.includes(true)) return;

      let ok = false;
      if (r.status === 'EO' || r.status === 'AO' || r.status === 'UG') {
        ok = true;
      } else if (r.status === 'M') {
        const chave = `${r.prefixo}||${r.data}`;
        const tipo = infoExclusao.tipoEfetivoPorDia.get(chave) ?? null;
        const diaBloco = infoExclusao.diaBlocoPorDia.get(chave) ?? 1;
        ok = !diaMDeveDescontar(tipo, diaBloco);
      }
      pertence.forEach((p, i) => {
        if (!p) return;
        c[i].total++;
        if (ok) c[i].ok++;
      });
    });

    // Soma o histórico anterior ao período corrente (resumido no servidor) na coluna "obra".
    const iObra = colunasPct.findIndex((c) => c.chave === 'obra');
    if (iObra >= 0) {
      historicoObra.forEach((h, prefixo) => {
        const c = acc.get(prefixo);
        if (!c) return;
        c[iObra].ok += h.ok;
        c[iObra].total += h.total;
      });
    }

    const out = new Map<string, Record<string, number | null>>();
    acc.forEach((c, prefixo) => {
      const linha: Record<string, number | null> = {};
      colunasPct.forEach((col, i) => {
        linha[col.chave] = c[i].total > 0 ? Math.round((c[i].ok / c[i].total) * 100) : null;
      });
      // Sem o histórico (ainda carregando ou com erro), "obra" mostraria só o período corrente — melhor "—".
      if (iObra >= 0 && (!histPronto || histErro)) linha.obra = null;
      out.set(prefixo, linha);
    });
    return out;
  }, [colunasPct, activeRegistros, disponibilidade.items, infoExclusao, inicioObraPorPrefixo, historicoObra, histPronto, histErro]);

  // Ordenação por uma das colunas fixas de % — independente da ordem
  // alfabética padrão de `filteredRows`, só entra em ação quando o usuário
  // clica no cabeçalho. Sem valor ("—") fica sempre no fim do "menor primeiro".
  const displayRows = useMemo(() => {
    // A coluna ordenada pode ter sumido (outro mês de medição selecionado).
    if (!sortPct || !colunasPct.some((c) => c.chave === sortPct.col)) return filteredRows;
    const valor = (prefixo: string) => indicadores.get(prefixo)?.[sortPct.col] ?? -1;
    return [...filteredRows].sort((a, b) => {
      const diff = valor(a.prefixo) - valor(b.prefixo);
      return sortPct.dir === 'asc' ? diff : -diff;
    });
  }, [filteredRows, indicadores, sortPct, colunasPct]);

  // Clique no cabeçalho: mesma coluna alterna asc → desc → padrão; outra coluna começa em asc.
  const alternarOrdenacao = (col: string) =>
    setSortPct((s) => (s?.col !== col ? { col, dir: 'asc' } : s.dir === 'asc' ? { col, dir: 'desc' } : null));

  /* ── Auto-cópia: preenche do último registro até hoje (uma vez por mount) ─
   * Cobre o buraco de dias sem abrir o sistema — sem isso, uma semana de
   * ausência deixa 7 dias sem status, exatamente os dados que o histórico de
   * manutenção precisa ler. Independente do mês em tela.
   *
   * Custo: 1 leitura em lote (fetchUltimosRegistros, campo único, sem índice
   * composto) resolve a maioria dos equipamentos de uma vez — só quem ficou
   * em silêncio por mais tempo que AUTO_COPY_LOOKBACK_DAYS cai no fallback
   * individual (fetchUltimoRegistroAntes, 1 leitura por equipamento), que
   * deve ser raro. Nunca falha em silêncio: erro loga no console e acende o
   * aviso na tela — sem isso, o preenchimento pode simplesmente parar de
   * rodar e ninguém percebe até faltar dado no histórico de manutenção.
   */
  useEffect(() => {
    if (equipamentoObra.loading) return;
    if (hasCopiedRef.current) return;
    hasCopiedRef.current = true;

    const amanha = format(addDays(TODAY, 1), 'yyyy-MM-dd');
    const desde  = format(subDays(TODAY, AUTO_COPY_LOOKBACK_DAYS), 'yyyy-MM-dd');

    (async () => {
      let ultimosPorPrefixo: Map<string, DisponibilidadeRecord>;
      try {
        ultimosPorPrefixo = await fetchUltimosRegistros(desde, amanha);
      } catch {
        setAutoCopyFailed(true);
        return;
      }

      let houveFalha = false;
      await Promise.all(
        activeRegistros.map(async ({ prefixo }) => {
          try {
            const ultimo = ultimosPorPrefixo.get(prefixo) ?? (await fetchUltimoRegistroAntes(prefixo, amanha));
            if (!ultimo || ultimo.data === TODAY_STR) return;

            // Compara por string de data (yyyy-MM-dd), não por Date com hora:
            // `day` fica sempre fixado ao meio-dia (T12:00:00) pra evitar
            // problema de fuso, mas `TODAY` carrega a hora real do momento
            // em que a página carregou. Comparar os dois como Date fazia o
            // loop nunca rodar se a página fosse aberta antes do meio-dia —
            // "hoje às 12h" > "agora, 08h", então "hoje" nunca era preenchido
            // até alguém abrir o sistema à tarde.
            const faltantes: string[] = [];
            for (
              let day = addDays(new Date(ultimo.data + 'T12:00:00'), 1);
              format(day, 'yyyy-MM-dd') <= TODAY_STR;
              day = addDays(day, 1)
            ) {
              faltantes.push(format(day, 'yyyy-MM-dd'));
            }
            // Não passa pelo `disponibilidade.create` — esse último dispara
            // recordChange, e preenchimento automático não é uma edição de
            // usuário (mesma regra já aplicada ao backfill).
            await preencherDiasAutomaticos(ultimo, faltantes);
          } catch (e) {
            console.error(`[Disponibilidade] auto-copy falhou para ${prefixo} — dias não preenchidos.`, e);
            houveFalha = true;
          }
        }),
      );
      if (houveFalha) setAutoCopyFailed(true);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [equipamentoObra.loading]);

  /* ── Fecha popover ao clicar fora ─────────────────────────────── */

  useEffect(() => {
    if (!editing) return;
    function onMouseDown(e: MouseEvent) {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setEditing(null);
        setMFlow(null);
      }
    }
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [editing]);

  useEffect(() => {
    if (!dayPickerOpen) return;
    function onMouseDown(e: MouseEvent) {
      if (dayPickerRef.current && !dayPickerRef.current.contains(e.target as Node)) {
        setDayPickerOpen(false);
      }
    }
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [dayPickerOpen]);

  useEffect(() => {
    if (!indicadorInfoOpen) return;
    function onMouseDown(e: MouseEvent) {
      if (indicadorInfoRef.current && !indicadorInfoRef.current.contains(e.target as Node)) {
        setIndicadorInfoOpen(false);
      }
    }
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [indicadorInfoOpen]);

  /* ── Salvar status ─────────────────────────────────────────────── */

  // Clicar em "M": não salva direto — abre o fluxo de vínculo ao evento
  // (novo / continuação / merge / fronteira), resolvido pela reconciliação.
  const handleSelecionarM = useCallback(async (prefixo: string, date: string) => {
    setMFlow({ fase: 'carregando' });
    try {
      const preview = await previewVinculoM(prefixo, date);
      if (preview.tipo === 'novo') {
        setFormTipo(preview.ultimaClassificacao?.tipo ?? null);
        setFormSistema(preview.ultimaClassificacao?.sistema ?? null);
        setFormNota('');
        setMFlow({ fase: 'novo' });
      } else if (preview.tipo === 'continuacao') {
        setMFlow({ fase: 'continuacao', evento: preview.evento });
      } else if (preview.tipo === 'merge_conflito') {
        setMFlow({ fase: 'merge_conflito', sobrevivente: preview.sobrevivente, absorvido: preview.absorvido });
      } else if (preview.tipo === 'fronteira_pertencimento') {
        setMFlow({ fase: 'fronteira', eventos: preview.eventos });
      } else {
        // merge_silencioso: sem diálogo — dias contíguos que sempre foram um evento só
        await reconciliarMRegistrando({ prefixo, data: date });
        recordChange(userLabel);
        setEditing(null);
        setMFlow(null);
      }
    } catch (e) {
      setMFlow({ fase: 'erro', mensagem: e instanceof Error ? e.message : 'falha ao verificar' });
    }
  }, [userLabel]);

  const handleStatusSelect = useCallback(
    async (prefixo: string, date: string, status: DisponibilidadeStatus | null) => {
      if (status === 'M') {
        await handleSelecionarM(prefixo, date);
        return;
      }
      if (status === null) {
        const apagaEvento = await eventoSeriaDeletado(prefixo, date);
        if (apagaEvento) {
          const ok = window.confirm(
            'Este é o único dia registrado desta manutenção — limpar vai apagar a classificação e a nota, que não voltam. Continuar?',
          );
          if (!ok) return;
        }
      }
      setEditing(null);
      setMFlow(null);
      try {
        await definirStatusNaoM(prefixo, date, status);
        registrarEdicao(prefixo, date);
        recordChange(userLabel);
      } catch (e) {
        console.error('[Disponibilidade] falha ao gravar status:', e);
        window.alert('Não foi possível salvar o status. Veja o console para detalhes.');
      }
    },
    [handleSelecionarM, userLabel],
  );

  const confirmarNovoEvento = useCallback(async (prefixo: string, date: string) => {
    try {
      await reconciliarMRegistrando({
        prefixo,
        data: date,
        horaInicio: timeDraft.horaInicio || undefined,
        novaClassificacao: { tipo: formTipo, sistema: formSistema, nota: formNota.trim() || null },
      });
      recordChange(userLabel);
      setEditing(null);
      setMFlow(null);
    } catch (e) {
      console.error('[Disponibilidade] falha ao criar evento de manutenção:', e);
      setMFlow({ fase: 'erro', mensagem: e instanceof Error ? e.message : 'falha ao salvar' });
    }
  }, [formTipo, formSistema, formNota, timeDraft, userLabel]);

  const confirmarContinuacao = useCallback(async (prefixo: string, date: string) => {
    try {
      await reconciliarMRegistrando({ prefixo, data: date, horaInicio: timeDraft.horaInicio || undefined });
      recordChange(userLabel);
      setEditing(null);
      setMFlow(null);
    } catch (e) {
      console.error('[Disponibilidade] falha ao confirmar continuação:', e);
      setMFlow({ fase: 'erro', mensagem: e instanceof Error ? e.message : 'falha ao salvar' });
    }
  }, [timeDraft, userLabel]);

  const recusarContinuacao = useCallback(() => {
    setFormTipo(null);
    setFormSistema(null);
    setFormNota('');
    setMFlow((f) => (f && f.fase === 'continuacao' ? { fase: 'continuacao_nova', evento: f.evento } : f));
  }, []);

  const confirmarNovaOcorrencia = useCallback(async (prefixo: string, date: string) => {
    try {
      await reconciliarMRegistrando({
        prefixo,
        data: date,
        horaInicio: timeDraft.horaInicio || undefined,
        forcarNovaOcorrencia: true,
        novaClassificacao: { tipo: formTipo, sistema: formSistema, nota: formNota.trim() || null },
      });
      recordChange(userLabel);
      setEditing(null);
      setMFlow(null);
    } catch (e) {
      console.error('[Disponibilidade] falha ao criar nova ocorrência:', e);
      setMFlow({ fase: 'erro', mensagem: e instanceof Error ? e.message : 'falha ao salvar' });
    }
  }, [formTipo, formSistema, formNota, timeDraft, userLabel]);

  const confirmarMerge = useCallback(async (prefixo: string, date: string, manterSobrevivente: boolean) => {
    try {
      await reconciliarMRegistrando({ prefixo, data: date, manterClassificacaoDoSobrevivente: manterSobrevivente });
      recordChange(userLabel);
      setEditing(null);
      setMFlow(null);
    } catch (e) {
      console.error('[Disponibilidade] falha ao confirmar merge:', e);
      setMFlow({ fase: 'erro', mensagem: e instanceof Error ? e.message : 'falha ao salvar' });
    }
  }, [userLabel]);

  const confirmarFronteira = useCallback(async (prefixo: string, date: string, eventoId: string) => {
    try {
      await reconciliarMRegistrando({ prefixo, data: date, pertenceAoEventoId: eventoId });
      recordChange(userLabel);
      setEditing(null);
      setMFlow(null);
    } catch (e) {
      console.error('[Disponibilidade] falha ao confirmar pertencimento:', e);
      setMFlow({ fase: 'erro', mensagem: e instanceof Error ? e.message : 'falha ao salvar' });
    }
  }, [userLabel]);

  const handleSaveTime = useCallback(
    async (prefixo: string, date: string) => {
      try {
        const resultado = await salvarHorarioDia(prefixo, date, timeDraft.horaInicio || undefined, timeDraft.horaFim || undefined);
        recordChange(userLabel);
        setEditing(null);
        if (timeDraft.horaFim && resultado.ehFimDoEvento) {
          setLiberarPrompt({ prefixo, data: date });
        }
      } catch (e) {
        console.error('[Disponibilidade] falha ao salvar horário:', e);
        window.alert('Não foi possível salvar o horário. Veja o console para detalhes.');
      }
    },
    [timeDraft, userLabel],
  );

  /* ── Export CSV ───────────────────────────────────────────────── */

  const exportCSV = () => {
    const mesLabel = gruposDeDias.length === 1
      ? `medicao_${gruposDeDias[0].rotulo.replace('/', '_')}`
      : `${gruposDeDias.length}periodos_medicao`;
    const pctTexto = (v: number | null | undefined) => (v == null ? '' : `${v}%`);
    const headers  = [
      'Prefixo', 'Equipamento', 'Obra',
      ...colunasPct.map((c) => `Disp. % (${c.nome})`),
      ...visibleDays.map((d) => format(new Date(d + 'T12:00:00'), 'dd/MM/yyyy')),
    ];
    const dataRows = filteredRows.map((r) => {
      const ind = indicadores.get(r.prefixo);
      return [
        r.prefixo,
        eqMap.get(r.prefixo)?.descricao ?? '',
        r.obra,
        ...colunasPct.map((c) => pctTexto(ind?.[c.chave])),
        ...visibleDays.map((d) => recordMap.get(`${r.prefixo}||${d}`) ?? ''),
      ];
    });
    const csv  = [headers, ...dataRows].map((row) => row.join(';')).join('\n');
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href     = url;
    a.download = `disponibilidade_${mesLabel}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  /* ── Opções de filtro de ano/mês ──────────────────────────────── */

  const anoOptions = [ANO_ROTULO_ATUAL - 1, ANO_ROTULO_ATUAL, ANO_ROTULO_ATUAL + 1]
    .map((a) => ({ value: String(a), label: String(a) }));
  const mesMedicaoOptions = MES_LABELS.map((label, i) => ({ value: String(i + 1), label }));

  const isLoading = disponibilidade.loading || equipments.loading || equipamentoObra.loading;

  return (
    <div className="space-y-6 max-w-[1600px] mx-auto">
      <PageHeader
        title="Disponibilidade"
        description="Status diário da frota por equipamento"
        action={
          <div className="flex items-center gap-2">
            {/* Explicação do indicador % Disponibilidade */}
            <div className="relative" ref={indicadorInfoRef}>
              <button
                type="button"
                onClick={() => setIndicadorInfoOpen((o) => !o)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[11px] font-medium border border-gray-200 bg-white text-gray-500 hover:bg-gray-50 transition-colors"
              >
                <Info size={12} /> Como funciona o Disp. %?
              </button>

              {indicadorInfoOpen && (
                <div className="absolute z-50 top-full right-0 mt-1.5 bg-white border border-gray-200 rounded-xl shadow-xl p-4 w-[360px] text-[12px] text-gray-600 space-y-2.5">
                  <p className="font-semibold text-gray-800 text-[12.5px]">Indicador "% Disponibilidade"</p>
                  <p>
                    Percentual de dias em que o equipamento ficou em uso, são considerados
                    os seguintes status: <b>EO</b> (Em Operação), <b>AO</b> (Apoio Oficina) ou <b>UG</b> (Uso Gerencial).
                    Há três colunas, com a mesma regra e períodos diferentes:
                  </p>
                  <ul className="list-disc pl-4 space-y-1">
                    <li><b>filtro</b> — os dias em tela (Ano, Mês de medição e Dias).</li>
                    <li><b>medição</b> — cada mês de medição selecionado ganha a sua coluna (até {MAX_COLUNAS_MEDICAO}), do dia 20 ao 19 como na Previsão, ignorando o filtro de Dias.</li>
                    <li><b>obra</b> — desde a mobilização do equipamento na obra atual. O histórico antigo é contado no servidor e guardado até recarregar a página; dias editados depois disso recalculam o equipamento.</li>
                  </ul>
                  <p className="font-semibold text-gray-700">Regras (valem para as três):</p>
                  <ul className="list-disc pl-4 space-y-1">
                    <li>Só entram na conta dias que já têm status lançado, dias futuros ou ainda sem registro não contam contra o equipamento.</li>
                    <li>Dia de manutenção (M) classificado como Avaria nunca desconta do %.</li>
                    <li>Dia de manutenção Preventiva tem carência de 3 dias, só passa a descontar a partir do 4º dia parado.</li>
                    <li>Qualquer outro tipo (Corretiva, Revisão ou não classificado) desconta desde o 1º dia parado.</li>
                    <li>Abaixo de 80%, o número aparece em <span className="text-red-600 font-semibold">vermelho</span>.</li>
                  </ul>
                  <p className="text-gray-400 text-[11px]">Mesma regra usada no desconto de receita da tela de Previsão.</p>
                </div>
              )}
            </div>

            <Button onClick={exportCSV}>
              <Download size={16} /> Exportar CSV
            </Button>
          </div>
        }
      />

      {autoCopyFailed && (
        <div className="flex items-center gap-2 bg-amber-50 border border-amber-200 text-amber-800 rounded-xl px-4 py-3 text-[13px]">
          <AlertTriangle size={16} className="shrink-0" />
          <span>
            O preenchimento automático de dias falhou para um ou mais equipamentos — dados podem estar
            desatualizados. Veja o console do navegador; se persistir, confira se o índice do Firestore
            (prefixo + data) foi criado.
          </span>
        </div>
      )}

      {/* Legenda */}
      <div className="flex flex-wrap items-center gap-2">
        {STATUS_ORDER.map((s) => {
          const cfg = STATUS_CONFIG[s];
          return (
            <span
              key={s}
              className={cn(
                'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[11px] font-medium border',
                cfg.bg, cfg.text,
              )}
            >
              <span className="font-bold">{s}</span>
              <span className="opacity-75">{cfg.label}</span>
            </span>
          );
        })}
      </div>

      {/* Filtros */}
      <div className="bg-white border border-gray-200 rounded-xl px-5 py-4 flex flex-wrap gap-4 items-end shadow-sm">
        {/* Ano */}
        <MultiSelectPicker
          label="Ano"
          options={anoOptions}
          selected={filterAnos}
          onChange={comPadrao(setFilterAnos, String(ANO_ROTULO_ATUAL))}
          layout="grid"
          gridColumns={3}
        />

        {/* Mês de medição — o mês do dia 19: "Out" = 20/09 a 19/10 */}
        <MultiSelectPicker
          label="Mês de medição"
          options={mesMedicaoOptions}
          selected={filterMesesMedicao}
          onChange={comPadrao(setFilterMesesMedicao, String(MES_ROTULO_ATUAL))}
          layout="grid"
          gridColumns={3}
        />

        {/* Dias */}
        <div className="flex flex-col gap-1.5 relative" ref={dayPickerRef}>
          <label className="text-[11px] font-semibold uppercase tracking-[0.05em] text-gray-500">Dias</label>
          <button
            type="button"
            onClick={() => setDayPickerOpen((o) => !o)}
            className={cn(
              'h-[38px] px-3 flex items-center gap-1.5 text-[13px] bg-white border border-gray-200 rounded-lg hover:border-gray-300 transition-colors min-w-[110px]',
              filterDays.size > 0 ? 'text-gray-900 font-medium' : 'text-gray-400',
            )}
          >
            {filterDays.size > 0 ? `${filterDays.size} selecionado${filterDays.size > 1 ? 's' : ''}` : 'Todos'}
            <ChevronDown size={14} className="text-gray-400 shrink-0 ml-auto" />
          </button>

          {dayPickerOpen && (
            <div className="absolute z-50 top-full left-0 mt-1 bg-white border border-gray-200 rounded-xl shadow-xl p-2 w-[260px]">
              <div className="flex items-center justify-between px-1 pb-1.5 mb-1.5 border-b border-gray-100">
                <button
                  onClick={() => setFilterDays(new Set(days))}
                  className="text-[11px] font-medium text-brand hover:underline"
                >
                  Selecionar todos
                </button>
                <button
                  onClick={() => setFilterDays(new Set())}
                  className="text-[11px] text-gray-400 hover:text-gray-600"
                >
                  Limpar
                </button>
              </div>
              {/* Um bloco por período de medição — os dias vão do 20 ao 19, então o número sozinho seria ambíguo */}
              <div className="max-h-[260px] overflow-y-auto space-y-2">
                {gruposDeDias.map((g) => (
                  <div key={g.rotulo}>
                    <p className="px-1 pb-1 text-[10px] font-semibold uppercase tracking-wide text-gray-400">
                      {g.rotulo} · {format(g.inicio, 'dd/MM')} a {format(g.fim, 'dd/MM')}
                    </p>
                    <div className="grid grid-cols-7 gap-1">
                      {g.dias.map((d) => {
                        const dayNum = format(new Date(d + 'T12:00:00'), 'dd');
                        const isSelected = filterDays.has(d);
                        return (
                          <button
                            key={d}
                            onClick={() => {
                              setFilterDays((prev) => {
                                const next = new Set(prev);
                                next.has(d) ? next.delete(d) : next.add(d);
                                return next;
                              });
                            }}
                            className={cn(
                              'h-7 flex items-center justify-center text-[11px] font-medium rounded-md transition-colors',
                              isSelected ? 'bg-brand text-white' : 'text-gray-600 hover:bg-gray-100',
                            )}
                          >
                            {dayNum}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Obra */}
        <div className="flex flex-col gap-1.5">
          <label className="text-[11px] font-semibold uppercase tracking-[0.05em] text-gray-500">Obra / Localização</label>
          <FilterSelect
            value={filterObra}
            onChange={setFilterObra}
            placeholder="Todas"
            options={obras.map((o) => ({ value: o, label: o }))}
          />
        </div>

        {/* Família */}
        <div className="flex flex-col gap-1.5">
          <label className="text-[11px] font-semibold uppercase tracking-[0.05em] text-gray-500">Família</label>
          <FilterSelect
            value={filterFamily}
            onChange={setFilterFamily}
            placeholder="Todas"
            options={families.map((f) => ({ value: f, label: f }))}
          />
        </div>

        {/* Status */}
        <div className="flex flex-col gap-1.5">
          <label className="text-[11px] font-semibold uppercase tracking-[0.05em] text-gray-500">Status</label>
          <FilterSelect
            value={filterStatus}
            onChange={(v) => setFilterStatus(v as DisponibilidadeStatus | '')}
            placeholder="Todos"
            options={STATUS_ORDER.map((s) => ({ value: s, label: `${s} – ${STATUS_CONFIG[s].label}` }))}
          />
        </div>

        {/* Houve manutenção? */}
        <div className="flex flex-col gap-1.5">
          <label className="text-[11px] font-semibold uppercase tracking-[0.05em] text-gray-500">Houve manutenção?</label>
          <FilterSelect
            value={filterManutencao}
            onChange={(v) => setFilterManutencao(v as 'sim' | 'nao' | '')}
            placeholder="Todos"
            options={[
              { value: 'sim', label: 'Sim' },
              { value: 'nao', label: 'Não' },
            ]}
          />
        </div>

        {/* Situação */}
        <div className="flex flex-col gap-1.5">
          <label className="text-[11px] font-semibold uppercase tracking-[0.05em] text-gray-500">Situação</label>
          <FilterSelect
            value={filterSituacao}
            onChange={(v) => setFilterSituacao(v as SituacaoEquipamento | '')}
            placeholder="Todas"
            options={[
              { value: 'Mobilizado', label: 'Mobilizado' },
              { value: 'Desmobilizado', label: 'Desmobilizado' },
            ]}
          />
        </div>

        {(filterObra || filterFamily || filterStatus || filterManutencao || filterSituacao || filterDays.size > 0) && (
          <button
            onClick={() => { setFilterObra(''); setFilterFamily(''); setFilterStatus(''); setFilterManutencao(''); setFilterSituacao(''); setFilterDays(new Set()); }}
            className="h-[38px] px-3 flex items-center gap-1.5 text-[12px] text-gray-500 hover:text-gray-700 border border-gray-200 rounded-lg bg-white hover:bg-gray-50 transition-colors"
          >
            <X size={13} /> Limpar
          </button>
        )}

        <p className="basis-full text-[11px] text-gray-400">
          Em tela: {gruposDeDias.map((g) => `${g.rotulo} (${format(g.inicio, 'dd/MM')} a ${format(g.fim, 'dd/MM')})`).join(' · ')}
          {' '}— o mês de medição é o do dia 19, como na Previsão de Receitas.
          {gruposDeDias.length > MAX_COLUNAS_MEDICAO && ` Com mais de ${MAX_COLUNAS_MEDICAO} meses, a medição aparece numa coluna só.`}
        </p>

        {histErro && (
          <p className="basis-full flex items-start gap-1.5 text-[11px] text-amber-700">
            <AlertTriangle size={12} className="shrink-0 mt-0.5" />
            <span>
              Não foi possível ler o histórico pra coluna "obra". Se o índice (prefixo + status + data) ainda está
              "Criando" no Firebase Console, espere ficar "Ativado" e recarregue. Erro: <span className="break-all">{histErro}</span>
            </span>
          </p>
        )}
        {semMobilizacao.length > 0 && (
          <p className="basis-full text-[11px] text-amber-700" title={semMobilizacao.join(', ')}>
            {semMobilizacao.length} equipamento(s) sem data de mobilização — na coluna "obra" contam desde o 1º apontamento
            que existir ({semMobilizacao.slice(0, 8).join(', ')}{semMobilizacao.length > 8 ? '…' : ''}).
          </p>
        )}
      </div>

      {/* Tabela */}
      {isLoading ? (
        <StateMessage>Carregando…</StateMessage>
      ) : filteredRows.length === 0 ? (
        <StateMessage>Nenhum equipamento ativo encontrado.</StateMessage>
      ) : (
        <div className="bg-white border border-gray-200 rounded-2xl shadow-sm overflow-hidden">
          <div className="overflow-auto max-h-[75vh]">
            <table
              className="text-left border-separate border-spacing-0"
              style={{ minWidth: `${88 + 200 + 84 * colunasPct.length + visibleDays.length * 46}px` }}
            >
              <thead>
                <tr className="bg-gray-50 border-b border-gray-200">
                  {/* Coluna ATIVO — fixa na horizontal (scroll de dias) e na vertical (scroll da página) */}
                  <th className="sticky top-0 left-0 z-40 bg-gray-50 px-3 py-3 text-[10px] font-semibold text-gray-500 uppercase tracking-wide border-r border-gray-200 w-[88px] min-w-[88px]">
                    Ativo
                  </th>
                  {/* Coluna EQUIPAMENTO */}
                  <th className="sticky top-0 left-[88px] z-40 bg-gray-50 px-3 py-3 text-[10px] font-semibold text-gray-500 uppercase tracking-wide border-r border-gray-200 w-[200px] min-w-[200px]">
                    Equipamento
                  </th>
                  {/* Colunas de % — clicáveis, alternam asc/desc/padrão */}
                  {colunasPct.map(({ chave: col, left, sub, dica }) => {
                    return (
                      <th
                        key={col}
                        onClick={() => alternarOrdenacao(col)}
                        title={`${dica} — clique para ordenar`}
                        style={{ left }}
                        className="sticky top-0 z-40 bg-gray-50 px-2 py-2 text-[10px] font-semibold text-gray-500 uppercase tracking-wide border-r border-gray-200 w-[84px] min-w-[84px] text-center cursor-pointer select-none hover:bg-gray-100 transition-colors"
                      >
                        <span className="inline-flex items-center justify-center gap-1">
                          Disp. %
                          {sortPct?.col === col && sortPct.dir === 'asc' ? (
                            <ArrowUp size={11} className="text-brand" />
                          ) : sortPct?.col === col && sortPct.dir === 'desc' ? (
                            <ArrowDown size={11} className="text-brand" />
                          ) : (
                            <ArrowUpDown size={11} className="text-gray-300" />
                          )}
                        </span>
                        <span className="block text-[9px] font-normal normal-case tracking-normal text-gray-400 leading-tight">{sub}</span>
                      </th>
                    );
                  })}
                  {/* Colunas de dia — com o mês, já que um período vai do dia 20 ao 19 */}
                  {visibleDays.map((d) => {
                    const isToday = d === TODAY_STR;
                    const data    = new Date(d + 'T12:00:00');
                    return (
                      <th
                        key={d}
                        className={cn(
                          'sticky top-0 z-30 px-0 py-2 text-[10px] font-semibold text-gray-500 uppercase text-center w-[46px] min-w-[46px] border-l border-gray-100',
                          isToday ? 'bg-brand-light text-brand' : 'bg-gray-50',
                        )}
                      >
                        <span className="block leading-none">{format(data, 'dd')}</span>
                        <span className="block mt-0.5 text-[8px] font-normal normal-case text-gray-400 leading-none">
                          {format(data, 'MMM', { locale: ptBR }).replace('.', '')}
                        </span>
                      </th>
                    );
                  })}
                </tr>
              </thead>

              <tbody className="divide-y divide-gray-50">
                {displayRows.map((r) => {
                  const eq         = eqMap.get(r.prefixo);
                  const isRowActive = hoveredRow === r.prefixo || editing?.prefixo === r.prefixo;

                  const ind = indicadores.get(r.prefixo);

                  return (
                    <tr
                      key={r.prefixo}
                      onMouseEnter={() => setHoveredRow(r.prefixo)}
                      onMouseLeave={() => setHoveredRow(null)}
                    >
                      {/* Prefixo — clique abre o histórico de manutenção */}
                      <td
                        onClick={() => setHistoryDrawer({ prefixo: r.prefixo, descricao: eq?.descricao ?? r.prefixo })}
                        className={cn(
                          'sticky left-0 z-10 px-3 py-1 border-r border-gray-100 w-[88px] transition-colors cursor-pointer',
                          isRowActive ? 'bg-brand/10' : 'bg-white',
                        )}
                      >
                        <span className="text-[11px] font-bold text-brand hover:underline">{r.prefixo}</span>
                      </td>
                      {/* Descrição — clique abre o histórico de manutenção */}
                      <td
                        onClick={() => setHistoryDrawer({ prefixo: r.prefixo, descricao: eq?.descricao ?? r.prefixo })}
                        className={cn(
                          'sticky left-[88px] z-10 px-3 py-1 border-r border-gray-100 w-[200px] max-w-[200px] transition-colors cursor-pointer',
                          isRowActive ? 'bg-brand/10' : 'bg-white',
                        )}
                      >
                        <span className="text-[11px] text-gray-700 line-clamp-1 leading-snug hover:underline">
                          {eq?.descricao ?? r.prefixo}
                        </span>
                      </td>
                      {/* % Disponibilidade (filtro, medição corrente e obra) */}
                      {colunasPct.map(({ chave, left }) => {
                        const pct = ind?.[chave] ?? null;
                        return (
                          <td
                            key={chave}
                            style={{ left }}
                            className={cn(
                              'sticky z-10 px-3 py-1 border-r border-gray-100 w-[84px] text-center transition-colors',
                              isRowActive ? 'bg-brand/10' : 'bg-white',
                            )}
                          >
                            <span className={cn(
                              'text-[12px] font-bold',
                              pct === null ? 'text-gray-300' : pct < 80 ? 'text-red-600' : 'text-gray-700',
                            )}>
                              {pct === null ? '—' : `${pct}%`}
                            </span>
                          </td>
                        );
                      })}
                      {/* Células de dia */}
                      {visibleDays.map((d) => {
                        const id        = `${r.prefixo}||${d}`;
                        const status    = recordMap.get(id);
                        const record    = fullRecordMap.get(id);
                        const cfg       = status ? STATUS_CONFIG[status] : null;
                        const isToday   = d === TODAY_STR;
                        const isEditing = editing?.prefixo === r.prefixo && editing?.date === d;
                        const hasHorario = status === 'M' && (record?.horaInicio || record?.horaFim);

                        return (
                          <td
                            key={d}
                            className={cn(
                              'w-[46px] min-w-[46px] p-0.5 border-l border-gray-50 relative transition-colors',
                              isRowActive && !isToday && 'bg-brand/5',
                              isToday && 'bg-brand/[0.08]',
                            )}
                          >
                            <button
                              onClick={() => {
                                setMFlow(null);
                                if (isEditing) {
                                  setEditing(null);
                                } else {
                                  setTimeDraft({
                                    horaInicio: record?.horaInicio ?? '',
                                    horaFim: record?.horaFim ?? '',
                                  });
                                  setEditing({ prefixo: r.prefixo, date: d });
                                }
                              }}
                              title={
                                status === 'M'
                                  ? `Manutenção${record?.horaInicio ? ` · ${record.horaInicio}` : ''}${record?.horaFim ? `–${record.horaFim}` : ''}`
                                  : undefined
                              }
                              className={cn(
                                'w-full h-7 flex items-center justify-center gap-0.5 text-[10px] font-bold rounded transition-all hover:opacity-75',
                                cfg ? [cfg.bg, cfg.text] : 'text-transparent hover:bg-gray-100',
                              )}
                            >
                              {status === 'M' && ehAvaria(infoExclusao.tipoEfetivoPorDia.get(id) ?? null)
                                ? 'M-AV'
                                : (status ?? '·')}
                              {hasHorario && <Clock size={8} className="shrink-0" />}
                            </button>

                            {/* Popover de seleção */}
                            {isEditing && (
                              <div
                                ref={popoverRef}
                                className="absolute z-50 top-full left-0 mt-1 bg-white border border-gray-200 rounded-xl shadow-xl p-1.5 min-w-[172px]"
                              >
                                {STATUS_ORDER.map((s) => {
                                  const sc = STATUS_CONFIG[s];
                                  return (
                                    <button
                                      key={s}
                                      onClick={() => handleStatusSelect(r.prefixo, d, s)}
                                      className={cn(
                                        'w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[12px] font-medium transition-colors hover:opacity-90 text-left',
                                        sc.bg, sc.text,
                                        status === s && `ring-1 ring-inset ${sc.ring}`,
                                      )}
                                    >
                                      <span className="font-bold w-7 shrink-0">{s}</span>
                                      <span className="font-normal opacity-80 text-[11px]">{sc.label}</span>
                                    </button>
                                  );
                                })}
                                {status && (
                                  <button
                                    onClick={() => handleStatusSelect(r.prefixo, d, null)}
                                    className="w-full flex items-center gap-2 px-2.5 py-1.5 mt-0.5 rounded-lg text-[11px] text-gray-400 hover:bg-gray-50 border-t border-gray-100 transition-colors"
                                  >
                                    <X size={11} /> Limpar
                                  </button>
                                )}

                                {mFlow ? (
                                  <MaintenancePopoverFlow
                                    flow={mFlow}
                                    formTipo={formTipo}
                                    formSistema={formSistema}
                                    formNota={formNota}
                                    setFormTipo={setFormTipo}
                                    setFormSistema={setFormSistema}
                                    setFormNota={setFormNota}
                                    timeDraft={timeDraft}
                                    setTimeDraft={setTimeDraft}
                                    onConfirmarNovo={() => confirmarNovoEvento(r.prefixo, d)}
                                    onConfirmarContinuacao={() => confirmarContinuacao(r.prefixo, d)}
                                    onRecusarContinuacao={recusarContinuacao}
                                    onConfirmarNovaOcorrencia={() => confirmarNovaOcorrencia(r.prefixo, d)}
                                    onConfirmarMerge={(manterSobrevivente) => confirmarMerge(r.prefixo, d, manterSobrevivente)}
                                    onConfirmarFronteira={(eventoId) => confirmarFronteira(r.prefixo, d, eventoId)}
                                  />
                                ) : status === 'M' && (
                                  <div className="mt-1.5 pt-1.5 border-t border-gray-100 px-1">
                                    <span className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-gray-400 mb-1.5">
                                      <Clock size={10} /> Horário da manutenção
                                    </span>
                                    <div className="flex items-center gap-1.5">
                                      <input
                                        type="time"
                                        value={timeDraft.horaInicio}
                                        onChange={(e) => setTimeDraft((t) => ({ ...t, horaInicio: e.target.value }))}
                                        className="w-full h-7 px-1.5 text-[11px] border border-gray-200 rounded-md focus:outline-none focus:border-brand"
                                      />
                                      <span className="text-gray-300 text-[11px]">–</span>
                                      <input
                                        type="time"
                                        value={timeDraft.horaFim}
                                        onChange={(e) => setTimeDraft((t) => ({ ...t, horaFim: e.target.value }))}
                                        className="w-full h-7 px-1.5 text-[11px] border border-gray-200 rounded-md focus:outline-none focus:border-brand"
                                      />
                                    </div>
                                    <button
                                      onClick={() => handleSaveTime(r.prefixo, d)}
                                      className="w-full mt-1.5 h-7 flex items-center justify-center text-[11px] font-medium text-white bg-brand rounded-md hover:opacity-90 transition-opacity"
                                    >
                                      Salvar horário
                                    </button>
                                  </div>
                                )}
                              </div>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {liberarPrompt && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/30"
          onClick={() => setLiberarPrompt(null)}
        >
          <div
            className="bg-white rounded-xl shadow-xl p-5 max-w-sm w-full mx-4"
            onClick={(e) => e.stopPropagation()}
          >
            <p className="text-[13px] text-gray-700 mb-4">Liberar o equipamento a partir de amanhã?</p>
            <div className="flex gap-2 justify-end">
              <button
                onClick={() => setLiberarPrompt(null)}
                className="px-3 py-1.5 text-[12px] text-gray-500 hover:bg-gray-50 rounded-lg"
              >
                Agora não
              </button>
              <button
                onClick={async () => {
                  await liberarApartirDeAmanha(liberarPrompt.prefixo, liberarPrompt.data);
                  recordChange(userLabel);
                  setLiberarPrompt(null);
                }}
                className="px-3 py-1.5 text-[12px] font-medium text-white bg-brand rounded-lg hover:opacity-90"
              >
                Sim, liberar
              </button>
            </div>
          </div>
        </div>
      )}

      {historyDrawer && (
        <EquipmentHistoryDrawer
          prefixo={historyDrawer.prefixo}
          descricao={historyDrawer.descricao}
          onClose={() => setHistoryDrawer(null)}
        />
      )}
    </div>
  );
}
