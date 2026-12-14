import { MARCA } from './marca.js';
// Site de agendamento (F2, primeira versão). Sem framework: telas simples, rápidas no celular.
const API = '/v1';
const params = new URLSearchParams(location.search);
// Unidade: pelo endereço (/penha), por ?u=, pela última escolhida ou, havendo uma só, automática.
const slugDaUrl = (location.pathname.match(/^\/([a-z0-9-]+)\/?$/) || [])[1] || params.get('u') || params.get('c');
let CLINIC = null;
const TZ = 'America/Sao_Paulo';
const app = document.getElementById('app');

const store = {
  get(k) { try { return JSON.parse(sessionStorage.getItem('agenda:' + k)); } catch { return null; } },
  set(k, v) { try { sessionStorage.setItem('agenda:' + k, JSON.stringify(v)); } catch {} },
  del(k) { try { sessionStorage.removeItem('agenda:' + k); } catch {} },
};

const s = {
  tela: 'inicio', sacola: store.get('sacola') || [], presente: store.get('presente') || null, unidades: [], clinica: null, servicos: [], servico: null, slots: [], dia: null, periodo: null, slot: null,
  dados: store.get('dados') || { name: '', phone: '', email: '', mkt: true },
  token: store.get('token'), leadId: store.get('lead'), demo: null, erro: null, ocupado: false,
  reserva: store.get('reserva'),
};

// ---------- utilidades
const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const brl = (c) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const fmt = (iso, o) => new Intl.DateTimeFormat('pt-BR', { timeZone: TZ, ...o }).format(new Date(iso));
const hora = (iso) => fmt(iso, { hour: '2-digit', minute: '2-digit' });
const diaKey = (iso) => fmt(iso, { year: 'numeric', month: '2-digit', day: '2-digit' });
const dataLonga = (iso) => fmt(iso, { weekday: 'long', day: 'numeric', month: 'long' });
const ymd = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(d);
const soDigitos = (t) => t.replace(/\D/g, '');
const telE164 = (t) => { const d = soDigitos(t); return d.length === 11 ? '+55' + d : d.length === 13 && d.startsWith('55') ? '+' + d : null; };
const mascaraTel = (t) => { const d = soDigitos(t).slice(0, 11); if (d.length <= 2) return d; if (d.length <= 7) return `(${d.slice(0, 2)}) ${d.slice(2)}`; return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`; };
const waLink = (texto) => { const n = (s.clinica?.contact?.whatsapp_e164 || '').replace(/\D/g, ''); return n ? `https://wa.me/${n}?text=${encodeURIComponent(texto)}` : null; };
const telClinica = () => { const d = (s.clinica?.contact?.whatsapp_e164 || '').replace(/^\+55/, ''); return d.length === 11 ? `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}` : ''; };
const msgReserva = (r) => `Olá! Preciso falar sobre minha reserva na ${s.clinica?.name || MARCA.nome}: ${itensReserva(r) || 'procedimento'}, ${dataLonga(r.starts_at)}, chegada às ${hora(r.starts_at)} (código ${r.id.slice(0, 8)}).`;
const politicaHtml = () => s.clinica?.cancel_policy?.text ? `<div class="politica"><div class="rotulo">Cancelamento e remarcação</div><p>${esc(s.clinica.cancel_policy.text)}</p></div>` : '';
const botaoWa = (texto, rotulo, classe = 'btn sec') => { const l = waLink(texto); return l ? `<a class="${classe}" href="${l}" target="_blank" rel="noopener">${rotulo}</a>` : ''; };
const memo = {
  get(k) { try { return JSON.parse(localStorage.getItem('agenda:' + k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem('agenda:' + k, JSON.stringify(v)); } catch {} },
};
const PERIODOS = [['manha', 'Manhã', '10h às 13h'], ['tarde', 'Tarde', '13h às 18h'], ['noite', 'Noite', '18h às 20h']];
const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
const diaCurto = (iso) => cap(fmt(iso, { weekday: 'short' }).replace('.', '')) + ' ' + fmt(iso, { day: '2-digit', month: '2-digit' });
const horaCurta = (iso) => hora(iso).replace(':00', 'h').replace(':', 'h');
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random());

async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { 'content-type': 'application/json', ...(s.token ? { authorization: 'Bearer ' + s.token.access_token } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.detail || 'Algo deu errado. Tente de novo.'); e.status = res.status; e.code = data.code; e.data = data; throw e; }
  return data;
}

const LOGO_NEG = `<div class="logo logo-texto">${MARCA.nome}</div>`;
const VOLTAR = '<svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>';

function topo(passo, titulo, voltarPara) {
  return `<header class="topo">
    ${voltarPara ? `<button class="voltar" data-ir="${voltarPara}" aria-label="Voltar">${VOLTAR}</button>` : '<span style="width:12px"></span>'}
    <div><div class="passo">Passo ${passo} de 5</div><div class="tit">${titulo}</div></div>
  </header><div class="barra" aria-hidden="true"><div style="width:${passo * 20}%"></div></div>`;
}
const erroHtml = () => (s.erro ? `<p class="erro" role="alert">${esc(s.erro)}</p>` : '');
// ---------- sacola: preço = preço por unidade × quantidade
const linhaTotal = (l) => l.service.price_cents * l.quantity;
const totalSacola = () => s.sacola.reduce((t, l) => t + linhaTotal(l), 0);
const qtdTexto = (l) => (l.service.max_qty > 1 ? ` · ${l.quantity} ${l.service.unit_label}` : '');
const salvarSacola = () => store.set('sacola', s.sacola);
const nomesSacola = () => s.sacola.map((l) => l.service.name + qtdTexto(l)).join(' + ');
const servicoResumo = () => s.sacola.length ? `<div class="cartao"><div style="font-weight:600">${esc(nomesSacola())}</div><div class="sub">${brl(totalSacola())}${s.clinica ? ` · ${esc(s.clinica.name)}` : ''}</div></div>` : '';
const itensReserva = (r) => (r.items || []).map((i) => `${i.name}${i.quantity > 1 || i.unit_label === 'ml' ? ` · ${i.quantity} ${i.unit_label}` : ''}`).join(' + ');

// ---------- telas
const CATEGORIAS = { injetavel: 'Injetáveis', labios: 'Lábios', rugas: 'Linhas de expressão', olheiras: 'Olheiras', pele: 'Pele', estetica: 'Estética' };
const faixaUnidade = () => s.clinica ? `<div class="unidade"><div><span class="sub">Você está na</span> <b>${esc(s.clinica.name)}</b>${s.clinica.address ? `<div class="sub">${esc(s.clinica.address)}</div>` : ''}</div>${s.unidades.length > 1 ? '<button class="link-btn" data-acao="trocar-unidade">Trocar</button>' : ''}</div>` : '';
const telas = {
  unidade() {
    return `<section class="capa">${LOGO_NEG}<h1>Onde você quer ser atendida?</h1><p>Preço, agenda e equipe são de cada unidade.</p></section>
    <main>${s.unidades.map((u) => `<button class="servico" data-unidade="${esc(u.slug)}"><div><div class="nome">${esc(u.name)}</div>${u.address ? `<div class="det">${esc(u.address)}</div>` : ''}</div><div class="preco">›</div></button>`).join('')}${erroHtml()}</main>`;
  },

  inicio() {
    const lista = s.servicos.length
      ? s.servicos.map((v) => { const na = s.sacola.find((l) => l.service.id === v.id);
          return `<button class="servico" data-ficha="${v.id}" aria-label="Ver detalhes de ${esc(v.name)}">
          <div><div class="det">${esc(CATEGORIAS[v.category] || cap(v.category || ''))}</div><div class="nome">${esc(v.name)}</div>${v.short_benefit ? `<div class="det">${esc(v.short_benefit)}</div>` : ''}</div>
          <div class="preco">${brl(v.price_cents)}${v.max_qty > 1 || v.unit_label === 'ml' ? `<small> por ${esc(v.unit_label)}</small>` : ''}<span class="add">${na ? 'Na sacola' : 'Ver detalhes'}</span></div></button>`; }).join('')
      : `<p class="vazio">${s.erro ? '' : 'Carregando procedimentos…'}</p>`;
    return `<section class="capa">${LOGO_NEG}<h1>${MARCA.capaTitulo}</h1><p>${MARCA.capaFrase}</p></section>
    ${faixaUnidade()}
    <main>
      ${s.sacola.length ? `<button class="atalho" data-ir="sacola">Sacola: <b>${s.sacola.length} procedimento${s.sacola.length > 1 ? 's' : ''} · ${brl(totalSacola())}</b> · ver</button>` : ''}
      <div><div class="rotulo">Procedimentos</div></div>
      ${lista}
      ${erroHtml()}
      <div class="cartao"><h2 style="font-size:17px;margin-bottom:10px">Como funciona</h2>
        <ol class="passos"><li>Monte sua sacola e escolha o horário de chegada.</li><li>Confirme seu WhatsApp com um código.</li><li>Pague no Pix e a vaga é sua. Precisa remarcar? Nossa equipe resolve pelo WhatsApp.</li></ol></div>
      ${s.clinica?.contact?.whatsapp_e164 ? `<div class="cartao contato"><div><div style="font-weight:600">Dúvidas antes de agendar?</div><div class="sub">Fale com a nossa equipe no WhatsApp ${esc(telClinica())}</div></div>${botaoWa(MARCA.waDuvida, 'Chamar')}</div>` : ''}
      <div class="marca-rodape logo-texto">${MARCA.nome}</div>
    </main>`;
  },

  ficha() {
    const v = s.servicos.find((x) => x.id === s.ficha);
    if (!v) return telas.inicio();
    const na = s.sacola.some((l) => l.service.id === v.id);
    const i = v.info || {};
    const itens = [['Duração do procedimento', i.session || (v.duration_min ? `Cerca de ${v.duration_min} min` : null)], ['Duração do resultado', i.result], ['Recuperação', i.recovery], ['Anestesia e desconforto', i.comfort]]
      .filter(([, val]) => val).map(([k, val]) => `<div class="attr"><span class="sub">${k}</span><b>${esc(val)}</b></div>`).join('');
    const faixa = v.max_qty > v.min_qty ? `De ${v.min_qty} a ${v.max_qty} ${esc(v.unit_label)}` : `${v.min_qty} ${esc(v.unit_label)}`;
    return `<header class="topo"><button class="voltar" data-ir="inicio" aria-label="Voltar">${VOLTAR}</button><div><div class="passo">${esc(CATEGORIAS[v.category] || cap(v.category || ''))}</div><div class="tit">${esc(v.name)}</div></div></header>
    <main>
      <div class="cartao">
        ${v.short_benefit ? `<p style="margin:0 0 12px">${esc(v.short_benefit)}</p>` : ''}
        <div class="preco-ficha"><b>${brl(v.price_cents)}</b> <span class="sub">por ${esc(v.unit_label)} · ${faixa}</span></div>
      </div>
      ${itens ? `<div class="cartao attrs">${itens}</div>` : ''}
      <div class="aviso">Valores médios: variam de pessoa para pessoa. A profissional confirma a indicação e a quantidade na avaliação.</div>
    </main>
    <footer class="rodape">${na ? '<button class="btn" data-ir="sacola">Ir para a sacola</button>' : `<button class="btn" data-servico="${v.id}">Adicionar à sacola</button>`}</footer>`;
  },

  sacola() {
    const linhas = s.sacola.map((l, i) => `<div class="cartao linha-sacola">
        <div><div class="nome">${esc(l.service.name)}</div><div class="sub">${brl(l.service.price_cents)} por ${esc(l.service.unit_label)}</div></div>
        ${l.service.max_qty > l.service.min_qty ? `<div class="qtd" role="group" aria-label="Quantidade de ${esc(l.service.name)}">
          <button data-qtd="${i}" data-delta="-1" aria-label="Menos" ${l.quantity <= l.service.min_qty ? 'disabled' : ''}>−</button>
          <span>${l.quantity} ${esc(l.service.unit_label)}</span>
          <button data-qtd="${i}" data-delta="1" aria-label="Mais" ${l.quantity >= l.service.max_qty ? 'disabled' : ''}>+</button></div>` : `<div class="sub">${l.quantity} ${esc(l.service.unit_label)}</div>`}
        <div class="linha-rodape"><b>${brl(linhaTotal(l))}</b><button class="link-btn" data-remover-item="${i}">Remover</button></div>
      </div>`).join('');
    return `${topo(1, 'Sua sacola', 'inicio')}
    <main>
      ${s.sacola.length ? linhas : '<p class="vazio">Sua sacola está vazia.</p>'}
      <button class="btn sec" data-ir="inicio">Adicionar outro procedimento</button>
      <div class="aviso">A quantidade é uma indicação. Na avaliação, a profissional confirma o que é indicado para você.</div>
      ${erroHtml()}
    </main>
    <footer class="rodape"><div class="nota">Total ${brl(totalSacola())} · um pagamento só</div>
      <button class="btn" data-acao="ir-horario" ${s.sacola.length ? '' : 'disabled'}>Escolher horário</button></footer>`;
  },

  horario() {
    const dias = [...new Set(s.slots.map((x) => diaKey(x.starts_at)))];
    if (!dias.includes(s.dia)) s.dia = dias[0] || null;
    const doDia = s.slots.filter((x) => diaKey(x.starts_at) === s.dia);
    const porPeriodo = Object.fromEntries(PERIODOS.map(([k]) => [k, doDia.filter((x) => x.period === k)]));
    if (!s.periodo || !porPeriodo[s.periodo]?.length) s.periodo = PERIODOS.map(([k]) => k).find((k) => porPeriodo[k].length) || 'manha';
    const proximo = s.slots[0];
    const chips = dias.map((k) => { const ex = s.slots.find((x) => diaKey(x.starts_at) === k).starts_at;
      return `<button class="dia" data-dia="${k}" aria-pressed="${k === s.dia}"><div class="sem">${cap(fmt(ex, { weekday: 'short' }).replace('.', ''))}</div><div class="num">${fmt(ex, { day: 'numeric' })}</div><div class="sem">${fmt(ex, { month: 'short' }).replace('.', '')}</div></button>`; }).join('');
    const abas = PERIODOS.map(([k, nome]) => { const n = porPeriodo[k].length;
      return `<button class="periodo" data-periodo="${k}" aria-pressed="${k === s.periodo}" ${n ? '' : 'disabled'}><b>${nome}</b><span>${n ? `${n} horário${n > 1 ? 's' : ''}` : 'esgotado'}</span></button>`; }).join('');
    const horas = porPeriodo[s.periodo].map((x) => `<button class="slot" data-slot="${s.slots.indexOf(x)}" aria-pressed="${s.slot === x}">${hora(x.starts_at)}</button>`).join('');
    const ttl = s.clinica?.policy?.hold_ttl_minutes ?? 30;
    return `${topo(2, 'Escolha o horário', 'sacola')}
    <main>${servicoResumo()}
      ${s.slots.length ? `
        ${proximo && s.slot !== proximo ? `<button class="atalho" data-slot="0">Próximo horário livre: <b>${cap(fmt(proximo.starts_at, { weekday: 'long' }))}, ${hora(proximo.starts_at)}</b></button>` : ''}
        <div class="dias" role="group" aria-label="Dia">${chips}</div>
        <div class="periodos" role="group" aria-label="Período">${abas}</div>
        <div class="horas" role="group" aria-label="Horário de chegada">${horas}</div>
        <p class="nota-chegada">${esc(s.clinica?.policy?.arrival_note || 'Selecione seu horário de preferência. Atendemos por ordem de chegada dentro desse horário.')}</p>`
      : `<p class="vazio">${s.ocupado ? 'Buscando horários…' : 'Sem horários livres nos próximos dias. Fale com a gente no WhatsApp.'}</p>`}
      ${erroHtml()}
    </main>
    <footer class="rodape"><div class="nota">Ao continuar, seguramos sua vaga por ${ttl} minutos.</div>
      <button class="btn" data-acao="continuar-horario" ${s.slot ? '' : 'disabled'}>${s.slot ? `Continuar · ${diaCurto(s.slot.starts_at)} · ${hora(s.slot.starts_at)}` : 'Escolha um horário'}</button></footer>`;
  },

  dados() {
    const d = s.dados;
    return `${topo(3, 'Seus dados', 'horario')}
    <main><div><h2>Quem vem?</h2><p class="sub">Usamos para confirmar a reserva e enviar o recibo.</p></div>
      <form id="f-dados" novalidate>
        <label class="campo">Nome completo<input type="text" name="name" autocomplete="name" required value="${esc(d.name)}"></label>
        <label class="campo">Celular com WhatsApp<input type="tel" name="phone" inputmode="numeric" autocomplete="tel-national" placeholder="(11) 98765-4321" required value="${esc(d.phone)}"><small>Enviamos um código de 6 dígitos pelo WhatsApp para confirmar.</small></label>
        <label class="campo">E-mail<input type="email" name="email" autocomplete="email" inputmode="email" required value="${esc(d.email)}"><small>O Mercado Pago pede e-mail para emitir o Pix.</small></label>
        <label class="check"><input type="checkbox" name="service" required ${d.ok ? 'checked' : ''}><span>Concordo com o uso dos meus dados para agendar e realizar o atendimento.</span></label>
        <label class="check"><input type="checkbox" name="presente" ${s.presente ? 'checked' : ''} data-acao="presente"><span>É para outra pessoa? (presente)</span></label>
        ${s.presente ? `<div class="cartao" style="display:grid;gap:10px"><div class="sub">Você paga; a confirmação e o atendimento são de quem vai fazer o procedimento.</div>
          <label class="campo">Nome de quem vai ser atendida<input type="text" name="ben_name" value="${esc(s.presente.name || '')}" required></label>
          <label class="campo">WhatsApp de quem vai ser atendida<input type="tel" name="ben_phone" inputmode="numeric" placeholder="(11) 98765-4321" value="${esc(s.presente.phone || '')}" required></label></div>` : ''}
        ${politicaHtml()}
        <label class="check"><input type="checkbox" name="politica" required ${d.politica ? 'checked' : ''}><span>Li e concordo com a política de cancelamento e remarcação.</span></label>
        <label class="check"><input type="checkbox" name="mkt" ${d.mkt ? 'checked' : ''}><span>Quero receber novidades e lembretes de retorno pelo WhatsApp e e-mail. <small style="color:var(--suave)">Opcional, você sai quando quiser.</small></span></label>
        ${erroHtml()}
        <button class="btn" type="submit" ${s.ocupado ? 'disabled' : ''}>${s.ocupado ? 'Enviando…' : 'Receber código'}</button>
      </form></main>`;
  },

  codigo() {
    return `${topo(4, 'Confirme o WhatsApp', 'dados')}
    <main><div><h2>Digite o código</h2><p class="sub">Enviamos pelo WhatsApp para ${esc(mascaraTel(s.dados.phone))}. Pode levar até um minuto.</p></div>
      ${s.demo ? `<div class="aviso">Ambiente de teste: o WhatsApp não é enviado. Seu código é <strong>${esc(s.demo)}</strong>.</div>` : ''}
      <form id="f-codigo" novalidate>
        <label class="campo"><span class="sr">Código</span><input class="codigo" type="text" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required></label>
        ${erroHtml()}
        <button class="btn" type="submit" ${s.ocupado ? 'disabled' : ''}>${s.ocupado ? 'Reservando…' : 'Confirmar e reservar'}</button>
        <button class="btn link" type="button" data-acao="reenviar">Reenviar código</button>
      </form>
      ${s.clinica?.contact?.whatsapp_e164 ? `<div class="aviso">Não chegou? O código vai para o WhatsApp desse número. Se ele não tem WhatsApp, a equipe agenda para você. ${botaoWa('Olá! Não recebi o código para agendar pelo site.', 'Falar com a equipe')}</div>` : ''}</main>`;
  },

  pagamento() {
    const r = s.reserva; const p = r?.payment || {};
    const qr = p.pix?.qr_code || ''; const img = p.pix?.qr_code_base64;
    const simulado = qr.startsWith('PIX-SIMULADO');
    return `${topo(5, 'Pagamento', null)}
    <main><div class="pix">
        <div class="rotulo">Pix · valor total</div>
        <div class="valor">${brl(p.amount_cents || 0)}</div>
        <div class="sub">${esc(itensReserva(r))}</div>
        <div class="sub">${esc(cap(dataLonga(r.starts_at)))} · chegada às ${hora(r.starts_at)}</div>
        ${img ? `<img alt="QR Code do Pix" src="data:image/png;base64,${img}">` : ''}
        <div class="copia" aria-label="Pix copia e cola">${esc(qr)}</div>
        <button class="btn" data-acao="copiar">Copiar código Pix</button>
        <div class="espera">Aguardando o pagamento</div>
        <div class="sub">Horário seguro por <span class="relogio" id="relogio">--:--</span></div>
        ${simulado ? '<button class="btn sec" data-acao="simular">Simular pagamento (teste)</button>' : ''}
      </div>
      ${erroHtml()}
      <div class="aviso">Abra o app do seu banco, escolha Pix copia e cola ou ler QR Code. A confirmação aparece aqui sozinha. Se o pagamento não for feito no prazo, o horário é liberado automaticamente.</div>
      <button class="btn link" data-acao="trocar">Escolher outro horário</button>
      <div class="sub" style="text-align:center">Remarcação e cancelamento depois do pagamento só pelo WhatsApp ${esc(telClinica())}, com a nossa equipe.</div>
    </main>`;
  },

  confirmado() {
    const r = s.reserva;
    return `<section class="capa">${LOGO_NEG}<h1>Está marcado.</h1><p>Você, só que descansada.</p></section>
    <main><div class="cartao resumo">
        <div><span>Procedimento${(r.items || []).length > 1 ? 's' : ''}</span><span>${esc(itensReserva(r) || 'Procedimento')}</span></div>
        ${r.beneficiary ? `<div><span>Para</span><span>${esc(r.beneficiary.name)}</span></div>` : ''}
        <div><span>Data</span><span>${esc(dataLonga(r.starts_at))}</span></div>
        <div><span>Chegada</span><span>${hora(r.starts_at)}</span></div>
        <div><span>Unidade</span><span>${esc(s.clinica?.name || '')}</span></div>
        <div><span>Pago</span><span>${brl(r.payment?.amount_cents || r.price_cents)}</span></div>
      </div>
      <div class="aviso">${esc(s.clinica?.policy?.arrival_note || 'Chegue com 10 minutos de antecedência. Atendemos por ordem de chegada dentro do seu horário.')}${s.clinica?.address ? `<br><b>${esc(s.clinica.address)}</b>` : ''}</div>
      <div class="cartao" style="display:grid;gap:10px">
        <div style="font-weight:600">Precisa remarcar ou cancelar?</div>
        <div class="sub">Fale com a nossa equipe pelo WhatsApp ${esc(telClinica())}. O site não cancela reservas.</div>
        ${botaoWa(msgReserva(r), 'Falar no WhatsApp', 'btn')}
      </div>
      ${politicaHtml()}
      <button class="btn sec" data-acao="nova">Fazer outro agendamento</button>
    </main>`;
  },

  cancelado() {
    return `<section class="capa">${LOGO_NEG}<h1>Reserva cancelada.</h1><p>${s.reserva?.status === 'expired' ? 'O tempo para pagar acabou e o horário foi liberado.' : 'O horário foi liberado.'}</p></section>
    <main><button class="btn" data-acao="nova">Escolher outro horário</button></main>`;
  },
};

// ---------- ciclo
let timer = null, poll = null;
function render() {
  app.innerHTML = telas[s.tela]();
  clearInterval(timer); clearInterval(poll);
  if (s.tela === 'pagamento') iniciarPagamento();
  const foco = app.querySelector('input:not([type=checkbox])');
  if (foco && (s.tela === 'codigo')) foco.focus();
}
function ir(tela) { s.tela = tela; s.erro = null; render(); window.scrollTo(0, 0); }

async function carregarInicio() {
  try {
    // Endereço com a unidade (/penha): busca a lista e a unidade ao mesmo tempo, sem esperar uma pela outra.
    if (slugDaUrl) {
      const [lista, unidade] = await Promise.all([api('/units'), api(`/units/${slugDaUrl}`).catch(() => null)]);
      s.unidades = lista.data;
      if (unidade) return entrarNaUnidade(unidade.slug, unidade);
    } else s.unidades = (await api('/units')).data;
    const escolhida = s.unidades.find((u) => u.slug === slugDaUrl || u.id === slugDaUrl)
      || (s.unidades.length === 1 ? s.unidades[0] : s.unidades.find((u) => u.slug === memo.get('unidade')));
    if (!escolhida) { s.tela = 'unidade'; return render(); }
    await entrarNaUnidade(escolhida.slug);
  } catch (e) { s.erro = 'Não foi possível carregar os procedimentos. ' + e.message; render(); }
}
async function entrarNaUnidade(slug, jaCarregada) {
  s.clinica = jaCarregada || await api(`/units/${slug}`); CLINIC = s.clinica.id; memo.set('unidade', slug);
  s.servicos = (await api(`/clinics/${CLINIC}/services`)).data;
  if (s.sacola.some((l) => !s.servicos.find((x) => x.id === l.service.id))) { s.sacola = []; salvarSacola(); }
  s.servico = null; s.slot = null; ir('inicio');
}
async function carregarHorarios() {
  s.slots = []; s.dia = null; s.slot = null; s.ocupado = true; ir('horario');
  const hoje = new Date();
  try {
    const dias = s.clinica?.policy?.booking_horizon_days ?? 30;
    const r = await api(`/clinics/${CLINIC}/availability?service_ids=${s.sacola.map((l) => l.service.id).join(',')}&from=${ymd(hoje)}&to=${ymd(new Date(hoje.getTime() + dias * 864e5))}`);
    s.slots = r.slots;
  } catch (e) { s.erro = e.message; }
  s.ocupado = false; render();
}

async function enviarDados(form) {
  const f = new FormData(form);
  const d = { name: f.get('name').trim(), phone: f.get('phone'), email: f.get('email').trim(), mkt: !!f.get('mkt'), ok: !!f.get('service'), politica: !!f.get('politica') };
  s.dados = d; store.set('dados', { ...d, ok: false, politica: false });
  const e164 = telE164(d.phone);
  if (d.name.length < 2) return falha('Informe seu nome.');
  if (!e164) return falha('Informe o celular com DDD, 11 dígitos.');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(d.email)) return falha('Informe um e-mail válido.');
  if (!d.ok) return falha('Para agendar, precisamos do seu consentimento de uso dos dados.');
  if (!d.politica) return falha('Leia e aceite a política de cancelamento e remarcação.');
  if (s.presente) {
    s.presente = { name: (f.get('ben_name') || '').trim(), phone: f.get('ben_phone') || '' };
    store.set('presente', s.presente);
    if (s.presente.name.length < 2) return falha('Informe o nome de quem vai ser atendida.');
    if (!telE164(s.presente.phone)) return falha('Informe o WhatsApp de quem vai ser atendida, com DDD.');
  }
  s.ocupado = true; s.erro = null; render();
  try {
    const lead = await api(`/clinics/${CLINIC}/leads`, { method: 'POST', body: {
      name: d.name, phone_e164: e164, email: d.email, terms_version: 'site-v1',
      consents: ['service', ...(d.mkt ? ['marketing_whatsapp', 'marketing_email'] : [])],
      utm: Object.fromEntries([...params].filter(([k]) => k.startsWith('utm_'))),
    } });
    s.leadId = lead.id; store.set('lead', lead.id);
    await pedirCodigo(e164);
    s.ocupado = false; ir('codigo');
  } catch (e) { s.ocupado = false; falha(e.message); }
}
async function pedirCodigo(e164) {
  const r = await api('/otp', { method: 'POST', body: { phone_e164: e164, channel: 'whatsapp' } });
  s.demo = r.demo_code || null;
}
async function enviarCodigo(form) {
  const code = soDigitos(new FormData(form).get('code'));
  if (code.length !== 6) return falha('O código tem 6 dígitos.');
  s.ocupado = true; s.erro = null; render();
  try {
    s.token = await api('/otp/verify', { method: 'POST', body: { phone_e164: telE164(s.dados.phone), code } });
    store.set('token', s.token);
    s.reserva = await api('/appointments', { method: 'POST', headers: { 'idempotency-key': uuid() }, body: {
      clinic_id: CLINIC, items: s.sacola.map((l) => ({ service_id: l.service.id, quantity: l.quantity })), starts_at: s.slot.starts_at,
      beneficiary: s.presente ? { name: s.presente.name, phone_e164: telE164(s.presente.phone) } : undefined, lead_id: s.leadId, payment_method: 'pix', cancel_policy_version: s.clinica.cancel_policy.version,
    } });
    store.set('reserva', s.reserva);
    s.ocupado = false; ir('pagamento');
  } catch (e) {
    s.ocupado = false;
    if (e.code === 'cancel_policy_outdated') { s.clinica = await api(`/units/${CLINIC}`); s.dados.politica = false; s.erro = e.message; return ir('dados'); }
    if (e.code === 'slot_taken') { await carregarHorarios(); s.erro = 'As vagas desse horário acabaram de ser preenchidas. Escolha outro.'; return render(); }
    falha(e.message);
  }
}
function falha(msg) { s.erro = msg; render(); return false; }

function iniciarPagamento() {
  const fim = new Date(s.reserva.hold_expires_at || Date.now()).getTime();
  const tick = () => {
    const ms = Math.max(0, fim - Date.now()); const el = document.getElementById('relogio');
    if (el) el.textContent = `${String(Math.floor(ms / 60000)).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
  };
  tick(); timer = setInterval(tick, 1000);
  poll = setInterval(atualizarReserva, 4000);
}
async function atualizarReserva() {
  try {
    s.reserva = await api(`/appointments/${s.reserva.id}`); store.set('reserva', s.reserva);
    if (s.reserva.status === 'confirmed') ir('confirmado');
    else if (['expired', 'canceled'].includes(s.reserva.status)) ir('cancelado');
  } catch (e) { if (e.status === 401) { clearInterval(poll); s.erro = 'Sua sessão expirou. Atualize a página.'; } }
}

// ---------- eventos
app.addEventListener('click', async (ev) => {
  const b = ev.target.closest('button'); if (!b || b.disabled) return;
  if (b.dataset.ir) return ir(b.dataset.ir);
  if (b.dataset.unidade) { try { await entrarNaUnidade(b.dataset.unidade); } catch (e) { falha(e.message); } return; }
  if (b.dataset.periodo) { s.periodo = b.dataset.periodo; s.slot = null; return render(); }
  if (b.dataset.ficha) { s.ficha = b.dataset.ficha; return ir('ficha'); }
  if (b.dataset.servico) {
    const sv = s.servicos.find((x) => x.id === b.dataset.servico);
    if (!s.sacola.some((l) => l.service.id === sv.id)) s.sacola.push({ service: sv, quantity: sv.min_qty || 1 });
    salvarSacola(); return ir('sacola');
  }
  if (b.dataset.qtd !== undefined) { const l = s.sacola[Number(b.dataset.qtd)]; l.quantity = Math.min(l.service.max_qty, Math.max(l.service.min_qty, l.quantity + Number(b.dataset.delta))); salvarSacola(); return render(); }
  if (b.dataset.removerItem !== undefined) { s.sacola.splice(Number(b.dataset.removerItem), 1); salvarSacola(); return render(); }
  if (b.dataset.dia) { s.dia = b.dataset.dia; s.periodo = null; s.slot = null; return render(); }
  if (b.dataset.slot) { const x = s.slots[Number(b.dataset.slot)]; s.slot = x; s.dia = diaKey(x.starts_at); s.periodo = x.period; return render(); }
  switch (b.dataset.acao) {
    case 'continuar-horario': return ir('dados');
    case 'ir-horario': return carregarHorarios();
    case 'trocar-unidade': s.tela = 'unidade'; return render();
    case 'reenviar': try { await pedirCodigo(telE164(s.dados.phone)); s.erro = null; render(); } catch (e) { falha(e.message); } return;
    case 'copiar': try { await navigator.clipboard.writeText(s.reserva.payment.pix.qr_code); b.textContent = 'Código copiado'; } catch { b.textContent = 'Selecione e copie o código acima'; } return;
    case 'simular': try { await api(`/dev/payments/${s.reserva.payment.id}/simulate`, { method: 'POST', body: { status: 'approved' } }); await atualizarReserva(); } catch (e) { falha(e.message); } return;
    case 'trocar':
      if (!confirm('Liberar este horário e escolher outro? O Pix gerado deixa de valer.')) return;
      try { await api(`/appointments/${s.reserva.id}/cancel`, { method: 'POST', headers: { 'idempotency-key': uuid() }, body: { reason: 'cliente trocou de horário antes de pagar' } });
        store.del('reserva'); s.reserva = null; return carregarHorarios(); } catch (e) { falha(e.message); } return;
    case 'nova': store.del('reserva'); store.del('presente'); s.presente = null; s.sacola = []; salvarSacola(); s.reserva = null; s.slot = null; return ir('inicio');
  }
});
app.addEventListener('submit', (ev) => {
  ev.preventDefault();
  if (ev.target.id === 'f-dados') enviarDados(ev.target);
  if (ev.target.id === 'f-codigo') enviarCodigo(ev.target);
});
app.addEventListener('change', (ev) => {
  if (ev.target.name !== 'presente') return;
  const f = new FormData(ev.target.form);
  s.dados = { ...s.dados, name: f.get('name') || '', phone: f.get('phone') || '', email: f.get('email') || '', ok: !!f.get('service'), politica: !!f.get('politica'), mkt: !!f.get('mkt') };
  s.presente = ev.target.checked ? { name: '', phone: '' } : null;
  store.set('presente', s.presente);
  render();
});
app.addEventListener('input', (ev) => {
  if (ev.target.name === 'phone' || ev.target.name === 'ben_phone') ev.target.value = mascaraTel(ev.target.value);
  if (ev.target.name === 'code') { ev.target.value = soDigitos(ev.target.value).slice(0, 6); if (ev.target.value.length === 6) ev.target.form.requestSubmit(); }
});

// ---------- partida: retoma uma reserva em andamento (ex.: voltou do app do banco)
if (s.reserva && s.token && ['hold', 'confirmed'].includes(s.reserva.status)) {
  s.tela = s.reserva.status === 'confirmed' ? 'confirmado' : 'pagamento';
  render(); atualizarReserva();
  CLINIC = s.reserva.clinic_id;
  api(`/units/${CLINIC}`).then((c) => { s.clinica = c; render(); }).catch(() => {});
} else { render(); carregarInicio(); }
