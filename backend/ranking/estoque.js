// Risco de faltar estoque (pedido do usuario, 30/11): cruza as vendas dos
// ultimos 30 dias (ranking_vendas, Shopee + Mercado Livre) com o estoque do
// TINY (o ERP do usuario), pelo SKU.
//
// Mercado Livre: NAO faz nenhuma chamada nova. As vendas ja vinham da API do app
// e o estoque vem do Tiny — nada de /items (bloqueado pelo ML) nem de pagina.
//
// Tiny: por SKU vendido, 1 pesquisa (produtos.pesquisa) + 1 leitura de saldo
// (produto.obter.estoque) por conta; guarda em tiny_estoque e so refaz depois
// de 6 h. Ritmo lento e dividido com a leitura de separacao (mesmo espacamento
// por token, ver chamar() em tiny/embalagem.js). Pausa 15 min se o Tiny pedir calma.
// Interruptor: RANKING_ESTOQUE=off.

const db = require("../db");
const tiny = require("../tiny/embalagem");
const separacao = require("./separacao");

const REFRESH_MS = 6 * 3600e3; // SKU achado: confere de novo depois de 6 h
const NAO_ACHADO_MS = 24 * 3600e3; // SKU que o Tiny nao tem: tenta de novo em 24 h
const POR_CICLO = 4; // SKUs por conta por ciclo (1 min)
const PAUSA_MS = 15 * 60e3;

const pausadoAte = new Map(); // conta -> ms
let timer = null;
let pronto = false;

async function garantirTabela() {
  if (pronto) return;
  await db.query(
    `CREATE TABLE IF NOT EXISTS tiny_estoque (
       sku TEXT NOT NULL,
       conta TEXT NOT NULL,
       produto_id TEXT,
       saldo NUMERIC,
       reservado NUMERIC,
       achado BOOLEAN NOT NULL DEFAULT false,
       atualizado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
       PRIMARY KEY (sku, conta)
     )`
  );
  pronto = true;
}

const num = (v) => {
  const n = Number(String(v ?? "").replace(",", "."));
  return Number.isFinite(n) ? n : 0;
};
const norm = (s) => String(s || "").trim().toUpperCase();

// SKUs vendidos nos ultimos 30 dias, do que mais vende para o que menos vende.
async function skusVendidos() {
  const { rows } = await db.query(
    `SELECT sku,
            sum(qtd)::int AS vendas,
            sum(qtd) FILTER (WHERE canal = 'ml')::int AS ml,
            sum(qtd) FILTER (WHERE canal = 'shopee')::int AS shopee,
            (array_agg(titulo ORDER BY dia DESC))[1] AS titulo
       FROM ranking_vendas
      WHERE dia >= (now() AT TIME ZONE 'America/Sao_Paulo')::date - 29 AND COALESCE(sku, '') <> ''
      GROUP BY sku
      ORDER BY vendas DESC`
  );
  return rows;
}

async function consultarSku(conta, sku) {
  const pesq = await tiny.chamar(conta.token, "produtos.pesquisa.php", { pesquisa: sku });
  if (pesq.status !== "OK") {
    const msg = tiny.textoErros(pesq);
    if (/bloquead|excedid|limite/i.test(msg)) throw Object.assign(new Error(msg), { limite: true });
    return { achado: false }; // "nao retornou registros" etc.
  }
  const lista = (pesq.produtos || []).map((x) => x.produto || x);
  const achado = lista.find((p) => norm(p.codigo) === norm(sku));
  if (!achado) return { achado: false };
  const est = await tiny.chamar(conta.token, "produto.obter.estoque.php", { id: String(achado.id) });
  if (est.status !== "OK") {
    const msg = tiny.textoErros(est);
    if (/bloquead|excedid|limite/i.test(msg)) throw Object.assign(new Error(msg), { limite: true });
    return { achado: false };
  }
  const p = est.produto || {};
  return { achado: true, produtoId: String(achado.id), saldo: num(p.saldo), reservado: num(p.saldoReservado) };
}

async function ciclo() {
  if (process.env.RANKING_ESTOQUE === "off" || !tiny.configurado()) return;
  await garantirTabela();
  const skus = await skusVendidos();
  if (!skus.length) return;
  for (const conta of tiny.contas()) {
    if ((pausadoAte.get(conta.nome) || 0) > Date.now()) continue;
    const { rows: feitos } = await db.query("SELECT sku, achado, extract(epoch FROM atualizado_em) * 1000 AS em FROM tiny_estoque WHERE conta = $1", [conta.nome]);
    const mapa = new Map(feitos.map((r) => [r.sku, r]));
    const agora = Date.now();
    const pendentes = skus
      .filter((s) => {
        const f = mapa.get(s.sku);
        return !f || agora - Number(f.em) > (f.achado ? REFRESH_MS : NAO_ACHADO_MS);
      })
      .slice(0, POR_CICLO);
    for (const s of pendentes) {
      try {
        const r = await consultarSku(conta, s.sku);
        await db.query(
          `INSERT INTO tiny_estoque (sku, conta, produto_id, saldo, reservado, achado, atualizado_em)
           VALUES ($1,$2,$3,$4,$5,$6, now())
           ON CONFLICT (sku, conta) DO UPDATE SET produto_id = EXCLUDED.produto_id, saldo = EXCLUDED.saldo,
             reservado = EXCLUDED.reservado, achado = EXCLUDED.achado, atualizado_em = now()`,
          [s.sku, conta.nome, r.produtoId || null, r.achado ? r.saldo : null, r.achado ? r.reservado : null, r.achado]
        );
      } catch (err) {
        console.error(`[estoque] ${conta.nome} ${s.sku}:`, err.message);
        if (err.limite) {
          pausadoAte.set(conta.nome, Date.now() + PAUSA_MS);
          break;
        }
      }
    }
  }
}

// dias = avisar quando o estoque dura menos que isso; alvo = para quantos dias comprar.
async function risco({ dias = 15, alvo = 30 } = {}) {
  await garantirTabela();
  const D = Math.min(Math.max(Number(dias) || 15, 1), 180);
  const A = Math.min(Math.max(Number(alvo) || 30, D), 365);
  const [skus, { rows: est }] = await Promise.all([skusVendidos(), db.query("SELECT sku, conta, saldo, reservado, achado FROM tiny_estoque")]);
  const porSku = new Map();
  for (const e of est) {
    if (!porSku.has(e.sku)) porSku.set(e.sku, []);
    porSku.get(e.sku).push(e);
  }
  const itens = [];
  const semTiny = [];
  let consultados = 0;
  for (const s of skus) {
    const linhas = porSku.get(s.sku) || [];
    if (linhas.length) consultados++;
    const achados = linhas.filter((l) => l.achado);
    if (!achados.length) {
      if (linhas.length) semTiny.push({ sku: s.sku, titulo: s.titulo, vendas: s.vendas });
      continue;
    }
    const estoque = achados.reduce((t, l) => t + num(l.saldo), 0);
    const media = s.vendas / 30;
    const diasEstoque = media > 0 ? estoque / media : null;
    if (diasEstoque == null || diasEstoque >= D) continue;
    itens.push({
      sku: s.sku,
      titulo: s.titulo || s.sku,
      vendas30: s.vendas,
      ml: s.ml || 0,
      shopee: s.shopee || 0,
      mediaDia: Math.round(media * 100) / 100,
      estoque: Math.round(estoque * 100) / 100,
      diasEstoque: Math.round(diasEstoque * 10) / 10,
      comprar: Math.max(0, Math.ceil(media * A - estoque)),
      contas: achados.map((l) => ({ conta: l.conta, saldo: num(l.saldo), reservado: num(l.reservado) })),
    });
  }
  // Avisos "Estoque baixo" da equipe de separacao (ver separacao.js).
  const ap = await separacao.apontados();
  const nSku = separacao.norm;
  const porChave = new Map(itens.map((i) => [nSku(i.sku), i]));
  const vendidos = new Map(skus.map((s) => [nSku(s.sku), s]));
  const apontadosSemVenda = [];
  for (const a of ap.itens) {
    const chaves = [a.sku, ...a.alternativos];
    const marca = { por: a.por, em: a.em };
    const jaNaLista = chaves.map((c) => porChave.get(c)).find(Boolean);
    if (jaNaLista) {
      jaNaLista.apontado = marca;
      continue;
    }
    const venda = chaves.map((c) => vendidos.get(c)).find(Boolean);
    if (!venda) {
      apontadosSemVenda.push({ sku: a.sku, descricao: a.descricao, ...marca });
      continue;
    }
    // Apontado pela equipe, mesmo com estoque aparente no Tiny (ou sem Tiny): entra na lista.
    const linhas = (porSku.get(venda.sku) || []).filter((l) => l.achado);
    const estoque = linhas.reduce((t, l) => t + num(l.saldo), 0);
    const media = venda.vendas / 30;
    const novo = {
      sku: venda.sku,
      titulo: venda.titulo || venda.sku,
      vendas30: venda.vendas,
      ml: venda.ml || 0,
      shopee: venda.shopee || 0,
      mediaDia: Math.round(media * 100) / 100,
      estoque: linhas.length ? Math.round(estoque * 100) / 100 : null,
      diasEstoque: linhas.length && media > 0 ? Math.round((estoque / media) * 10) / 10 : null,
      comprar: linhas.length ? Math.max(0, Math.ceil(media * A - estoque)) : null,
      contas: linhas.map((l) => ({ conta: l.conta, saldo: num(l.saldo), reservado: num(l.reservado) })),
      apontado: marca,
      soApontado: true,
    };
    itens.push(novo);
    porChave.set(nSku(novo.sku), novo);
  }
  itens.sort((a, b) => (b.apontado ? 1 : 0) - (a.apontado ? 1 : 0) || (a.diasEstoque ?? 1e9) - (b.diasEstoque ?? 1e9) || b.vendas30 - a.vendas30);
  return {
    separacao: { ok: ap.ok, erro: ap.erro, apontados: ap.itens.length, semVenda: apontadosSemVenda.slice(0, 30) },
    parametros: { dias: D, alvo: A },
    configurado: tiny.configurado(),
    progresso: { total: skus.length, consultados },
    pausas: [...pausadoAte].filter(([, ate]) => ate > Date.now()).map(([conta, ate]) => ({ conta, ate })),
    itens: itens.slice(0, 300),
    semTiny: semTiny.slice(0, 40),
  };
}

function iniciar() {
  if (timer) return;
  if (process.env.RANKING_ESTOQUE === "off") return;
  setTimeout(() => ciclo().catch((e) => console.error("[estoque]", e.message)), 90_000);
  timer = setInterval(() => ciclo().catch((e) => console.error("[estoque]", e.message)), 60_000);
}

module.exports = { iniciar, risco, ciclo };
