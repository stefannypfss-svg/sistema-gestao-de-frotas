/**
 * Resumo do histórico de `disponibilidade` por equipamento, pro indicador
 * "desde a obra".
 *
 * Ler meses de dias a cada abertura da tela estourava a cota do Firestore.
 * Aqui o histórico é lido UMA vez, sob demanda (botão "Atualizar histórico"),
 * e o resultado fica gravado em `disponibilidade_resumo/{prefixo}`:
 *
 *   total — dias com registro em [ini, ate)
 *   ok    — desses, os que contam a favor (EO/AO/UG + M que não desconta)
 *
 * Abrir a tela custa 1 leitura por equipamento (assinatura da coleção
 * pequena); o período corrente (>= `ate`) vem da assinatura normal de
 * `disponibilidade` e é somado em cima.
 *
 * O resumo vale enquanto `ate` for o início do período de medição corrente e
 * `ini` bater com a mobilização atual; fora disso, ou se um dia anterior a
 * `ate` foi editado (`desatualizado`), a tela mostra "—" e pede a atualização.
 */
import { collection, doc, getDocs, onSnapshot, query, setDoc, where } from 'firebase/firestore';
import { db, isFirebaseConfigured } from './firebase';
import { COLLECTIONS, disponibilidadeRepository } from './index';
import { DisponibilidadeRecord, EventoManutencao } from '../types';
import { construirInfoExclusao, diaMDeveDescontar } from '../domain/forecast';
import { contarLeituras, contarSnapshot } from '../lib/readCounter';

export interface ResumoObra {
  prefixo: string;
  /** Primeiro dia contado ('' = desde o 1º apontamento). */
  ini: string;
  /** Primeiro dia NÃO contado (início do período de medição corrente no momento do cálculo). */
  ate: string;
  total: number;
  ok: number;
  desatualizado?: boolean;
  atualizadoEm: string;
}

export const COLECAO_RESUMO = 'disponibilidade_resumo';

const CONCORRENCIA = 6;
const STATUS_OK = ['EO', 'AO', 'UG'];

/* ── Assinatura (compartilhada, encerrada no logout) ─────────────── */

let resumos = new Map<string, ResumoObra>();
let carregado = false;
let erro: string | null = null;
let unsubscribe: (() => void) | null = null;
const listeners = new Set<() => void>();
let snapshotAtual = { resumos, carregado, erro };

function publicar() {
  snapshotAtual = { resumos, carregado, erro };
  listeners.forEach((l) => l());
}

export function assinarResumos(cb: () => void): () => void {
  listeners.add(cb);
  if (!unsubscribe && isFirebaseConfigured) {
    unsubscribe = onSnapshot(
      collection(db, COLECAO_RESUMO),
      (snap) => {
        contarSnapshot('onSnapshot:disponibilidade_resumo', snap);
        const novo = new Map(resumos);
        snap.docChanges().forEach((c) => {
          if (c.type === 'removed') novo.delete(c.doc.id);
          else novo.set(c.doc.id, c.doc.data() as ResumoObra);
        });
        resumos = novo;
        carregado = true;
        erro = null;
        publicar();
      },
      (e) => {
        erro = e.message;
        carregado = true;
        publicar();
      },
    );
  } else if (!isFirebaseConfigured && !carregado) {
    carregado = true;
    publicar();
  }
  return () => listeners.delete(cb);
}

export const lerSnapshotResumos = () => snapshotAtual;

export function desconectarResumos(): void {
  unsubscribe?.();
  unsubscribe = null;
  resumos = new Map();
  carregado = false;
  erro = null;
  publicar();
}

/* ── Cálculo e gravação ──────────────────────────────────────────── */

async function lerHistorico(prefixo: string, ini: string, ate: string): Promise<DisponibilidadeRecord[]> {
  if (!isFirebaseConfigured) {
    return (await disponibilidadeRepository.list()).filter(
      (r) => r.prefixo === prefixo && r.data >= ini && r.data < ate,
    );
  }
  const snap = await getDocs(
    query(
      collection(db, COLLECTIONS.disponibilidade),
      where('prefixo', '==', prefixo),
      where('data', '>=', ini),
      where('data', '<', ate),
    ),
  );
  contarLeituras('getDocs:disponibilidade (atualizar resumo da obra)', snap.size);
  return snap.docs.map((d) => d.data() as DisponibilidadeRecord);
}

async function calcular(
  prefixo: string,
  ini: string,
  ate: string,
  eventos: EventoManutencao[],
): Promise<ResumoObra> {
  const dias = await lerHistorico(prefixo, ini, ate);
  const info = construirInfoExclusao(dias, eventos);
  let ok = 0;
  dias.forEach((r) => {
    if (STATUS_OK.includes(r.status)) {
      ok++;
    } else if (r.status === 'M') {
      const chave = `${r.prefixo}||${r.data}`;
      if (!diaMDeveDescontar(info.tipoEfetivoPorDia.get(chave) ?? null, info.diaBlocoPorDia.get(chave) ?? 1)) ok++;
    }
  });
  return { prefixo, ini, ate, total: dias.length, ok, atualizadoEm: new Date().toISOString() };
}

async function gravar(r: ResumoObra): Promise<void> {
  if (!isFirebaseConfigured) {
    resumos = new Map(resumos).set(r.prefixo, r);
    publicar();
    return;
  }
  await setDoc(doc(db, COLECAO_RESUMO, r.prefixo), r);
}

/**
 * Relê o histórico de cada pedido (custa 1 leitura por dia de cada
 * equipamento — por isso só roda quando o usuário pede) e regrava o resumo.
 */
export async function atualizarResumos(
  pedidos: { prefixo: string; ini: string }[],
  ate: string,
  eventos: EventoManutencao[],
  onProgresso?: (feitos: number, total: number) => void,
): Promise<void> {
  let proximo = 0;
  let feitos = 0;
  const trabalhador = async () => {
    while (proximo < pedidos.length) {
      const p = pedidos[proximo++];
      await gravar(await calcular(p.prefixo, p.ini, ate, eventos));
      onProgresso?.(++feitos, pedidos.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCORRENCIA, pedidos.length) }, trabalhador));
}

/** Um dia anterior a `ate` foi editado: o resumo daquele equipamento deixou de valer. */
export async function marcarResumoDesatualizado(prefixo: string): Promise<void> {
  const atual = resumos.get(prefixo);
  if (!atual || atual.desatualizado) return;
  await gravar({ ...atual, desatualizado: true });
}
