/**
 * Histórico antigo de `disponibilidade`, resumido no servidor.
 *
 * O indicador "desde a obra" precisa de meses (ou anos) de dias por
 * equipamento. Ler todos esses documentos custa 1 leitura por dia; aqui, em
 * vez disso, o servidor CONTA os dias (`getCountFromServer` cobra ~1 leitura a
 * cada 1000 entradas de índice) e só os dias de manutenção (M) são lidos de
 * verdade — são os únicos cuja classificação (Avaria / Preventiva em carência
 * não descontam) depende do tipo do evento.
 *
 * Por equipamento, no intervalo `[ini, fim)`:
 *  · total   — dias com registro (count);
 *  · okFixo  — dias EO/AO/UG, que sempre contam a favor (count);
 *  · diasM   — documentos dos dias M, pra classificar com `diaMDeveDescontar`.
 *
 * Exige o índice composto (prefixo + status + data) — ver
 * `firestore.indexes.json`. Contagens sempre vão ao servidor (não usam o
 * cache local), então o resultado fica em memória pela sessão: só é refeito
 * quando alguém edita um dia antigo (`invalidarHistoricoObra`) ou ao recarregar.
 */
import { collection, getCountFromServer, getDocs, query, where } from 'firebase/firestore';
import { db, isFirebaseConfigured } from './firebase';
import { COLLECTIONS, disponibilidadeRepository } from './index';
import { DisponibilidadeRecord } from '../types';
import { contarLeituras } from '../lib/readCounter';

export interface ResumoHistorico {
  total: number;
  okFixo: number;
  diasM: DisponibilidadeRecord[];
}

export interface PedidoHistorico {
  prefixo: string;
  /** Primeiro dia (inclusive) — mobilização na obra atual, ou '' pra "desde o 1º apontamento". */
  ini: string;
}

const STATUS_FIXOS_OK = ['EO', 'AO', 'UG'];
/** Quantos equipamentos consultar ao mesmo tempo. */
const CONCORRENCIA = 6;

const cache = new Map<string, ResumoHistorico>();

const chaveDe = (p: PedidoHistorico, fim: string) => `${p.prefixo}|${p.ini}|${fim}`;

async function lerUm(prefixo: string, ini: string, fim: string): Promise<ResumoHistorico> {
  if (!isFirebaseConfigured) {
    const dias = (await disponibilidadeRepository.list()).filter(
      (r) => r.prefixo === prefixo && r.data >= ini && r.data < fim,
    );
    return {
      total: dias.length,
      okFixo: dias.filter((r) => STATUS_FIXOS_OK.includes(r.status)).length,
      diasM: dias.filter((r) => r.status === 'M'),
    };
  }

  const col = collection(db, COLLECTIONS.disponibilidade);
  const base = [where('prefixo', '==', prefixo), where('data', '>=', ini), where('data', '<', fim)];
  const [total, okFixo, diasM] = await Promise.all([
    getCountFromServer(query(col, ...base)),
    getCountFromServer(query(col, ...base, where('status', 'in', STATUS_FIXOS_OK))),
    getDocs(query(col, ...base, where('status', '==', 'M'))),
  ]);
  // Cada count cobra ~1 leitura (a cada 1000 entradas); os M são lidos um a um.
  contarLeituras('getCountFromServer:disponibilidade (histórico da obra)', 2);
  contarLeituras('getDocs:disponibilidade (histórico da obra, dias M)', diasM.size);
  return {
    total: total.data().count,
    okFixo: okFixo.data().count,
    diasM: diasM.docs.map((d) => d.data() as DisponibilidadeRecord),
  };
}

/**
 * Resumo de `[ini, fim)` pra cada pedido (`fim` exclusivo, igual pra todos).
 * Pedidos já resumidos nesta sessão saem do cache, sem tocar no banco.
 */
export async function lerHistoricoObra(
  pedidos: PedidoHistorico[],
  fim: string,
): Promise<Map<string, ResumoHistorico>> {
  const out = new Map<string, ResumoHistorico>();
  const faltam = pedidos.filter((p) => {
    const guardado = cache.get(chaveDe(p, fim));
    if (guardado) out.set(p.prefixo, guardado);
    return !guardado;
  });

  let proximo = 0;
  const trabalhador = async () => {
    while (proximo < faltam.length) {
      const p = faltam[proximo++];
      const resumo = await lerUm(p.prefixo, p.ini, fim);
      cache.set(chaveDe(p, fim), resumo);
      out.set(p.prefixo, resumo);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCORRENCIA, faltam.length) }, trabalhador));
  return out;
}

/** Descarta o resumo guardado de um equipamento (um dia antigo dele foi editado). */
export function invalidarHistoricoObra(prefixo: string): void {
  for (const chave of [...cache.keys()]) {
    if (chave.startsWith(`${prefixo}|`)) cache.delete(chave);
  }
}

/** Descarta tudo (logout). */
export function limparHistoricoObra(): void {
  cache.clear();
}
