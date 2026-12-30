/**
 * Receita sem venda (repasse Unicive). O banco e um dublê em memoria.
 * Rodar com o tsx (nao e dependencia do Hub): node --import tsx --test src/lib/ca/semVenda.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { aplicarReceitasSemVenda, lerBloco, limparLinhasDeVenda, temLinhaDeVenda } from "./semVenda";

const REPASSE = "c36c4a87-f847-4675-9305-c63d08d493b8";
type Row = Record<string, any>;

/** So os metodos que o modulo usa; `then` executa, como no supabase-js. */
function banco(linhas: Row[], mapa: Row[] = [{ ca_tipo: "categoria", ca_id: REPASSE, ca_nome: "3.1 REPASSE MENSALIDADE", bu: "unicive", ignorar: false }]) {
  const t: Record<string, Row[]> = { ca_linha_receita: linhas, ca_mapa_receita: mapa };
  const from = (nome: string) => {
    const f: ((r: Row) => boolean)[] = [];
    let op = "select";
    let novos: Row[] = [];
    let faixa: [number, number] | null = null;
    const q: any = {
      select: () => q,
      delete: () => ((op = "delete"), q),
      upsert: (r: Row[]) => ((op = "upsert"), (novos = r), q),
      eq: (c: string, v: any) => (f.push((r) => r[c] === v), q),
      neq: (c: string, v: any) => (f.push((r) => r[c] !== v), q),
      gte: (c: string, v: any) => (f.push((r) => r[c] >= v), q),
      lte: (c: string, v: any) => (f.push((r) => r[c] <= v), q),
      in: (c: string, v: any[]) => (f.push((r) => v.includes(r[c])), q),
      order: () => q,
      range: (a: number, b: number) => ((faixa = [a, b]), q),
      then: (ok: any, ko: any) => {
        const casa = (r: Row) => f.every((x) => x(r));
        let data = t[nome].filter(casa);
        if (op === "delete") t[nome] = t[nome].filter((r) => !casa(r));
        if (op === "upsert") {
          const k = (r: Row) => `${r.ca_venda_id}|${r.ca_item_id}`;
          const chaves = new Set(novos.map(k));
          t[nome] = [...t[nome].filter((r) => !chaves.has(k(r))), ...novos];
        }
        if (faixa) data = data.slice(faixa[0], faixa[1] + 1);
        return Promise.resolve({ data, error: null }).then(ok, ko);
      },
    };
    return q;
  };
  return { db: { from } as any, ver: () => t.ca_linha_receita };
}

const nov = { ca_id: "nov", data: "2026-12-01", valor: 57219.22, categoria_ca_id: REPASSE, categoria_nome: "x" };
const dez = { ca_id: "dez", data: "2026-12-30", valor: 51493.96, categoria_ca_id: REPASSE, categoria_nome: "x" };
const bloco = (...linhas: Row[]) => ({ de: "2025-09-26", ate: "2027-04-29", linhas });
const venda = (id: string, cat: string, valor: number, data = "2026-12-10"): Row => ({
  ca_venda_id: id, ca_item_id: "i1", sale_date: data, valor, categoria_id: cat, origem: "vendedores", seller_id: "s1",
});
const soma = (rs: Row[], cat: string, mes = "2026-12") =>
  Math.round(rs.filter((r) => r.categoria_id === cat && r.sale_date.startsWith(mes)).reduce((a, r) => a + r.valor, 0) * 100) / 100;

test("entra na 3.1 como diretoria/unicive, sem vendedor; outras linhas intactas; reenviar nao duplica", async () => {
  const outras = [venda("v1", "matricula", 300), venda("v2", "turmas", 900)];
  const b = banco([...outras]);
  for (let i = 0; i < 3; i++) await aplicarReceitasSemVenda(b.db, bloco(nov, dez));
  assert.equal(soma(b.ver(), REPASSE), 108713.18);
  assert.equal(b.ver().length, 4);
  assert.deepEqual(b.ver().filter((r) => r.ca_item_id === "i1"), outras);
  const r = b.ver().find((x) => x.ca_venda_id === "recebivel:dez")!;
  assert.deepEqual([r.origem, r.seller_id, r.bu, r.sem_dono], ["diretoria", null, "unicive", false]);
});

test("apagado/estornado sai; valor e competencia alterados se corrigem", async () => {
  const b = banco([]);
  await aplicarReceitasSemVenda(b.db, bloco(nov, dez));
  await aplicarReceitasSemVenda(b.db, bloco({ ...nov, data: "2026-11-30" }, { ...dez, valor: 50000 }));
  assert.equal(soma(b.ver(), REPASSE), 50000);
  assert.equal(soma(b.ver(), REPASSE, "2026-11"), 57219.22);
  const r = await aplicarReceitasSemVenda(b.db, bloco());
  assert.equal(r!.removidas, 2);
  assert.equal(b.ver().length, 0);
});

test("mesmo repasse lancado a mao como venda conta uma vez so; apagada a venda, volta", async () => {
  const mao = venda("mao", REPASSE, 51494, "2026-12-15");
  const b = banco([mao]);
  const r = await aplicarReceitasSemVenda(b.db, bloco(nov, dez));
  assert.equal(r!.jaLancadas, 1);
  assert.equal(soma(b.ver(), REPASSE), 108713.22);
  // O recebivel ja estava gravado e a venda a mao chegou depois: ele sai.
  const c = banco([]);
  await aplicarReceitasSemVenda(c.db, bloco(dez));
  c.ver().push(mao);
  await aplicarReceitasSemVenda(c.db, bloco(dez));
  assert.equal(soma(c.ver(), REPASSE), 51494);
  await limparLinhasDeVenda(c.db, "2026-12-01", "2026-12-31");
  await aplicarReceitasSemVenda(c.db, bloco(dez));
  assert.equal(soma(c.ver(), REPASSE), 51493.96);
});

test("venda pequena na mesma categoria nao bloqueia o repasse", async () => {
  const b = banco([venda("v36", REPASSE, 36)]);
  await aplicarReceitasSemVenda(b.db, bloco(dez));
  assert.equal(soma(b.ver(), REPASSE), 51529.96);
});

test("bloco ausente ou malformado nao toca em nada (Jarvis antigo)", async () => {
  const b = banco([]);
  await aplicarReceitasSemVenda(b.db, bloco(dez));
  for (const ruim of [undefined, null, {}, { de: "x", ate: "y", linhas: [] }, bloco({ ...dez, valor: "abc" })]) {
    assert.equal(lerBloco(ruim), null);
    assert.equal(await aplicarReceitasSemVenda(b.db, ruim), null);
  }
  assert.equal(b.ver().length, 1);
});

test("a limpeza das vendas (a cada 15 min) preserva o repasse", async () => {
  const b = banco([venda("v1", "turmas", 10)]);
  await aplicarReceitasSemVenda(b.db, bloco(dez));
  await limparLinhasDeVenda(b.db, "2026-12-01", "2026-12-31");
  assert.deepEqual(b.ver().map((r) => r.ca_venda_id), ["recebivel:dez"]);
});

test("categoria fora da lista (livros) ou marcada ignorar nao entra", async () => {
  const b = banco([]);
  const r = await aplicarReceitasSemVenda(b.db, bloco({ ...dez, categoria_ca_id: "livros" }));
  assert.equal(r!.foraDaLista, 1);
  const c = banco([], [{ ca_tipo: "categoria", ca_id: REPASSE, ca_nome: "3.1 REPASSE", bu: null, ignorar: true }]);
  assert.equal((await aplicarReceitasSemVenda(c.db, bloco(dez)))!.ignoradas, 1);
  assert.equal(b.ver().length + c.ver().length, 0);
});

test("mes so com repasse nao conta como processado para os paineis de vendedor", () => {
  assert.equal(temLinhaDeVenda([]), false);
  assert.equal(temLinhaDeVenda([{ ca_item_id: "sem-venda" }]), false);
  assert.equal(temLinhaDeVenda([{ ca_item_id: "sem-venda" }, { ca_item_id: "i1" }]), true);
});
