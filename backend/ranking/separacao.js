// Aviso "Estoque baixo" apontado pela equipe no app de separacao
// (vesco-picking-pwa, Firebase Realtime Database "separacao-mkt").
//
// So LE (REST publico, a leitura desse banco e liberada pelas regras dele):
// o painel nunca grava la. Cada item da fila guarda sku, estoqueBaixo,
// estoqueBaixoPor e estoqueBaixoEm; quando a equipe desmarca, o campo some e o
// aviso sai daqui sozinho. Cache de 2 min. Nenhuma chamada ao Mercado Livre.

const BASE = process.env.SEPARACAO_FIREBASE_URL || "https://separacao-mkt-default-rtdb.firebaseio.com";
const RAIZ = process.env.SEPARACAO_FIREBASE_RAIZ || "vesco_picking";
const CACHE_MS = 2 * 60 * 1000;
const VALIDADE_MS = 14 * 24 * 3600e3; // aviso mais velho que isso e ignorado (esqueceram de desmarcar)

let cache = null;

const norm = (s) => String(s || "").trim().toUpperCase();

async function apontados() {
  if (cache && Date.now() - cache.em < CACHE_MS) return cache.dado;
  let dado;
  try {
    // $key sempre tem indice; pega os ultimos 3000 itens da fila e filtra aqui.
    const url = `${BASE}/${RAIZ}/fila.json?orderBy=%22$key%22&limitToLast=3000`;
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000), headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`Firebase respondeu ${res.status}`);
    const fila = (await res.json()) || {};
    const porSku = new Map();
    for (const item of Object.values(fila)) {
      if (!item || item.estoqueBaixo !== true || !item.sku) continue;
      const em = Number(item.estoqueBaixoEm) || 0;
      if (em && Date.now() - em > VALIDADE_MS) continue;
      const sku = norm(item.sku);
      const atual = porSku.get(sku);
      if (atual && atual.em >= em) continue;
      porSku.set(sku, {
        sku,
        alternativos: (Array.isArray(item.codigosAlternativos) ? item.codigosAlternativos : []).map(norm).filter(Boolean),
        descricao: String(item.descricao || ""),
        por: item.estoqueBaixoPor || "",
        em,
      });
    }
    dado = { ok: true, itens: [...porSku.values()], erro: null };
  } catch (err) {
    dado = { ok: false, itens: cache?.dado?.itens || [], erro: err.message };
  }
  cache = { em: Date.now(), dado };
  return dado;
}

module.exports = { apontados, norm };
