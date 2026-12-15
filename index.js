// INDEX v51
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require("@whiskeysockets/baileys")
const { Boom } = require("@hapi/boom")
const express = require("express")
const http = require("http")
const { Server } = require("socket.io")
const { createClient } = require("@supabase/supabase-js")
const pino = require("pino")
const fs = require("fs")

const app = express()
const server = http.createServer(app)
const io = new Server(server, { cors: { origin: "*" } })
app.use(express.json())
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*")
  res.header("Access-Control-Allow-Headers", "Content-Type")
  next()
})

const SUPABASE_URL = "https://ynxpowhzhnwqazdxshch.supabase.co"
const SUPABASE_KEY = "sb_publishable_aATPGJyG-Q8KuLLflByr8w_nrHxt0mt"
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY)

const AUTH_FOLDER = "./auth_info"
let sock = null, qrCode = null, pairingCode = null, connected = false, qrReady = false

async function salvarMsg(telefone, conteudo, nome) {
  try {
    const tel = telefone.replace(/@.*$/, "")
    await supabase.from("whatsapp_mensagens").insert({ telefone: tel, conteudo, de_mim: false, timestamp: new Date().toISOString() })
    const { data: conv } = await supabase.from("whatsapp_conversas").select("*").eq("telefone", tel).single()
    await supabase.from("whatsapp_conversas").upsert({
      telefone: tel,
      nome: nome || (conv && conv.nome) || tel,
      ultimo_msg: conteudo,
      ultima_atualizacao: new Date().toISOString(),
      nao_lidas: ((conv && conv.nao_lidas) || 0) + 1
    }, { onConflict: "telefone" })
  } catch (e) { console.error("Erro salvar msg:", e.message) }
}

async function conectar() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_FOLDER)
  const { version } = await fetchLatestBaileysVersion()
  sock = makeWASocket({ version, logger: pino({ level: "silent" }), printQRInTerminal: false, auth: state, browser: ["OPERAX", "Chrome", "1.0"] })
  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (qr) { qrCode = qr; qrReady = true; connected = false; io.emit("qr", { qr }) }
    if (connection === "close") {
      connected = false; qrReady = false; qrCode = null; pairingCode = null
      const should = (lastDisconnect?.error instanceof Boom) ? lastDisconnect.error.output?.statusCode !== DisconnectReason.loggedOut : true
      if (should) setTimeout(() => conectar(), 3000)
    }
    if (connection === "open") {
      connected = true; qrReady = false; qrCode = null; pairingCode = null
      io.emit("connected", { status: "connected" })
      console.log("Conectado!")
    }
  })
  sock.ev.on("creds.update", saveCreds)
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return
    for (const msg of messages) {
      if (msg.key.fromMe) continue
      const jid = msg.key.remoteJid
      if (!jid || jid.endsWith("@g.us")) continue
      const telefone = jid.replace("@s.whatsapp.net", "").replace(/@.*$/, "")
      const conteudo = msg.message?.conversation || msg.message?.extendedTextMessage?.text || msg.message?.imageMessage?.caption || "[midia]"
      const nome = msg.pushName || telefone
      await salvarMsg(telefone, conteudo, nome)
      io.emit("nova_mensagem", { telefone, conteudo, nome })
    }
  })
  iaRegistrar(sock)
}

// =====================================================================
// IA DE ATENDIMENTO (v51)
// Modos (tabela ia_config, id = 1):
//   desligado  -> IA nao responde ninguem (comportamento igual a v50)
//   teste      -> IA responde SO os telefones da lista telefones_teste
//   automatico -> IA responde todo mundo
// Variaveis de ambiente (Railway):
//   ANTHROPIC_API_KEY  ou  OPENAI_API_KEY   (obrigatorio uma delas)
//   IA_MODELO   (opcional)  IA_NOME (opcional, padrao Ana)  IA_EMPRESA (opcional)
// Comandos para quem esta na lista de teste:  #reset  e  #status
// =====================================================================
const IA_PROVEDOR = process.env.ANTHROPIC_API_KEY ? "anthropic" : (process.env.OPENAI_API_KEY ? "openai" : null)
const IA_MODELO = process.env.IA_MODELO || (IA_PROVEDOR === "anthropic" ? "claude-haiku-5-5" : "gpt-4.1-mini")
const IA_NOME = process.env.IA_NOME || "Ana"
const IA_EMPRESA = process.env.IA_EMPRESA || "TK Soluções"
const IA_ESPERA_MS = 4000          // junta mensagens picadas do cliente antes de responder
const IA_MAX_DUVIDAS = 4           // depois disso passa pro humano
const IA_MAX_CPF_ERRADO = 3

let iaCfgCache = { t: 0, modo: "desligado", testes: [] }
const iaBuffer = {}
const iaOcupado = new Set()
const iaEnviadas = new Set()
const iaUltimoEnvio = {}

async function iaConfig() {
  if (Date.now() - iaCfgCache.t < 30000) return iaCfgCache
  try {
    const { data } = await supabase.from("ia_config").select("*").eq("id", 1).single()
    iaCfgCache = {
      t: Date.now(),
      modo: (data && data.modo) || "desligado",
      testes: String((data && data.telefones_teste) || "").split(/[\s,;]+/).map(x => x.replace(/\D/g, "")).filter(x => x.length >= 8)
    }
  } catch (e) { iaCfgCache.t = Date.now() }
  return iaCfgCache
}

function iaMesmoTelefone(a, b) {
  a = String(a || "").replace(/\D/g, ""); b = String(b || "").replace(/\D/g, "")
  return a.length >= 8 && b.length >= 8 && a.slice(-8) === b.slice(-8)
}

function iaDeveAtender(tel, cfg) {
  if (!IA_PROVEDOR) return false
  if (cfg.modo === "automatico") return true
  if (cfg.modo === "teste") return cfg.testes.some(t => iaMesmoTelefone(t, tel))
  return false
}

function iaTipoMidia(m) {
  if (!m) return null
  if (m.imageMessage) return "imagem"
  if (m.documentMessage || m.documentWithCaptionMessage) return "documento"
  if (m.audioMessage) return "audio"
  if (m.videoMessage) return "video"
  if (m.stickerMessage) return "figurinha"
  return null
}

function iaCpfValido(cpf) {
  cpf = String(cpf || "").replace(/\D/g, "")
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false
  let s = 0
  for (let i = 0; i < 9; i++) s += parseInt(cpf[i]) * (10 - i)
  let d1 = (s * 10) % 11; if (d1 === 10) d1 = 0
  if (d1 !== parseInt(cpf[9])) return false
  s = 0
  for (let i = 0; i < 10; i++) s += parseInt(cpf[i]) * (11 - i)
  let d2 = (s * 10) % 11; if (d2 === 10) d2 = 0
  return d2 === parseInt(cpf[10])
}

function iaAcharCpf(texto) {
  const m = String(texto || "").match(/\d{3}\.?\d{3}\.?\d{3}-?\d{2}/)
  return m ? m[0].replace(/\D/g, "") : null
}

function iaProdutoDoTexto(texto) {
  const t = String(texto || "").toLowerCase()
  if (/inss|aposentad|pensionist|benef[ií]cio/.test(t)) return "INSS"
  if (/\bclt\b|carteira assinada|trabalhador/.test(t)) return "CLT"
  return null
}

function iaReais(v) {
  return "R$ " + Number(v).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

// ---------------------------------------------------------------------
// SIMULACAO DE TESTE (valores FALSOS). Trocar pela API do Qualibank.
// ---------------------------------------------------------------------
async function iaSimular(produto, cpf) {
  const seed = String(cpf).split("").reduce((a, c) => a + parseInt(c), 0)
  if (produto === "CLT") {
    const valor = 1500 + (seed * 97) % 6000
    const prazo = 24
    return { teste: true, produto: "CLT", banco: "Banco Simulado", valor, prazo, parcela: Math.round(valor * 0.062 * 100) / 100 }
  }
  return { teste: true, produto: "INSS", banco: "Banco Simulado", parcela: 150 + (seed * 7) % 300 + 0.14, troco: 400 + (seed * 53) % 2500 + 0.2 }
}

function iaTextoOferta(nomeCliente, of) {
  const nome = (nomeCliente || "").split(" ")[0]
  let t = (nome ? nome + ", " : "") + "boa notícia! Encontrei uma condição pra você 👇\n\n"
  if (of.produto === "CLT") {
    t += "*Consignado CLT*\nBanco: " + of.banco + "\nValor liberado: *" + iaReais(of.valor) + "*\nParcela: " + iaReais(of.parcela) + " em " + of.prazo + "x, descontada direto do salário"
  } else {
    t += "*Portabilidade com troco*\nBanco: " + of.banco + "\nParcela: " + iaReais(of.parcela) + " (a mesma de hoje)\nTroco estimado: *" + iaReais(of.troco) + "* na sua conta"
  }
  t += "\n\nO valor final quem confirma é o banco."
  if (of.teste) t += "\n\n⚠️ _simulação de teste_"
  return t
}

const IA_OPCOES_OFERTA = "Quer seguir? Responda *1* pra seguir com a proposta ou *2* se tiver alguma dúvida."

// ---------------------------------------------------------------------
// Chamada da IA (Claude ou OpenAI) - so escreve fala e classifica intencao
// ---------------------------------------------------------------------
async function iaLLM(system, user) {
  if (IA_PROVEDOR === "anthropic") {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: IA_MODELO, max_tokens: 700, temperature: 0.4, system, messages: [{ role: "user", content: user }] })
    })
    const d = await r.json()
    if (!r.ok) throw new Error("Anthropic " + r.status + ": " + JSON.stringify(d).slice(0, 300))
    return (d.content || []).map(c => c.text || "").join("")
  }
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "Authorization": "Bearer " + process.env.OPENAI_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({ model: IA_MODELO, temperature: 0.4, response_format: { type: "json_object" }, messages: [{ role: "system", content: system }, { role: "user", content: user }] })
  })
  const d = await r.json()
  if (!r.ok) throw new Error("OpenAI " + r.status + ": " + JSON.stringify(d).slice(0, 300))
  return (d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content) || ""
}

function iaObjetivoEtapa(etapa, dados) {
  if (etapa === "inicio") {
    if (!dados.produto) return "Cumprimente de forma curta e descubra se o cliente é aposentado/pensionista do INSS ou trabalhador de carteira assinada (CLT). Ainda NÃO peça o CPF."
    return "Cumprimente de forma curta, diga que vai montar uma simulação gratuita e sem compromisso e peça os 11 números do CPF."
  }
  if (etapa === "aguardando_cpf") return "Você está esperando o CPF do cliente para simular. Responda a dúvida dele se houver (sem inventar valores) e peça o CPF de novo, com gentileza."
  if (etapa === "oferta") return "O cliente já recebeu a proposta (dados abaixo). Responda dúvidas e objeções com base SÓ nesses dados e nas regras gerais. Termine lembrando que ele pode responder 1 para seguir. Se ele disser 1, sim, quero, pode seguir: intencao = aceitar. Se disser 2 sem explicar: pergunte qual é a dúvida."
  if (etapa === "documento") return "O cliente aceitou a proposta. Peça uma foto do documento com foto (RG frente e verso ou CNH). Se ele disser que está sem o documento agora, diga que tudo bem e que ele pode mandar quando puder."
  return "Responda de forma curta e educada."
}

function iaSystemPrompt(etapa, dados) {
  return [
    "Você é " + IA_NOME + ", atendente da " + IA_EMPRESA + " no WhatsApp. A empresa é correspondente bancário e trabalha com crédito consignado (portabilidade e refinanciamento INSS, e consignado CLT).",
    "",
    "REGRAS:",
    "- Escreva como gente: mensagens curtas, linguagem simples, no máximo 1 emoji por mensagem. Nada de textão.",
    "- NUNCA invente valores, taxas, parcelas, prazos ou nomes de banco. Os números só vêm do sistema (campo OFERTA abaixo). Se não souber, diga que um especialista confirma.",
    "- Nunca peça senha, código de verificação, dados de cartão ou conta.",
    "- Nunca prometa aprovação garantida. Não pressione o cliente.",
    "- Se o cliente pedir para falar com uma pessoa/atendente/humano: intencao = pedir_humano.",
    "- Se pedir para parar de receber mensagens, disser que não quer mais contato, ou xingar: intencao = nao_perturbe.",
    "- Se o cliente não tiver interesse: intencao = recusar (agradeça e encerre com educação).",
    "",
    "ETAPA ATUAL: " + etapa,
    "OBJETIVO DESTA ETAPA: " + iaObjetivoEtapa(etapa, dados),
    "PRODUTO: " + (dados.produto || "ainda não identificado"),
    "OFERTA: " + (dados.oferta ? JSON.stringify(dados.oferta) : "nenhuma ainda"),
    "",
    "Responda SOMENTE com um JSON válido, sem texto fora dele, neste formato:",
    '{"intencao":"saudacao|informar_produto|informar_cpf|aceitar|duvida|recusar|pedir_humano|nao_perturbe|outro","produto":"INSS|CLT|null","mensagens":["mensagem 1","mensagem 2 (opcional)"]}',
    "No campo mensagens coloque de 1 a 2 mensagens curtas para mandar ao cliente."
  ].join("\n")
}

function iaParseJson(txt) {
  const i = txt.indexOf("{"), f = txt.lastIndexOf("}")
  if (i < 0 || f < i) throw new Error("IA nao devolveu JSON: " + txt.slice(0, 200))
  const j = JSON.parse(txt.slice(i, f + 1))
  if (!Array.isArray(j.mensagens)) j.mensagens = j.mensagens ? [String(j.mensagens)] : []
  j.mensagens = j.mensagens.map(m => String(m || "").trim()).filter(Boolean).slice(0, 2)
  return j
}

async function iaHistorico(tel) {
  try {
    const { data } = await supabase.from("whatsapp_mensagens").select("conteudo,de_mim,timestamp").eq("telefone", tel).order("timestamp", { ascending: false }).limit(14)
    return (data || []).reverse().map(m => (m.de_mim ? "Atendente: " : "Cliente: ") + m.conteudo).join("\n")
  } catch (e) { return "" }
}

// ---------------------------------------------------------------------
// Envio com cara de gente (digitando... + pausa) e gravacao no Supabase
// ---------------------------------------------------------------------
async function iaSalvarEnvio(tel, txt) {
  const reg = { telefone: tel, conteudo: txt, de_mim: true, timestamp: new Date().toISOString() }
  const r = await supabase.from("whatsapp_mensagens").insert(Object.assign({ origem: "ia" }, reg))
  if (r.error) await supabase.from("whatsapp_mensagens").insert(reg)
  await supabase.from("whatsapp_conversas").update({ ultimo_msg: txt, ultima_atualizacao: new Date().toISOString() }).eq("telefone", tel)
  io.emit("nova_mensagem", { telefone: tel, conteudo: txt, nome: IA_NOME + " (IA)" })
}

async function iaEnviar(jid, tel, textos) {
  for (const txt of textos) {
    if (!txt || !sock || !connected) continue
    try {
      await sock.sendPresenceUpdate("composing", jid)
      await new Promise(r => setTimeout(r, Math.min(1200 + txt.length * 25, 5000)))
      iaUltimoEnvio[tel] = Date.now()
      const enviada = await sock.sendMessage(jid, { text: txt })
      if (enviada && enviada.key && enviada.key.id) iaEnviadas.add(enviada.key.id)
      await sock.sendPresenceUpdate("paused", jid)
      await iaSalvarEnvio(tel, txt)
    } catch (e) { console.error("IA erro ao enviar:", e.message) }
  }
}

async function iaSalvarEstado(tel, etapa, dados, pausada) {
  const upd = { ia_etapa: etapa, ia_dados: dados }
  if (typeof pausada === "boolean") upd.ia_pausada = pausada
  const { error } = await supabase.from("whatsapp_conversas").update(upd).eq("telefone", tel)
  if (error) console.error("IA erro salvar estado (rodou o SQL da v51?):", error.message)
}

async function iaTransferir(jid, tel, dados, motivo) {
  dados.motivo_transbordo = motivo
  await iaEnviar(jid, tel, ["Vou te passar pra um dos nossos especialistas, ele continua com você aqui mesmo 😊"])
  await iaSalvarEstado(tel, "humano", dados, true)
  try {
    const { data: c } = await supabase.from("whatsapp_conversas").select("nao_lidas").eq("telefone", tel).single()
    await supabase.from("whatsapp_conversas").update({ nao_lidas: ((c && c.nao_lidas) || 0) + 1, ultima_atualizacao: new Date().toISOString() }).eq("telefone", tel)
  } catch (e) {}
  io.emit("ia_transbordo", { telefone: tel, motivo })
  console.log("IA -> humano", tel, motivo)
}

// ---------------------------------------------------------------------
// Fluxo principal (as regras ficam aqui no codigo; a IA so fala)
// ---------------------------------------------------------------------
async function iaProcessar(tel, b) {
  const cfg = await iaConfig()
  if (!iaDeveAtender(tel, cfg)) return
  const jid = b.jid
  const texto = b.textos.join("\n").trim()

  if (/^#reset\b/i.test(texto)) {
    await iaSalvarEstado(tel, "inicio", {}, false)
    await iaEnviar(jid, tel, ["🔄 IA reiniciada pra este número. Pode mandar mensagem como se fosse um cliente novo."])
    return
  }

  const { data: conv } = await supabase.from("whatsapp_conversas").select("nome,ia_etapa,ia_dados,ia_pausada").eq("telefone", tel).single()
  let etapa = (conv && conv.ia_etapa) || "inicio"
  const dados = (conv && conv.ia_dados) || {}

  if (/^#status\b/i.test(texto)) {
    await iaEnviar(jid, tel, ["Etapa: " + etapa + "\nPausada: " + (!!(conv && conv.ia_pausada)) + "\nModo: " + cfg.modo + "\nDados: " + JSON.stringify(dados)])
    return
  }

  if (conv && conv.ia_pausada) return
  if (etapa === "humano" || etapa === "encerrado") return

  const nomeCliente = (conv && conv.nome) || b.nome || ""
  if (!dados.produto) dados.produto = iaProdutoDoTexto(texto)

  // Midia
  if (b.midias.length && !texto) {
    if (etapa === "documento" && (b.midias.includes("imagem") || b.midias.includes("documento"))) {
      await iaEnviar(jid, tel, ["Recebi seu documento! ✅"])
      return iaTransferir(jid, tel, dados, "documento recebido - finalizar cadastro")
    }
    if (b.midias.includes("audio")) {
      return iaEnviar(jid, tel, ["Por enquanto não consigo ouvir áudio por aqui 🙏 Consegue me mandar por escrito?"])
    }
  }
  if (etapa === "documento" && (b.midias.includes("imagem") || b.midias.includes("documento"))) {
    await iaEnviar(jid, tel, ["Recebi seu documento! ✅"])
    return iaTransferir(jid, tel, dados, "documento recebido - finalizar cadastro")
  }

  // Atalhos sem IA
  if (etapa === "oferta" && /^\s*1\s*$/.test(texto)) {
    await iaSalvarEstado(tel, "documento", dados)
    return iaEnviar(jid, tel, ["Ótimo! 🙌", "Pra seguir, me manda uma foto do seu documento com foto: RG (frente e verso) ou CNH."])
  }

  // CPF (vale em qualquer etapa antes da oferta)
  const cpf = iaAcharCpf(texto)
  if ((etapa === "inicio" || etapa === "aguardando_cpf") && cpf) {
    if (!iaCpfValido(cpf)) {
      dados.cpf_errado = (dados.cpf_errado || 0) + 1
      if (dados.cpf_errado >= IA_MAX_CPF_ERRADO) return iaTransferir(jid, tel, dados, "CPF invalido " + IA_MAX_CPF_ERRADO + "x")
      await iaSalvarEstado(tel, "aguardando_cpf", dados)
      return iaEnviar(jid, tel, ["Hmm, esse CPF não bateu aqui 🤔 Confere os 11 números pra mim?"])
    }
    dados.cpf = cpf
    if (!dados.produto) {
      await iaSalvarEstado(tel, "inicio", dados)
      return iaEnviar(jid, tel, ["Anotado! Só me confirma: você é aposentado(a)/pensionista do INSS ou trabalha de carteira assinada (CLT)?"])
    }
    return iaFazerOferta(jid, tel, nomeCliente, dados, cfg)
  }

  // IA classifica e escreve
  let r
  try {
    const historico = await iaHistorico(tel)
    const user = "HISTÓRICO DA CONVERSA:\n" + (historico || "(vazio)") + "\n\nÚLTIMA MENSAGEM DO CLIENTE:\n" + (texto || "[" + b.midias.join(", ") + "]")
    r = iaParseJson(await iaLLM(iaSystemPrompt(etapa, dados), user))
  } catch (e) {
    console.error("IA erro LLM:", e.message)
    return iaTransferir(jid, tel, dados, "erro da IA: " + e.message.slice(0, 120))
  }

  if (!dados.produto && (r.produto === "INSS" || r.produto === "CLT")) dados.produto = r.produto

  if (r.intencao === "nao_perturbe") {
    dados.resultado = "Pediu para não receber mensagens"
    await iaEnviar(jid, tel, ["Tudo bem, não vou mais te mandar mensagens. Se precisar, é só chamar aqui. 🙏"])
    return iaSalvarEstado(tel, "encerrado", dados, true)
  }
  if (r.intencao === "pedir_humano") return iaTransferir(jid, tel, dados, "cliente pediu atendente")
  if (r.intencao === "recusar" && etapa !== "inicio") {
    dados.resultado = "Sem interesse"
    await iaEnviar(jid, tel, r.mensagens.length ? r.mensagens : ["Sem problemas! Se mudar de ideia, é só me chamar aqui. 😊"])
    return iaSalvarEstado(tel, "encerrado", dados, true)
  }

  // CPF ja guardado e produto acabou de ser identificado
  if (etapa === "inicio" && dados.cpf && dados.produto) return iaFazerOferta(jid, tel, nomeCliente, dados, cfg)

  if (etapa === "oferta") {
    if (r.intencao === "aceitar") {
      await iaSalvarEstado(tel, "documento", dados)
      return iaEnviar(jid, tel, ["Ótimo! 🙌", "Pra seguir, me manda uma foto do seu documento com foto: RG (frente e verso) ou CNH."])
    }
    dados.duvidas = (dados.duvidas || 0) + 1
    if (dados.duvidas >= IA_MAX_DUVIDAS) return iaTransferir(jid, tel, dados, "muitas duvidas na oferta")
  }

  if (etapa === "inicio" && dados.produto) etapa = "aguardando_cpf"
  await iaSalvarEstado(tel, etapa, dados)
  if (r.mensagens.length) await iaEnviar(jid, tel, r.mensagens)
}

async function iaFazerOferta(jid, tel, nomeCliente, dados, cfg) {
  await iaEnviar(jid, tel, ["Perfeito, já estou consultando aqui... ⏳"])
  let of
  try { of = await iaSimular(dados.produto, dados.cpf) } catch (e) {
    return iaTransferir(jid, tel, dados, "erro na simulacao: " + e.message.slice(0, 120))
  }
  if (!of) {
    dados.resultado = "Sem oportunidade"
    return iaTransferir(jid, tel, dados, "simulacao sem oportunidade")
  }
  if (of.teste && cfg.modo === "automatico") {
    // seguranca: nunca mostrar valor falso pra cliente de verdade
    return iaTransferir(jid, tel, dados, "simulacao real ainda nao ligada (so teste)")
  }
  dados.oferta = of
  await iaSalvarEstado(tel, "oferta", dados)
  await iaEnviar(jid, tel, [iaTextoOferta(nomeCliente, of), IA_OPCOES_OFERTA])
}

// ---------------------------------------------------------------------
// Ganchos no Baileys
// ---------------------------------------------------------------------
async function iaPausarPorHumano(telOuJid) {
  try {
    const tel = String(telOuJid || "").replace(/@.*$/, "").replace(/\D/g, "")
    if (!tel) return
    await supabase.from("whatsapp_conversas").update({ ia_pausada: true }).eq("telefone", tel)
  } catch (e) {}
}

function iaRegistrar(s) {
  s.ev.on("messages.upsert", async ({ messages, type }) => {
    for (const msg of messages) {
      try {
        const jid = msg.key && msg.key.remoteJid
        if (!jid || jid.endsWith("@g.us") || jid === "status@broadcast" || !msg.message) continue
        const tel = jid.replace("@s.whatsapp.net", "").replace(/@.*$/, "")
        const ts = Number(msg.messageTimestamp || 0) * 1000
        if (ts && Date.now() - ts > 120000) continue // ignora historico antigo ao reconectar

        // Alguem da equipe respondeu pelo celular/painel -> IA se cala nessa conversa
        if (msg.key.fromMe) {
          if (iaEnviadas.has(msg.key.id)) continue
          if (iaUltimoEnvio[tel] && Date.now() - iaUltimoEnvio[tel] < 8000) continue
          if (iaTipoMidia(msg.message) || msg.message.conversation || msg.message.extendedTextMessage) await iaPausarPorHumano(tel)
          continue
        }
        if (type !== "notify") continue

        const cfg = await iaConfig()
        if (!iaDeveAtender(tel, cfg)) continue

        const m = msg.message
        const texto = m.conversation || (m.extendedTextMessage && m.extendedTextMessage.text) || (m.imageMessage && m.imageMessage.caption) || ""
        const midia = iaTipoMidia(m)
        const bf = iaBuffer[tel] || (iaBuffer[tel] = { jid, nome: msg.pushName || "", textos: [], midias: [], timer: null })
        if (texto) bf.textos.push(texto)
        if (midia) bf.midias.push(midia)
        clearTimeout(bf.timer)
        const disparar = () => {
          if (iaOcupado.has(tel)) { bf.timer = setTimeout(disparar, 2000); return }
          delete iaBuffer[tel]
          iaOcupado.add(tel)
          iaProcessar(tel, bf).catch(e => console.error("IA erro:", e.message)).finally(() => iaOcupado.delete(tel))
        }
        bf.timer = setTimeout(disparar, IA_ESPERA_MS)
      } catch (e) { console.error("IA erro upsert:", e.message) }
    }
  })
  console.log("IA de atendimento:", IA_PROVEDOR ? IA_PROVEDOR + " / " + IA_MODELO : "DESLIGADA (sem chave de API)")
}

app.get("/ia/status", async (req, res) => {
  const cfg = await iaConfig()
  res.json({ provedor: IA_PROVEDOR, modelo: IA_MODELO, modo: cfg.modo, telefones_teste: cfg.testes.length })
})

app.post("/ia/retomar", async (req, res) => {
  const tel = String((req.body && req.body.telefone) || "").replace(/\D/g, "")
  if (!tel) return res.status(400).json({ error: "telefone obrigatorio" })
  const { error } = await supabase.from("whatsapp_conversas").update({ ia_pausada: false }).eq("telefone", tel)
  res.json(error ? { error: error.message } : { ok: true })
})

app.post("/ia/pausar", async (req, res) => {
  const tel = String((req.body && req.body.telefone) || "").replace(/\D/g, "")
  if (!tel) return res.status(400).json({ error: "telefone obrigatorio" })
  await iaPausarPorHumano(tel)
  res.json({ ok: true })
})
// ======================= FIM IA DE ATENDIMENTO =======================

app.get("/status", (req, res) => res.json({ connected, status: connected ? "connected" : "disconnected", has_qr: !!qrCode }))

app.post("/send", async (req, res) => {
  const { to, message } = req.body
  if (!sock || !connected) return res.status(503).json({ error: "Desconectado" })
  try {
    const jid = to.includes("@") ? to : `${to.replace(/\D/g, "")}@s.whatsapp.net`
    await sock.sendMessage(jid, { text: message })
    iaPausarPorHumano(jid)
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.post("/request-pairing", async (req, res) => {
  const { phone } = req.body
  const phoneClean = (phone || "").replace(/\D/g, "")
  if (!phoneClean || phoneClean.length < 10) return res.status(400).json({ error: "Numero invalido" })
  if (connected) return res.json({ error: "Ja conectado" })
  if (!sock) return res.status(503).json({ error: "Servidor nao iniciado" })
  try {
    let tentativas = 0
    while (!qrReady && tentativas < 60) {
      await new Promise(r => setTimeout(r, 500))
      tentativas++
    }
    if (!qrReady) return res.json({ error: "Tente novamente em 10 segundos" })
    await new Promise(r => setTimeout(r, 1000))
    const code = await sock.requestPairingCode(phoneClean)
    pairingCode = code
    io.emit("pairing_code", { code })
    res.json({ code })
  } catch (e) {
    io.emit("pairing_error", { error: e.message })
    res.json({ error: e.message })
  }
})

app.delete("/auth", (req, res) => {
  try {
    if (fs.existsSync(AUTH_FOLDER)) fs.rmSync(AUTH_FOLDER, { recursive: true, force: true })
    connected = false; qrReady = false; qrCode = null; pairingCode = null
    res.json({ ok: true })
    setTimeout(() => conectar(), 2000)
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.get("/qr", (req, res) => {
  if (connected) return res.send(`<!DOCTYPE html><html><body style="background:#020c1e;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;font-family:sans-serif;"><div style="background:#0a1628;border:1px solid rgba(56,189,248,0.3);border-radius:20px;padding:40px;text-align:center;"><h2 style="color:#22c55e;">Conectado!</h2><p style="color:#94a3b8;">Pode fechar esta janela.</p><a href="/chat" style="display:inline-block;margin-top:16px;background:linear-gradient(135deg,#1d4ed8,#0ea5e9);color:#fff;padding:10px 24px;border-radius:10px;text-decoration:none;font-weight:700;">Abrir Chat</a></div></body></html>`)
  res.send(`<!DOCTYPE html><html><head><title>OPERAX - Conectar</title>
<script src="https://cdnjs.cloudflare.com/ajax/libs/socket.io/4.7.5/socket.io.min.js"></script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"></script>
<style>*{box-sizing:border-box;margin:0;padding:0;font-family:sans-serif}body{background:#020c1e;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px}.card{background:#0a1628;border:1px solid rgba(56,189,248,0.3);border-radius:20px;padding:36px;text-align:center;max-width:420px;width:100%}.logo{font-size:28px;font-weight:900;color:#fff;margin-bottom:4px}.logo span{color:#38bdf8}.sub{color:#64748b;font-size:13px;margin-bottom:24px}.tabs{display:flex;gap:6px;margin-bottom:20px;background:#0f1f3d;border-radius:12px;padding:4px}.tab{flex:1;padding:9px;border-radius:8px;border:none;cursor:pointer;font-size:13px;font-weight:700;background:transparent;color:#64748b}.tab.active{background:linear-gradient(135deg,#1d4ed8,#0ea5e9);color:#fff}#qr-s,#pair-s{display:none}#qr-s.show,#pair-s.show{display:block}.st{padding:9px 14px;border-radius:8px;font-size:12px;font-weight:700;margin:10px 0}.wait{background:rgba(14,165,233,0.1);color:#38bdf8;border:1px solid rgba(14,165,233,0.3)}.ok{background:rgba(34,197,94,0.1);color:#22c55e;border:1px solid rgba(34,197,94,0.3)}.err{background:rgba(239,68,68,0.1);color:#ef4444;border:1px solid rgba(239,68,68,0.3)}#qrcode{display:flex;justify-content:center;margin:14px 0;min-height:180px;align-items:center}#qrcode img,#qrcode canvas{border-radius:10px;border:7px solid #fff}input{width:100%;background:#0f1f3d;border:1.5px solid rgba(56,189,248,0.4);border-radius:10px;padding:11px 14px;color:#e2f4ff;font-size:15px;outline:none;margin:6px 0 14px}button.btn{width:100%;background:linear-gradient(90deg,#1848cc,#0ea5e9);border:none;border-radius:10px;padding:13px;color:#fff;font-size:14px;font-weight:700;cursor:pointer}.code-box{background:#0f1f3d;border:2px solid #38bdf8;border-radius:12px;padding:18px;margin:12px 0;letter-spacing:.4em;font-size:26px;font-weight:900;color:#38bdf8}.note{color:#64748b;font-size:11px;text-align:left;line-height:1.7;margin-top:10px}.note b{color:#94a3b8}.spinner{border:3px solid rgba(56,189,248,0.2);border-top:3px solid #38bdf8;border-radius:50%;width:36px;height:36px;animation:spin 1s linear infinite;margin:20px auto}@keyframes spin{to{transform:rotate(360deg)}}</style></head>
<body><div class="card"><div class="logo">OPERAX <span>CHAT</span></div><div class="sub">Vincular WhatsApp ao sistema</div>
<div class="tabs"><button class="tab active" onclick="sw('qr')">QR Code</button><button class="tab" onclick="sw('pair')">Codigo</button></div>
<div id="qr-s" class="show"><div class="st wait" id="qs">Aguardando QR Code...</div><div id="qrcode"><div class="spinner"></div></div><div class="note">Abra o <b>WhatsApp</b> no celular e escaneie o QR</div></div>
<div id="pair-s"><div id="pc"><div class="st wait">Digite seu numero com DDD</div><input type="tel" id="ph" placeholder="11999999999" maxlength="13"><button class="btn" onclick="reqCode()">Gerar codigo</button></div>
<div id="pr" style="display:none"><div class="st wait" id="ps">Gerando...</div><div class="code-box" id="pb" style="display:none"></div><div class="note" id="pi" style="display:none"><b>WhatsApp > Dispositivos vinculados > Vincular com numero de telefone</b> > digite o codigo acima</div></div></div>
</div><script>
var s=io();
function sw(t){document.querySelectorAll('.tab').forEach(function(x,i){x.classList.toggle('active',(t==='qr'&&i===0)||(t==='pair'&&i===1));});document.getElementById('qr-s').classList.toggle('show',t==='qr');document.getElementById('pair-s').classList.toggle('show',t==='pair');}
s.on('qr',function(d){document.getElementById('qs').className='st ok';document.getElementById('qs').textContent='Escaneie com o WhatsApp';document.getElementById('qrcode').innerHTML='';new QRCode(document.getElementById('qrcode'),{text:d.qr,width:200,height:200,colorDark:'#000',colorLight:'#fff'});});
s.on('connected',function(){document.getElementById('qs').className='st ok';document.getElementById('qs').textContent='Conectado! Redirecionando...';setTimeout(function(){location.href='/chat';},1500);});
s.on('pairing_code',function(d){document.getElementById('ps').className='st ok';document.getElementById('ps').textContent='Digite no WhatsApp:';var b=document.getElementById('pb');b.textContent=d.code;b.style.display='block';document.getElementById('pi').style.display='block';});
s.on('pairing_error',function(d){document.getElementById('ps').className='st err';document.getElementById('ps').textContent='Erro: '+d.error;});
function reqCode(){var p=document.getElementById('ph').value.replace(/\D/g,'');if(p.length<10){alert('Numero invalido');return;}document.getElementById('pc').style.display='none';document.getElementById('pr').style.display='block';fetch('/request-pairing',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({phone:p})}).then(function(r){return r.json();}).then(function(d){if(d.error){document.getElementById('ps').className='st err';document.getElementById('ps').textContent='Erro: '+d.error;}else if(d.code){document.getElementById('ps').className='st ok';document.getElementById('ps').textContent='Digite no WhatsApp:';var b=document.getElementById('pb');b.textContent=d.code;b.style.display='block';document.getElementById('pi').style.display='block';}});}
fetch('/status').then(function(r){return r.json();}).then(function(d){if(d.connected){document.getElementById('qs').className='st ok';document.getElementById('qs').textContent='Ja conectado!';}});
</script></body></html>`)
})

app.get("/chat", (req, res) => {
  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>OPERAX CHAT</title>
<script src="https://cdnjs.cloudflare.com/ajax/libs/socket.io/4.7.5/socket.io.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.min.js"></script>
<link href="https://fonts.googleapis.com/css2?family=Orbitron:wght@700;900&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box;margin:0;padding:0;}
body{font-family:'Inter',sans-serif;background:#dff0fb;height:100vh;display:flex;flex-direction:column;overflow:hidden;}
.topbar{background:#071828;padding:10px 20px;display:flex;align-items:center;gap:12px;border-bottom:1px solid rgba(56,189,248,0.18);flex-shrink:0;}
.tb-logo{width:32px;height:32px;border-radius:9px;background:#1d4ed8;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:900;font-size:14px;flex-shrink:0;}
.tb-title{font-family:'Orbitron',sans-serif;font-size:16px;font-weight:900;color:#fff;letter-spacing:.08em;}
.tb-title span{color:#38bdf8;}
.tb-badge{display:inline-flex;align-items:center;gap:6px;padding:4px 12px;border-radius:8px;font-size:12px;font-weight:700;margin-left:auto;}
.badge-ok{background:rgba(34,197,94,0.15);color:#22c55e;border:1px solid rgba(34,197,94,0.35);}
.badge-err{background:rgba(239,68,68,0.15);color:#ef4444;border:1px solid rgba(239,68,68,0.35);}
.dot{width:7px;height:7px;border-radius:50%;background:currentColor;display:inline-block;}
.layout{flex:1;display:flex;overflow:hidden;}
.sidebar{width:280px;background:#071828;display:flex;flex-direction:column;border-right:1px solid rgba(56,189,248,0.15);flex-shrink:0;}
.sb-search{padding:10px 12px;border-bottom:1px solid rgba(56,189,248,0.10);}
.sb-search input{width:100%;background:#0a1e32;border:1px solid rgba(56,189,248,0.20);border-radius:18px;padding:7px 13px;color:#c8e8f8;font-size:12px;outline:none;}
.sb-label{padding:8px 14px 4px;font-size:10px;font-weight:700;color:#38bdf8;letter-spacing:.10em;text-transform:uppercase;}
.convs{flex:1;overflow-y:auto;}
.conv{display:flex;align-items:center;gap:10px;padding:10px 14px;cursor:pointer;border-bottom:1px solid rgba(56,189,248,0.06);}
.conv:hover{background:rgba(56,189,248,0.08);}
.conv.active{background:rgba(56,189,248,0.15);border-left:3px solid #38bdf8;}
.av{width:40px;height:40px;border-radius:50%;background:#0a1e32;border:1.5px solid rgba(56,189,248,0.28);display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;color:#7dd3fc;flex-shrink:0;}
.conv-info{flex:1;min-width:0;}
.conv-name{font-size:12px;font-weight:700;color:#c8e8f8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.conv-prev{font-size:11px;color:rgba(148,185,210,0.55);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:1px;}
.nr{background:#38bdf8;color:#020c1e;font-size:9px;font-weight:800;border-radius:999px;padding:1px 6px;margin-left:4px;}
.sb-new{padding:10px 12px;border-top:1px solid rgba(56,189,248,0.10);}
.sb-new label{font-size:10px;font-weight:700;color:#38bdf8;text-transform:uppercase;display:block;margin-bottom:4px;}
.sb-new input{width:100%;background:#0a1e32;border:1px solid rgba(56,189,248,0.22);border-radius:8px;padding:6px 10px;color:#c8e8f8;font-size:12px;outline:none;margin-bottom:5px;}
.sb-new button{width:100%;background:linear-gradient(135deg,#1d4ed8,#0ea5e9);border:none;border-radius:8px;padding:7px;color:#fff;font-size:12px;font-weight:700;cursor:pointer;}
.chat-main{flex:1;display:flex;flex-direction:column;overflow:hidden;}
.chat-header{background:#071828;padding:10px 16px;border-bottom:1px solid rgba(56,189,248,0.15);display:flex;align-items:center;gap:10px;flex-shrink:0;}
.ch-av{width:36px;height:36px;border-radius:50%;background:#0a1e32;border:1.5px solid rgba(56,189,248,0.38);display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;color:#7dd3fc;flex-shrink:0;}
.ch-name{font-size:13px;font-weight:700;color:#e0f2fe;}
.ch-status{font-size:11px;color:#38bdf8;}
.msgs{flex:1;padding:14px 18px;display:flex;flex-direction:column;gap:6px;overflow-y:auto;background:#dff0fb;}
.msg-d{align-self:flex-start;background:rgba(255,255,255,.90);border:1px solid rgba(14,165,233,.18);border-radius:3px 13px 13px 13px;padding:8px 12px;max-width:72%;font-size:13px;color:#0c2a4a;}
.msg-m{align-self:flex-end;background:linear-gradient(135deg,#1d4ed8,#0ea5e9);border-radius:13px 3px 13px 13px;padding:8px 12px;max-width:72%;font-size:13px;color:#fff;}
.msg-ts{font-size:10px;opacity:.60;margin-top:3px;text-align:right;}
.chat-input{background:#071828;padding:10px 14px;border-top:1px solid rgba(56,189,248,0.15);display:flex;align-items:center;gap:8px;flex-shrink:0;}
.chat-input input{flex:1;background:#0a1e32;border:1px solid rgba(56,189,248,0.22);border-radius:20px;padding:9px 14px;color:#e0f2fe;font-size:13px;outline:none;}
.send-btn{width:38px;height:38px;border-radius:50%;background:linear-gradient(135deg,#1d4ed8,#0ea5e9);border:none;cursor:pointer;color:#fff;font-size:18px;}
.right-panel{width:260px;background:#071828;border-left:1px solid rgba(56,189,248,0.15);display:flex;flex-direction:column;flex-shrink:0;}
.rp-tabs{display:flex;border-bottom:1px solid rgba(56,189,248,0.12);}
.rp-tab{flex:1;padding:10px 4px;text-align:center;font-size:11px;font-weight:700;color:rgba(125,211,252,.50);cursor:pointer;border-bottom:2px solid transparent;}
.rp-tab.active{color:#38bdf8;border-bottom-color:#38bdf8;}
.rp-content{flex:1;overflow-y:auto;padding:8px;}
.rp-sec{font-size:10px;font-weight:700;color:#38bdf8;letter-spacing:.10em;text-transform:uppercase;padding:4px 2px 6px;}
.rr-item{padding:7px 9px;background:#0a1e32;border:1px solid rgba(56,189,248,.13);border-radius:8px;cursor:pointer;margin-bottom:4px;display:flex;justify-content:space-between;align-items:center;}
.rr-title{font-size:12px;font-weight:700;color:#7dd3fc;}
.rr-prev{font-size:10px;color:rgba(148,185,210,.55);overflow:hidden;text-overflow:ellipsis;max-width:140px;white-space:nowrap;}
.rr-del{font-size:12px;color:rgba(248,113,133,.50);cursor:pointer;padding:2px 6px;}
.add-rr{padding:7px 9px;background:rgba(56,189,248,.05);border:1px dashed rgba(56,189,248,.22);border-radius:8px;text-align:center;font-size:11px;color:rgba(125,211,252,.50);cursor:pointer;margin-bottom:8px;}
.prop-card{background:#0a1e32;border:1px solid rgba(56,189,248,.25);border-radius:10px;padding:12px;}
.pf-label{font-size:9px;font-weight:700;color:rgba(125,211,252,.65);text-transform:uppercase;margin-bottom:2px;margin-top:6px;}
.pf-value{font-size:13px;font-weight:600;color:#e0f2fe;}
.pf-valor{font-size:16px;font-weight:800;color:#4ade80;}
.st-pill{display:inline-flex;align-items:center;gap:4px;padding:3px 9px;border-radius:99px;font-size:11px;font-weight:700;margin-top:4px;}
.sp-pend{background:rgba(250,204,21,.15);color:#facc15;border:1px solid rgba(250,204,21,.30);}
.sp-pago{background:rgba(74,222,128,.15);color:#4ade80;border:1px solid rgba(74,222,128,.30);}
.sp-agass{background:rgba(167,139,250,.15);color:#a78bfa;border:1px solid rgba(167,139,250,.30);}
.sp-agpag{background:rgba(56,189,248,.15);color:#38bdf8;border:1px solid rgba(56,189,248,.30);}
.sp-canc{background:rgba(248,113,133,.15);color:#f87171;border:1px solid rgba(248,113,133,.30);}
.edit-btn{width:100%;margin-top:8px;background:rgba(56,189,248,.10);border:1px solid rgba(56,189,248,.30);border-radius:7px;padding:7px;color:#7dd3fc;font-size:11px;font-weight:700;cursor:pointer;}
.no-prop{background:#0a1e32;border:1px dashed rgba(56,189,248,.20);border-radius:10px;padding:14px;text-align:center;color:rgba(148,185,210,.55);font-size:12px;line-height:1.6;}
.ef-label{font-size:9px;font-weight:700;color:rgba(125,211,252,.65);text-transform:uppercase;margin:5px 0 2px;}
.ef-input{width:100%;background:#0a1e32;border:1px solid rgba(56,189,248,.18);border-radius:7px;padding:6px 9px;color:#c8e8f8;font-size:12px;outline:none;margin-bottom:2px;}
.st-grid{display:grid;grid-template-columns:1fr 1fr;gap:3px;margin:4px 0;}
.st-chip{display:flex;align-items:center;gap:4px;padding:5px 7px;border-radius:6px;cursor:pointer;border:1px solid rgba(56,189,248,.10);background:#0a1e32;font-size:10px;color:#94a3b8;}
.st-chip.sel{border-color:rgba(56,189,248,.50);background:#0d2a44;color:#e0f2fe;}
.st-dot{width:7px;height:7px;border-radius:50%;flex-shrink:0;}
.sc-pend .st-dot{background:#facc15;}.sc-agpag .st-dot{background:#38bdf8;}
.sc-agass .st-dot{background:#a78bfa;}.sc-pago .st-dot{background:#4ade80;}
.sc-canc .st-dot{background:#f87171;}
.save-btn{width:100%;background:linear-gradient(135deg,#1d4ed8,#0ea5e9);border:none;border-radius:8px;padding:8px;color:#fff;font-size:11px;font-weight:700;cursor:pointer;margin-top:6px;}
.sync-msg{background:rgba(74,222,128,.10);border:1px solid rgba(74,222,128,.25);border-radius:6px;padding:6px;font-size:10px;color:#4ade80;text-align:center;margin-top:6px;display:none;}
.back-link{font-size:10px;color:rgba(125,211,252,.40);cursor:pointer;text-align:center;margin-top:6px;}
.empty-chat{flex:1;display:flex;align-items:center;justify-content:center;color:rgba(14,80,130,.55);font-size:13px;text-align:center;}
</style>
</head>
<body>
<div class="topbar">
  <div class="tb-logo">O</div>
  <span class="tb-title">OPERAX <span>CHAT</span></span>
  <div id="conn-badge" class="tb-badge badge-err"><span class="dot"></span> Verificando...</div>
  <a href="/qr" target="_blank" id="qr-link" style="display:none;margin-left:8px;background:linear-gradient(135deg,#1d4ed8,#0ea5e9);color:#fff;padding:5px 12px;border-radius:8px;font-size:11px;font-weight:700;text-decoration:none;">Conectar</a>
</div>
<div class="layout">
  <div class="sidebar">
    <div class="sb-search"><input id="search-input" placeholder="Buscar conversa..." oninput="filtrarConvs()"></div>
    <div class="sb-label">Conversas</div>
    <div class="convs" id="convs-list"><div style="padding:16px;text-align:center;color:rgba(148,185,210,.50);font-size:12px;">Carregando...</div></div>
    <div class="sb-new">
      <label>Nova conversa</label>
      <input id="new-tel" placeholder="11999999999" maxlength="15">
      <button onclick="iniciarConv()">Iniciar</button>
    </div>
  </div>
  <div class="chat-main">
    <div class="chat-header">
      <div class="ch-av" id="ch-av">?</div>
      <div><div class="ch-name" id="ch-name">Selecione uma conversa</div><div class="ch-status" id="ch-status"></div></div>
    </div>
    <div class="msgs" id="msgs-area"><div class="empty-chat">Selecione uma conversa ao lado</div></div>
    <div class="chat-input">
      <input id="msg-input" placeholder="Digite uma mensagem..." onkeydown="if(event.key==='Enter')enviar()">
      <button class="send-btn" onclick="enviar()">&#9658;</button>
    </div>
  </div>
  <div class="right-panel">
    <div class="rp-tabs">
      <div class="rp-tab active" onclick="showTab('rr',this)">Respostas</div>
      <div class="rp-tab" onclick="showTab('prop',this)">Proposta</div>
    </div>
    <div class="rp-content" id="tab-rr"></div>
    <div class="rp-content" id="tab-prop" style="display:none"></div>
  </div>
</div>
<script>
var SURL="https://ynxpowhzhnwqazdxshch.supabase.co", SKEY="sb_publishable_aATPGJyG-Q8KuLLflByr8w_nrHxt0mt";
var sb = supabase.createClient(SURL, SKEY);
var socket = io();
var telAtivo = null, todasConvs = [], vendaAtiva = null, editando = false;
var SL = ['Pendente','Aguardando Pagamento','Aguardando Assinatura','Pago','Cancelado'];
var SC = {Pendente:'sp-pend','Aguardando Pagamento':'sp-agpag','Aguardando Assinatura':'sp-agass',Pago:'sp-pago',Cancelado:'sp-canc'};

function fm(v) { try { return 'R$ '+parseFloat(v).toLocaleString('pt-BR',{minimumFractionDigits:2}); } catch(e) { return 'R$ 0,00'; } }
function pill(s) { return '<span class="st-pill '+(SC[s]||'sp-pend')+'">'+s+'</span>'; }

async function checkStatus() {
  try {
    var r = await fetch('/status'); var d = await r.json();
    var b = document.getElementById('conn-badge'); var l = document.getElementById('qr-link');
    if (d.connected) { b.className='tb-badge badge-ok'; b.innerHTML='<span class="dot"></span> Conectado'; l.style.display='none'; }
    else { b.className='tb-badge badge-err'; b.innerHTML='<span class="dot"></span> Desconectado'; l.style.display='inline-block'; }
  } catch(e) {}
}

socket.on('connected', function() { checkStatus(); carregarConvs(); });
socket.on('nova_mensagem', function(d) { if(d.telefone===telAtivo) carregarMsgs(d.telefone); carregarConvs(); });
checkStatus(); setInterval(checkStatus, 10000);

async function carregarConvs() {
  var r = await sb.from('whatsapp_conversas').select('*').order('ultima_atualizacao',{ascending:false});
  todasConvs = r.data || [];
  renderConvs(todasConvs);
}

function filtrarConvs() {
  var q = document.getElementById('search-input').value.toLowerCase();
  renderConvs(q ? todasConvs.filter(function(c){ return (c.nome||c.telefone||'').toLowerCase().includes(q); }) : todasConvs);
}

function renderConvs(lista) {
  var el = document.getElementById('convs-list');
  if (!lista.length) { el.innerHTML = '<div style="padding:16px;text-align:center;color:rgba(148,185,210,.50);font-size:12px;">Nenhuma conversa</div>'; return; }
  var html = '';
  for (var i = 0; i < lista.length; i++) {
    var c = lista[i];
    var tel = c.telefone || '';
    var nome = c.nome || tel;
    var prev = (c.ultimo_msg||'').substring(0,30);
    var nr = c.nao_lidas > 0 ? '<span class="nr">'+c.nao_lidas+'</span>' : '';
    var ini = nome.split(' ').slice(0,2).map(function(p){ return p[0] ? p[0].toUpperCase() : ''; }).join('');
    var ativo = tel === telAtivo ? 'active' : '';
    html += '<div class="conv '+ativo+'" data-tel="'+tel+'" data-nome="'+nome.replace(/"/g,'')+'" onclick="selByEl(this)">';
    html += '<div class="av">'+ini+'</div>';
    html += '<div class="conv-info"><div style="display:flex;justify-content:space-between;align-items:center;"><span class="conv-name">'+nome+'</span>'+nr+'</div>';
    html += '<div class="conv-prev">'+prev+'</div></div></div>';
  }
  el.innerHTML = html;
}

async function sel(tel, nome) {
  telAtivo = tel; editando = false;
  document.getElementById('ch-av').textContent = nome.split(' ').slice(0,2).map(function(p){ return p[0]?p[0].toUpperCase():''; }).join('');
  document.getElementById('ch-name').textContent = nome;
  document.getElementById('ch-status').textContent = tel;
  renderConvs(todasConvs);
  await sb.from('whatsapp_conversas').update({nao_lidas:0}).eq('telefone',tel);
  await carregarMsgs(tel);
  await carregarVenda(tel);
  renderRR();
}

function selByEl(el) {
  var tel = el.getAttribute('data-tel');
  var nome = el.getAttribute('data-nome');
  sel(tel, nome);
}

async function carregarMsgs(tel) {
  var r = await sb.from('whatsapp_mensagens').select('*').eq('telefone',tel).order('timestamp').limit(100);
  var el = document.getElementById('msgs-area');
  var data = r.data || [];
  if (!data.length) { el.innerHTML = '<div class="empty-chat">Nenhuma mensagem ainda.</div>'; return; }
  var html = '';
  for (var i = 0; i < data.length; i++) {
    var m = data[i];
    var cls = m.de_mim ? 'msg-m' : 'msg-d';
    var ts = (m.timestamp||'').substring(0,16);
    html += '<div class="'+cls+'">'+m.conteudo+'<div class="msg-ts">'+ts+'</div></div>';
  }
  el.innerHTML = html;
  el.scrollTop = el.scrollHeight;
}

async function carregarVenda(tel) {
  var r = await sb.from('vendas').select('*').eq('telefone',tel.replace(/\D/g,'')).order('id',{ascending:false}).limit(1);
  vendaAtiva = r.data && r.data[0] ? r.data[0] : null;
  renderProp();
}

async function iniciarConv() {
  var t = document.getElementById('new-tel').value.replace(/\D/g,'');
  if (t.length < 10) { alert('Numero invalido'); return; }
  await sb.from('whatsapp_conversas').upsert({telefone:t,ultimo_msg:'',ultima_atualizacao:new Date().toISOString(),nao_lidas:0},{onConflict:'telefone'});
  document.getElementById('new-tel').value = '';
  await carregarConvs();
  sel(t, t);
}

async function enviar() {
  var txt = document.getElementById('msg-input').value.trim();
  if (!txt || !telAtivo) return;
  var r = await fetch('/send',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({to:telAtivo,message:txt})});
  var d = await r.json();
  if (d.ok) {
    await sb.from('whatsapp_mensagens').insert({telefone:telAtivo,conteudo:txt,de_mim:true,timestamp:new Date().toISOString()});
    await sb.from('whatsapp_conversas').upsert({telefone:telAtivo,ultimo_msg:txt,ultima_atualizacao:new Date().toISOString(),nao_lidas:0},{onConflict:'telefone'});
    document.getElementById('msg-input').value = '';
    await carregarMsgs(telAtivo);
    await carregarConvs();
  } else { alert('Erro: '+(d.error||'?')); }
}

async function renderRR() {
  var r = await sb.from('whatsapp_respostas_rapidas').select('*').order('id');
  var el = document.getElementById('tab-rr');
  var html = '<div class="rp-sec">Respostas rapidas</div>';
  var data = r.data || [];
  for (var i = 0; i < data.length; i++) {
    var rr = data[i];
    html += '<div class="rr-item" onclick="useRR('+i+')">';
    html += '<div><div class="rr-title">'+rr.titulo+'</div><div class="rr-prev">'+rr.texto+'</div></div>';
    html += '<span class="rr-del" onclick="event.stopPropagation();delRR('+rr.id+')">X</span></div>';
  }
  html += '<div class="add-rr" onclick="novaRR()">+ Nova resposta</div>';
  el.innerHTML = html;
  window._rr = data;
}

function useRR(i) { if(window._rr && window._rr[i]) { document.getElementById('msg-input').value = window._rr[i].texto; document.getElementById('msg-input').focus(); } }
async function delRR(id) { await sb.from('whatsapp_respostas_rapidas').delete().eq('id',id); renderRR(); }
async function novaRR() { var t=prompt('Titulo:'); if(!t) return; var tx=prompt('Texto:'); if(!tx) return; await sb.from('whatsapp_respostas_rapidas').insert({titulo:t,texto:tx}); renderRR(); }

function renderProp() {
  var el = document.getElementById('tab-prop');
  if (!telAtivo) { el.innerHTML='<div class="no-prop">Selecione uma conversa</div>'; return; }
  if (!editando) {
    if (vendaAtiva) {
      var v = vendaAtiva;
      var html = '<div class="prop-card">';
      html += '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;"><span style="font-size:11px;font-weight:700;color:#38bdf8;">PROPOSTA ATIVA</span><span style="font-size:9px;color:#4ade80;">sync</span></div>';
      html += '<div class="pf-label">Cliente</div><div class="pf-value">'+(v.cliente||'--')+'</div>';
      html += '<div class="pf-label">Tabela/Banco</div><div class="pf-value">'+(v.tabela_banco||'--')+'</div>';
      html += '<div class="pf-label">Valor</div><div class="pf-valor">'+fm(v.valor)+'</div>';
      html += '<div class="pf-label">Status</div>'+pill(v.status||'Pendente');
      html += '<button class="edit-btn" onclick="abrirEd()">Editar proposta</button></div>';
      el.innerHTML = html;
    } else {
      var html = '<div class="no-prop">Nenhuma proposta ainda.</div>';
      html += '<hr style="border:none;border-top:1px solid rgba(56,189,248,.10);margin:8px 0;">';
      html += '<div class="rp-sec">Cadastrar venda</div>';
      html += '<div class="ef-label">Cliente</div><input class="ef-input" id="nc-cli" placeholder="Nome">';
      html += '<div class="ef-label">Tabela/Banco</div><input class="ef-input" id="nc-tab" placeholder="tabela...">';
      html += '<div class="ef-label">Valor R$</div><input class="ef-input" id="nc-val" placeholder="5.000,00">';
      html += '<div class="ef-label">Status</div><div class="st-grid">';
      var cls2 = ['pend','agpag','agass','pago','canc'];
      for (var i=0; i<SL.length; i++) html += '<div class="st-chip sc-'+cls2[i]+' '+(i===0?'sel':'')+'" onclick="selSt(this)"><span class="st-dot"></span>'+SL[i]+'</div>';
      html += '</div><button class="save-btn" onclick="salvarNova()">Salvar venda</button>';
      el.innerHTML = html;
    }
  } else {
    var v = vendaAtiva;
    var html = '<div class="rp-sec">Editar proposta</div>';
    html += '<div class="ef-label">Cliente</div><input class="ef-input" id="e-cli" value="'+(v.cliente||'')+'">';
    html += '<div class="ef-label">Tabela/Banco</div><input class="ef-input" id="e-tab" value="'+(v.tabela_banco||'')+'">';
    html += '<div class="ef-label">Valor R$</div><input class="ef-input" id="e-val" value="'+parseFloat(v.valor||0).toFixed(2).replace('.',',')+'">';
    html += '<div class="ef-label">Status</div><div class="st-grid">';
    var cls3 = ['pend','agpag','agass','pago','canc'];
    for (var i=0; i<SL.length; i++) html += '<div class="st-chip sc-'+cls3[i]+' '+(SL[i]===v.status?'sel':'')+'" onclick="selSt(this)"><span class="st-dot"></span>'+SL[i]+'</div>';
    html += '</div><div id="sync-ok" class="sync-msg">Atualizado!</div>';
    html += '<button class="save-btn" onclick="salvarEd()">Salvar - Atualiza Painel</button>';
    html += '<div class="back-link" onclick="editando=false;renderProp()">voltar</div>';
    el.innerHTML = html;
  }
}

function abrirEd() { editando=true; renderProp(); }
function selSt(el) { document.querySelectorAll('.st-chip').forEach(function(c){ c.classList.remove('sel'); }); el.classList.add('sel'); }
function getSt() { var s=document.querySelector('.st-chip.sel'); if(!s) return 'Pendente'; var cls=['sc-pend','sc-agpag','sc-agass','sc-pago','sc-canc']; for(var i=0;i<cls.length;i++){if(s.classList.contains(cls[i]))return SL[i];} return 'Pendente'; }

async function salvarNova() {
  var cli=document.getElementById('nc-cli').value;
  var tab=document.getElementById('nc-tab').value;
  var val=parseFloat(document.getElementById('nc-val').value.replace(/\./g,'').replace(',','.'));
  var st=getSt();
  if(!cli||!tab||!val){alert('Preencha tudo');return;}
  await sb.from('vendas').insert({data:new Date().toISOString(),cliente:cli,telefone:telAtivo.replace(/\D/g,''),produto:tab,tabela_banco:tab,valor:val,status:st,percentual_comissao:0,valor_comissao:0,comissao_empresa:0,valor_comissao_empresa:0,conferido:false,alterado_vendedor:false});
  await carregarVenda(telAtivo); await carregarConvs();
}

async function salvarEd() {
  var cli=document.getElementById('e-cli').value;
  var tab=document.getElementById('e-tab').value;
  var val=parseFloat(document.getElementById('e-val').value.replace(/\./g,'').replace(',','.'));
  var st=getSt();
  if(!val){alert('Valor invalido');return;}
  await sb.from('vendas').update({cliente:cli,tabela_banco:tab,produto:tab,valor:val,status:st}).eq('id',vendaAtiva.id);
  document.getElementById('sync-ok').style.display='block';
  setTimeout(async function(){ editando=false; await carregarVenda(telAtivo); renderProp(); }, 1200);
}

function showTab(id, tab) {
  document.querySelectorAll('.rp-tab').forEach(function(t){ t.classList.remove('active'); });
  tab.classList.add('active');
  document.getElementById('tab-rr').style.display = id==='rr' ? 'block' : 'none';
  document.getElementById('tab-prop').style.display = id==='prop' ? 'block' : 'none';
  if (id==='prop') renderProp(); else renderRR();
}

carregarConvs();
renderRR();
</script>
</body></html>`
  res.send(html)
})

io.on("connection", function(socket) {
  if (qrCode) socket.emit("qr", { qr: qrCode })
  if (pairingCode) socket.emit("pairing_code", { code: pairingCode })
  if (connected) socket.emit("connected", { status: "connected" })
})

const PORT = process.env.PORT || 3000
server.listen(PORT, function() { console.log("Servidor na porta " + PORT); conectar() })
