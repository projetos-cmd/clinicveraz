import { MARCA } from '../marca.js';
// Painel da equipe. Cada papel vê só as áreas que pode usar (o servidor confere de novo em cada pedido).
const API = '/v1';
const app = document.getElementById('app');
const mem = {
  get: (k) => { try { return JSON.parse(localStorage.getItem('equipe:' + k)); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem('equipe:' + k, JSON.stringify(v)); } catch {} },
  del: (k) => { try { localStorage.removeItem('equipe:' + k); } catch {} },
};

const s = {
  token: mem.get('token'), me: null, aba: mem.get('aba') || 'agenda', erro: null, uniId: mem.get('uni'),
  ag: { modo: 'semana', dia: null, resp: null, sel: null, cancelados: false },
  servicos: [], pros: [], users: [], editServ: null, editUser: null,
  rv: { serviceId: '', dia: null, slots: [], slot: null, feito: null, ocupado: false },
};

// ---------------------------------------------------------------- utilidades
const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const brl = (c) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const parseBRL = (t) => { const n = Number(String(t).replace(/[^\d,.-]/g, '').replace(/\./g, '').replace(',', '.')); return Number.isFinite(n) ? Math.round(n * 100) : NaN; };
const TZ = () => (uni() || s.me?.clinics?.[0])?.timezone || 'America/Sao_Paulo';
/** Unidade escolhida no menu (cada pessoa só vê as dela). */
function uni() { const cs = s.me?.clinics || []; return cs.find((c) => c.id === s.uniId) || cs[0] || null; }
const cq = () => (uni() ? `clinic_id=${uni().id}` : '');
const fin = () => s.me?.features?.financeiro !== false;
const site = () => s.me?.features?.site !== false;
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
  { id: 'retencao', nome: 'Retenção', perm: 'agenda', fin: true },
  { id: 'procedimentos', nome: 'Procedimentos', perm: 'catalogo' },
  { id: 'unidades', nome: 'Unidades', perm: 'fechamentos' },
  { id: 'equipe', nome: 'Equipe', perm: 'equipe' },
  { id: 'conta', nome: 'Minha conta', perm: null },
];

function render() {
  if (!s.me) return (app.innerHTML = telaLogin());
  const abas = ABAS.filter((a) => (!a.perm || pode(a.perm)) && (!a.fin || fin()));
  if (!abas.some((a) => a.id === s.aba)) s.aba = abas[0].id;
  app.innerHTML = `<div class="casca">
    <nav class="lateral" aria-label="Áreas">
      <div class="logo-texto marca-lateral">${MARCA.nome}</div>
      ${(s.me.clinics || []).length > 1 ? `<label class="campo uni-sel">Unidade<select data-uni>${s.me.clinics.map((c) => `<option value="${c.id}" ${c.id === uni()?.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>`
        : uni() ? `<div class="uni-sel sub">${esc(uni().name)}</div>` : ''}
      ${abas.map((a) => `<button data-aba="${a.id}" ${a.id === s.aba ? 'aria-current="page"' : ''}>${a.nome}</button>`).join('')}
      <div class="quem">${esc(s.me.name)}<br>${esc(s.me.role_label)}</div>
    </nav>
    <main class="conteudo">${TELAS[s.aba]()}</main>
  </div>${s.ag.sel ? gaveta() : ''}`;
}

// ---------------------------------------------------------------- login
function telaLogin() {
  return `<div class="login"><form id="f-login" novalidate>
    <div class="logo-texto marca-login">${MARCA.nome}</div>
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
  try { ag.resp = await api(`/staff/agenda?from=${from}&to=${to}&${cq()}`); ag.from = from; ag.to = to; } catch (e) { aviso(e.message); }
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
        <div class="sub">${ativos.length} reserva(s)${fin() ? ` · ${brl(ativos.reduce((t, a) => t + a.price_cents, 0))} em procedimentos` : ''}${s.me.only_own_bookings ? ' · você vê só as reservas que você fez' : ''}</div></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <div class="grupo" role="group" aria-label="Visão">
          <button data-modo="semana" aria-pressed="${ag.modo === 'semana'}">Semana</button><button data-modo="dia" aria-pressed="${ag.modo === 'dia'}">Dia</button></div>
        <div class="grupo"><button data-nav="-1" aria-label="Anterior">‹</button><button data-nav="0">Hoje</button><button data-nav="1" aria-label="Próximo">›</button></div>
        <label class="check"><input type="checkbox" data-acao="cancelados" ${ag.cancelados ? 'checked' : ''}> Mostrar canceladas</label>
        <button class="btn sec mini" data-acao="atualizar">Atualizar</button>
      </div>
    </div>
    ${fechamentosDoPeriodo()}
    ${ag.modo === 'semana' ? semana(lista) : diaPorBlocos(lista)}`;
}

function itemHtml(a) {
  return `<button class="item ${a.status}" data-ver="${a.id}">
    <span class="h">${hora(a.starts_at)} · ${esc(a.customer_name)}</span>
    <span>${esc(a.service_name)}</span>
    <span class="sub">${a.status !== 'confirmed' ? STATUS[a.status] : 'Confirmada'}${fin() && a.payment_at_clinic ? ' · paga na clínica' : ''}</span>
  </button>`;
}

function semana(lista) {
  const dias = [...Array(7)].map((_, i) => somaDias(s.ag.from, i));
  return `<div class="semana">${dias.map((d) => {
    const doDia = lista.filter((a) => diaDe(a.starts_at) === d);
    const n = doDia.filter((a) => !['canceled', 'no_show'].includes(a.status)).length;
    return `<section class="coluna-dia ${d === hoje() ? 'hoje' : ''}">
      <header data-abrir-dia="${d}" title="Ver o dia por horário"><div class="d">${cap(rotuloDia(d, { weekday: 'short', day: 'numeric' }).replace('.', ''))}</div><div class="sub">${n ? n + ' reserva(s)' : 'livre'}</div></header>
      <div class="lista">${doDia.map(itemHtml).join('') || ''}</div></section>`;
  }).join('')}</div>`;
}

function fechamentosDoPeriodo() {
  const f = s.ag.resp?.closures || [];
  if (!f.length) return '';
  return `<div class="cartao" style="border-color:var(--borda)">${f.map((c) => `<div><b>Fechado</b> ${cap(fmt(c.starts_at, { weekday: 'short', day: 'numeric', month: 'short' }))}, ${hora(c.starts_at)}–${hora(c.ends_at)} · ${esc(c.reason)}</div>`).join('')}</div>`;
}

/** Dia por blocos de chegada: em cada bloco, quem vai chegar e a ordem real de chegada (check-in). */
function diaPorBlocos(lista) {
  const r = s.ag.resp; const wd = wdDe(s.ag.dia);
  const passo = r.clinic.block_minutes || 15, capU = r.clinic.unit_capacity_per_block || 2;
  const turnos = r.hours.filter((h) => h.weekday === wd).sort((a, b) => a.start.localeCompare(b.start));
  if (!turnos.length) return '<p class="vazio">A unidade não abre neste dia.</p>';
  const NOMES = { manha: 'Manhã', tarde: 'Tarde', noite: 'Noite' };
  const fechado = (min) => (r.closures || []).some((c) => { const a = minutosDoDia(c.starts_at), b = diaDe(c.ends_at) > s.ag.dia ? 24 * 60 : minutosDoDia(c.ends_at); return diaDe(c.starts_at) <= s.ag.dia && min >= a && min < b; });
  const fila = lista.filter((a) => a.checked_in_at && ['in_service', 'completed'].includes(a.status)).sort((a, b) => a.checked_in_at.localeCompare(b.checked_in_at));
  const ordem = new Map(fila.map((a, i) => [a.id, i + 1]));
  const secoes = turnos.map((t) => {
    const linhas = [];
    for (let m = hm(t.start); m + passo <= hm(t.end); m += passo) {
      const doBloco = lista.filter((a) => minutosDoDia(a.starts_at) === m);
      const ocupam = doBloco.filter((a) => !['canceled'].includes(a.status)).length;
      const rot = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
      if (!doBloco.length && !fechado(m)) { linhas.push(`<div class="bloco-linha vazio-b"><span class="hb">${rot}</span><span class="sub">${capU} vaga(s)</span></div>`); continue; }
      linhas.push(`<div class="bloco-linha"><span class="hb">${rot}</span><div class="bloco-itens">${fechado(m) ? '<span class="st canceled">Fechado</span>' : ''}
        ${doBloco.map((a) => `<button class="item ${a.status}" data-ver="${a.id}"><span class="h">${ordem.has(a.id) ? `${ordem.get(a.id)}º · ` : ''}${esc(a.customer_name)}</span><span>${esc(a.service_name)}</span><span class="sub">${a.checked_in_at ? 'chegou ' + hora(a.checked_in_at) : STATUS[a.status]}${fin() && a.payment_at_clinic ? ' · paga na clínica' : ''}</span></button>`).join('')}
        <span class="sub">${ocupam}/${capU}</span></div></div>`);
    }
    return `<section class="cartao" style="padding:0"><header style="padding:10px 14px;border-bottom:1px solid var(--linha)"><b>${NOMES[t.period]}</b> <span class="sub">${t.start}–${t.end}</span></header>${linhas.join('')}</section>`;
  });
  return `<div style="display:grid;gap:12px">${secoes.join('')}</div><div class="sub">Número antes do nome = ordem real de chegada (check-in). Cada bloco aceita ${capU} reserva(s).</div>`;
}

function gaveta() {
  const a = (s.ag.resp?.data || []).find((x) => x.id === s.ag.sel); if (!a) return '';
  const opera = pode('operar_agenda');
  const acoes = [];
  if (opera && a.status === 'confirmed') acoes.push('<button class="btn" data-status="in_service">Fazer check-in</button>', '<button class="btn sec" data-status="no_show">Marcar falta</button>');
  if (opera && a.status === 'in_service') {
    if (!s.profs) carregarProfs();
    acoes.push(`<label class="campo" style="min-width:220px">Quem aplicou <span class="sub">(opcional)</span><select id="quem-aplicou"><option value="">Não informar</option>${(s.profs || []).map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select>${s.profs && !s.profs.length ? '<span class="sub">Cadastre as profissionais em Unidades.</span>' : ''}</label>`,
      '<button class="btn" data-status="completed">Concluir atendimento</button>');
  }
  if (opera && a.status === 'hold') acoes.push('<button class="btn perigo" data-status="canceled">Cancelar reserva não paga</button>');
  const pag = a.credit_used_cents && !a.payment_at_clinic ? 'Crédito' : a.payment_at_clinic ? 'Na clínica' : a.payment_status === 'approved' ? 'Pix pago' : a.payment_status === 'refunded' ? 'Estornado' : a.payment_status === 'partially_refunded' ? 'Pix pago (estorno parcial)' : a.payment_status === 'pending' ? 'Pix aguardando' : a.payment_status || '—';
  return `<div class="gaveta" data-fechar="1"><div role="dialog" aria-modal="true" aria-label="Detalhes da reserva">
    <div class="cabeca"><h3>${esc(a.customer_name)}</h3><button class="btn sec mini" data-fechar="1">Fechar</button></div>
    <span class="st ${a.status}">${STATUS[a.status]}</span>
    <div class="linhas">
      <div><span>Data</span><span>${cap(fmt(a.starts_at, { weekday: 'short', day: 'numeric', month: 'short' }))} · chegada ${hora(a.starts_at)}</span></div>
      <div><span>Procedimento</span><span>${esc(a.service_name)}</span></div>
      ${a.professional_name ? `<div><span>Quem aplicou</span><span>${esc(a.professional_name)}</span></div>` : ''}
      ${a.checked_in_at ? `<div><span>Chegou</span><span>${hora(a.checked_in_at)}</span></div>` : ''}
      ${a.beneficiary_name ? `<div><span>Presente para</span><span>${esc(a.beneficiary_name)} · ${esc(telBonito(a.beneficiary_phone_e164))}</span></div>` : ''}
      <div><span>WhatsApp</span><span><a href="https://wa.me/${esc(a.customer_phone.replace('+', ''))}" target="_blank" rel="noopener">${esc(telBonito(a.customer_phone))}</a></span></div>
      ${a.customer_email ? `<div><span>E-mail</span><span>${esc(a.customer_email)}</span></div>` : ''}
      ${!fin() ? '' : `<div><span>Valor</span><span>${brl(a.price_cents)}${a.discount_cents ? ` <span class="sub">(tabela ${brl(a.list_price_cents)}, desconto ${brl(a.discount_cents)} por ${esc(a.discount_by || '—')}: ${esc(a.discount_reason || '')})</span>` : ''}</span></div>`}
      ${fin() && a.paid_cents && a.paid_cents !== a.price_cents && !a.payment_at_clinic ? `<div><span>Pago no Pix</span><span>${brl(a.paid_cents)}</span></div>` : ''}
      ${(a.removed_items || []).map((i) => `<div><span>Retirado</span><span>${esc(i.name)} · ${brl(i.value_cents)} · ${{ estorno: 'estorno no Pix', credito: 'virou crédito', sem_valor: 'abatido do valor' }[i.outcome]} · ${esc(i.by || '')} (${esc(i.reason || '')})</span></div>`).join('')}
      ${fin() ? `<div><span>Pagamento</span><span>${esc(pag)}</span></div>` : ''}
      <div><span>Origem</span><span>${a.booked_by ? 'Equipe · ' + esc(a.booked_by) : 'Site'}</span></div>
      ${a.notes ? `<div><span>Observação</span><span>${esc(a.notes)}</span></div>` : ''}
      ${a.credit_used_cents ? `<div><span>Crédito usado</span><span>${brl(a.credit_used_cents)}</span></div>` : ''}
      ${a.credit_issued_cents ? `<div><span>Virou crédito</span><span>${brl(a.credit_issued_cents)}</span></div>` : ''}
      ${a.last_contact ? `<div><span>Último contato</span><span>${RESULTADOS[a.last_contact.outcome]} · ${esc(MOTIVOS[a.last_contact.reason])} · ${esc(a.last_contact.by)}</span></div>` : ''}
    </div>
    ${acoes.length ? `<div class="acoes">${acoes.join('')}</div>` : ''}
    ${fin() && pode('remover_item') && a.status === 'confirmed' && (a.items || []).length > 1 ? painelRetirar(a) : ''}
    ${fin() && opera && a.status === 'confirmed' ? painelRetencao(a) : ''}

  </div></div>`;
}

async function carregarProfs() {
  s.profs = [];
  try { s.profs = (await api(`/staff/professionals?${cq()}`)).data; render(); } catch { /* opcional */ }
}

// ---------------------------------------------------------------- retirar procedimento (gerente+)
function painelRetirar(a) {
  const r = s.tirar && s.tirar.id === a.id ? s.tirar : null;
  if (!r) return `<div class="cartao" style="display:grid;gap:8px;background:var(--fundo)"><b>A cliente quer tirar um procedimento da visita?</b>
    <div class="sub">Só gerência. O valor do item volta com o mesmo desconto da visita.</div>
    <button class="btn sec" data-tirar="abrir">Retirar procedimento</button></div>`;
  const pagoPix = (a.paid_cents || 0) > 0, pagoCredito = !pagoPix && a.credit_used_cents;
  const opcoes = pagoPix ? [['credito', 'Virar crédito'], ['estorno', 'Estornar no Pix']] : pagoCredito ? [['credito', 'Virar crédito']] : [['sem_valor', 'Abater do valor a pagar']];
  if (!opcoes.some(([k]) => k === r.outcome)) r.outcome = opcoes[0][0];
  return `<div class="cartao" style="display:grid;gap:12px;background:var(--fundo)">
    <b>Retirar procedimento</b>
    <div class="grupo" role="group" aria-label="Procedimento" style="flex-wrap:wrap">${a.items.map((i) => `<button data-tiritem="${i.id}" aria-pressed="${r.item === i.id}">${esc(i.name)} · ${i.quantity} ${esc(i.unit_label)} · ${brl(i.total_cents)}</button>`).join('')}</div>
    <div class="grupo" role="group" aria-label="O que fazer com o valor">${opcoes.map(([k, v]) => `<button data-tirout="${k}" aria-pressed="${r.outcome === k}">${v}</button>`).join('')}</div>
    <label class="campo">Motivo<input type="text" data-tircampo="reason" maxlength="300" value="${esc(r.reason || '')}" placeholder="Ex.: decidiu fazer só o ácido"></label>
    <div class="sub">Prefira crédito: mantém o valor na casa. Estorno devolve pelo mesmo Pix.</div>
    <div class="acoes"><button class="btn ${r.outcome === 'estorno' ? 'perigo' : ''}" data-tirar="confirmar" ${r.item && (r.reason || '').trim().length >= 3 ? '' : 'disabled'}>Confirmar</button><button class="btn sec" data-tirar="fechar">Voltar</button></div>
  </div>`;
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
      <label class="campo">Novo dia<select data-retcampo="day">${dias.map((d) => `<option value="${d}" ${d === r.day ? 'selected' : ''}>${rotuloDia(d, { weekday: 'short', day: 'numeric', month: 'short' })}</option>`).join('')}</select></label>
      ${r.buscando ? '<p class="sub">Buscando horários…</p>' : r.slots?.length ? `<div class="slots">${r.slots.map((x, i) => `<button class="slot" data-retslot="${i}" aria-pressed="${r.slot === x}"><b>${hora(x.starts_at)}</b>${x.period_label}</button>`).join('')}</div>` : '<p class="sub">Sem horário livre neste dia.</p>'}` : ''}
    ${r.outcome === 'credito' ? (pago ? `<div class="sub">A reserva é cancelada sem estorno e ${brl(pago)} ficam como crédito da cliente para a próxima reserva.</div>` : '<p class="erro">Esta reserva não tem valor pago. Remarque ou cancele.</p>') : ''}
    ${r.outcome === 'cancelado' ? `<div class="sub">${pago && a.paid_cents ? `Devolve ${brl(a.paid_cents)} pelo mesmo Pix.` : 'Sem valor a devolver.'} Use só depois de oferecer remarcação e crédito.</div>` : ''}
    ${r.outcome === 'mantido' ? '<div class="sub">Registra o contato e mantém a reserva como está.</div>' : ''}
    <div class="acoes"><button class="btn ${r.outcome === 'cancelado' ? 'perigo' : ''}" data-ret="confirmar" ${podeConfirmarRet(a) ? '' : 'disabled'}>Confirmar</button><button class="btn sec" data-ret="fechar">Voltar</button></div>
  </div>`;
}
const podeConfirmarRet = (a) => { const r = s.ret; if (!r?.reason || !r.outcome) return false; if (r.outcome === 'remarcado') return !!r.slot; if (r.outcome === 'credito') return !!(a.paid_cents || a.credit_used_cents); return true; };
async function buscarRemarcacao() {
  const r = s.ret; r.slot = null; r.slots = []; r.buscando = true; render();
  try { r.slots = (await api(`/staff/appointments/${r.id}/reschedule-options?day=${r.day}`)).slots; } catch (e) { aviso(e.message); }
  r.buscando = false; render();
}

// ---------------------------------------------------------------- relatório de retenção
async function carregarRetencao() {
  const to = hoje(), from = somaDias(to, -(s.rt?.dias || 30));
  try { s.rt = { ...(s.rt || { dias: 30 }), resp: await api(`/staff/retention?from=${from}&to=${to}&${cq()}`) }; } catch (e) { aviso(e.message); s.rt = { dias: 30, resp: { by_outcome: [], by_reason: [], by_staff: [], recent: [] } }; }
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
  if (s.servicos.length) return;
  s.servicos = (await api(`/staff/services?${cq()}`)).data;
}
async function buscarSlots() {
  const rv = s.rv; rv.slot = null; rv.slots = [];
  if (!rv.serviceId) return render();
  rv.dia ||= hoje(); rv.ocupado = true; render();
  try {
    const r = await api(`/staff/availability?service_id=${rv.serviceId}&from=${rv.dia}&to=${rv.dia}&${cq()}`);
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
      <div><span>Procedimento</span><span>${esc(a.service_name)}</span></div>
      <div${fin() ? '' : ' hidden'}><span>Valor</span><span>${brl(a.price_cents)} · paga na clínica${a.discount_cents ? ` (desconto de ${brl(a.discount_cents)})` : ''}</span></div></div>
      <div class="acoes"><button class="btn" data-acao="nova-reserva">Fazer outra reserva</button>${pode('agenda') ? '<button class="btn sec" data-aba="agenda">Ver na agenda</button>' : ''}</div></div>`;
  }
  const dias = [...Array(21)].map((_, i) => somaDias(hoje(), i));
  return `<div><h2>${fin() ? 'Nova reserva sem pagamento online' : 'Nova reserva'}</h2><div class="sub">${fin() ? 'Entra confirmada na agenda, com pagamento na clínica. O horário some do site na hora.' : `Entra confirmada na agenda de ${esc(uni()?.name || 'sua unidade')} e ocupa a vaga do horário na hora.`}</div></div>
  <div class="duas">
    <section class="cartao" style="display:grid;gap:14px">
      <div class="grade">
        <label class="campo">Procedimento<select data-rv="serviceId"><option value="">Escolha…</option>${s.servicos.map((x) => `<option value="${x.id}" ${x.id === rv.serviceId ? 'selected' : ''}>${esc(x.name)}${fin() ? ` · ${brl(x.price_cents)}/` : ''}${fin() ? esc(x.unit_label || 'ml') : ''}</option>`).join('')}</select></label>
        ${serv && serv.max_qty > serv.min_qty ? `<label class="campo">Quantidade<select data-rv="qtd">${Array.from({ length: serv.max_qty - serv.min_qty + 1 }, (_, k) => serv.min_qty + k).map((q) => `<option value="${q}" ${q === (rv.qtd || serv.min_qty) ? 'selected' : ''}>${q} ${esc(serv.unit_label)} · ${brl(serv.price_cents * q)}</option>`).join('')}</select></label>` : ''}
        <label class="campo">Data<select data-rv="dia">${dias.map((d) => `<option value="${d}" ${d === rv.dia ? 'selected' : ''}>${rotuloDia(d, { weekday: 'short', day: 'numeric', month: 'short' })}</option>`).join('')}</select></label>
      </div>
      ${!rv.serviceId ? '<p class="vazio">Escolha o procedimento para ver os horários.</p>'
        : rv.ocupado ? '<p class="vazio">Buscando horários…</p>'
        : rv.slots.length ? `<div class="slots">${rv.slots.map((x, i) => `<button class="slot" data-slot="${i}" aria-pressed="${rv.slot === x}"><b>${hora(x.starts_at)}</b>${x.unit_left} vaga${x.unit_left > 1 ? 's' : ''}</button>`).join('')}</div>`
        : '<p class="vazio">Sem horário livre neste dia.</p>'}
    </section>
    <form id="f-reserva" class="cartao" style="display:grid;gap:12px" novalidate>
      <h3>Cliente</h3>
      <label class="campo">Nome<input type="text" name="name" required autocomplete="off"></label>
      <label class="campo">WhatsApp<input type="tel" name="phone" placeholder="(11) 98765-4321" required inputmode="numeric"></label>
      <label class="campo">E-mail <span class="sub">(opcional)</span><input type="email" name="email"></label>
      ${fin() && rv.creditos?.length ? `<label class="campo">Crédito da cliente<select name="credit_id"><option value="">Não usar crédito</option>${rv.creditos.map((c) => `<option value="${c.id}">Usar ${brl(c.amount_cents)} (${esc(c.origin_service)}, de ${fmt(c.created_at, { day: '2-digit', month: '2-digit' })})</option>`).join('')}</select></label>` : ''}
      ${fin() ? campoDesconto(serv ? serv.price_cents * (rv.qtd || serv.min_qty) : 0) : ''}
      <label class="campo">Observação <span class="sub">(opcional)</span><textarea name="notes" maxlength="500" placeholder="Ex.: fechou pelo Instagram, paga no cartão na clínica"></textarea></label>
      <label class="check"><input type="checkbox" name="consent" required> A cliente autorizou o uso dos dados para o atendimento</label>
      <button class="btn" type="submit" ${rv.slot ? '' : 'disabled'}>${rv.slot ? `Confirmar · ${hora(rv.slot.starts_at)}` : 'Escolha um horário'}</button>
    </form>
  </div>`;
}

function campoDesconto(total) {
  const cap = s.me?.discount_cap_pct;
  const linhaTotal = `<div class="linhas"><div><span>Valor de tabela</span><span>${total ? brl(total) : '—'}</span></div></div>`;
  if (cap === 0) return `${linhaTotal}<div class="sub">Seu cargo não dá desconto. Se precisar, chame a gerência.</div>`;
  const lim = cap == null ? 'sem limite' : `até ${cap}%${total ? ` (${brl(Math.floor((total * cap) / 100))})` : ''}`;
  return `${linhaTotal}
    <div class="grade"><label class="campo">Desconto em R$ <span class="sub">(${lim})</span><input type="text" name="discount" inputmode="decimal" placeholder="0,00"></label>
    <label class="campo" style="grid-column:span 2">Motivo do desconto <span class="sub">(obrigatório se houver)</span><input type="text" name="discount_reason" maxlength="300" placeholder="Ex.: campanha de inauguração"></label></div>`;
}

// ---------------------------------------------------------------- procedimentos
function telaProcedimentos() {
  if (!s.servicos.length && !s.catalogoCarregado) { garantirCatalogo().then(() => { s.catalogoCarregado = true; render(); }).catch((e) => aviso(e.message)); return '<p class="vazio">Carregando…</p>'; }
  const e = s.editServ;
  const linha = (x) => `<tr>
    <td><b>${esc(x.name)}</b><div class="sub">${esc(x.category)}</div></td>
    ${fin() ? `<td class="num">${brl(x.price_cents)} <span class="sub">por ${esc(x.unit_label || 'ml')}</span></td>` : ''}
    <td>${x.min_qty === x.max_qty ? `${x.min_qty} ${esc(x.unit_label || 'ml')}` : `${x.min_qty} a ${x.max_qty} ${esc(x.unit_label || 'ml')}`}</td>
    ${site() ? `<td class="opc">${x.bookable_online ? '<span class="st completed">No site</span>' : '<span class="st">Só equipe</span>'}</td>` : `<td class="opc">${x.capacity_per_block} por horário</td>`}
    <td class="num"><button class="btn sec mini" data-editar="${x.id}">Editar</button></td></tr>`;
  return `<div class="cabeca"><div><h2>Procedimentos · ${esc(uni()?.name || '')}</h2><div class="sub">${fin() ? 'Preço por ml desta unidade. Total = preço do ml × quantidade. Reservas já feitas mantêm o valor da época.' : 'Quantidade que a vendedora pode programar em cada reserva, e quantas reservas cabem em cada horário.'}</div></div>
    <button class="btn" data-editar="novo">Adicionar procedimento</button></div>
    ${e ? formServico(e) : ''}
    <table class="tabela"><thead><tr><th>Procedimento</th>${fin() ? '<th class="num">Preço</th>' : ''}<th>Quantidade</th><th class="opc">${site() ? 'Onde aparece' : 'Vagas'}</th><th></th></tr></thead>
    <tbody>${s.servicos.map(linha).join('') || '<tr><td colspan="5" class="vazio">Nenhum procedimento.</td></tr>'}</tbody></table>`;
}
function formServico(id) {
  const x = id === 'novo' ? { name: '', category: 'injetavel', duration_min: 30, buffer_before_min: 0, buffer_after_min: 10, price_cents: 0, bookable_online: true, requires_anamnesis: true, capacity_per_block: 3, unit_label: 'ml', min_qty: 1, max_qty: 1, short_benefit: '', objectives: [], info_session: '', info_result: '', info_recovery: '', info_comfort: '' } : s.servicos.find((v) => v.id === id);
  if (!x) return '';
  return `<form id="f-servico" class="cartao" style="display:grid;gap:14px" novalidate>
    <h3>${id === 'novo' ? 'Novo procedimento' : 'Editar ' + esc(x.name)}</h3>
    <div class="grade">
      <label class="campo" style="grid-column:span 2">Nome<input type="text" name="name" value="${esc(x.name)}" required></label>
      ${fin() ? `<label class="campo">Preço por ml (R$)<input type="text" name="price" inputmode="decimal" value="${(x.price_cents / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}" required></label>` : ''}
      <label class="campo">Quantidade mínima (ml)<input type="number" name="min_qty" min="1" max="20" value="${x.min_qty ?? 1}" required></label>
      <label class="campo">Quantidade máxima (ml)<input type="number" name="max_qty" min="1" max="20" value="${x.max_qty ?? 1}" required></label>
      ${site() ? `<label class="campo" style="grid-column:span 2">Frase curta no site <span class="sub">(até 90 caracteres, sem promessa de resultado)</span><input type="text" name="short_benefit" maxlength="90" value="${esc(x.short_benefit || '')}" placeholder="Ex.: volume e contorno com aspecto natural"></label>
      <label class="campo" style="grid-column:span 2">Objetivos <span class="sub">(separados por vírgula; ainda não aparecem no site)</span><input type="text" name="objectives" value="${esc((x.objectives || []).join(', '))}" placeholder="Ex.: lábios, contorno"></label>
      <div style="grid-column:1/-1" class="sub"><b>Ficha no site</b> (aparece quando a cliente toca no procedimento; igual em todas as unidades; use faixas médias, sem promessa)</div>
      <label class="campo" style="grid-column:span 2">Duração do procedimento<input type="text" name="info_session" maxlength="60" value="${esc(x.info_session || '')}" placeholder="Ex.: 30 a 45 min"></label>
      <label class="campo" style="grid-column:span 2">Duração do resultado<input type="text" name="info_result" maxlength="60" value="${esc(x.info_result || '')}" placeholder="Ex.: 9 a 12 meses, em média"></label>
      <label class="campo" style="grid-column:span 2">Recuperação<input type="text" name="info_recovery" maxlength="60" value="${esc(x.info_recovery || '')}" placeholder="Ex.: volta à rotina no mesmo dia"></label>
      <label class="campo" style="grid-column:span 2">Anestesia e desconforto<input type="text" name="info_comfort" maxlength="60" value="${esc(x.info_comfort || '')}" placeholder="Ex.: anestésico tópico"></label>` : ''}
      <label class="campo">Duração estimada (min)<input type="number" name="duration_min" min="5" max="600" step="5" value="${x.duration_min}" required></label>
      <label class="campo">Intervalo depois (min)<input type="number" name="buffer_after_min" min="0" max="120" step="5" value="${x.buffer_after_min}"></label>
      <label class="campo">Categoria<input type="text" name="category" value="${esc(x.category)}"></label>
      <label class="campo">Vagas por horário<input type="number" name="capacity_per_block" min="1" max="50" value="${x.capacity_per_block ?? 3}" required></label>
    </div>
    <div style="display:flex;gap:18px;flex-wrap:wrap" ${site() ? '' : 'hidden'}>
      <label class="check"><input type="checkbox" name="bookable_online" ${x.bookable_online ? 'checked' : ''}> Aparece no site para a cliente</label>
      <label class="check"><input type="checkbox" name="requires_anamnesis" ${x.requires_anamnesis ? 'checked' : ''}> Pede ficha de saúde</label>
    </div>
    <div class="sub">Vagas por horário: quantas reservas deste procedimento cabem em cada bloco de chegada. O limite da unidade (somando todos) vale junto.</div>
    <div class="acoes"><button class="btn" type="submit">Salvar</button><button class="btn sec" type="button" data-editar="">Cancelar</button>
      ${id !== 'novo' ? `<button class="btn perigo" type="button" data-remover="${id}" style="margin-left:auto">Remover procedimento</button>` : ''}</div>
  </form>`;
}

// ---------------------------------------------------------------- unidades e fechamentos
const DIAS_SEM = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
const PERIODOS_U = [['manha', 'Manhã'], ['tarde', 'Tarde'], ['noite', 'Noite']];
async function carregarUnidades() {
  try {
    const r = await api('/staff/units');
    s.un = { lista: r.data, sel: s.un?.sel && r.data.some((u) => u.id === s.un.sel) ? s.un.sel : r.data[0]?.id, editar: null, fech: [], afetadas: s.un?.afetadas || null };
    if (s.un.sel) {
      s.un.fech = (await api(`/staff/units/${s.un.sel}/closures?from=${hoje()}&to=${somaDias(hoje(), 90)}`)).data;
      s.un.profs = (await api(`/staff/units/${s.un.sel}/professionals`)).data;
    }
  } catch (e) { aviso(e.message); s.un = { lista: [], fech: [], profs: [] }; }
  render();
}
function telaUnidades() {
  if (!s.un) { carregarUnidades(); return '<p class="vazio">Carregando…</p>'; }
  const u = s.un.lista.find((x) => x.id === s.un.sel);
  const admin = pode('unidades');
  const horarios = (x) => [1, 2, 3, 4, 5, 6, 0].map((d) => { const hs = x.hours.filter((h) => h.weekday === d); return `<tr><td>${DIAS_SEM[d]}</td>${PERIODOS_U.map(([p]) => { const h = hs.find((y) => y.period === p); return `<td>${h ? `${h.start}–${h.end}` : '<span class="sub">fechado</span>'}</td>`; }).join('')}</tr>`; }).join('');
  return `<div class="cabeca"><div><h2>Unidades</h2><div class="sub">Funcionamento, vagas por horário e fechamentos de agenda.</div></div>
      ${admin ? '<button class="btn" data-un="nova">Adicionar unidade</button>' : ''}</div>
    ${s.un.lista.length > 1 ? `<div class="grupo">${s.un.lista.map((x) => `<button data-unsel="${x.id}" aria-pressed="${x.id === s.un.sel}">${esc(x.name)}</button>`).join('')}</div>` : ''}
    ${s.un.editar ? formUnidade(s.un.editar === 'nova' ? null : u) : ''}
    ${u && !s.un.editar ? `<section class="cartao" style="display:grid;gap:10px">
      <div class="cabeca"><div><h3>${esc(u.name)} ${u.active ? '' : '<span class="st canceled">fora do site</span>'}</h3><div class="sub">/${esc(u.slug)}${u.address ? ' · ' + esc(u.address) : ''}</div></div>
        ${admin ? `<div class="acoes"><button class="btn sec mini" data-un="editar">Editar</button><button class="btn perigo mini" data-un="arquivar">Remover</button></div>` : ''}</div>
      <div class="grade">
        <div><div class="sub">Vagas por horário (unidade)</div><b>${u.unit_capacity_per_block}</b></div>
        <div><div class="sub">Antecedência mínima</div><b>${u.min_lead_minutes} min</b></div>
        <div><div class="sub">Agenda aberta</div><b>${u.booking_horizon_days} dias</b></div>
        <div><div class="sub">WhatsApp</div><b>${esc(telBonito(u.whatsapp_e164 || ''))}</b></div>
        <div><div class="sub">Responsável técnico</div><b>${u.rt_name ? esc(u.rt_name) + (u.rt_registry ? ' · ' + esc(u.rt_registry) : '') : '<span class="sub">a preencher</span>'}</b></div>
      </div>
      <table class="tabela"><thead><tr><th>Dia</th>${PERIODOS_U.map(([, n]) => `<th>${n}</th>`).join('')}</tr></thead><tbody>${horarios(u)}</tbody></table>
    </section>` : ''}
    ${u ? `<section class="cartao" style="display:grid;gap:12px">
      <h3>Fechar dia ou período</h3>
      <div class="sub">${site() ? 'O site para de vender os horários na hora.' : 'A agenda para de aceitar reservas nesse trecho na hora.'} Reservas já feitas no trecho não são canceladas: a lista aparece abaixo para a equipe avisar e remarcar.</div>
      <form id="f-fechar" class="grade" novalidate>
        <label class="campo">Dia<input type="date" name="date" min="${hoje()}" required></label>
        <label class="campo">Trecho<select name="period"><option value="dia">Dia inteiro</option>${PERIODOS_U.map(([p, n]) => `<option value="${p}">${n}</option>`).join('')}</select></label>
        <label class="campo" style="grid-column:span 2">Motivo<input type="text" name="reason" maxlength="200" placeholder="Ex.: feriado, treinamento, manutenção" required></label>
        <div style="align-self:end"><button class="btn" type="submit">Fechar</button></div>
      </form>
      ${s.un.afetadas ? `<div class="cartao" style="background:var(--fundo)"><b>${s.un.afetadas.length ? `${s.un.afetadas.length} reserva(s) no trecho fechado: avise e remarque` : 'Nenhuma reserva no trecho fechado.'}</b>
        ${s.un.afetadas.map((a) => `<div>${hora(a.starts_at)} · ${esc(a.customer_name)} · <a href="https://wa.me/${esc(a.customer_phone.replace('+', ''))}" target="_blank" rel="noopener">${esc(telBonito(a.customer_phone))}</a></div>`).join('')}</div>` : ''}
      ${s.un.fech.length ? `<table class="tabela"><thead><tr><th>Fechado</th><th>Motivo</th><th class="opc">Por</th><th></th></tr></thead><tbody>
        ${s.un.fech.map((c) => `<tr><td>${cap(fmt(c.starts_at, { weekday: 'short', day: 'numeric', month: 'short' }))}, ${hora(c.starts_at)}–${diaDe(c.ends_at) > diaDe(c.starts_at) ? '24:00' : hora(c.ends_at)}</td><td>${esc(c.reason)}</td><td class="opc">${esc(c.by || '')}</td><td class="num"><button class="btn sec mini" data-reabrir="${c.id}">Reabrir</button></td></tr>`).join('')}</tbody></table>` : '<p class="sub">Nenhum fechamento nos próximos 90 dias.</p>'}
    </section>` : ''}
    ${u ? secaoProfissionais() : ''}`;
}
const CONSELHOS = ['CRM', 'CRO', 'CRBM', 'COREN', 'CRF', 'Outro'];
function secaoProfissionais() {
  const edita = pode('profissionais'), ps = s.un.profs || [];
  return `<section class="cartao" style="display:grid;gap:12px">
    <h3>Profissionais da unidade</h3>
    <div class="sub">Só para registrar quem aplicou ao concluir o atendimento. A cliente não escolhe profissional: reserva a unidade e o horário de chegada.</div>
    ${edita ? `<form id="f-prof" class="grade" novalidate>
      <label class="campo" style="grid-column:span 2">Nome<input type="text" name="name" maxlength="120" required></label>
      <label class="campo">Conselho<select name="council"><option value="">—</option>${CONSELHOS.map((c) => `<option>${c}</option>`).join('')}</select></label>
      <label class="campo">Número<input type="text" name="council_number" maxlength="20"></label>
      <label class="campo">UF<input type="text" name="council_uf" maxlength="2" placeholder="SP"></label>
      <div style="align-self:end"><button class="btn" type="submit">Adicionar</button></div>
    </form>` : ''}
    ${ps.length ? `<table class="tabela"><thead><tr><th>Nome</th><th class="opc">Registro</th><th class="opc">Atendimentos</th><th></th></tr></thead><tbody>
      ${ps.map((p) => `<tr><td>${esc(p.name)} ${p.active ? '' : '<span class="st canceled">inativa</span>'}</td><td class="opc">${esc([p.council, p.council_number, p.council_uf].filter(Boolean).join(' '))}</td><td class="opc">${p.atendimentos}</td>
        <td class="num">${edita ? `<button class="btn sec mini" data-profativa="${p.id}" data-v="${p.active ? '0' : '1'}">${p.active ? 'Desativar' : 'Reativar'}</button>` : ''}</td></tr>`).join('')}</tbody></table>`
      : '<p class="sub">Nenhuma profissional cadastrada.</p>'}
  </section>`;
}
function formUnidade(u) {
  const x = u || { name: '', slug: '', address: '', whatsapp_e164: '', unit_capacity_per_block: 2, min_lead_minutes: 60, booking_horizon_days: 30, rt_name: '', rt_registry: '', active: true,
    hours: [1, 2, 3, 4, 5, 6].flatMap((d) => [{ weekday: d, period: 'manha', start: '10:00', end: '13:00' }, { weekday: d, period: 'tarde', start: '13:00', end: '18:00' }, { weekday: d, period: 'noite', start: '18:00', end: '20:00' }]) };
  const h = (d, p) => x.hours.find((y) => y.weekday === d && y.period === p);
  return `<form id="f-unidade" class="cartao" style="display:grid;gap:14px" novalidate>
    <h3>${u ? 'Editar ' + esc(u.name) : 'Nova unidade'}</h3>
    <div class="grade">
      <label class="campo">Nome<input type="text" name="name" value="${esc(x.name)}" required></label>
      ${site() ? `<label class="campo">Endereço curto (site) <span class="sub">(opcional)</span><input type="text" name="slug" value="${esc(x.slug || '')}" placeholder="gerado pelo nome"></label>` : ''}
      <label class="campo" style="grid-column:span 2">Endereço <span class="sub">(opcional, do jeito que quiser)</span><input type="text" name="address" value="${esc(x.address || '')}" placeholder="Rua, número, bairro"></label>
      <label class="campo">WhatsApp <span class="sub">(opcional)</span><input type="tel" name="whats" value="${esc(x.whatsapp_e164 ? telBonito(x.whatsapp_e164) : '')}" placeholder="(11) 91962-6530"></label>
      <label class="campo">Vagas por horário<input type="number" name="unit_capacity_per_block" min="1" max="50" value="${x.unit_capacity_per_block}"></label>
      ${site() ? `<label class="campo">Antecedência mínima (min)<input type="number" name="min_lead_minutes" min="0" max="2880" step="15" value="${x.min_lead_minutes}"></label>
      <label class="campo">Agenda aberta (dias)<input type="number" name="booking_horizon_days" min="1" max="180" value="${x.booking_horizon_days}"></label>
      <label class="campo">Responsável técnico<input type="text" name="rt_name" value="${esc(x.rt_name || '')}"></label>
      <label class="campo">Registro no conselho<input type="text" name="rt_registry" value="${esc(x.rt_registry || '')}" placeholder="CRBM 00.000"></label>` : ''}
    </div>
    <label class="check" ${site() ? '' : 'hidden'}><input type="checkbox" name="active" ${x.active ? 'checked' : ''}> Aparece no site para agendamento</label>
    <table class="tabela"><thead><tr><th>Dia</th>${PERIODOS_U.map(([, n]) => `<th>${n}</th>`).join('')}</tr></thead><tbody>
      ${[1, 2, 3, 4, 5, 6, 0].map((d) => `<tr><td>${DIAS_SEM[d]}</td>${PERIODOS_U.map(([p]) => { const v = h(d, p); return `<td><label class="check" style="font-size:12px"><input type="checkbox" name="on-${d}-${p}" ${v ? 'checked' : ''}> abre</label>
        <div style="display:flex;gap:4px;margin-top:4px"><input type="text" name="ini-${d}-${p}" value="${v?.start || ''}" placeholder="10:00" style="height:34px;width:70px"><input type="text" name="fim-${d}-${p}" value="${v?.end || ''}" placeholder="13:00" style="height:34px;width:70px"></div></td>`; }).join('')}</tr>`).join('')}
    </tbody></table>
    <div class="sub">O fim do período é exclusivo: tarde 13:00–18:00 tem o último horário às 17:45.</div>
    <div class="acoes"><button class="btn" type="submit">Salvar</button><button class="btn sec" type="button" data-un="cancelar">Cancelar</button></div>
  </form>`;
}

// ---------------------------------------------------------------- equipe
function telaEquipe() {
  if (!s.todasUnis && !s.carregandoUnis) { s.carregandoUnis = true; api('/staff/units').then((r) => { s.todasUnis = r.data; render(); }).catch(() => {}); }
  if (!s.users.length) { api('/staff/users').then((r) => { s.users = r.data; render(); }).catch((e) => aviso(e.message)); return '<p class="vazio">Carregando…</p>'; }
  const quando = (d) => (d ? fmt(d, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : 'nunca');
  return `<div class="cabeca"><div><h2>Equipe</h2><div class="sub">Cada pessoa entra com o próprio e-mail. O papel define o que ela vê.</div></div>
    <button class="btn" data-user="novo">Adicionar pessoa</button></div>
    ${s.editUser === 'novo' ? `<form id="f-user" class="cartao" style="display:grid;gap:12px" novalidate><h3>Nova pessoa</h3><div class="grade">
      <label class="campo">Nome<input type="text" name="name" required></label><label class="campo">E-mail<input type="email" name="email" required></label>
      <label class="campo">Papel<select name="role">${Object.entries(ROLES).map(([k, v]) => `<option value="${k}" ${k === 'vendedor' ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <label class="campo">Senha inicial<input type="text" name="password" minlength="10" required autocomplete="off" placeholder="mín. 10 caracteres"></label></div>
      ${escolhaUnidades('novo', [])}
      <div class="sub">Passe a senha para a pessoa por um canal seguro e peça para trocar em “Minha conta”.</div>
      <div class="acoes"><button class="btn" type="submit">Criar acesso</button><button class="btn sec" type="button" data-user="">Cancelar</button></div></form>` : ''}
    <div class="cartao" style="font-size:13px"><b>O que cada papel vê</b> · Administrador: tudo · Gerente: agenda e procedimentos · Vendas: nova reserva e só as reservas que ela fez, na unidade dela · Recepção: agenda da unidade (check-in, falta, cancelamento) e nova reserva</div>
    <table class="tabela"><thead><tr><th>Pessoa</th><th>Papel</th><th>Unidades</th><th class="opc">Último acesso</th><th></th></tr></thead><tbody>
    ${s.users.map((u) => `<tr style="${u.active ? '' : 'opacity:.5'}"><td><b>${esc(u.name)}</b><div class="sub">${esc(u.email)}</div></td>
      <td><select data-papel="${u.id}" aria-label="Papel de ${esc(u.name)}" ${u.active ? '' : 'disabled'}>${Object.entries(ROLES).map(([k, v]) => `<option value="${k}" ${k === u.role ? 'selected' : ''}>${v}</option>`).join('')}</select></td>
      <td>${s.editUnis === u.id ? `<form id="f-unis" data-id="${u.id}">${escolhaUnidades(u.id, u.clinic_ids || [])}<div class="acoes"><button class="btn mini" type="submit">Salvar</button><button class="btn sec mini" type="button" data-unis="">Cancelar</button></div></form>`
        : `${(u.clinic_ids || []).length ? u.clinic_ids.map((id) => esc(nomeUnidade(id))).join(', ') : 'Todas'} <button class="btn link mini" data-unis="${u.id}" ${u.active ? '' : 'disabled'}>Alterar</button>`}</td>
      <td class="opc">${quando(u.last_login_at)}</td>
      <td class="num"><button class="btn sec mini" data-senha="${u.id}">Nova senha</button> <button class="btn ${u.active ? 'perigo' : 'sec'} mini" data-ativo="${u.id}">${u.active ? 'Desativar' : 'Reativar'}</button></td></tr>`).join('')}
    </tbody></table>`;
}

/** Unidade criada, editada ou arquivada: atualiza o seletor do menu e a lista da equipe. */
async function recarregarUnidades() { s.todasUnis = null; s.carregandoUnis = false; try { s.me = await api('/staff/me'); } catch { /* segue */ } }
function nomeUnidade(id) { return s.todasUnis ? s.todasUnis.find((c) => c.id === id)?.name || 'unidade removida' : '…'; }
function escolhaUnidades(chave, marcadas) {
  if (!s.todasUnis) return '<span class="sub">Carregando unidades…</span>';
  return `<fieldset class="campo" style="border:0;padding:0;margin:0"><legend>Unidades <span class="sub">(nenhuma marcada = todas; vendas e recepção precisam de uma)</span></legend>
    <div style="display:flex;gap:12px;flex-wrap:wrap">${s.todasUnis.map((c) => `<label class="check"><input type="checkbox" name="uni_${chave}" value="${c.id}" ${marcadas.includes(c.id) ? 'checked' : ''}> ${esc(c.name)}</label>`).join('')}</div></fieldset>`;
}
const unidadesMarcadas = (form, chave) => [...form.querySelectorAll(`input[name="uni_${chave}"]:checked`)].map((i) => i.value);

// ---------------------------------------------------------------- conta
function telaConta() {
  return `<div><h2>Minha conta</h2><div class="sub">${esc(s.me.name)} · ${esc(s.me.email)} · ${esc(s.me.role_label)}</div></div>
  <form id="f-senha" class="cartao" style="display:grid;gap:12px;max-width:420px" novalidate><h3>Trocar senha</h3>
    <label class="campo">Senha atual<input type="password" name="current_password" autocomplete="current-password" required></label>
    <label class="campo">Nova senha<input type="password" name="new_password" autocomplete="new-password" minlength="10" required><span class="sub">Mínimo de 10 caracteres.</span></label>
    <button class="btn" type="submit">Salvar nova senha</button></form>
  <div><button class="btn sec" data-acao="sair">Sair do painel</button></div>`;
}

const TELAS = { unidades: telaUnidades, retencao: telaRetencao, agenda: telaAgenda, reservar: telaReservar, procedimentos: telaProcedimentos, equipe: telaEquipe, conta: telaConta };

// ---------------------------------------------------------------- eventos
document.addEventListener('click', async (ev) => {
  const b = ev.target.closest('button, [data-fechar], [data-abrir-dia]'); if (!b) return;
  if (b.dataset.fechar && (ev.target === b || b.tagName === 'BUTTON')) { s.ag.sel = null; s.ret = null; return render(); }
  if (b.dataset.aba) { s.aba = b.dataset.aba; mem.set('aba', s.aba); s.ag.sel = null; if (s.aba === 'agenda') s.ag.resp = null; return render(); }
  if (b.dataset.modo) { s.ag.modo = b.dataset.modo; s.ag.resp = null; return render(); }
  if (b.dataset.nav !== undefined) { const n = Number(b.dataset.nav); s.ag.dia = n === 0 ? hoje() : somaDias(s.ag.dia || hoje(), n * (s.ag.modo === 'semana' ? 7 : 1)); s.ag.resp = null; return render(); }
  if (b.dataset.abrirDia) { s.ag.dia = b.dataset.abrirDia; s.ag.modo = 'dia'; s.ag.resp = null; return render(); }
  if (b.dataset.ver) { s.ag.sel = b.dataset.ver; s.ret = null; s.tirar = null; return render(); }
  if (b.dataset.profativa) {
    try { await api(`/staff/units/${s.un.sel}/professionals/${b.dataset.profativa}`, { method: 'PATCH', body: { active: b.dataset.v === '1' } }); s.profs = null; aviso(b.dataset.v === '1' ? 'Profissional reativada.' : 'Profissional desativada.'); return carregarUnidades(); } catch (e) { return aviso(e.message); }
  }
  if (b.dataset.tiritem) { s.tirar.item = b.dataset.tiritem; return render(); }
  if (b.dataset.tirout) { s.tirar.outcome = b.dataset.tirout; return render(); }
  if (b.dataset.tirar === 'abrir') { s.tirar = { id: s.ag.sel }; return render(); }
  if (b.dataset.tirar === 'fechar') { s.tirar = null; return render(); }
  if (b.dataset.tirar === 'confirmar') {
    const r = s.tirar, a = s.ag.resp.data.find((x) => x.id === r.id), it = a.items.find((i) => i.id === r.item);
    const txt = { credito: 'vira crédito da cliente', estorno: 'é devolvido pelo Pix', sem_valor: 'sai do valor a pagar' }[r.outcome];
    if (!confirm(`Retirar ${it.name} da visita? O valor ${txt}.`)) return;
    try {
      const x = await api(`/staff/appointments/${r.id}/items/${r.item}/remove`, { method: 'POST', body: { outcome: r.outcome, reason: r.reason.trim() } });
      aviso(`Retirado. ${brl(x.value_cents)} ${txt}.`); s.tirar = null;
      const i = s.ag.resp.data.findIndex((y) => y.id === r.id); s.ag.resp.data[i] = x.appointment; render();
    } catch (e) { aviso(e.message); }
    return;
  }
  if (b.dataset.status) {
    const st = b.dataset.status; let reason;
    if (st === 'canceled') { reason = prompt('Motivo do cancelamento (opcional):', ''); if (reason === null) return; }
    if (st === 'no_show' && !confirm('Marcar que a cliente faltou?')) return;
    const prof = st === 'completed' ? document.getElementById('quem-aplicou')?.value || undefined : undefined;
    try { const r = await api(`/staff/appointments/${s.ag.sel}/status`, { method: 'POST', body: { status: st, reason: reason || undefined, professional_id: prof } });
      aviso(st === 'canceled' ? (r.refund ? 'Cancelada. Pix devolvido à cliente.' : 'Reserva cancelada.') : 'Status atualizado.');
      const i = s.ag.resp.data.findIndex((x) => x.id === s.ag.sel); s.ag.resp.data[i] = r.appointment; render();
    } catch (e) { aviso(e.message); }
    return;
  }
  if (b.dataset.slot) { s.rv.slot = s.rv.slots[Number(b.dataset.slot)]; return render(); }
  if (b.dataset.unsel) { s.un.sel = b.dataset.unsel; s.un.afetadas = null; return carregarUnidades(); }
  if (b.dataset.un === 'nova') { s.un.editar = 'nova'; return render(); }
  if (b.dataset.un === 'editar') { s.un.editar = 'editar'; return render(); }
  if (b.dataset.un === 'cancelar') { s.un.editar = null; return render(); }
  if (b.dataset.un === 'arquivar') {
    if (!confirm('Remover esta unidade? Ela sai do site. Só é possível sem reservas futuras.')) return;
    try { await api(`/staff/units/${s.un.sel}`, { method: 'DELETE' }); aviso('Unidade removida.'); s.un.sel = null; await recarregarUnidades(); return carregarUnidades(); } catch (e) { aviso(e.message); }
    return;
  }
  if (b.dataset.reabrir) {
    if (!confirm('Reabrir este trecho? O site volta a vender esses horários.')) return;
    try { await api(`/staff/units/${s.un.sel}/closures/${b.dataset.reabrir}`, { method: 'DELETE' }); aviso('Trecho reaberto.'); s.un.afetadas = null; s.ag.resp = null; return carregarUnidades(); } catch (e) { aviso(e.message); }
    return;
  }
  if (b.dataset.rtdias) { s.rt = { dias: Number(b.dataset.rtdias) }; return render(); }
  if (b.dataset.ret === 'abrir') { s.ret = { id: s.ag.sel, reason: '', note: '', outcome: '' }; return render(); }
  if (b.dataset.ret === 'fechar') { s.ret = null; return render(); }
  if (b.dataset.retout) { s.ret.outcome = b.dataset.retout; if (s.ret.outcome === 'remarcado') { s.ret.day ||= hoje(); return buscarRemarcacao(); } return render(); }
  if (b.dataset.retslot) { s.ret.slot = s.ret.slots[Number(b.dataset.retslot)]; return render(); }
  if (b.dataset.ret === 'confirmar') {
    const r = s.ret;
    if (r.outcome === 'cancelado' && !confirm('Cancelar a reserva? Se houver pagamento, o valor é devolvido à cliente.')) return;
    const body = { outcome: r.outcome, reason: r.reason, note: r.note || undefined, ...(r.outcome === 'remarcado' ? { starts_at: r.slot.starts_at } : {}) };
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
  if (b.dataset.unis !== undefined) { s.editUnis = b.dataset.unis || null; return render(); }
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
    case 'nova-reserva': s.rv = { serviceId: s.rv.serviceId, dia: s.rv.dia, slots: [], slot: null, feito: null }; return buscarSlots();
  }
});

document.addEventListener('input', (ev) => {
  const t = ev.target;
  if (t.dataset.tircampo && s.tirar) {
    s.tirar[t.dataset.tircampo] = t.value;
    const bt = document.querySelector('[data-tirar="confirmar"]');
    if (bt) bt.disabled = !(s.tirar.item && t.value.trim().length >= 3);
  }
});

document.addEventListener('change', async (ev) => {
  const t = ev.target;
  if (t.dataset.acao === 'cancelados') { s.ag.cancelados = t.checked; return render(); }
  if (t.dataset.uni !== undefined) {
    // Troca de unidade: tudo que é da unidade é recarregado.
    s.uniId = t.value; mem.set('uni', t.value);
    s.ag.resp = null; s.ag.sel = null; s.servicos = []; s.profs = null; s.rt = null; s.editServ = null;
    s.rv = { serviceId: '', dia: null, slots: [], slot: null, feito: null, ocupado: false };
    return render();
  }
  if (t.dataset.retcampo) {
    const k = t.dataset.retcampo; s.ret[k] = t.value;
    if (k === 'day') return buscarRemarcacao();
    if (k === 'reason') return render();
    return;
  }
  if (t.name === 'phone' && t.form?.id === 'f-reserva') {
    const e164 = telE164(t.value); s.rv.creditos = [];
    if (e164) { try { s.rv.creditos = (await api(`/staff/credits?phone_e164=${encodeURIComponent(e164)}`)).data; } catch {} }
    if (s.rv.creditos.length) { const f = t.form, keep = Object.fromEntries(new FormData(f)); render(); const nf = document.getElementById('f-reserva'); for (const [k, v] of Object.entries(keep)) { const el = nf.elements[k]; if (el && el.type !== 'checkbox') el.value = v; else if (el) el.checked = !!v; } aviso('Esta cliente tem crédito disponível.'); }
    return;
  }
  if (t.dataset.rv === 'qtd') {
    s.rv.qtd = Number(t.value);
    const f = document.getElementById('f-reserva'); const keep = f ? Object.fromEntries(new FormData(f)) : {};
    delete keep.price; // o valor acompanha a nova quantidade
    render();
    const nf = document.getElementById('f-reserva');
    if (nf) for (const [k, v] of Object.entries(keep)) { const el = nf.elements[k]; if (el && el.type === 'checkbox') el.checked = !!v; else if (el) el.value = v; }
    return;
  }
  if (t.dataset.rv) { s.rv[t.dataset.rv] = t.value; if (t.dataset.rv === 'serviceId') s.rv.qtd = null; return buscarSlots(); }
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
      const phone = telE164(d.phone), desc = d.discount?.trim() ? parseBRL(d.discount) : 0;
      if (d.name.trim().length < 2) throw new Error('Informe o nome da cliente.');
      if (!phone) throw new Error('WhatsApp com DDD, 11 dígitos.');
      if (!Number.isFinite(desc) || desc < 0) throw new Error('Desconto inválido.');
      if (desc > 0 && (d.discount_reason || '').trim().length < 3) throw new Error('Informe o motivo do desconto.');
      if (!d.consent) throw new Error('Confirme a autorização de uso dos dados.');
      const r = await api(`/staff/appointments?${cq()}`, { method: 'POST', headers: { 'idempotency-key': uuid() }, body: {
        service_id: s.rv.serviceId, quantity: Number(s.rv.qtd) || undefined, starts_at: s.rv.slot.starts_at,
        customer: { name: d.name.trim(), phone_e164: phone, email: d.email.trim() || undefined },
        discount: desc > 0 ? { cents: desc, reason: d.discount_reason.trim() } : undefined, notes: d.notes.trim() || undefined, credit_id: d.credit_id || undefined,
      } });
      s.rv.feito = r; s.ag.resp = null; aviso('Reserva confirmada na agenda.'); return render();
    }
    if (f.id === 'f-servico') {
      const price = fin() ? parseBRL(d.price) : (s.servicos.find((v) => v.id === s.editServ)?.price_cents ?? 0);
      if (!Number.isFinite(price)) throw new Error('Preço inválido.');
      if ((d.name || '').trim().length < 2) throw new Error('Informe o nome do procedimento.');
      const body = { name: d.name.trim(), category: (d.category || 'estetica').trim(), price_cents: price, duration_min: Number(d.duration_min), buffer_after_min: Number(d.buffer_after_min || 0),
        bookable_online: site() ? !!d.bookable_online : true, requires_anamnesis: site() ? !!d.requires_anamnesis : false, capacity_per_block: Number(d.capacity_per_block || 3),
        unit_label: 'ml', min_qty: Number(d.min_qty || 1), max_qty: Number(d.max_qty || 1), short_benefit: (d.short_benefit || '').trim() || null,
        info_session: (d.info_session || '').trim() || null, info_result: (d.info_result || '').trim() || null,
        info_recovery: (d.info_recovery || '').trim() || null, info_comfort: (d.info_comfort || '').trim() || null,
        objectives: (d.objectives || '').split(',').map((o) => o.trim()).filter((o) => o.length >= 2) };
      if (body.max_qty < body.min_qty) throw new Error('A quantidade máxima precisa ser maior ou igual à mínima.');
      const novo = s.editServ === 'novo';
      const r = await api(novo ? `/staff/services?${cq()}` : `/staff/services/${s.editServ}`, { method: novo ? 'POST' : 'PATCH', body });
      s.servicos = novo ? [...s.servicos, r].sort((a, b) => a.name.localeCompare(b.name)) : s.servicos.map((x) => (x.id === r.id ? r : x));
      s.editServ = null; aviso(novo ? 'Procedimento criado.' : 'Procedimento atualizado.'); return render();
    }
    if (f.id === 'f-prof') {
      if ((d.name || '').trim().length < 2) throw new Error('Informe o nome.');
      await api(`/staff/units/${s.un.sel}/professionals`, { method: 'POST', body: { name: d.name.trim(), council: d.council || null, council_number: d.council_number.trim() || null, council_uf: d.council_uf.trim() || null } });
      s.profs = null; aviso('Profissional cadastrada.'); return carregarUnidades();
    }
    if (f.id === 'f-fechar') {
      if (!d.date) throw new Error('Escolha o dia.');
      if ((d.reason || '').trim().length < 3) throw new Error('Informe o motivo.');
      if (!confirm('Fechar este trecho? A agenda para de aceitar reservas nesses horários na hora.')) return;
      const r = await api(`/staff/units/${s.un.sel}/closures`, { method: 'POST', body: { date: d.date, period: d.period, reason: d.reason.trim() } });
      aviso('Trecho fechado.'); s.ag.resp = null; s.un.afetadas = r.affected; return carregarUnidades();
    }
    if (f.id === 'f-unidade') {
      if ((d.name || '').trim().length < 2) throw new Error('Informe o nome da unidade.');
      const whats = (d.whats || '').trim() || null;
      const hours = [];
      for (const dd of [0, 1, 2, 3, 4, 5, 6]) for (const [p] of PERIODOS_U) {
        if (!d[`on-${dd}-${p}`]) continue;
        const ini = (d[`ini-${dd}-${p}`] || '').trim(), fim = (d[`fim-${dd}-${p}`] || '').trim();
        if (!/^\d{2}:\d{2}$/.test(ini) || !/^\d{2}:\d{2}$/.test(fim)) throw new Error(`Horário inválido em ${DIAS_SEM[dd]}, ${p}. Use HH:MM.`);
        hours.push({ weekday: dd, period: p, start: ini, end: fim });
      }
      const body = { name: d.name.trim(), slug: (d.slug || '').trim() || undefined, address: (d.address || '').trim() || null, whatsapp_e164: whats, unit_capacity_per_block: Number(d.unit_capacity_per_block || 2),
        active: site() ? !!d.active : true, hours };
      if (site()) Object.assign(body, { min_lead_minutes: Number(d.min_lead_minutes), booking_horizon_days: Number(d.booking_horizon_days), rt_name: (d.rt_name || '').trim() || null, rt_registry: (d.rt_registry || '').trim() || null });
      const nova = s.un.editar === 'nova';
      const r = await api(nova ? '/staff/units' : `/staff/units/${s.un.sel}`, { method: nova ? 'POST' : 'PATCH', body });
      aviso(nova ? 'Unidade criada.' : 'Unidade atualizada.'); s.un.sel = r.id; s.ag.resp = null; await recarregarUnidades(); return carregarUnidades();
    }
    if (f.id === 'f-user') {
      const r = await api('/staff/users', { method: 'POST', body: { name: d.name.trim(), email: d.email.trim(), role: d.role, password: d.password, clinic_ids: unidadesMarcadas(f, 'novo') } });
      s.users.push(r); s.editUser = null; aviso(`Acesso criado para ${r.name}.`); return render();
    }
    if (f.id === 'f-unis') {
      const id = f.dataset.id;
      const r = await api(`/staff/users/${id}`, { method: 'PATCH', body: { clinic_ids: unidadesMarcadas(f, id) } });
      s.users = s.users.map((u) => (u.id === id ? r : u)); s.editUnis = null; aviso('Unidades atualizadas.'); return render();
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
