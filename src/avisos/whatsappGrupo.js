/**
 * Envio de texto para um grupo de WhatsApp pela Evolution API.
 *
 * Tudo vem de variável de ambiente: o repositório é público, então nem a
 * chave nem o id do grupo podem aparecer em código.
 *
 *   EVO_URL                 base da Evolution API
 *   EVO_INSTANCE            nome da instância
 *   EVO_APIKEY              token da instância
 *   WHATS_LOGISTICA_GRUPO   id do grupo ("...@g.us")
 *   WHATS_ENVIAR            "1" envia de verdade; qualquer outro valor só loga
 *
 * Com WHATS_ENVIAR desligado, enviar() devolve false de propósito: quem chama
 * só marca o aviso como enviado quando recebe true, então nada é marcado em
 * modo de teste e nenhum aviso se perde quando o envio for ligado.
 */

require("dotenv").config();
const axios = require("axios");
const logger = require("../logger");

const TIMEOUT_MS = 10000;
const PAUSA_ENTRE_ENVIOS_MS = 2000;

function ligado() {
  return process.env.WHATS_ENVIAR === "1";
}

/** Dá para enviar? Sem uma das variáveis, o aviso nem é montado. */
function configurado() {
  return Boolean(
    process.env.EVO_URL &&
      process.env.EVO_INSTANCE &&
      process.env.EVO_APIKEY &&
      process.env.WHATS_LOGISTICA_GRUPO
  );
}

const espera = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Manda uma mensagem. Nunca lança: uma falha de WhatsApp não pode derrubar o
 * ciclo de rastreio, que é o que de fato precisa rodar.
 *
 * @returns {Promise<boolean>} true só quando a Evolution API respondeu 201.
 */
async function enviar(texto) {
  if (!texto) return false;

  if (!configurado()) {
    logger.warn("WhatsApp do grupo não configurado — aviso não enviado", {
      temUrl: Boolean(process.env.EVO_URL),
      temInstancia: Boolean(process.env.EVO_INSTANCE),
      temChave: Boolean(process.env.EVO_APIKEY),
      temGrupo: Boolean(process.env.WHATS_LOGISTICA_GRUPO),
    });
    return false;
  }

  if (!ligado()) {
    // Modo de teste: mostra no log exatamente o que iria para o grupo.
    logger.info("WhatsApp (teste, nada enviado)", { texto });
    return false;
  }

  const base = String(process.env.EVO_URL).replace(/\/$/, "");
  const url = `${base}/message/sendText/${encodeURIComponent(process.env.EVO_INSTANCE)}`;

  try {
    const resposta = await axios.post(
      url,
      { number: process.env.WHATS_LOGISTICA_GRUPO, text: texto },
      {
        timeout: TIMEOUT_MS,
        headers: { apikey: process.env.EVO_APIKEY, "Content-Type": "application/json" },
        // 201 é o sucesso da Evolution API. Qualquer outro código a gente
        // trata como falha aqui em vez de deixar o axios lançar.
        validateStatus: null,
      }
    );

    if (resposta.status === 201) {
      logger.info("Aviso enviado ao grupo de logística", { caracteres: texto.length });
      return true;
    }

    logger.warn("Evolution API não confirmou o envio", {
      httpStatus: resposta.status,
      corpo: typeof resposta.data === "string" ? resposta.data.slice(0, 300) : resposta.data,
    });
    return false;
  } catch (err) {
    logger.warn("Falha ao enviar aviso ao grupo de logística", {
      error: err.message,
      httpStatus: err.response?.status ?? null,
    });
    return false;
  }
}

/**
 * Envia uma lista de mensagens com pausa entre elas, para não atropelar a
 * Evolution API. Devolve o resultado de cada uma, na mesma ordem.
 */
async function enviarVarios(textos) {
  const saida = [];
  for (let i = 0; i < textos.length; i++) {
    if (i > 0) await espera(PAUSA_ENTRE_ENVIOS_MS);
    saida.push(await enviar(textos[i]));
  }
  return saida;
}

module.exports = { enviar, enviarVarios, configurado, ligado };
