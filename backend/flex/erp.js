// Pedidos do ERP (Tiny) no mapa do Flex.
//
// O que entra: venda DIRETA (sem numero de pedido de marketplace) em
// situacao de "ainda vai ser entregue" (aprovado / preparando envio /
// faturado / pronto para envio). Pedido de ML, Shopee etc. ja vem pelas APIs
// deles; aqui so entra o que nao tem outro caminho.
//
// So LEITURA, pela API v2 do Tiny, com os tokens que o painel ja tem
// (TINY_CONTA_<n>_TOKEN, os mesmos da embalagem). Cuidado com a cota: o token
// e dividido com bipagem, separacao e recompra, entao:
//   - o espaco entre chamadas e o da embalagem (mesmo mapa por token);
//   - NAO ha timer: so atualiza quando alguem abre a tela e o dado tem mais
//     de ERP_TTL_MIN minutos (padrao 5) — e so no horario comercial;
//   - "bloqueada/excedido" -> a conta pausa 15 min e guarda o que ja tinha;
//   - o detalhe (endereco) de cada pedido e lido uma vez e guardado.
//
// Configuracao (tudo opcional):
//   ERP_DIAS=5                 janela de leitura, em dias corridos
//   ERP_SITUACOES=...          lista separada por virgula (padrao: so "em aberto")
//   ERP_MARCADORES=...         so pedidos com ALGUM destes marcadores, nome ou id (padrao: VENDAS ERP / 181672; vazio = sem filtro)
//   ERP_EXCLUIR_MARCADORES=... fora quem tiver algum destes (padrao: pickup, melhor envio)
//   ERP_CONTAS=...             so estas contas Tiny, parte do nome (padrao: comercio; vazio = todas)
//   ERP_MAX_PAGINAS=25         teto de paginas da pesquisa por conta
//   ERP_MAX_DETALHES=60        teto de pedidos abertos por atualizacao
//   ERP_TTL_MIN=5              minutos entre leituras do Tiny (a leitura por situacao custa ~1-2 chamadas)

const db = require("../db");
const { classificarZona } = require("./zonas");
const { contas: contasTiny, chamar, textoErros } = require("../tiny/embalagem");

const PAUSA_LIMITE_MS = 15 * 60 * 1000;

const semAcento = (s) =>
  String(s || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const lista = (valor, padrao) =>
  String(valor ?? padrao ?? "")
    .split(",")
    .map((s) => semAcento(s))
    .filter(Boolean);

function configuracao() {
  return {
    dias: Math.min(Number(process.env.ERP_DIAS) || 5, 30),
    diasSituacao: Math.min(Number(process.env.ERP_DIAS_SITUACAO) || 30, 90),
    situacoes: lista(process.env.ERP_SITUACOES, "em aberto"),
    // padrao do usuario: so a conta Comercio e so o marcador "VENDAS ERP" (id 181672);
    // a variavel vazia (ERP_MARCADORES=) desliga o filtro
    marcadores: lista(process.env.ERP_MARCADORES, "vendas erp,181672"),
    excluir: lista(process.env.ERP_EXCLUIR_MARCADORES, "pickup,melhor envio"),
    contas: lista(process.env.ERP_CONTAS, "comercio"),
    maxPaginas: Number(process.env.ERP_MAX_PAGINAS) || 25,
    maxDetalhes: Number(process.env.ERP_MAX_DETALHES) || 60,
    ttlMs: Math.max(2, Number(process.env.ERP_TTL_MIN) || 5) * 60_000,
  };
}

/* ---------------- armazenamento (mesma tabela da config do Flex) ---------------- */
async function lerErp() {
  const { rows } = await db.query("SELECT dados FROM flex_estado WHERE id = 'erp'");
  return rows[0]?.dados || null;
}
async function gravarErp(dados) {
  await db.query(
    `INSERT INTO flex_estado (id, dados, atualizado_em) VALUES ('erp', $1, now())
     ON CONFLICT (id) DO UPDATE SET dados = EXCLUDED.dados, atualizado_em = now()`,
    [dados]
  );
}

/* ---------------- leitura dos campos do Tiny ---------------- */
const dataISO = (br) => {
  const m = String(br || "").match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  return /^\d{4}-\d{2}-\d{2}/.test(String(br || "")) ? String(br).slice(0, 10) : "";
};
const dataBR = (ms) =>
  new Date(ms).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });

const texto = (v) => String(v ?? "").trim();
const so = (v) => texto(v).replace(/[^\d]/g, "");

// o Tiny devolve marcadores como [{ marcador: { id, descricao } }] (ou direto)
function marcadoresDe(p) {
  return []
    .concat(p?.marcadores || [])
    .map((m) => m?.marcador || m)
    .map((m) => ({ id: texto(m?.id), nome: texto(m?.descricao || m?.nome) }))
    .filter((m) => m.id || m.nome);
}

function combina(marcadores, termos) {
  return marcadores.some((m) => {
    const nome = semAcento(m.nome);
    return termos.some((t) => t === m.id || (nome && nome.includes(t)));
  });
}

/*  Endereco de entrega: o do campo "endereco_entrega" quando existe e esta
    preenchido (e o que o Tiny usa quando difere do cadastro); senao o do
    cliente. */
function enderecoDe(p) {
  const ent = p?.endereco_entrega || {};
  const cli = p?.cliente || {};
  const usa = texto(ent.endereco) ? ent : cli;
  return {
    rua: texto(usa.endereco),
    numero: texto(usa.numero),
    complemento: texto(usa.complemento),
    bairro: texto(usa.bairro),
    cep: so(usa.cep),
    cidade: texto(usa.cidade),
    uf: texto(usa.uf).toUpperCase(),
    de_entrega: usa === ent,
  };
}

function telefoneDe(p) {
  const ent = p?.endereco_entrega || {};
  const cli = p?.cliente || {};
  return so(ent.fone || ent.telefone || cli.fone || cli.celular || "");
}

function resumir(conta, lido, detalhe) {
  const d = detalhe || {};
  const marcadores = marcadoresDe(d);
  const endereco = enderecoDe(d);
  return {
    chave: `erp:${conta}:${lido.id}`,
    conta,
    id: texto(lido.id),
    numero: texto(lido.numero),
    cliente: texto(lido.nome || d.cliente?.nome || d.nome_cliente),
    data_pedido: dataISO(lido.data_pedido || d.data_pedido),
    data_prevista: dataISO(d.data_prevista || lido.data_prevista),
    situacao: texto(lido.situacao || d.situacao),
    valor: Number(lido.valor ?? d.total_pedido) || 0,
    endereco,
    // mesma regra de zona dos pedidos do ML (bairro/cidade); capital com bairro
    // desconhecido volta "Sem zona" e a tela decide pelo ponto no mapa
    zona: classificarZona({ cidade: endereco.cidade, bairro: endereco.bairro }),
    telefone: telefoneDe(d),
    obs: texto(d.obs),
    obs_interna: texto(d.obs_interna),
    pagamento: texto(d.forma_pagamento || d.meio_pagamento),
    condicao: texto(d.condicao_pagamento),
    frete: Number(d.valor_frete) || 0,
    forma_envio: texto(d.forma_envio || d.forma_frete),
    marcadores: marcadores.map((m) => m.nome || m.id),
    _marcadores: marcadores,
    // muda quando o Tiny muda o que importa: reabre o detalhe
    assinatura: [lido.situacao, lido.data_prevista].map(texto).join("|"),
  };
}

/* ---------------- atualizacao ---------------- */
const pausadoAte = new Map(); // nome da conta -> ms
const filtroDeSituacao = new Map(); // conta -> false quando o Tiny nao aceitou o filtro
const grafiaDaSituacao = new Map(); // conta -> { situacao: grafia que funcionou }
const motivoPausa = new Map(); // nome da conta -> mensagem ORIGINAL do Tiny
let rodando = false;
let ultimoErro = "";

// so o que o Tiny diz de cota/bloqueio; "limite" sozinho pegava erro de outra natureza
const limiteDaApi = (msg) => /bloquead|excedid|muitas requisi|limite de (acesso|requisi|chamada)/i.test(msg || "");

/*  Le as paginas de uma pesquisa e chama aoItem(pedido) em cada linha.
    Devolve { paginas, vazio }. Erro de cota vira excecao com a mensagem
    ORIGINAL do Tiny e pausa a conta. */
async function paginasDaPesquisa(c, params, cfg, relatorio, aoItem) {
  let paginas = 1;
  let vazio = false;
  for (let pagina = 1; pagina <= Math.min(paginas, cfg.maxPaginas); pagina++) {
    const r = await chamar(c.token, "pedidos.pesquisa.php", { ...params, pagina: String(pagina) });
    relatorio.chamadas++;
    if (r.status !== "OK") {
      const msg = textoErros(r);
      if (/n[aã]o retornou registros|nenhum registro/i.test(msg)) {
        vazio = pagina === 1;
        break;
      }
      if (limiteDaApi(msg)) {
        pausadoAte.set(c.nome, Date.now() + PAUSA_LIMITE_MS);
        motivoPausa.set(c.nome, msg);
        throw new Error(`limite da API do Tiny — pausado 15 min (${msg})`);
      }
      throw Object.assign(new Error(msg || `status ${r.status}`), { naoELimite: true });
    }
    paginas = Number(r.numero_paginas) || 1;
    for (const item of r.pedidos || []) {
      relatorio.lidos++;
      aoItem(item.pedido || item);
    }
  }
  return { paginas, vazio };
}

/*  O Tiny aceita o filtro "situacao" na pesquisa, mas nao tenho como
    garantir o texto exato que ele quer (rotulo da tela ou codigo com
    sublinhado). Tenta as grafias provaveis; so confia numa grafia se TODAS
    as linhas voltarem com a situacao pedida (filtro ignorado traz de tudo).
    Devolve null para cair no plano B. */
const SITUACOES_FORA = ["cancelado", "entregue", "enviado", "nao entregue", "dados incompletos"];

function grafiasDaSituacao(sit) {
  const especial = { "em aberto": "aberto", "pronto para envio": "pronto_envio" };
  const base = especial[sit] || sit.replace(/ /g, "_");
  const titulo = sit.charAt(0).toUpperCase() + sit.slice(1);
  return [...new Set([base, titulo, sit.replace(/ /g, "_")])];
}

async function candidatosPorSituacao(c, cfg, relatorio) {
  const params = {
    dataInicial: dataBR(Date.now() - cfg.diasSituacao * 86400000),
    dataFinal: dataBR(Date.now()),
  };
  const lembradas = grafiaDaSituacao.get(c.nome) || {};
  const todos = [];
  const idsVistos = new Set(); // mesmo pedido em duas situacoes = filtro ignorado
  for (const sit of cfg.situacoes) {
    const tentativas = lembradas[sit] ? [lembradas[sit]] : grafiasDaSituacao(sit);
    let resolvido = false;
    let vazioAceito = ""; // grafia que o Tiny aceitou mas sem nenhum pedido
    for (const grafia of tentativas) {
      const achados = [];
      let ruim = false;
      const vistas = new Set();
      let vazio = false;
      try {
        ({ vazio } = await paginasDaPesquisa(c, { ...params, situacao: grafia }, cfg, relatorio, (p) => {
          vistas.add(texto(p.situacao));
          achados.push(p);
        }));
        if (vistas.size > 1) ruim = true; // varias situacoes = o Tiny ignorou o filtro
        // situacao que nunca e entrega pendente: se veio, o filtro nao funcionou
        if ([...vistas].some((s) => SITUACOES_FORA.includes(semAcento(s)))) ruim = true;
        if (achados.some((p) => idsVistos.has(String(p.id)))) ruim = true;
        for (const s of vistas) relatorio.situacoes = [...new Set([...(relatorio.situacoes || []), s])];
      } catch (err) {
        if (!err.naoELimite) throw err; // cota: sobe e pausa
        continue; // grafia recusada: tenta a proxima
      }
      if (ruim) continue; // filtro ignorado ou outra situacao: nao confia
      if (vazio) {
        // sem registros: pode ser "nao ha pedido" ou grafia que o Tiny nao conhece;
        // tenta as outras e, se nenhuma trouxer pedido, aceita o vazio
        vazioAceito = vazioAceito || grafia;
        continue;
      }
      lembradas[sit] = grafia;
      achados.forEach((p) => idsVistos.add(String(p.id)));
      todos.push(...achados);
      resolvido = true;
      break;
    }
    if (!resolvido && vazioAceito) {
      lembradas[sit] = vazioAceito;
      resolvido = true;
    }
    if (!resolvido) {
      filtroDeSituacao.set(c.nome, false); // plano B daqui para frente
      relatorio.avisoFiltro = `o Tiny nao aceitou o filtro de situacao "${sit}"; lendo por data`;
      return null;
    }
  }
  grafiaDaSituacao.set(c.nome, lembradas);
  return todos;
}

async function lerContaTiny(c, cfg, anterior, relatorio) {
  // 1. pesquisa (so lista; sem detalhe). Preferencia: UMA consulta por situacao,
  //    que devolve so as dezenas de pedidos que interessam (e alcanca "em aberto"
  //    antigo, ate ERP_DIAS_SITUACAO dias). Se o Tiny nao aceitar o filtro,
  //    plano B: varrer a janela curta por data e filtrar aqui.
  const candidatos = [];
  const aceita = (p) => !texto(p.numero_ecommerce) && cfg.situacoes.includes(semAcento(p.situacao));
  const porSituacao = filtroDeSituacao.get(c.nome) !== false
    ? await candidatosPorSituacao(c, cfg, relatorio)
    : null;
  if (porSituacao) {
    // o proprio filtro ja garantiu a situacao: so tira marketplace
    candidatos.push(...porSituacao.filter((p) => !texto(p.numero_ecommerce)));
    relatorio.modo = "por situacao";
  } else {
    relatorio.modo = "por data";
    const params = { dataInicial: dataBR(Date.now() - cfg.dias * 86400000), dataFinal: dataBR(Date.now()) };
    const { paginas } = await paginasDaPesquisa(c, params, cfg, relatorio, (p) => {
      if (p.situacao) relatorio.situacoes = [...new Set([...(relatorio.situacoes || []), texto(p.situacao)])];
      if (aceita(p)) candidatos.push(p);
    });
    if (paginas > cfg.maxPaginas) relatorio.truncado = true;
  }
  relatorio.candidatos = candidatos.length;

  // 2. detalhe (endereco etc.): so do que e novo ou mudou
  const antes = new Map((anterior?.pedidos || []).map((p) => [p.chave, p]));
  const resultado = [];
  const ignorados = {}; // chave -> assinatura: aberto e descartado (ex.: Pickup), nao reabre
  const regra = JSON.stringify([cfg.marcadores, cfg.excluir]);
  const ignAntes = anterior?.regra === regra ? anterior?.ignorados || {} : {};
  let viuMarcadores = false;
  let abertos = 0;
  for (const lido of candidatos) {
    const chave = `erp:${c.nome}:${lido.id}`;
    const assinatura = [lido.situacao, lido.data_prevista].map(texto).join("|");
    if (ignAntes[chave] === assinatura) {
      ignorados[chave] = assinatura;
      continue;
    }
    let item = antes.get(chave);
    const velho = !item || item.assinatura !== assinatura || !item.endereco;
    if (velho) {
      if (abertos >= cfg.maxDetalhes) {
        relatorio.adiados = (relatorio.adiados || 0) + 1;
        continue; // fica para a proxima atualizacao
      }
      const r = await chamar(c.token, "pedido.obter.php", { id: String(lido.id) });
      relatorio.chamadas++;
      abertos++;
      if (r.status !== "OK") {
        const msg = textoErros(r);
        if (limiteDaApi(msg)) {
          pausadoAte.set(c.nome, Date.now() + PAUSA_LIMITE_MS);
          motivoPausa.set(c.nome, msg);
          throw new Error(`limite da API do Tiny — pausado 15 min (${msg})`);
        }
        relatorio.falhas = (relatorio.falhas || 0) + 1;
        continue;
      }
      item = resumir(c.nome, lido, r.pedido);
    }
    // marcadores: filtro por nome ou id, sobre o detalhe
    const ms = item._marcadores || [];
    if (ms.length) viuMarcadores = true;
    if (
      (cfg.marcadores.length && !combina(ms, cfg.marcadores)) ||
      (cfg.excluir.length && combina(ms, cfg.excluir))
    ) {
      ignorados[chave] = assinatura;
      continue;
    }
    resultado.push(item);
  }
  if (cfg.marcadores.length && candidatos.length && !resultado.length && !viuMarcadores) {
    // nenhum detalhe trouxe marcador: o filtro nao tem como funcionar
    relatorio.avisoMarcador = "o Tiny nao devolveu marcadores nos pedidos abertos; confira com /api/flex/erp/diagnostico";
  }
  relatorio.regra = regra;
  return { itens: resultado, ignorados, regra };
}

async function atualizar() {
  if (rodando) return;
  const cfg = configuracao();
  const contas = contasTiny().filter(
    (c) => !cfg.contas.length || cfg.contas.some((t) => semAcento(c.nome).includes(t))
  );
  if (!contas.length) return;

  rodando = true;
  try {
    const anterior = (await lerErp()) || {};
    const novo = {
      gerado_em: new Date().toISOString(),
      janela_dias: cfg.dias,
      pedidos: [],
      ignorados: {},
      regras: {},
      contas: {},
    };
    for (const c of contas) {
      const antes = {
        pedidos: (anterior.pedidos || []).filter((p) => p.conta === c.nome),
        ignorados: (anterior.ignorados || {})[c.nome] || {},
        regra: (anterior.regras || {})[c.nome],
      };
      const relatorio = { chamadas: 0, lidos: 0 };
      try {
        if ((pausadoAte.get(c.nome) || 0) > Date.now()) {
          const ate = new Date(pausadoAte.get(c.nome)).toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" });
          throw new Error(`pausado até ${ate} — o Tiny respondeu: ${motivoPausa.get(c.nome) || "limite"}`);
        }
        const { itens, ignorados, regra } = await lerContaTiny(c, cfg, antes, relatorio);
        novo.regras[c.nome] = regra;
        novo.pedidos.push(...itens);
        novo.ignorados[c.nome] = ignorados;
        novo.contas[c.nome] = { ok: true, ...relatorio, total: itens.length };
      } catch (err) {
        // conta com problema: mantem o que ja tinha (nao some do mapa)
        novo.pedidos.push(...antes.pedidos);
        novo.ignorados[c.nome] = antes.ignorados;
        novo.regras[c.nome] = antes.regra;
        novo.contas[c.nome] = {
          ok: false,
          ...relatorio,
          erro: String(err?.message || err),
          total: antes.pedidos.length,
          mantido: true,
        };
        ultimoErro = String(err?.message || err);
      }
    }
    // _marcadores e detalhe interno nao precisam ir para a tela, mas ficam
    // guardados (o filtro de marcador usa); a rota limpa na saida.
    await gravarErp(novo);
  } catch (err) {
    ultimoErro = String(err?.message || err);
    console.error("[flex/erp]", err);
  } finally {
    rodando = false;
  }
}

/* ---------------- saida para a tela ---------------- */
function horarioComercial() {
  const faixa = String(process.env.FLEX_HORARIO || "6-22");
  const [ini, fim] = faixa.split("-").map((n) => Number(n.trim()));
  if (!Number.isFinite(ini) || !Number.isFinite(fim)) return true;
  const hora = Number(
    new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", hour: "numeric", hour12: false }).format(
      new Date()
    )
  );
  return hora >= ini && hora < fim;
}

function limpoParaTela(p) {
  // eslint-disable-next-line no-unused-vars
  const { _marcadores, assinatura, ...resto } = p;
  return resto;
}

/*  Devolve o que esta guardado e, se esta velho, dispara a atualizacao em
    segundo plano (a tela repete a leitura sozinha). `forcar` ignora o
    horario e o TTL — e o botao "Atualizar ERP". */
async function estadoErp({ forcar = false } = {}) {
  const cfg = configuracao();
  const configuradas = contasTiny();
  if (!configuradas.length) {
    return { estado: "nao_configurado", mensagem: "Nenhuma conta do Tiny configurada (TINY_CONTA_1_TOKEN...).", pedidos: [] };
  }
  const dados = (await lerErp()) || null;
  const idade = dados?.gerado_em ? Date.now() - Date.parse(dados.gerado_em) : Infinity;
  const velho = idade > cfg.ttlMs;
  if (!rodando && (forcar || (velho && horarioComercial()))) {
    atualizar().catch((err) => console.error("[flex/erp]", err));
  }
  return {
    estado: rodando ? "atualizando" : dados ? "pronto" : "vazio",
    gerado_em: dados?.gerado_em || null,
    janela_dias: dados?.janela_dias || cfg.dias,
    contas: dados?.contas || {},
    erro: ultimoErro || undefined,
    pedidos: (dados?.pedidos || []).map(limpoParaTela),
  };
}

/*  Diagnostico: mostra, para um numero de pedido do Tiny, o que a API
    devolve (com CPF/e-mail mascarados) e por que ele entra ou nao no mapa.
    Existe para conferir o formato real dos dados sem adivinhar. */
function mascarar(obj) {
  return JSON.parse(
    JSON.stringify(obj, (k, v) =>
      /cpf|cnpj|email|e_mail|rg$|^ie$/i.test(k) && typeof v === "string" && v ? "***" : v
    )
  );
}

async function diagnosticar(numero) {
  const cfg = configuracao();
  const alvo = texto(numero);
  const saida = { config: { ...cfg, ttlMs: undefined }, contas: [] };
  for (const c of contasTiny()) {
    const item = { conta: c.nome };
    try {
      const r = await chamar(c.token, "pedidos.pesquisa.php", { numero: alvo });
      if (r.status !== "OK") {
        item.pesquisa = textoErros(r) || `status ${r.status}`;
        saida.contas.push(item);
        continue;
      }
      const lido = (r.pedidos || []).map((x) => x.pedido || x)[0];
      if (!lido) {
        item.pesquisa = "nao encontrado";
        saida.contas.push(item);
        continue;
      }
      item.lista = mascarar(lido);
      const d = await chamar(c.token, "pedido.obter.php", { id: String(lido.id) });
      if (d.status !== "OK") {
        item.detalhe = textoErros(d) || `status ${d.status}`;
        saida.contas.push(item);
        continue;
      }
      item.detalhe = mascarar(d.pedido);
      const resumo = resumir(c.nome, lido, d.pedido);
      const motivos = [];
      if (texto(lido.numero_ecommerce)) motivos.push("tem numero de pedido de marketplace (vem pela API do canal)");
      if (!cfg.situacoes.includes(semAcento(lido.situacao))) motivos.push(`situacao "${lido.situacao}" fora da lista`);
      if (cfg.marcadores.length && !combina(resumo._marcadores, cfg.marcadores)) motivos.push("nao tem nenhum marcador exigido");
      if (cfg.excluir.length && combina(resumo._marcadores, cfg.excluir)) motivos.push("tem marcador excluido");
      if (!resumo.endereco.rua) motivos.push("sem endereco de entrega");
      item.entra_no_mapa = motivos.length === 0;
      item.motivos = motivos;
      item.resumo = limpoParaTela(resumo);
    } catch (err) {
      item.erro = String(err?.message || err);
    }
    saida.contas.push(item);
  }
  return saida;
}

module.exports = { estadoErp, atualizar, diagnosticar, configuracao, resumir, enderecoDe, marcadoresDe };
