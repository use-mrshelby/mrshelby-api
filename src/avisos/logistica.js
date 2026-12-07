/**
 * Avisos do painel de entregas no grupo de WhatsApp da logística.
 *
 * São três coisas diferentes:
 *
 *   1. AVISO IMEDIATO — um por caso que exige alguém da equipe agir. Sai uma
 *      vez por remessa e por situação, como os avisos ao cliente. A exceção é
 *      a tentativa de entrega: a partir da segunda, cada tentativa nova da
 *      transportadora é notícia nova.
 *   2. AVISO DE SAÚDE — o rastreio parou de funcionar. Toca a qualquer hora,
 *      inclusive de madrugada: foi esse tipo de falha que passou dias sem
 *      ninguém notar em outubro e de novo em 03/12/2026.
 *   3. RESUMO DIÁRIO — de segunda a sábado às 08:40, com o retrato do dia.
 *
 * Entre 20h e 8h (horário de São Paulo) os avisos imediatos ficam presos. Não
 * existe fila em arquivo: o caso continua aberto no painel, então a rodada das
 * 8h simplesmente volta a enxergá-lo e manda. Nada se perde porque nada é
 * marcado como enviado antes de a Evolution API confirmar.
 */

const { listarTrackings, lerSaude, gravarSaude, getTracking, patchTracking } = require("../db");
const { listarAnomalias } = require("../painel/anomalias");
const { historicoDe } = require("../painel/tratativa");
const whats = require("./whatsappGrupo");
const logger = require("../logger");

const TZ = "America/Sao_Paulo";
const HORA_LIBERA = 8; // antes disso, aviso imediato espera
const HORA_SEGURA = 20; // a partir disso, aviso imediato espera
const RESUMO_HORA = 8;
const RESUMO_MINUTO = 40;

// As cinco situações com acionavel=true no catálogo do painel. A chave é a
// mesma de anomalias.js — se uma situação nova entrar lá, ela não vira aviso
// até ser listada aqui, de propósito: texto de WhatsApp é escrito à mão.
const IMEDIATOS = {
  endereco: {
    emoji: "🏠",
    titulo: "Endereço não localizado",
    acao: "Confirmar o endereço com o cliente (mensagem pronta no painel).",
  },
  retirada_prazo: {
    emoji: "⏳",
    titulo: "Prazo de retirada acabando",
    acao: "Ligar para o cliente retirar na agência.",
  },
  devolucao: {
    emoji: "↩️",
    titulo: "Voltando para a loja",
    acao: "Combinar com o cliente: reenvio ou estorno.",
  },
  extraviado: {
    emoji: "🚨",
    titulo: "Extraviado ou avariado",
    acao: "Abrir reclamação na transportadora e oferecer reenvio ou estorno.",
  },
  falha: {
    emoji: "❌",
    titulo: "Entrega com falha",
    acao: "Verificar com a transportadora.",
  },
};

// Tentativa de entrega fica de fora do catálogo acima porque não vale por si:
// só a SEGUNDA tentativa em diante é aviso. A primeira é rotina da
// transportadora e o cliente já recebe e-mail por ela.
const TENTATIVA = {
  emoji: "🔁",
  acao: "Confirmar com o cliente quem recebe e em que horário.",
};
const TENTATIVA_MINIMA = 2;

const DIAS_SEMANA = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"];

/* ── Hora de São Paulo ──────────────────────────────────────────────────── */

const FORMATO = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

/**
 * Partes da data no fuso de São Paulo, sem depender do fuso do servidor.
 * Aceita Date, número ou texto ISO — o que vem do banco é texto, e
 * formatToParts recusa texto. Data impossível devolve null em vez de
 * derrubar o ciclo: um carimbo corrompido não pode parar o rastreio.
 */
function partesSP(quando = new Date()) {
  const d = quando instanceof Date ? quando : new Date(quando);
  if (isNaN(d.getTime())) return null;

  const p = {};
  for (const parte of FORMATO.formatToParts(d)) {
    if (parte.type !== "literal") p[parte.type] = parte.value;
  }
  const data = `${p.year}-${p.month}-${p.day}`;
  // Meio-dia UTC: longe o bastante das bordas para o dia da semana não virar.
  const diaSemana = new Date(`${data}T12:00:00Z`).getUTCDay();
  return {
    data,
    hora: Number(p.hour === "24" ? "0" : p.hour),
    minuto: Number(p.minute),
    diaSemana,
  };
}

/** "YYYY-MM-DD" de um instante, no fuso de São Paulo. null se a data não vale. */
function dataSP(quando) {
  const p = partesSP(quando);
  return p && p.data;
}

/** Soma (ou subtrai) dias de uma data "YYYY-MM-DD". */
function somaDias(data, dias) {
  const d = new Date(`${data}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().substring(0, 10);
}

/** Horário em que os avisos imediatos ficam presos. */
function dentroDaNoite(partes) {
  return partes.hora >= HORA_SEGURA || partes.hora < HORA_LIBERA;
}

/**
 * Os dias que contam como "ontem" no resumo. Na segunda-feira o resumo cobre
 * sábado e domingo juntos, senão o fim de semana nunca aparece.
 */
function diasDeOntem(partes) {
  if (partes.diaSemana === 1) return [somaDias(partes.data, -2), somaDias(partes.data, -1)];
  return [somaDias(partes.data, -1)];
}

/* ── Texto ──────────────────────────────────────────────────────────────── */

/** Só o primeiro nome vai para o grupo. Nunca telefone, e-mail ou endereço. */
function primeiroNome(cliente) {
  if (!cliente) return "cliente";
  return String(cliente).trim().split(/\s+/)[0];
}

function linhaPrazo(item) {
  if (!item.prazo || item.prazo.dias === null || item.prazo.dias === undefined) return null;
  const dias = item.prazo.dias;
  const quanto = dias <= 0 ? "prazo vencido" : dias === 1 ? "prazo: 1 dia" : `prazo: ${dias} dias`;
  if (item.prazo.tipo === "retirada") {
    return item.prazo.data ? `${quanto} (até ${formataDia(item.prazo.data)})` : quanto;
  }
  return `${quanto} para corrigir`;
}

function formataDia(data) {
  const [a, m, d] = String(data).substring(0, 10).split("-");
  return `${d}/${m}`;
}

/**
 * Como o caso é identificado no aviso.
 *
 * O normal é número do pedido e primeiro nome. Mas quando o pedido já não
 * existe na Shopify a busca devolve 404 e o painel fica sem número e sem
 * nome: o aviso saía como "Pedido sem número · cliente", que não diz a
 * ninguém qual envio é. Nesses casos o código de rastreio passa a ser a
 * identificação, com a observação do porquê — quem for atender procura
 * pelo código na transportadora e no painel. Sem nome de cliente, que
 * também não veio da Shopify.
 */
function identificacao(item) {
  if (item.pedido) {
    return {
      cabeca: `Pedido ${item.pedido} · ${primeiroNome(item.cliente)}`,
      repeteCodigo: true,
      nota: null,
    };
  }
  return {
    cabeca: `${item.transportadora} ${item.codigo}`,
    repeteCodigo: false,
    nota: "⚠️ pedido não encontrado na Shopify",
  };
}

/** Aviso de um caso. Pedido, primeiro nome, código e transportadora — nada mais. */
function textoImediato(item) {
  const modelo = IMEDIATOS[item.chave];
  if (!modelo) return null;

  const id = identificacao(item);
  const meio = [
    id.repeteCodigo ? `${item.transportadora} ${item.codigo}` : null,
    id.nota,
    linhaPrazo(item),
  ]
    .filter(Boolean)
    .join(" · ");
  return [`${modelo.emoji} ${modelo.titulo} — ${id.cabeca}`, meio, `👉 ${modelo.acao}`]
    .filter(Boolean)
    .join("\n");
}

/** Aviso da segunda tentativa em diante. */
function textoTentativa(item, n) {
  const id = identificacao(item);
  const meio = [id.repeteCodigo ? `${item.transportadora} ${item.codigo}` : null, id.nota]
    .filter(Boolean)
    .join(" · ");
  return [
    `${TENTATIVA.emoji} ${n}ª tentativa de entrega sem sucesso — ${id.cabeca}`,
    meio,
    `👉 ${TENTATIVA.acao}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/* ── Avisos imediatos ───────────────────────────────────────────────────── */

function jaAvisado(codigo, chave) {
  const registro = getTracking(codigo);
  return Boolean(registro && registro.avisos_grupo && registro.avisos_grupo[chave]);
}

function marcarAvisado(codigo, chave) {
  const registro = getTracking(codigo);
  if (!registro) return;
  patchTracking(codigo, {
    avisos_grupo: { ...(registro.avisos_grupo || {}), [chave]: new Date().toISOString() },
  });
}

/**
 * Avisos a enviar, já sem o que foi avisado antes. O painel já tirou da lista
 * o que está entregue, fora do acompanhamento (TikTok), com código
 * substituído, adiado ou resolvido — por isso a fonte é ele, e não o banco
 * cru.
 *
 * A chave de controle da tentativa leva o número ("tentativa_2"): cada
 * tentativa nova da transportadora é notícia nova, ao contrário das outras
 * situações, que avisam uma vez por remessa.
 */
function avisosDeCasos(itens, tentativas = {}) {
  const avisos = [];

  for (const item of itens) {
    if (IMEDIATOS[item.chave]) {
      if (jaAvisado(item.codigo, item.chave)) continue;
      const texto = textoImediato(item);
      if (texto) avisos.push({ codigo: item.codigo, chave: item.chave, texto });
      continue;
    }

    if (item.chave === "tentativa") {
      const n = tentativas[item.codigo] || 1;
      if (n < TENTATIVA_MINIMA) continue;
      const chave = `tentativa_${n}`;
      if (jaAvisado(item.codigo, chave)) continue;
      avisos.push({ codigo: item.codigo, chave, texto: textoTentativa(item, n) });
    }
  }

  return avisos;
}

/* ── Tentativas de entrega ──────────────────────────────────────────────── */

/**
 * Qual tentativa de entrega é esta. Não existe campo com o número: os Correios
 * repetem a mesma frase ("carteiro não atendido") em cada tentativa e só a
 * data do evento muda, então a conta é feita aqui, comparando evento_em. A
 * Jadlog numera ("AUSENTE 2") e o número dela vale mais que a nossa conta.
 *
 * Envio que já estava em tentativa quando isto entrou no ar começa do 1 e só
 * avisa na próxima tentativa real: melhor perder um aviso do que despejar a
 * fila inteira no grupo no dia em que foi ligado.
 */
function numeroDaTentativa(codigo, registro) {
  const daJadlog = String(registro.raw_status || "").match(/AUSENTE\s*(\d+)/i);
  if (daJadlog) return Number(daJadlog[1]);

  const guardado = registro.tentativas_entrega || null;
  const eventoAtual = registro.evento_em || registro.status_desde || null;

  if (!guardado) {
    patchTracking(codigo, { tentativas_entrega: { n: 1, evento_em: eventoAtual } });
    return 1;
  }

  if (eventoAtual && guardado.evento_em !== eventoAtual) {
    const n = (guardado.n || 1) + 1;
    patchTracking(codigo, { tentativas_entrega: { n, evento_em: eventoAtual } });
    return n;
  }

  return guardado.n || 1;
}

/**
 * Atualiza a contagem de todos os casos em tentativa. Roda a cada ciclo,
 * inclusive de madrugada: a contagem acompanha a transportadora, não o
 * horário em que a gente avisa.
 */
function contarTentativas(itens, registros) {
  const contagem = {};
  for (const item of itens) {
    if (item.chave !== "tentativa") continue;
    const registro = registros[item.codigo];
    if (!registro) continue;
    contagem[item.codigo] = numeroDaTentativa(item.codigo, registro);
  }
  return contagem;
}

/* ── Saúde ──────────────────────────────────────────────────────────────── */

/**
 * O que conta como "o rastreio parou" para acordar alguém à noite.
 *
 * Só os dois sinais que significam sistema parado. O terceiro alerta da linha
 * de saúde — "nenhuma entrega reconhecida há 12h" — fica fora: às 6h da manhã
 * ele é verdade todo dia, porque transportadora não entrega de madrugada, e o
 * grupo receberia um alarme falso por noite. Esse continua no painel e na
 * linha 🩺 do resumo.
 */
function incidenteDeSaude(saude) {
  if (!saude) return null;

  if (saude.minutos_sem_ciclo !== null && saude.minutos_sem_ciclo > 45) {
    return {
      chave: "ciclo_parado",
      texto: `O ciclo não roda há ${saude.minutos_sem_ciclo} minutos.`,
    };
  }

  if (saude.consultas > 0 && saude.status_obtidos === 0) {
    return {
      chave: "sem_resposta",
      texto: `Nenhuma transportadora respondeu na última rodada (${saude.consultas} consultas, nenhum status).`,
    };
  }

  return null;
}

function textoIncidente(incidente) {
  return [
    "🛑 Rastreio parado",
    incidente.texto,
    "Os status dos pedidos não estão sendo atualizados — nem no site, nem para o cliente.",
  ].join("\n");
}

function textoNormalizado(incidente, saude) {
  const voltou = saude && saude.status_obtidos ? `${saude.status_obtidos} consultas voltaram com status.` : "";
  return ["✅ Rastreio normalizado", voltou].filter(Boolean).join("\n");
}

/* ── Resumo diário ──────────────────────────────────────────────────────── */

function contaPorChave(itens) {
  const n = {};
  for (const i of itens) n[i.chave] = (n[i.chave] || 0) + 1;
  return n;
}

/** Entregas reconhecidas nos dias que contam como "ontem". */
function entreguesEm(registros, dias) {
  return Object.values(registros).filter(
    (r) => r.last_status === "delivered" && r.status_desde && dias.includes(dataSP(r.status_desde))
  ).length;
}

/**
 * Casos resolvidos pela equipe nos dias que contam como "ontem" — conta pelo
 * histórico da tratativa, que guarda quando cada ação aconteceu.
 */
function resolvidosEm(registros, dias) {
  let n = 0;
  for (const r of Object.values(registros)) {
    const marcou = historicoDe(r).some(
      (h) => h.etapa === "resolvido" && h.quando && dias.includes(dataSP(h.quando))
    );
    if (marcou) n++;
  }
  return n;
}

/**
 * Problemas que apareceram nos dias que contam como "ontem". É uma
 * aproximação: conta os casos ABERTOS hoje cuja situação começou naquele dia.
 * Um problema que nasceu e foi resolvido no mesmo dia não aparece aqui — ele
 * entra em "resolvidos".
 */
function novosProblemasEm(itens, registros, dias) {
  return itens.filter((i) => {
    if (!IMEDIATOS[i.chave]) return false;
    const r = registros[i.codigo];
    const quando = r && (r.evento_em || r.status_desde);
    return quando && dias.includes(dataSP(quando));
  }).length;
}

function textoResumo(painel, registros, partes) {
  const itens = painel.itens;
  const n = contaPorChave(itens);
  const dias = diasDeOntem(partes);

  const urgentes =
    (n.endereco || 0) + (n.retirada_prazo || 0) + (n.extraviado || 0) + (n.falha || 0);
  const acompanhar =
    (n.retirada || 0) + (n.tentativa || 0) + (n.parado || 0) + (n.sem_novidade || 0);

  const porEtapa = {};
  for (const i of itens) porEtapa[i.etapa] = (porEtapa[i.etapa] || 0) + 1;

  // Prazo vencendo hoje ou amanhã, os casos que não podem esperar o dia virar.
  const vencendo = itens
    .filter((i) => i.prazo && i.prazo.dias !== null && i.prazo.dias <= 1)
    .slice(0, 8)
    .map((i) => {
      const quando = i.prazo.dias <= 0 ? "vencido" : "amanhã";
      return `   · ${i.pedido || i.codigo} — ${i.motivo} (${quando})`;
    });

  const saude = painel.saude || {};
  const ok = !saude.alertas || !saude.alertas.length;
  const minutos = saude.minutos_sem_ciclo === null ? "?" : saude.minutos_sem_ciclo;

  const linhas = [
    `☀️ Resumo de entregas — ${DIAS_SEMANA[partes.diaSemana]}, ${formataDia(partes.data)}`,
    "",
    `🚨 Ação urgente: ${urgentes}` +
      (urgentes
        ? `  (endereço ${n.endereco || 0} · prazo de retirada ${n.retirada_prazo || 0} · extraviado ${n.extraviado || 0} · falha ${n.falha || 0})`
        : ""),
    `↩️ Voltando para a loja: ${n.devolucao || 0}`,
    `👀 Acompanhar: ${acompanhar}` +
      (acompanhar
        ? `  (retirada ${n.retirada || 0} · tentativa ${n.tentativa || 0} · parado ${n.parado || 0} · sem novidade ${n.sem_novidade || 0})`
        : ""),
    `❔ Código não reconhecido: ${n.sem_info || 0}`,
    `📋 Na fila da equipe: a tratar ${porEtapa.a_tratar || 0} · falei com o cliente ${porEtapa.contatado || 0} · cliente respondeu ${porEtapa.aguardando || 0}`,
  ];

  if (vencendo.length) linhas.push("⏰ Prazos vencendo:", ...vencendo);

  linhas.push(
    `📈 Ontem: entregues ${entreguesEm(registros, dias)} · novos problemas ${novosProblemasEm(itens, registros, dias)} · resolvidos ${resolvidosEm(registros, dias)}`,
    `🩺 Rastreio: ${ok ? "ok" : "alerta"}, último ciclo há ${minutos} min` +
      (saude.consultas ? ` · ${saude.status_obtidos} de ${saude.consultas} consultas responderam` : "")
  );

  const painelUrl = process.env.PAINEL_URL ||
    (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : null);
  if (painelUrl) linhas.push(`🔗 Painel: ${painelUrl}`);

  return linhas.join("\n");
}

function horaDoResumo(partes) {
  if (partes.diaSemana === 0) return false; // domingo não recebe resumo
  if (partes.hora < RESUMO_HORA) return false;
  if (partes.hora === RESUMO_HORA && partes.minuto < RESUMO_MINUTO) return false;
  return true;
}

/* ── Orquestração ───────────────────────────────────────────────────────── */

/**
 * Roda depois de cada ciclo. Nunca lança: avisar o grupo é importante, mas
 * não é o trabalho principal do serviço.
 */
async function avisarGrupoLogistica() {
  if (!whats.configurado()) return;

  const partes = partesSP();
  if (!partes) return;
  const painel = await listarAnomalias();
  const registros = listarTrackings();

  // 1) Contagem de tentativas: sempre, mesmo de madrugada.
  const tentativas = contarTentativas(painel.itens, registros);

  // 2) Saúde: fora da fila noturna de propósito.
  await cuidarDaSaude(painel.saude);

  // 3) Avisos de caso: presos entre 20h e 8h.
  if (!dentroDaNoite(partes)) {
    const avisos = avisosDeCasos(painel.itens, tentativas);
    for (let i = 0; i < avisos.length; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, 2000));
      const ok = await whats.enviar(avisos[i].texto);
      if (ok) marcarAvisado(avisos[i].codigo, avisos[i].chave);
    }
    if (avisos.length) {
      logger.info("Avisos de logística processados", { casos: avisos.length, enviando: whats.ligado() });
    }
  }

  // 3) Resumo diário, uma vez por dia.
  const saude = lerSaude();
  if (horaDoResumo(partes) && saude.resumo_grupo_em !== partes.data) {
    const ok = await whats.enviar(textoResumo(painel, registros, partes));
    if (ok) gravarSaude({ resumo_grupo_em: partes.data });
  }
}

/** Abre e fecha o incidente de saúde, sem repetir o mesmo aviso. */
async function cuidarDaSaude(saude) {
  const atual = lerSaude();
  const aberto = atual.aviso_saude_grupo || null;
  const incidente = incidenteDeSaude(saude);

  if (incidente && !aberto) {
    const ok = await whats.enviar(textoIncidente(incidente));
    if (ok) {
      gravarSaude({
        aviso_saude_grupo: { chave: incidente.chave, em: new Date().toISOString() },
      });
    }
    return;
  }

  if (!incidente && aberto) {
    const ok = await whats.enviar(textoNormalizado(aberto, saude));
    if (ok) gravarSaude({ aviso_saude_grupo: null });
  }
}

module.exports = {
  avisarGrupoLogistica,
  // expostos para teste
  textoImediato,
  textoTentativa,
  avisosDeCasos,
  numeroDaTentativa,
  contarTentativas,
  textoResumo,
  incidenteDeSaude,
  dentroDaNoite,
  diasDeOntem,
  partesSP,
  horaDoResumo,
  primeiroNome,
  identificacao,
};
