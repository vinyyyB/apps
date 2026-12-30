/* Guarda-dados — serve vários apps e várias pessoas no mesmo Worker.
 *
 * Endereço:  https://SEU-WORKER.workers.dev/<app>
 *   /caderneta   /financas   /treino ...  (raiz = app "padrao")
 *
 * A caixa no KV é <codigo>:<app>, então:
 *   - dois apps da mesma pessoa não se misturam
 *   - duas pessoas no mesmo app não se enxergam
 *
 * HISTÓRICO: antes de qualquer PUT sobrescrever o valor atual, a versão
 * anterior é guardada. Ficam as últimas 8. Isso é o que permite desfazer
 * uma sincronia que apagou algo por engano (ex: um aparelho zerado
 * mandando dado vazio por cima do que já existia).
 *
 *   GET  /<app>/historico            -> lista {ts, tamanho} das últimas versões
 *   GET  /<app>/historico/<ts>       -> o conteúdo daquela versão
 *
 * Configuração (uma vez só, serve pra todos os apps):
 *   KV namespace  binding DADOS    → namespace controle_faltas
 *   Secret        nome    CODIGOS  → códigos separados por vírgula
 *
 * App novo não precisa de nada aqui: é só usar outro nome no caminho.
 *
 * BANCO (opcional, Open Finance pelo Meu Pluggy):
 *   GET /<app>/banco?desde=AAAA-MM-DD        -> transações a partir da data
 *   GET /<app>/banco?criadasDesde=<ISO>      -> só as que chegaram depois
 *   GET /<app>/banco/atualizar               -> pede pra Pluggy buscar no banco agora
 *                                               (sozinha ela só busca 1x por dia; máx 1x/h por conexão)
 *   Secrets: PLUGGY_CLIENT_ID, PLUGGY_CLIENT_SECRET,
 *            PLUGGY_ITEMS  (ids das conexões, separados por vírgula)
 *            PLUGGY_CODIGO (só esse código de sincronia enxerga o banco)
 */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,PUT,OPTIONS',
  'Access-Control-Allow-Headers': 'content-type,x-codigo',
  'Access-Control-Max-Age': '86400'
};

const LIMITE = 2 * 1024 * 1024;
const HISTORICO_MAX = 20;

/* Compara ignorando o carimbo de hora: reenvio do mesmo conteúdo não deve
   ocupar espaço no histórico, senão umas poucas sincronias seguidas apagam
   todas as versões antigas — justo as que interessam numa recuperação. */
function conteudoIgual(a, b) {
  try {
    const x = JSON.parse(a), y = JSON.parse(b);
    if (x && y && x._v === 1 && y._v === 1)
      return JSON.stringify(x.dados) === JSON.stringify(y.dados);
  } catch (e) {}
  return false;
}

const resposta = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS, 'content-type': 'application/json; charset=utf-8' }
  });

async function guardaHistorico(env, base, valorAntigo, valorNovo) {
  if (!valorAntigo) return;                    // nada a preservar na primeira gravação
  if (valorAntigo === valorNovo) return;       // nada mudou, não gasta um espaço
  if (conteudoIgual(valorAntigo, valorNovo)) return;  // só o carimbo de hora mudou
  const idxKey = base + ':hist';
  let idx = [];
  try { idx = JSON.parse((await env.DADOS.get(idxKey)) || '[]'); } catch (e) { idx = []; }

  const ts = Date.now();
  await env.DADOS.put(`${base}:hist:${ts}`, valorAntigo);
  idx.unshift(ts);

  const excesso = idx.splice(HISTORICO_MAX);
  for (const velho of excesso) {
    await env.DADOS.delete(`${base}:hist:${velho}`);
  }
  await env.DADOS.put(idxKey, JSON.stringify(idx));
}

const PLUGGY = 'https://api.pluggy.ai';

async function chavePluggy(env) {
  const guardada = await env.DADOS.get('_pluggy:apikey');
  if (guardada) return guardada;
  const r = await fetch(PLUGGY + '/auth', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: env.PLUGGY_CLIENT_ID, clientSecret: env.PLUGGY_CLIENT_SECRET })
  });
  if (!r.ok) throw new Error('auth ' + r.status);
  const { apiKey } = await r.json();
  await env.DADOS.put('_pluggy:apikey', apiKey, { expirationTtl: 90 * 60 }); // a chave vale 2h
  return apiKey;
}

async function pluggyGet(chave, caminho) {
  const r = await fetch(PLUGGY + caminho, { headers: { 'X-API-KEY': chave } });
  if (!r.ok) throw new Error(caminho.split('?')[0] + ' ' + r.status);
  return r.json();
}

/* Transforma o que a Pluggy devolve num formato simples pro app:
 *   { id, data, tipo: cartao|estorno|pix|entrada, valor (>0), nome, parcela, vencimento }
 * Pagamento de fatura some dos dois lados (senão contaria a fatura duas vezes). */
const PAGA_FATURA = /pag(amento|to)?\.?\s*(de\s+)?(fatura|cart)|fatura\s+cart|cart[aã]o\s+de\s+cr[eé]dito/i;
// Aplicação e resgate de poupança/investimento viram movimento de caixinha
const CAIXINHA = /aplica[cç][aã]o|resgate|poupan[cç]a|rende\s*f[aá]cil|cofrinho|\bcdb\b|\blci\b|\blca\b|investimento/i;
const ORIGEM_ENVIADO = /^(pix|ted|doc|transf\w*)\s*[-–:]?\s*(enviad[oa]|emitid[oa])?\s*[-–:]?\s*/i;

function nomeDe(t, saida) {
  const pd = t.paymentData || {};
  const outro = saida ? pd.receiver : pd.payer;
  const nome = (t.merchant && (t.merchant.name || t.merchant.businessName)) || (outro && outro.name) || '';
  if (nome) return nome;
  return String(t.description || t.descriptionRaw || 'Sem descrição')
    .replace(ORIGEM_ENVIADO, '')
    .replace(/^(compra\s+com\s+cart[aã]o|pix\s*-\s*recebido|recebido)\s*[-–:]?\s*/i, '')
    .replace(/\b\d{2}\/\d{2}(\/\d{2,4})?\b/g, '')
    .replace(/\b\d{2}:\d{2}\b/g, '')
    .replace(/\s{2,}/g, ' ').trim() || 'Sem descrição';
}

// A Pluggy só busca no banco 1x por dia sozinha. Isso pede uma busca agora.
// Ela aceita no máximo 1 por hora por conexão, e o Open Finance tem limite
// mensal (~240 buscas de transações), então o app chama com parcimônia.
async function atualizaItens(env) {
  const chave = await chavePluggy(env);
  const itens = env.PLUGGY_ITEMS.split(',').map(s => s.trim()).filter(Boolean);
  const saida = [];
  for (const itemId of itens) {
    const marca = '_pluggy:upd:' + itemId;
    if (await env.DADOS.get(marca)) { saida.push({ item: itemId, pedido: false, motivo: 'espera 1h' }); continue; }
    const r = await fetch(PLUGGY + '/items/' + itemId, {
      method: 'PATCH',
      headers: { 'X-API-KEY': chave, 'content-type': 'application/json' },
      body: '{}'
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok || r.status === 409) await env.DADOS.put(marca, '1', { expirationTtl: 3600 });
    else if (r.status === 400) await env.DADOS.put(marca, '1', { expirationTtl: 24 * 3600 });
    // conexão do Meu Pluggy não aceita PATCH (MEU_PLUGGY_ITEM_UPDATE_NOT_ALLOWED): quem atualiza é o próprio Meu Pluggy
    const meuPluggy = !r.ok && /MEU_PLUGGY/i.test(JSON.stringify(j));
    saida.push({ item: itemId, pedido: r.ok, meuPluggy, status: j.status || '', motivo: r.ok ? '' : String(j.codeDescription || j.code || j.message || ('erro ' + r.status)) });
  }
  return { itens: saida };
}

async function estadoItens(chave, env) {
  const itens = env.PLUGGY_ITEMS.split(',').map(s => s.trim()).filter(Boolean);
  const saida = [];
  for (const itemId of itens) {
    try {
      const i = await pluggyGet(chave, '/items/' + itemId);
      saida.push({ id: itemId, status: i.status || '', atualizadoEm: i.lastUpdatedAt || null, erro: (i.error && (i.error.message || i.error.code)) || '' });
    } catch (e) { saida.push({ id: itemId, status: '', atualizadoEm: null, erro: '' }); } // conexão do Passport pode não responder aqui
  }
  return saida;
}

// Cartão do BB vem em campos fixos "LOJA (23) CIDADE (13) BR": só a loja, pra mostrar.
// O nome completo continua em `nome`, porque é a chave das regras do app.
function lojaDe(t) {
  if (t.merchant && (t.merchant.name || t.merchant.businessName)) return '';
  const fixo = String(t.description || '').match(/^(.{23}).{13} [A-Z]{2}$/);
  return fixo ? fixo[1].trim() : '';
}

async function buscaBanco(env, desde, criadasDesde) {
  const chave = await chavePluggy(env);
  const hoje = new Date().toISOString().slice(0, 10);
  const itens = env.PLUGGY_ITEMS.split(',').map(s => s.trim()).filter(Boolean);
  const saida = [];

  for (const itemId of itens) {
    const contas = (await pluggyGet(chave, '/accounts?itemId=' + itemId)).results || [];
    for (const conta of contas) {
      const cartao = conta.type === 'CREDIT';

      const vencimentos = {};
      if (cartao) {
        try {
          const faturas = (await pluggyGet(chave, '/bills?accountId=' + conta.id)).results || [];
          for (const f of faturas) if (f.dueDate) vencimentos[f.id] = String(f.dueDate).slice(0, 10);
        } catch (e) {} // sem faturas, o app usa a data da compra
      }

      let q = '/v2/transactions?accountId=' + conta.id +
        (criadasDesde ? '&createdAtFrom=' + encodeURIComponent(criadasDesde)
                      : '&dateFrom=' + (desde || hoje));
      for (let pagina = 0; q && pagina < 30; pagina++) {
        const r = await pluggyGet(chave, q);
        for (const t of r.results || []) {
          const data = String(t.date || '').slice(0, 10);
          if (!data || data > hoje) continue;           // parcela futura ainda não caiu
          const valor = Math.abs(Number(t.amount) || 0);
          if (!valor) continue;
          const meta = t.creditCardMetadata || {};
          const op = String((t.paymentData && t.paymentData.operationType) || t.operationType || '');

          let tipo;
          if (cartao) {
            const gasto = Number(t.amount) > 0;
            if (!gasto && (/PAGAMENTO/.test(op) || /pagamento|pgto/i.test(t.description || ''))) continue;
            tipo = gasto ? 'cartao' : 'estorno';
          } else {
            const sai = t.type ? t.type === 'DEBIT' : Number(t.amount) < 0;
            const desc = t.description || '';
            if (sai && (/PAGAMENTO_FATURA/.test(op) || PAGA_FATURA.test(desc))) continue;
            if (CAIXINHA.test(desc)) tipo = /resgate/i.test(desc) || !sai ? 'resgatar' : 'guardar';
            else tipo = sai ? 'pix' : 'entrada';
          }

          saida.push({
            id: t.id,
            data,
            tipo,
            valor: Math.round(valor * 100) / 100,
            nome: nomeDe(t, tipo !== 'entrada'),
            loja: lojaDe(t),
            item: itemId,
            categoria: t.category || (t.merchant && t.merchant.category) || '',
            parcela: meta.totalInstallments > 1 ? [meta.installmentNumber || 1, meta.totalInstallments] : null,
            vencimento: (meta.billId && vencimentos[meta.billId]) || null,
            ...(cartao ? {
              conta: conta.id,
              contaNome: conta.marketingName || conta.name || 'Cartão',
              final: String(meta.cardNumber || conta.number || '').replace(/\D/g, '').slice(-4)
            } : {})
          });
        }
        q = r.next ? '/v2/transactions' + (r.next.startsWith('?') ? r.next : '?' + r.next) : null;
      }
    }
  }
  return { transacoes: saida, em: Date.now(), itens: await estadoItens(chave, env) };
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });

    if (!env.DADOS) return resposta({ erro: 'faltou o binding DADOS (KV)' }, 500);
    if (!env.CODIGOS) return resposta({ erro: 'faltou a variavel CODIGOS' }, 500);

    const codigo = (req.headers.get('x-codigo') || '').trim();
    const permitidos = env.CODIGOS.split(',').map(c => c.trim()).filter(Boolean);
    if (!codigo || !permitidos.includes(codigo)) return resposta({ erro: 'codigo invalido' }, 401);

    const partes = new URL(req.url).pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
    const app = (partes[0] || 'padrao').toLowerCase();
    if (!/^[a-z0-9._-]{1,40}$/.test(app)) return resposta({ erro: 'nome de app invalido' }, 400);
    const base = codigo + ':' + app;

    // ---- banco (Open Finance via Pluggy) ----
    if (partes[1] === 'banco') {
      if (req.method !== 'GET') return resposta({ erro: 'metodo nao suportado' }, 405);
      if (!env.PLUGGY_CLIENT_ID || !env.PLUGGY_CLIENT_SECRET || !env.PLUGGY_ITEMS)
        return resposta({ erro: 'banco nao configurado' }, 501);
      if (env.PLUGGY_CODIGO && codigo !== env.PLUGGY_CODIGO.trim())
        return resposta({ erro: 'banco nao liberado pra esse codigo' }, 403);
      try {
        const q = new URL(req.url).searchParams;
        if (partes[2] === 'atualizar') return resposta(await atualizaItens(env));
        return resposta(await buscaBanco(env, q.get('desde'), q.get('criadasDesde')));
      } catch (e) {
        return resposta({ erro: 'pluggy: ' + (e.message || e) }, 502);
      }
    }

    // ---- histórico ----
    if (partes[1] === 'historico') {
      if (req.method !== 'GET') return resposta({ erro: 'metodo nao suportado' }, 405);
      const idx = JSON.parse((await env.DADOS.get(base + ':hist')) || '[]');

      if (partes[2]) {
        const ts = partes[2];
        if (!idx.includes(+ts)) return resposta({ erro: 'versao nao encontrada' }, 404);
        const valor = await env.DADOS.get(`${base}:hist:${ts}`);
        if (!valor) return resposta({ erro: 'versao nao encontrada' }, 404);
        return new Response(valor, { headers: { ...CORS, 'content-type': 'application/json; charset=utf-8' } });
      }

      const lista = [];
      for (const ts of idx) {
        const v = await env.DADOS.get(`${base}:hist:${ts}`);
        if (v) lista.push({ ts, tamanho: v.length });
      }
      return resposta({ versoes: lista });
    }

    // ---- dado atual ----
    if (req.method === 'GET') {
      const guardado = await env.DADOS.get(base);
      return new Response(guardado || '{"vazio":true}', {
        headers: { ...CORS, 'content-type': 'application/json; charset=utf-8' }
      });
    }

    if (req.method === 'PUT') {
      const corpo = await req.text();
      if (corpo.length > LIMITE) return resposta({ erro: 'grande demais' }, 413);
      let o;
      try { o = JSON.parse(corpo); } catch { return resposta({ erro: 'json invalido' }, 400); }
      if (!o || typeof o !== 'object') return resposta({ erro: 'json invalido' }, 400);

      const anterior = await env.DADOS.get(base);
      await guardaHistorico(env, base, anterior, corpo);
      await env.DADOS.put(base, corpo);
      return resposta({ ok: true, em: Date.now() });
    }

    return resposta({ erro: 'metodo nao suportado' }, 405);
  }
};
