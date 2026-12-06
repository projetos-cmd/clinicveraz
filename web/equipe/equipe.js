// VERAZ · painel da equipe. Cada papel vê só as áreas que pode usar (o servidor confere de novo em cada pedido).
const API = '/v1';
const app = document.getElementById('app');
const mem = {
  get: (k) => { try { return JSON.parse(localStorage.getItem('veraz-equipe:' + k)); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem('veraz-equipe:' + k, JSON.stringify(v)); } catch {} },
  del: (k) => { try { localStorage.removeItem('veraz-equipe:' + k); } catch {} },
};

const s = {
  token: mem.get('token'), me: null, aba: mem.get('aba') || 'agenda', erro: null,
  ag: { modo: 'semana', dia: null, resp: null, sel: null, cancelados: false },
  servicos: [], pros: [], users: [], editServ: null, editUser: null,
  rv: { serviceId: '', proId: '', dia: null, slots: [], slot: null, feito: null, ocupado: false },
};

// ---------------------------------------------------------------- utilidades
const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const brl = (c) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const parseBRL = (t) => { const n = Number(String(t).replace(/[^\d,.-]/g, '').replace(/\./g, '').replace(',', '.')); return Number.isFinite(n) ? Math.round(n * 100) : NaN; };
const TZ = () => s.me?.clinics?.[0]?.timezone || 'America/Sao_Paulo';
const fmt = (iso, o) => new Intl.DateTimeFormat('pt-BR', { timeZone: TZ(), ...o }).format(new Date(iso));
const hora = (iso) => fmt(iso, { hour: '2-digit', minute: '2-digit' });
const diaDe = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ() }).format(new Date(iso));
const hoje = () => diaDe(new Date());
const somaDias = (ymd, n) => { const [y, m, d] = ymd.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const semanaDe = (ymd) => { const [y, m, d] = ymd.split('-').map(Number); const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); return somaDias(ymd, -((wd + 6) % 7)); };
const wdDe = (ymd) => { const [y, m, d] = ymd.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); };
const rotuloDia = (ymd, o) => new Intl.DateTimeFormat('pt-BR', { timeZone: 'UTC', ...o }).format(new Date(ymd + 'T12:00:00Z'));
const minutosDoDia = (iso) => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: TZ(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(iso)).map((x) => [x.type, x.value])); return Number(p.hour) * 60 + Number(p.minute); };
const hm = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const telE164 = (t) => { const d = String(t).replace(/\D/g, ''); return d.length === 11 ? '+55' + d : d.length === 13 && d.startsWith('55') ? '+' + d : null; };
const telBonito = (e) => { const d = String(e).replace(/^\+55/, ''); return d.length === 11 ? `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}` : e; };
const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
const mascaraTel = (t) => { const d = String(t).replace(/\D/g, '').slice(0, 11); if (d.length <= 2) return d; if (d.length <= 7) return `(${d.slice(0, 2)}) ${d.slice(2)}`; return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`; };
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random());
const pode = (p) => s.me?.permissions?.includes(p);
const MOTIVOS = { imprevisto: 'Imprevisto', agenda: 'Conflito de agenda', preco: 'Preço', medo: 'Medo ou insegurança', saude: 'Saúde', insatisfacao: 'Insatisfação', outro: 'Outro' };
const ACOES_RET = { remarcado: 'Remarcar', credito: 'Converter em crédito', mantido: 'Manter reserva', cancelado: 'Cancelar' };
const RESULTADOS = { remarcado: 'Remarcado', credito: 'Virou crédito', mantido: 'Manteve a reserva', cancelado: 'Cancelado' };
const STATUS = { hold: 'Aguardando Pix', confirmed: 'Confirmada', in_service: 'Em atendimento', completed: 'Concluída', canceled: 'Cancelada', no_show: 'Faltou' };
const ROLES = { admin: 'Administrador', gerente: 'Gerente', vendedor: 'Vendas', recepcao: 'Recepção' };

function aviso(t) { const el = document.getElementById('aviso'); el.textContent = t; el.classList.add('on'); clearTimeout(aviso.t); aviso.t = setTimeout(() => el.classList.remove('on'), 3200); }

async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const r = await fetch(API + path, { method, headers: { 'content-type': 'application/json', ...(s.token ? { authorization: 'Bearer ' + s.token } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const data = r.status === 204 ? null : await r.json().catch(() => ({}));
  if (r.status === 401 && path !== '/staff/login' && path !== '/staff/me/password') { sair(); throw new Error('Sessão encerrada. Entre de novo.'); }
  if (!r.ok) { const e = new Error(data?.detail || 'Algo deu errado.'); e.code = data?.code; e.status = r.status; throw e; }
  return data;
}

// ---------------------------------------------------------------- abas
const ABAS = [
  { id: 'agenda', nome: 'Agenda', perm: 'agenda' },
  { id: 'reservar', nome: 'Nova reserva', perm: 'reservar' },
  { id: 'retencao', nome: 'Retenção', perm: 'agenda' },
  { id: 'procedimentos', nome: 'Procedimentos', perm: 'catalogo' },
  { id: 'equipe', nome: 'Equipe', perm: 'equipe' },
  { id: 'conta', nome: 'Minha conta', perm: null },
];

function render() {
  if (!s.me) return (app.innerHTML = telaLogin());
  const abas = ABAS.filter((a) => !a.perm || pode(a.perm));
  if (!abas.some((a) => a.id === s.aba)) s.aba = abas[0].id;
  app.innerHTML = `<div class="casca">
    <nav class="lateral" aria-label="Áreas">
      <img src="/brand/veraz-horizontal-negativo.svg" alt="VERAZ">
      ${abas.map((a) => `<button data-aba="${a.id}" ${a.id === s.aba ? 'aria-current="page"' : ''}>${a.nome}</button>`).join('')}
      <div class="quem">${esc(s.me.name)}<br>${esc(s.me.role_label)}</div>
    </nav>
    <main class="conteudo">${TELAS[s.aba]()}</main>
  </div>${s.ag.sel ? gaveta() : ''}`;
}

// ---------------------------------------------------------------- login
function telaLogin() {
  return `<div class="login"><form id="f-login" novalidate>
    <img src="/brand/veraz-horizontal.svg" alt="VERAZ">
    <div><h2>Painel da equipe</h2><div class="sub">Entre com seu e-mail e senha.</div></div>
    <label class="campo">E-mail<input type="email" name="email" autocomplete="username" required></label>
    <label class="campo">Senha<input type="password" name="password" autocomplete="current-password" required></label>
    ${s.erro ? `<p class="erro" role="alert">${esc(s.erro)}</p>` : ''}
    <button class="btn" type="submit">Entrar</button>
  </form></div>`;
}
function sair() { s.token = null; s.me = null; mem.del('token'); render(); }

// ---------------------------------------------------------------- agenda
async function carregarAgenda() {
  const ag = s.ag; ag.dia ||= hoje();
  const from = ag.modo === 'semana' ? semanaDe(ag.dia) : ag.dia;
  const to = ag.modo === 'semana' ? somaDias(from, 6) : ag.dia;
  try { ag.resp = await api(`/staff/agenda?from=${from}&to=${to}`); ag.from = from; ag.to = to; } catch (e) { aviso(e.message); }
  render();
}

const visiveis = () => (s.ag.resp?.data || []).filter((a) => s.ag.cancelados || !['canceled', 'no_show'].includes(a.status));

function telaAgenda() {
  const ag = s.ag;
  if (!ag.resp) { carregarAgenda(); return '<p class="vazio">Carregando agenda…</p>'; }
  const titulo = ag.modo === 'semana'
    ? `Semana de ${rotuloDia(ag.from, { day: 'numeric' })} a ${rotuloDia(ag.to, { day: 'numeric', month: 'long' })}`
    : cap(rotuloDia(ag.dia, { weekday: 'long', day: 'numeric', month: 'long' }));
  const lista = visiveis();
  const ativos = lista.filter((a) => !['canceled', 'no_show'].includes(a.status));
  return `<div class="cabeca">
      <div><h2>${esc(titulo)}</h2>
        <div class="sub">${ativos.length} reserva(s) · ${brl(ativos.reduce((t, a) => t + a.price_cents, 0))} em procedimentos</div></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <div class="grupo" role="group" aria-label="Visão">
          <button data-modo="semana" aria-pressed="${ag.modo === 'semana'}">Semana</button><button data-modo="dia" aria-pressed="${ag.modo === 'dia'}">Dia</button></div>
        <div class="grupo"><button data-nav="-1" aria-label="Anterior">‹</button><button data-nav="0">Hoje</button><button data-nav="1" aria-label="Próximo">›</button></div>
        <label class="check"><input type="checkbox" data-acao="cancelados" ${ag.cancelados ? 'checked' : ''}> Mostrar canceladas</label>
        <button class="btn sec mini" data-acao="atualizar">Atualizar</button>
      </div>
    </div>
    ${ag.modo === 'semana' ? semana(lista) : diaPorProfissional(lista)}`;
}

function itemHtml(a) {
  return `<button class="item ${a.status}" data-ver="${a.id}">
    <span class="h">${hora(a.starts_at)} · ${esc(a.customer_name)}</span>
    <span>${esc(a.service_name)}</span>
    <span class="sub">${esc(a.professional_name.replace(/ \(dev\)$/, ''))}${a.status !== 'confirmed' ? ' · ' + STATUS[a.status] : ''}${a.payment_at_clinic ? ' · paga na clínica' : ''}</span>
  </button>`;
}

function semana(lista) {
  const dias = [...Array(7)].map((_, i) => somaDias(s.ag.from, i));
  return `<div class="semana">${dias.map((d) => {
    const doDia = lista.filter((a) => diaDe(a.starts_at) === d);
    const n = doDia.filter((a) => !['canceled', 'no_show'].includes(a.status)).length;
    return `<section class="coluna-dia ${d === hoje() ? 'hoje' : ''}">
      <header data-abrir-dia="${d}" title="Ver o dia por profissional"><div class="d">${cap(rotuloDia(d, { weekday: 'short', day: 'numeric' }).replace('.', ''))}</div><div class="sub">${n ? n + ' reserva(s)' : 'livre'}</div></header>
      <div class="lista">${doDia.map(itemHtml).join('') || ''}</div></section>`;
  }).join('')}</div>`;
}

function diaPorProfissional(lista) {
  const r = s.ag.resp; const wd = wdDe(s.ag.dia);
  const pros = r.professionals;
  if (!pros.length) return '<p class="vazio">Nenhuma profissional cadastrada.</p>';
  const turnos = r.hours.filter((h) => h.weekday === wd);
  let ini = 8 * 60, fim = 20 * 60;
  for (const h of turnos) { ini = Math.min(ini, hm(h.start)); fim = Math.max(fim, hm(h.end)); }
  for (const a of lista) { ini = Math.min(ini, minutosDoDia(a.starts_at)); fim = Math.max(fim, minutosDoDia(a.ends_at)); }
  ini = Math.floor(ini / 60) * 60; fim = Math.ceil(fim / 60) * 60;
  const PX = 48 / 60, alt = (fim - ini) * PX;
  const marcas = []; for (let m = ini; m <= fim; m += 60) marcas.push(`<div style="top:${(m - ini) * PX}px">${String(m / 60).padStart(2, '0')}h</div>`);
  const col = (p) => {
    const livre = turnos.filter((h) => h.professional_id === p.id).map((h) => `<div class="livre" style="top:${(hm(h.start) - ini) * PX}px;height:${(hm(h.end) - hm(h.start)) * PX}px"></div>`).join('');
    const blocos = lista.filter((a) => a.professional_id === p.id).map((a) => {
      const top = (minutosDoDia(a.starts_at) - ini) * PX, h = Math.max(22, (minutosDoDia(a.ends_at) - minutosDoDia(a.starts_at)) * PX - 2);
      return `<button class="item bloco ${a.status}" data-ver="${a.id}" style="top:${top}px;height:${h}px"><span class="h">${hora(a.starts_at)} ${esc(a.customer_name)}</span><span>${esc(a.service_name)}</span></button>`;
    }).join('');
    return `<div class="trilho" style="height:${alt}px">${livre}${blocos}</div>`;
  };
  return `<div class="dia-grade" style="grid-template-columns:56px repeat(${pros.length}, minmax(170px,1fr))">
    <div class="cab" style="border-left:0"></div>${pros.map((p) => `<div class="cab">${esc(p.name.replace(/ \(dev\)$/, ''))}</div>`).join('')}
    <div class="horas" style="height:${alt}px">${marcas.join('')}</div>${pros.map(col).join('')}
  </div><div class="sub">Faixa clara = horário de atendimento da profissional.</div>`;
}

function gaveta() {
  const a = (s.ag.resp?.data || []).find((x) => x.id === s.ag.sel); if (!a) return '';
  const opera = pode('operar_agenda');
  const acoes = [];
  if (opera && a.status === 'confirmed') acoes.push('<button class="btn" data-status="in_service">Fazer check-in</button>', '<button class="btn sec" data-status="no_show">Marcar falta</button>');
  if (opera && a.status === 'in_service') acoes.push('<button class="btn" data-status="completed">Concluir atendimento</button>');
  if (opera && a.status === 'hold') acoes.push('<button class="btn perigo" data-status="canceled">Cancelar reserva não paga</button>');
  const pag = a.credit_used_cents && !a.payment_at_clinic ? 'Crédito' : a.payment_at_clinic ? 'Na clínica' : a.payment_status === 'approved' ? 'Pix pago' : a.payment_status === 'refunded' ? 'Estornado' : a.payment_status === 'pending' ? 'Pix aguardando' : a.payment_status || '—';
  return `<div class="gaveta" data-fechar="1"><div role="dialog" aria-modal="true" aria-label="Detalhes da reserva">
    <div class="cabeca"><h3>${esc(a.customer_name)}</h3><button class="btn sec mini" data-fechar="1">Fechar</button></div>
    <span class="st ${a.status}">${STATUS[a.status]}</span>
    <div class="linhas">
      <div><span>Data</span><span>${cap(fmt(a.starts_at, { weekday: 'short', day: 'numeric', month: 'short' }))} · ${hora(a.starts_at)}–${hora(a.ends_at)}</span></div>
      <div><span>Procedimento</span><span>${esc(a.service_name)}</span></div>
      <div><span>Profissional</span><span>${esc(a.professional_name.replace(/ \(dev\)$/, ''))}</span></div>
      <div><span>WhatsApp</span><span><a href="https://wa.me/${esc(a.customer_phone.replace('+', ''))}" target="_blank" rel="noopener">${esc(telBonito(a.customer_phone))}</a></span></div>
      ${a.customer_email ? `<div><span>E-mail</span><span>${esc(a.customer_email)}</span></div>` : ''}
      <div><span>Valor</span><span>${brl(a.price_cents)}</span></div>
      <div><span>Pagamento</span><span>${esc(pag)}</span></div>
      <div><span>Origem</span><span>${a.booked_by ? 'Equipe · ' + esc(a.booked_by) : 'Site'}</span></div>
      ${a.notes ? `<div><span>Observação</span><span>${esc(a.notes)}</span></div>` : ''}
      ${a.credit_used_cents ? `<div><span>Crédito usado</span><span>${brl(a.credit_used_cents)}</span></div>` : ''}
      ${a.credit_issued_cents ? `<div><span>Virou crédito</span><span>${brl(a.credit_issued_cents)}</span></div>` : ''}
      ${a.last_contact ? `<div><span>Último contato</span><span>${RESULTADOS[a.last_contact.outcome]} · ${esc(MOTIVOS[a.last_contact.reason])} · ${esc(a.last_contact.by)}</span></div>` : ''}
    </div>
    ${acoes.length ? `<div class="acoes">${acoes.join('')}</div>` : ''}
    ${opera && a.status === 'confirmed' ? painelRetencao(a) : ''}

  </div></div>`;
}

// ---------------------------------------------------------------- retenção (pedido de cancelar/remarcar pelo WhatsApp)
function painelRetencao(a) {
  const r = s.ret;
  if (!r || r.id !== a.id) {
    return `<div class="cartao" style="display:grid;gap:8px;background:var(--fundo)"><b>A cliente pediu para cancelar ou remarcar?</b>
      <div class="sub">Tente nesta ordem: remarcar, crédito, e só então cancelar.</div>
      <button class="btn" data-ret="abrir">Atender pedido</button></div>`;
  }
  const pago = a.paid_cents || a.credit_used_cents;
  const dias = [...Array(30)].map((_, i) => somaDias(hoje(), i));
  return `<div class="cartao" style="display:grid;gap:12px;background:var(--fundo)">
    <b>Atender pedido</b>
    <label class="campo">Motivo<select data-retcampo="reason"><option value="">Escolha…</option>${Object.entries(MOTIVOS).map(([k, v]) => `<option value="${k}" ${r.reason === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
    <label class="campo">Observação <span class="sub">(opcional)</span><textarea data-retcampo="note" maxlength="500">${esc(r.note || '')}</textarea></label>
    <div class="grupo" role="group" aria-label="Resultado" style="flex-wrap:wrap">
      ${['remarcado', 'credito', 'mantido', 'cancelado'].map((o) => `<button data-retout="${o}" aria-pressed="${r.outcome === o}">${ACOES_RET[o]}</button>`).join('')}
    </div>
    ${r.outcome === 'remarcado' ? `
      <div class="grade" style="grid-template-columns:1fr 1fr">
        <label class="campo">Novo dia<select data-retcampo="day">${dias.map((d) => `<option value="${d}" ${d === r.day ? 'selected' : ''}>${rotuloDia(d, { weekday: 'short', day: 'numeric', month: 'short' })}</option>`).join('')}</select></label>
        <label class="campo">Profissional<select data-retcampo="pro"><option value="">Qualquer uma</option>${(s.ag.resp?.professionals || []).map((p) => `<option value="${p.id}" ${p.id === r.pro ? 'selected' : ''}>${esc(p.name.replace(/ \(dev\)$/, ''))}</option>`).join('')}</select></label>
      </div>
      ${r.buscando ? '<p class="sub">Buscando horários…</p>' : r.slots?.length ? `<div class="slots">${r.slots.map((x, i) => `<button class="slot" data-retslot="${i}" aria-pressed="${r.slot === x}"><b>${hora(x.starts_at)}</b>${esc(x.professional_name.replace(/ \(dev\)$/, ''))}</button>`).join('')}</div>` : '<p class="sub">Sem horário livre neste dia.</p>'}` : ''}
    ${r.outcome === 'credito' ? (pago ? `<div class="sub">A reserva é cancelada sem estorno e ${brl(pago)} ficam como crédito da cliente para a próxima reserva.</div>` : '<p class="erro">Esta reserva não tem valor pago. Remarque ou cancele.</p>') : ''}
    ${r.outcome === 'cancelado' ? `<div class="sub">${pago && a.paid_cents ? `Devolve ${brl(a.paid_cents)} pelo mesmo Pix.` : 'Sem valor a devolver.'} Use só depois de oferecer remarcação e crédito.</div>` : ''}
    ${r.outcome === 'mantido' ? '<div class="sub">Registra o contato e mantém a reserva como está.</div>' : ''}
    <div class="acoes"><button class="btn ${r.outcome === 'cancelado' ? 'perigo' : ''}" data-ret="confirmar" ${podeConfirmarRet(a) ? '' : 'disabled'}>Confirmar</button><button class="btn sec" data-ret="fechar">Voltar</button></div>
  </div>`;
}
const podeConfirmarRet = (a) => { const r = s.ret; if (!r?.reason || !r.outcome) return false; if (r.outcome === 'remarcado') return !!r.slot; if (r.outcome === 'credito') return !!(a.paid_cents || a.credit_used_cents); return true; };
async function buscarRemarcacao() {
  const r = s.ret; r.slot = null; r.slots = []; r.buscando = true; render();
  try { r.slots = (await api(`/staff/appointments/${r.id}/reschedule-options?day=${r.day}${r.pro ? '&professional_id=' + r.pro : ''}`)).slots; } catch (e) { aviso(e.message); }
  r.buscando = false; render();
}

// ---------------------------------------------------------------- relatório de retenção
async function carregarRetencao() {
  const to = hoje(), from = somaDias(to, -(s.rt?.dias || 30));
  try { s.rt = { ...(s.rt || { dias: 30 }), resp: await api(`/staff/retention?from=${from}&to=${to}`) }; } catch (e) { aviso(e.message); s.rt = { dias: 30, resp: { by_outcome: [], by_reason: [], by_staff: [], recent: [] } }; }
  render();
}
function telaRetencao() {
  if (!s.rt?.resp) { carregarRetencao(); return '<p class="vazio">Carregando…</p>'; }
  const r = s.rt.resp;
  const n = (o) => r.by_outcome.find((x) => x.outcome === o)?.n || 0;
  const v = (o) => r.by_outcome.find((x) => x.outcome === o)?.value_cents || 0;
  const total = ['remarcado', 'credito', 'mantido', 'cancelado'].reduce((t, o) => t + n(o), 0);
  const retidos = n('remarcado') + n('credito') + n('mantido');
  const taxa = total ? Math.round((retidos / total) * 100) : 0;
  const pessoas = [...new Set(r.by_staff.map((x) => x.name))];
  return `<div class="cabeca"><div><h2>Retenção</h2><div class="sub">Pedidos de cancelamento atendidos pela equipe no WhatsApp.</div></div>
    <div class="grupo">${[7, 30, 90].map((d) => `<button data-rtdias="${d}" aria-pressed="${s.rt.dias === d}">${d} dias</button>`).join('')}</div></div>
    <div class="grade">
      <div class="cartao"><div class="sub">Taxa de retenção</div><h2>${total ? taxa + '%' : '—'}</h2><div class="sub">${retidos} de ${total} pedido(s)</div></div>
      ${['remarcado', 'credito', 'mantido', 'cancelado'].map((o) => `<div class="cartao"><div class="sub">${RESULTADOS[o]}</div><h2>${n(o)}</h2><div class="sub">${brl(v(o))} em procedimentos</div></div>`).join('')}
    </div>
    ${pessoas.length ? `<table class="tabela"><thead><tr><th>Quem atendeu</th>${Object.values(RESULTADOS).map((x) => `<th class="num">${x}</th>`).join('')}</tr></thead><tbody>
      ${pessoas.map((p) => `<tr><td><b>${esc(p)}</b></td>${Object.keys(RESULTADOS).map((o) => `<td class="num">${r.by_staff.find((x) => x.name === p && x.outcome === o)?.n || 0}</td>`).join('')}</tr>`).join('')}</tbody></table>` : ''}
    <table class="tabela"><thead><tr><th>Quando</th><th>Cliente</th><th>Motivo</th><th>Resultado</th><th class="opc">Quem</th></tr></thead><tbody>
      ${r.recent.map((x) => `<tr><td>${fmt(x.created_at, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</td><td>${esc(x.customer_name)}${x.note ? `<div class="sub">${esc(x.note)}</div>` : ''}</td><td>${esc(MOTIVOS[x.reason])}</td><td><span class="st ${x.outcome === 'cancelado' ? 'canceled' : 'completed'}">${RESULTADOS[x.outcome]}</span></td><td class="opc">${esc(x.by)}</td></tr>`).join('') || '<tr><td colspan="5" class="vazio">Nenhum pedido no período.</td></tr>'}
    </tbody></table>`;
}

// ---------------------------------------------------------------- nova reserva
async function garantirCatalogo() {
  if (s.servicos.length && s.pros.length) return;
  const [sv, pr] = await Promise.all([api('/staff/services'), api('/staff/professionals')]);
  s.servicos = sv.data; s.pros = pr.data;
}
async function buscarSlots() {
  const rv = s.rv; rv.slot = null; rv.slots = [];
  if (!rv.serviceId) return render();
  rv.dia ||= hoje(); rv.ocupado = true; render();
  try {
    const r = await api(`/staff/availability?service_id=${rv.serviceId}&from=${rv.dia}&to=${rv.dia}${rv.proId ? '&professional_id=' + rv.proId : ''}`);
    rv.slots = r.slots;
  } catch (e) { aviso(e.message); }
  rv.ocupado = false; render();
}

function telaReservar() {
  if (!s.servicos.length) { garantirCatalogo().then(render).catch((e) => aviso(e.message)); return '<p class="vazio">Carregando…</p>'; }
  const rv = s.rv; rv.dia ||= hoje();
  const serv = s.servicos.find((x) => x.id === rv.serviceId);
  if (rv.feito) {
    const a = rv.feito;
    return `<div class="cartao" style="max-width:520px;display:grid;gap:12px">
      <span class="st completed" style="justify-self:start">Reserva confirmada</span>
      <h2>${esc(a.customer_name)}</h2>
      <div class="linhas"><div><span>Quando</span><span>${cap(fmt(a.starts_at, { weekday: 'long', day: 'numeric', month: 'long' }))} · ${hora(a.starts_at)}</span></div>
      <div><span>Procedimento</span><span>${esc(a.service_name)}</span></div><div><span>Profissional</span><span>${esc(a.professional_name.replace(/ \(dev\)$/, ''))}</span></div>
      <div><span>Valor</span><span>${brl(a.price_cents)} · paga na clínica</span></div></div>
      <div class="acoes"><button class="btn" data-acao="nova-reserva">Fazer outra reserva</button>${pode('agenda') ? '<button class="btn sec" data-aba="agenda">Ver na agenda</button>' : ''}</div></div>`;
  }
  const dias = [...Array(21)].map((_, i) => somaDias(hoje(), i));
  return `<div><h2>Nova reserva sem pagamento online</h2><div class="sub">Entra confirmada na agenda, com pagamento na clínica. O horário some do site na hora.</div></div>
  <div class="duas">
    <section class="cartao" style="display:grid;gap:14px">
      <div class="grade">
        <label class="campo">Procedimento<select data-rv="serviceId"><option value="">Escolha…</option>${s.servicos.map((x) => `<option value="${x.id}" ${x.id === rv.serviceId ? 'selected' : ''}>${esc(x.name)} · ${brl(x.price_cents)}</option>`).join('')}</select></label>
        <label class="campo">Profissional<select data-rv="proId"><option value="">Qualquer uma</option>${s.pros.filter((p) => !serv || serv.professional_ids.includes(p.id)).map((p) => `<option value="${p.id}" ${p.id === rv.proId ? 'selected' : ''}>${esc(p.name.replace(/ \(dev\)$/, ''))}</option>`).join('')}</select></label>
        <label class="campo">Data<select data-rv="dia">${dias.map((d) => `<option value="${d}" ${d === rv.dia ? 'selected' : ''}>${rotuloDia(d, { weekday: 'short', day: 'numeric', month: 'short' })}</option>`).join('')}</select></label>
      </div>
      ${!rv.serviceId ? '<p class="vazio">Escolha o procedimento para ver os horários.</p>'
        : rv.ocupado ? '<p class="vazio">Buscando horários…</p>'
        : rv.slots.length ? `<div class="slots">${rv.slots.map((x, i) => `<button class="slot" data-slot="${i}" aria-pressed="${rv.slot === x}"><b>${hora(x.starts_at)}</b>${esc(x.professional_name.replace(/ \(dev\)$/, ''))}</button>`).join('')}</div>`
        : '<p class="vazio">Sem horário livre neste dia.</p>'}
    </section>
    <form id="f-reserva" class="cartao" style="display:grid;gap:12px" novalidate>
      <h3>Cliente</h3>
      <label class="campo">Nome<input type="text" name="name" required autocomplete="off"></label>
      <label class="campo">WhatsApp<input type="tel" name="phone" placeholder="(11) 98765-4321" required inputmode="numeric"></label>
      <label class="campo">E-mail <span class="sub">(opcional)</span><input type="email" name="email"></label>
      ${rv.creditos?.length ? `<label class="campo">Crédito da cliente<select name="credit_id"><option value="">Não usar crédito</option>${rv.creditos.map((c) => `<option value="${c.id}">Usar ${brl(c.amount_cents)} (${esc(c.origin_service)}, de ${fmt(c.created_at, { day: '2-digit', month: '2-digit' })})</option>`).join('')}</select></label>` : ''}
      <label class="campo">Valor combinado<input type="text" name="price" inputmode="decimal" value="${serv ? (serv.price_cents / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2 }) : ''}"></label>
      <label class="campo">Observação <span class="sub">(opcional)</span><textarea name="notes" maxlength="500" placeholder="Ex.: fechou pelo Instagram, paga no cartão na clínica"></textarea></label>
      <label class="check"><input type="checkbox" name="consent" required> A cliente autorizou o uso dos dados para o atendimento</label>
      <button class="btn" type="submit" ${rv.slot ? '' : 'disabled'}>${rv.slot ? `Confirmar · ${hora(rv.slot.starts_at)}` : 'Escolha um horário'}</button>
    </form>
  </div>`;
}

// ---------------------------------------------------------------- procedimentos
function telaProcedimentos() {
  if (!s.pros.length) { garantirCatalogo().then(render).catch((e) => aviso(e.message)); return '<p class="vazio">Carregando…</p>'; }
  const e = s.editServ;
  const linha = (x) => `<tr>
    <td><b>${esc(x.name)}</b><div class="sub">${esc(x.category)}</div></td>
    <td class="num">${brl(x.price_cents)}</td>
    <td class="opc">${x.duration_min} min${x.buffer_after_min ? ` + ${x.buffer_after_min}` : ''}</td>
    <td class="opc">${x.bookable_online ? '<span class="st completed">No site</span>' : '<span class="st">Só equipe</span>'}</td>
    <td class="num"><button class="btn sec mini" data-editar="${x.id}">Editar</button></td></tr>`;
  return `<div class="cabeca"><div><h2>Procedimentos</h2><div class="sub">Preço e duração valem para reservas novas. Reservas já feitas mantêm o valor da época.</div></div>
    <button class="btn" data-editar="novo">Adicionar procedimento</button></div>
    ${e ? formServico(e) : ''}
    <table class="tabela"><thead><tr><th>Procedimento</th><th class="num">Preço</th><th class="opc">Duração</th><th class="opc">Onde aparece</th><th></th></tr></thead>
    <tbody>${s.servicos.map(linha).join('') || '<tr><td colspan="5" class="vazio">Nenhum procedimento.</td></tr>'}</tbody></table>`;
}
function formServico(id) {
  const x = id === 'novo' ? { name: '', category: 'injetavel', duration_min: 30, buffer_before_min: 0, buffer_after_min: 10, price_cents: 0, bookable_online: true, requires_anamnesis: true, needs_room: true, professional_ids: s.pros.map((p) => p.id) } : s.servicos.find((v) => v.id === id);
  if (!x) return '';
  return `<form id="f-servico" class="cartao" style="display:grid;gap:14px" novalidate>
    <h3>${id === 'novo' ? 'Novo procedimento' : 'Editar ' + esc(x.name)}</h3>
    <div class="grade">
      <label class="campo" style="grid-column:span 2">Nome<input type="text" name="name" value="${esc(x.name)}" required></label>
      <label class="campo">Preço (R$)<input type="text" name="price" inputmode="decimal" value="${(x.price_cents / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}" required></label>
      <label class="campo">Duração (min)<input type="number" name="duration_min" min="5" max="600" step="5" value="${x.duration_min}" required></label>
      <label class="campo">Intervalo depois (min)<input type="number" name="buffer_after_min" min="0" max="120" step="5" value="${x.buffer_after_min}"></label>
      <label class="campo">Categoria<input type="text" name="category" value="${esc(x.category)}"></label>
    </div>
    <div style="display:flex;gap:18px;flex-wrap:wrap">
      <label class="check"><input type="checkbox" name="bookable_online" ${x.bookable_online ? 'checked' : ''}> Aparece no site para a cliente</label>
      <label class="check"><input type="checkbox" name="requires_anamnesis" ${x.requires_anamnesis ? 'checked' : ''}> Pede ficha de saúde</label>
      <label class="check"><input type="checkbox" name="needs_room" ${x.needs_room ? 'checked' : ''}> Ocupa uma sala</label>
    </div>
    <fieldset style="border:0;padding:0;margin:0;display:grid;gap:8px"><legend class="campo" style="font-weight:600;font-size:13px;margin-bottom:6px">Quem faz</legend>
      <div style="display:flex;gap:18px;flex-wrap:wrap">${s.pros.map((p) => `<label class="check"><input type="checkbox" name="pro" value="${p.id}" ${x.professional_ids.includes(p.id) ? 'checked' : ''}> ${esc(p.name.replace(/ \(dev\)$/, ''))}</label>`).join('')}</div></fieldset>
    <div class="acoes"><button class="btn" type="submit">Salvar</button><button class="btn sec" type="button" data-editar="">Cancelar</button>
      ${id !== 'novo' ? `<button class="btn perigo" type="button" data-remover="${id}" style="margin-left:auto">Remover procedimento</button>` : ''}</div>
  </form>`;
}

// ---------------------------------------------------------------- equipe
function telaEquipe() {
  if (!s.users.length) { api('/staff/users').then((r) => { s.users = r.data; render(); }).catch((e) => aviso(e.message)); return '<p class="vazio">Carregando…</p>'; }
  const quando = (d) => (d ? fmt(d, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : 'nunca');
  return `<div class="cabeca"><div><h2>Equipe</h2><div class="sub">Cada pessoa entra com o próprio e-mail. O papel define o que ela vê.</div></div>
    <button class="btn" data-user="novo">Adicionar pessoa</button></div>
    ${s.editUser === 'novo' ? `<form id="f-user" class="cartao" style="display:grid;gap:12px" novalidate><h3>Nova pessoa</h3><div class="grade">
      <label class="campo">Nome<input type="text" name="name" required></label><label class="campo">E-mail<input type="email" name="email" required></label>
      <label class="campo">Papel<select name="role">${Object.entries(ROLES).map(([k, v]) => `<option value="${k}" ${k === 'vendedor' ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <label class="campo">Senha inicial<input type="text" name="password" minlength="10" required autocomplete="off" placeholder="mín. 10 caracteres"></label></div>
      <div class="sub">Passe a senha para a pessoa por um canal seguro e peça para trocar em “Minha conta”.</div>
      <div class="acoes"><button class="btn" type="submit">Criar acesso</button><button class="btn sec" type="button" data-user="">Cancelar</button></div></form>` : ''}
    <div class="cartao" style="font-size:13px"><b>O que cada papel vê</b> · Administrador: tudo · Gerente: agenda e procedimentos · Vendas: nova reserva e agenda · Recepção: agenda (check-in, falta, cancelamento) e nova reserva</div>
    <table class="tabela"><thead><tr><th>Pessoa</th><th>Papel</th><th class="opc">Último acesso</th><th></th></tr></thead><tbody>
    ${s.users.map((u) => `<tr style="${u.active ? '' : 'opacity:.5'}"><td><b>${esc(u.name)}</b><div class="sub">${esc(u.email)}</div></td>
      <td><select data-papel="${u.id}" aria-label="Papel de ${esc(u.name)}" ${u.active ? '' : 'disabled'}>${Object.entries(ROLES).map(([k, v]) => `<option value="${k}" ${k === u.role ? 'selected' : ''}>${v}</option>`).join('')}</select></td>
      <td class="opc">${quando(u.last_login_at)}</td>
      <td class="num"><button class="btn sec mini" data-senha="${u.id}">Nova senha</button> <button class="btn ${u.active ? 'perigo' : 'sec'} mini" data-ativo="${u.id}">${u.active ? 'Desativar' : 'Reativar'}</button></td></tr>`).join('')}
    </tbody></table>`;
}

// ---------------------------------------------------------------- conta
function telaConta() {
  return `<div><h2>Minha conta</h2><div class="sub">${esc(s.me.name)} · ${esc(s.me.email)} · ${esc(s.me.role_label)}</div></div>
  <form id="f-senha" class="cartao" style="display:grid;gap:12px;max-width:420px" novalidate><h3>Trocar senha</h3>
    <label class="campo">Senha atual<input type="password" name="current_password" autocomplete="current-password" required></label>
    <label class="campo">Nova senha<input type="password" name="new_password" autocomplete="new-password" minlength="10" required><span class="sub">Mínimo de 10 caracteres.</span></label>
    <button class="btn" type="submit">Salvar nova senha</button></form>
  <div><button class="btn sec" data-acao="sair">Sair do painel</button></div>`;
}

const TELAS = { retencao: telaRetencao, agenda: telaAgenda, reservar: telaReservar, procedimentos: telaProcedimentos, equipe: telaEquipe, conta: telaConta };

// ---------------------------------------------------------------- eventos
document.addEventListener('click', async (ev) => {
  const b = ev.target.closest('button, [data-fechar], [data-abrir-dia]'); if (!b) return;
  if (b.dataset.fechar && (ev.target === b || b.tagName === 'BUTTON')) { s.ag.sel = null; s.ret = null; return render(); }
  if (b.dataset.aba) { s.aba = b.dataset.aba; mem.set('aba', s.aba); s.ag.sel = null; if (s.aba === 'agenda') s.ag.resp = null; return render(); }
  if (b.dataset.modo) { s.ag.modo = b.dataset.modo; s.ag.resp = null; return render(); }
  if (b.dataset.nav !== undefined) { const n = Number(b.dataset.nav); s.ag.dia = n === 0 ? hoje() : somaDias(s.ag.dia || hoje(), n * (s.ag.modo === 'semana' ? 7 : 1)); s.ag.resp = null; return render(); }
  if (b.dataset.abrirDia) { s.ag.dia = b.dataset.abrirDia; s.ag.modo = 'dia'; s.ag.resp = null; return render(); }
  if (b.dataset.ver) { s.ag.sel = b.dataset.ver; s.ret = null; return render(); }
  if (b.dataset.status) {
    const st = b.dataset.status; let reason;
    if (st === 'canceled') { reason = prompt('Motivo do cancelamento (opcional):', ''); if (reason === null) return; }
    if (st === 'no_show' && !confirm('Marcar que a cliente faltou?')) return;
    try { const r = await api(`/staff/appointments/${s.ag.sel}/status`, { method: 'POST', body: { status: st, reason: reason || undefined } });
      aviso(st === 'canceled' ? (r.refund ? 'Cancelada. Pix devolvido à cliente.' : 'Reserva cancelada.') : 'Status atualizado.');
      const i = s.ag.resp.data.findIndex((x) => x.id === s.ag.sel); s.ag.resp.data[i] = r.appointment; render();
    } catch (e) { aviso(e.message); }
    return;
  }
  if (b.dataset.slot) { s.rv.slot = s.rv.slots[Number(b.dataset.slot)]; return render(); }
  if (b.dataset.rtdias) { s.rt = { dias: Number(b.dataset.rtdias) }; return render(); }
  if (b.dataset.ret === 'abrir') { s.ret = { id: s.ag.sel, reason: '', note: '', outcome: '' }; return render(); }
  if (b.dataset.ret === 'fechar') { s.ret = null; return render(); }
  if (b.dataset.retout) { s.ret.outcome = b.dataset.retout; if (s.ret.outcome === 'remarcado') { s.ret.day ||= hoje(); return buscarRemarcacao(); } return render(); }
  if (b.dataset.retslot) { s.ret.slot = s.ret.slots[Number(b.dataset.retslot)]; return render(); }
  if (b.dataset.ret === 'confirmar') {
    const r = s.ret;
    if (r.outcome === 'cancelado' && !confirm('Cancelar a reserva? Se houver pagamento, o valor é devolvido à cliente.')) return;
    const body = { outcome: r.outcome, reason: r.reason, note: r.note || undefined, ...(r.outcome === 'remarcado' ? { starts_at: r.slot.starts_at, professional_id: r.slot.professional_id } : {}) };
    try {
      const resp = await api(`/staff/appointments/${r.id}/retention`, { method: 'POST', body });
      const msg = { remarcado: `Remarcado para ${fmt(resp.appointment.starts_at, { weekday: 'short', day: 'numeric', month: 'short' })} às ${hora(resp.appointment.starts_at)}.`, credito: `Crédito de ${brl(resp.credit?.amount_cents || 0)} guardado para a cliente.`, mantido: 'Contato registrado. Reserva mantida.', cancelado: resp.refund ? 'Cancelada. Valor devolvido à cliente.' : 'Reserva cancelada.' }[r.outcome];
      aviso(msg); s.ret = null; s.rt = null;
      const i = s.ag.resp.data.findIndex((x) => x.id === r.id);
      if (r.outcome === 'remarcado' && (diaDe(resp.appointment.starts_at) < s.ag.from || diaDe(resp.appointment.starts_at) > s.ag.to)) { s.ag.resp.data.splice(i, 1); s.ag.sel = null; }
      else s.ag.resp.data[i] = resp.appointment;
      render();
    } catch (e) { aviso(e.message); if (e.code === 'slot_taken') buscarRemarcacao(); }
    return;
  }
  if (b.dataset.editar !== undefined) { s.editServ = b.dataset.editar || null; return render(); }
  if (b.dataset.remover) {
    if (!confirm('Remover este procedimento? Ele sai do site e do painel. Reservas já feitas continuam valendo.')) return;
    try { await api(`/staff/services/${b.dataset.remover}`, { method: 'DELETE' }); s.servicos = s.servicos.filter((x) => x.id !== b.dataset.remover); s.editServ = null; aviso('Procedimento removido.'); render(); } catch (e) { aviso(e.message); }
    return;
  }
  if (b.dataset.user !== undefined) { s.editUser = b.dataset.user || null; return render(); }
  if (b.dataset.senha) {
    const pw = prompt('Nova senha para esta pessoa (mínimo 10 caracteres):'); if (!pw) return;
    try { await api(`/staff/users/${b.dataset.senha}`, { method: 'PATCH', body: { password: pw } }); aviso('Senha trocada. Passe para a pessoa por um canal seguro.'); } catch (e) { aviso(e.message); }
    return;
  }
  if (b.dataset.ativo) {
    const u = s.users.find((x) => x.id === b.dataset.ativo);
    if (u.active && !confirm(`Desativar o acesso de ${u.name}? Vale na hora.`)) return;
    try { const r = await api(`/staff/users/${u.id}`, { method: 'PATCH', body: { active: !u.active } }); Object.assign(u, r); render(); } catch (e) { aviso(e.message); }
    return;
  }
  switch (b.dataset.acao) {
    case 'atualizar': s.ag.resp = null; return render();
    case 'sair': return sair();
    case 'nova-reserva': s.rv = { serviceId: s.rv.serviceId, proId: '', dia: s.rv.dia, slots: [], slot: null, feito: null }; return buscarSlots();
  }
});

document.addEventListener('change', async (ev) => {
  const t = ev.target;
  if (t.dataset.acao === 'cancelados') { s.ag.cancelados = t.checked; return render(); }
  if (t.dataset.retcampo) {
    const k = t.dataset.retcampo; s.ret[k] = t.value;
    if (k === 'day' || k === 'pro') return buscarRemarcacao();
    if (k === 'reason') return render();
    return;
  }
  if (t.name === 'phone' && t.form?.id === 'f-reserva') {
    const e164 = telE164(t.value); s.rv.creditos = [];
    if (e164) { try { s.rv.creditos = (await api(`/staff/credits?phone_e164=${encodeURIComponent(e164)}`)).data; } catch {} }
    if (s.rv.creditos.length) { const f = t.form, keep = Object.fromEntries(new FormData(f)); render(); const nf = document.getElementById('f-reserva'); for (const [k, v] of Object.entries(keep)) { const el = nf.elements[k]; if (el && el.type !== 'checkbox') el.value = v; else if (el) el.checked = !!v; } aviso('Esta cliente tem crédito disponível.'); }
    return;
  }
  if (t.dataset.rv) { s.rv[t.dataset.rv] = t.value; if (t.dataset.rv === 'serviceId') s.rv.proId = ''; return buscarSlots(); }
  if (t.dataset.papel) {
    try { const r = await api(`/staff/users/${t.dataset.papel}`, { method: 'PATCH', body: { role: t.value } }); Object.assign(s.users.find((u) => u.id === r.id), r); aviso('Papel atualizado.'); } catch (e) { aviso(e.message); render(); }
  }
});

document.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = ev.target, d = Object.fromEntries(new FormData(f)), btn = f.querySelector('[type=submit]');
  btn && (btn.disabled = true);
  try {
    if (f.id === 'f-login') {
      const r = await api('/staff/login', { method: 'POST', body: { email: d.email, password: d.password } });
      s.token = r.access_token; mem.set('token', s.token); s.me = r.user; s.erro = null; s.ag.resp = null; return render();
    }
    if (f.id === 'f-reserva') {
      const phone = telE164(d.phone), price = parseBRL(d.price);
      if (d.name.trim().length < 2) throw new Error('Informe o nome da cliente.');
      if (!phone) throw new Error('WhatsApp com DDD, 11 dígitos.');
      if (!Number.isFinite(price)) throw new Error('Valor inválido.');
      if (!d.consent) throw new Error('Confirme a autorização de uso dos dados.');
      const r = await api('/staff/appointments', { method: 'POST', headers: { 'idempotency-key': uuid() }, body: {
        service_id: s.rv.serviceId, professional_id: s.rv.slot.professional_id, starts_at: s.rv.slot.starts_at,
        customer: { name: d.name.trim(), phone_e164: phone, email: d.email.trim() || undefined }, price_cents: price, notes: d.notes.trim() || undefined, credit_id: d.credit_id || undefined,
      } });
      s.rv.feito = r; s.ag.resp = null; aviso('Reserva confirmada na agenda.'); return render();
    }
    if (f.id === 'f-servico') {
      const price = parseBRL(d.price);
      if (!Number.isFinite(price)) throw new Error('Preço inválido.');
      const body = { name: d.name.trim(), category: (d.category || 'estetica').trim(), price_cents: price, duration_min: Number(d.duration_min), buffer_after_min: Number(d.buffer_after_min || 0),
        bookable_online: !!d.bookable_online, requires_anamnesis: !!d.requires_anamnesis, needs_room: !!d.needs_room, professional_ids: [...f.querySelectorAll('[name=pro]:checked')].map((x) => x.value) };
      if (body.bookable_online && !body.professional_ids.length) throw new Error('Para aparecer no site, marque quem faz o procedimento.');
      const novo = s.editServ === 'novo';
      const r = await api(novo ? '/staff/services' : `/staff/services/${s.editServ}`, { method: novo ? 'POST' : 'PATCH', body });
      s.servicos = novo ? [...s.servicos, r].sort((a, b) => a.name.localeCompare(b.name)) : s.servicos.map((x) => (x.id === r.id ? r : x));
      s.editServ = null; aviso(novo ? 'Procedimento criado.' : 'Procedimento atualizado.'); return render();
    }
    if (f.id === 'f-user') {
      const r = await api('/staff/users', { method: 'POST', body: { name: d.name.trim(), email: d.email.trim(), role: d.role, password: d.password } });
      s.users.push(r); s.editUser = null; aviso(`Acesso criado para ${r.name}.`); return render();
    }
    if (f.id === 'f-senha') {
      await api('/staff/me/password', { method: 'POST', body: d }); f.reset(); aviso('Senha trocada.');
    }
  } catch (e) {
    if (f.id === 'f-login') { s.erro = e.message; render(); } else aviso(e.message);
    if (e.code === 'slot_taken') { aviso('Esse horário acabou de ser ocupado. Escolha outro.'); buscarSlots(); }
  } finally { btn && (btn.disabled = false); }
});

document.addEventListener('input', (ev) => { if (ev.target.name === 'phone') ev.target.value = mascaraTel(ev.target.value); });
document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && s.ag.sel) { s.ag.sel = null; render(); } });

// ---------------------------------------------------------------- partida
(async () => {
  if (s.token) { try { s.me = await api('/staff/me'); } catch { s.token = null; } }
  render();
})();
