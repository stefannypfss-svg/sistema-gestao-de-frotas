import { Equipment } from '../types';

/** Status Geral que tira o equipamento das telas operacionais (o cadastro e o histórico continuam). */
export const STATUS_GERAL_VENDIDO = 'Vendido';

export const STATUS_GERAL_OPCOES = ['A disposição', 'A Venda', 'Uso interno', STATUS_GERAL_VENDIDO];

export const estaVendido = (e: Pick<Equipment, 'statusGeral'>) => e.statusGeral === STATUS_GERAL_VENDIDO;
