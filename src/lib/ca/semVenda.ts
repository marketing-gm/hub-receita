import type { supabaseAdmin } from "@/lib/supabase";

import { palpitarCategoria } from "./sugestao";

/**
 * RECEITA DO CONTA AZUL QUE NAO E VENDA — hoje, o repasse de mensalidade da Unicive.
 *
 * ## O buraco
 *
 * Toda linha da Gestao a Vista nasce de uma VENDA do Conta Azul (`ca_vendas` +
 * itens -> `normalizarJanela` -> `ca_linha_receita`). O repasse mensal da
 * Unicive e um lancamento financeiro avulso (contas a receber, sem venda): nao
 * tem item, entao nunca virava linha, e a "3.1 REPASSE MENSALIDADE" aparecia so
 * com a meta e R$ 0 de realizado, com o dinheiro ja recebido no Conta Azul.
 *
 * ## Como entra
 *
 * O Jarvis manda, junto do espelho das vendas, um bloco OPCIONAL
 * `receitas_sem_venda: { de, ate, linhas }` com os recebiveis RECEBIDOS que nao
 * tem venda por tras. Cada um vira UMA linha em `ca_linha_receita`:
 *
 *   ca_venda_id = "recebivel:<id do recebivel>"   ca_item_id = "sem-venda"
 *
 * - Nao duplica: a chave e o proprio recebivel; reenviar regrava a mesma linha.
 * - Nao soma com venda: o Jarvis so manda recebivel SEM venda, e a chave nunca
 *   coincide com a de um item de venda.
 * - Nao soma com lancamento a mao: se alguem lancar o mesmo repasse como VENDA
 *   (mesma categoria, mesmo mes, mesmo valor com folga de R$ 1), vale a venda e o
 *   recebivel fica de fora (`jaLancadas`). Apagada a venda, ele volta sozinho.
 * - Some sozinha: a janela do bloco e reconciliada a cada envio. Linha que nao
 *   veio (apagada, estornada, mudou de categoria ou de competencia no Conta
 *   Azul) e removida; a que mudou de data ou valor e regravada no lugar.
 * - Bloco ausente ou malformado: nada e tocado (Jarvis antigo continua valendo).
 * - Nao e venda de ninguem: `origem = "diretoria"` e `seller_id = null`. Metas de
 *   vendedor, ranking e comissao leem so `vendedores`/`direto`.
 *
 * ## Lista fechada de categorias
 *
 * So entra a categoria listada abaixo. E de proposito: de 2024 a ago/2025 o
 * Conta Azul tem ~2.500 lancamentos avulsos por produto, e abrir para "toda
 * receita sem venda" mudaria o historico de varias linhas de uma vez. Outra
 * categoria (ex.: repasse de livros da editora) entra acrescentando o id aqui.
 */
export const ITEM_SEM_VENDA = "sem-venda";
export const PREFIXO_RECEBIVEL = "recebivel:";

export const CATEGORIAS_SEM_VENDA: ReadonlySet<string> = new Set([
  "c36c4a87-f847-4675-9305-c63d08d493b8", // 3.1 REPASSE MENSALIDADE UNICIVE
]);

/** Folga (R$) para reconhecer o mesmo repasse lancado a mao com o valor arredondado. */
const FOLGA_VALOR = 1;

/**
 * O mes tem linha de VENDA? Os paineis de vendedor/BU so leem `ca_linha_receita`
 * quando o mes foi processado; um repasse sozinho num mes antigo nao pode contar
 * como "processado" (trocaria a fonte e zeraria os vendedores daquele mes).
 */
export function temLinhaDeVenda(linhas: readonly { ca_item_id: string }[]): boolean {
  return linhas.some((l) => l.ca_item_id !== ITEM_SEM_VENDA);
}

type Db = Pick<typeof supabaseAdmin, "from">;

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const BUS = new Set(["cppem", "unicive", "colegio_cppem"]);

export interface LinhaSemVenda {
  ca_id: string;
  data: string;
  valor: number;
  categoria_ca_id: string;
  categoria_nome: string | null;
}
export interface BlocoSemVenda {
  de: string;
  ate: string;
  linhas: LinhaSemVenda[];
}
export interface ResultadoSemVenda {
  recebidas: number;
  gravadas: number;
  /** Estavam no Hub e nao vieram mais: apagadas/estornadas/reclassificadas no Conta Azul. */
  removidas: number;
  /** Categoria fora de `CATEGORIAS_SEM_VENDA` (ou data fora da janela do bloco). */
  foraDaLista: number;
  /** Categoria marcada "ignorar" na Classificacao do Hub. */
  ignoradas: number;
  /** Ja estavam no Hub como venda (mesma categoria, mes e valor): nao somam de novo. */
  jaLancadas: number;
}

/**
 * Valida o bloco. `null` = ausente ou malformado -> quem chama NAO toca em nada.
 * Uma linha torta invalida o bloco inteiro: descartar so ela faria a linha boa
 * que ja estava no Hub ser removida como "nao veio".
 */
export function lerBloco(raw: unknown): BlocoSemVenda | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  const { de, ate } = b;
  if (typeof de !== "string" || typeof ate !== "string" || !ISO.test(de) || !ISO.test(ate) || de > ate) return null;
  if (!Array.isArray(b.linhas)) return null;
  const linhas: LinhaSemVenda[] = [];
  for (const x of b.linhas as Record<string, unknown>[]) {
    if (!x || typeof x !== "object") return null;
    const valor = Number(x.valor);
    if (
      typeof x.ca_id !== "string" ||
      !x.ca_id ||
      typeof x.data !== "string" ||
      !ISO.test(x.data) ||
      typeof x.categoria_ca_id !== "string" ||
      !x.categoria_ca_id ||
      !Number.isFinite(valor)
    ) {
      return null;
    }
    linhas.push({
      ca_id: x.ca_id,
      data: x.data,
      valor,
      categoria_ca_id: x.categoria_ca_id,
      categoria_nome: typeof x.categoria_nome === "string" && x.categoria_nome ? x.categoria_nome : null,
    });
  }
  return { de, ate, linhas };
}

/**
 * Apaga da janela as linhas que vieram de VENDA, preservando as "sem venda".
 * E o delete que `normalizarJanela` faz antes de regravar: sem o filtro, cada
 * sincronizacao de vendas (15 min) apagaria o repasse da janela.
 */
export function limparLinhasDeVenda(db: Db, de: string, ate: string) {
  return db
    .from("ca_linha_receita")
    .delete()
    .gte("sale_date", de)
    .lte("sale_date", ate)
    .neq("ca_item_id", ITEM_SEM_VENDA);
}

/** Total de cada VENDA ja gravada nestas categorias, por `categoria|AAAA-MM`. */
async function vendasPorCategoriaMes(db: Db, cats: string[], bloco: BlocoSemVenda): Promise<Map<string, number[]>> {
  const porVenda = new Map<string, { grupo: string; valor: number }>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db
      .from("ca_linha_receita")
      .select("ca_venda_id, categoria_id, sale_date, valor")
      .in("categoria_id", cats)
      .neq("ca_item_id", ITEM_SEM_VENDA)
      // Meses inteiros: a venda a mao pode estar em qualquer dia do mes do recebivel.
      .gte("sale_date", `${bloco.de.slice(0, 7)}-01`)
      .order("ca_venda_id", { ascending: true })
      .order("ca_item_id", { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(`ler vendas da categoria: ${error.message}`);
    const lote = (data ?? []) as { ca_venda_id: string; categoria_id: string; sale_date: string; valor: number | string }[];
    for (const v of lote) {
      const grupo = `${v.categoria_id}|${v.sale_date.slice(0, 7)}`;
      const k = `${v.ca_venda_id}|${grupo}`;
      const a = porVenda.get(k) ?? { grupo, valor: 0 };
      a.valor += Number(v.valor ?? 0);
      porVenda.set(k, a);
    }
    if (lote.length < 1000) break;
  }
  const out = new Map<string, number[]>();
  for (const { grupo, valor } of porVenda.values()) out.set(grupo, [...(out.get(grupo) ?? []), valor]);
  return out;
}

/** Grava o bloco e reconcilia a janela dele. `null` = bloco ausente/invalido, nada tocado. */
export async function aplicarReceitasSemVenda(db: Db, raw: unknown): Promise<ResultadoSemVenda | null> {
  const bloco = lerBloco(raw);
  if (!bloco) return null;
  const r: ResultadoSemVenda = { recebidas: bloco.linhas.length, gravadas: 0, removidas: 0, foraDaLista: 0, ignoradas: 0, jaLancadas: 0 };

  const aceitas = bloco.linhas.filter(
    (l) => CATEGORIAS_SEM_VENDA.has(l.categoria_ca_id) && l.data >= bloco.de && l.data <= bloco.ate && l.valor > 0,
  );
  r.foraDaLista = bloco.linhas.length - aceitas.length;

  // Nome, BU e "ignorar" saem da classificacao do Hub, como nas linhas de venda.
  const mapa = new Map<string, { nome: string | null; bu: string | null; ignorar: boolean }>();
  const cats = [...new Set(aceitas.map((l) => l.categoria_ca_id))];
  if (cats.length) {
    const { data, error } = await db
      .from("ca_mapa_receita")
      .select("ca_id, ca_nome, bu, ignorar")
      .eq("ca_tipo", "categoria")
      .in("ca_id", cats);
    if (error) throw new Error(`ca_mapa_receita: ${error.message}`);
    for (const m of (data ?? []) as { ca_id: string; ca_nome: string | null; bu: string | null; ignorar: boolean | null }[]) {
      mapa.set(m.ca_id, { nome: m.ca_nome, bu: m.bu, ignorar: !!m.ignorar });
    }
  }

  const vendasIguais = cats.length ? await vendasPorCategoriaMes(db, cats, bloco) : new Map<string, number[]>();

  const porChave = new Map<string, Record<string, unknown>>();
  for (const l of aceitas) {
    const m = mapa.get(l.categoria_ca_id);
    const nome = m?.nome || l.categoria_nome || `Categoria ${l.categoria_ca_id.slice(0, 8)}`;
    const palpite = !m?.bu && !m?.ignorar ? palpitarCategoria(nome) : null;
    if (m?.ignorar || palpite?.ignorar) {
      r.ignoradas++;
      continue;
    }
    // Cada venda cobre no maximo UM recebivel (sai da lista ao casar).
    const vendas = vendasIguais.get(`${l.categoria_ca_id}|${l.data.slice(0, 7)}`) ?? [];
    const igual = vendas.findIndex((v) => Math.abs(v - l.valor) <= FOLGA_VALOR);
    if (igual >= 0) {
      vendas.splice(igual, 1);
      r.jaLancadas++;
      continue;
    }
    const bu = m?.bu || palpite?.bu || null;
    const chave = `${PREFIXO_RECEBIVEL}${l.ca_id}`;
    porChave.set(chave, {
      ca_venda_id: chave,
      ca_item_id: ITEM_SEM_VENDA,
      sale_date: l.data,
      valor: Math.round(l.valor * 100) / 100,
      quantidade: 1,
      categoria_id: l.categoria_ca_id,
      categoria_nome: nome,
      bu: bu && BUS.has(bu) ? bu : null,
      origem: "diretoria",
      seller_id: null,
      sem_dono: false,
    });
  }

  // Grava ANTES de remover: a tela nunca enxerga a janela vazia no meio.
  const linhas = [...porChave.values()];
  for (let i = 0; i < linhas.length; i += 500) {
    const { error } = await db
      .from("ca_linha_receita")
      .upsert(linhas.slice(i, i + 500), { onConflict: "ca_venda_id,ca_item_id" });
    if (error) throw new Error(`gravar receita sem venda: ${error.message}`);
  }
  r.gravadas = linhas.length;

  // O que esta no Hub nesta janela e nao veio mais.
  const sobrando: string[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db
      .from("ca_linha_receita")
      .select("ca_venda_id")
      .eq("ca_item_id", ITEM_SEM_VENDA)
      .gte("sale_date", bloco.de)
      .lte("sale_date", bloco.ate)
      .order("ca_venda_id", { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(`ler receita sem venda: ${error.message}`);
    const lote = (data ?? []) as { ca_venda_id: string }[];
    for (const e of lote) if (!porChave.has(e.ca_venda_id)) sobrando.push(e.ca_venda_id);
    if (lote.length < 1000) break;
  }
  for (let i = 0; i < sobrando.length; i += 200) {
    const { error } = await db
      .from("ca_linha_receita")
      .delete()
      .eq("ca_item_id", ITEM_SEM_VENDA)
      .in("ca_venda_id", sobrando.slice(i, i + 200));
    if (error) throw new Error(`remover receita sem venda: ${error.message}`);
  }
  r.removidas = sobrando.length;
  return r;
}
