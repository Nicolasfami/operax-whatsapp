// INDEX v51 — numero QR (Baileys) ligado no Atendimento do OperaX
// O que faz: mantem a conexao do WhatsApp e REPASSA as mensagens pra Edge Function "whatsapp"
// (que cuida de fila, robo, IA e tela). Nao grava mais nas tabelas antigas e nao tem IA aqui.
//
// Variaveis no Railway (Variables):
//   OPERAX_KEY   -> o MESMO texto do OPERAX_KEY do Supabase (obrigatorio)
//   EDGE_URL     -> opcional (padrao: https://ynxpowhzhnwqazdxshch.supabase.co/functions/v1/whatsapp)
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, downloadMediaMessage } = require("@whiskeysockets/baileys")
const { Boom } = require("@hapi/boom")
const express = require("express")
const http = require("http")
const { Server } = require("socket.io")
const pino = require("pino")
const fs = require("fs")

const app = express()
const server = http.createServer(app)
const io = new Server(server, { cors: { origin: "*" } })
app.use(express.json({ limit: "2mb" }))
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*")
  res.header("Access-Control-Allow-Headers", "Content-Type, x-operax-key")
  next()
})

const OPERAX_KEY = process.env.OPERAX_KEY || ""
const EDGE_URL = process.env.EDGE_URL || "https://ynxpowhzhnwqazdxshch.supabase.co/functions/v1/whatsapp"
const AUTH_FOLDER = "./auth_info" // volume do Railway montado em /app/auth_info
function limparSessao() {
  // o volume do Railway fica montado NESSA pasta: nao da pra apagar a pasta, so o que tem dentro
  try {
    if (!fs.existsSync(AUTH_FOLDER)) return
    for (const f of fs.readdirSync(AUTH_FOLDER)) fs.rmSync(AUTH_FOLDER + "/" + f, { recursive: true, force: true })
    console.log("Sessao apagada:", fs.readdirSync(AUTH_FOLDER).length, "arquivos restantes")
  } catch (e) { console.log("Erro ao apagar sessao:", e.message) }
}
let sock = null, qrCode = null, pairingCode = null, connected = false, qrReady = false, meuNumero = null
const enviadasPorMim = new Set() // ids das msgs que o Atendimento mandou (pra nao duplicar)

if (!OPERAX_KEY) console.error("ATENCAO: falta a variavel OPERAX_KEY no Railway — o Atendimento nao vai receber as mensagens.")

// ---------- protege as rotas de controle ----------
function exigeChave(req, res, next) {
  if (!OPERAX_KEY || req.headers["x-operax-key"] !== OPERAX_KEY) return res.status(401).json({ error: "chave invalida" })
  next()
}

// ---------- repassa pro Atendimento (Edge Function) ----------
async function repassar(dados) {
  for (let t = 1; t <= 3; t++) {
    try {
      const r = await fetch(EDGE_URL + "?acao=qr_entrada", {
        method: "POST", headers: { "Content-Type": "application/json", "x-operax-key": OPERAX_KEY }, body: JSON.stringify(dados),
      })
      if (r.ok) return
      console.error("Edge respondeu", r.status, (await r.text()).slice(0, 200))
    } catch (e) { console.error("Erro repassando (tentativa " + t + "):", e.message) }
    await new Promise(r => setTimeout(r, 1500 * t))
  }
}

function lerMensagem(m) {
  if (!m) return { tipo: "desconhecido", texto: "" }
  if (m.conversation) return { tipo: "text", texto: m.conversation }
  if (m.extendedTextMessage?.text) return { tipo: "text", texto: m.extendedTextMessage.text }
  if (m.buttonsResponseMessage) return { tipo: "button", texto: m.buttonsResponseMessage.selectedDisplayText || "" }
  if (m.listResponseMessage) return { tipo: "interactive", texto: m.listResponseMessage.title || "" }
  if (m.templateButtonReplyMessage) return { tipo: "button", texto: m.templateButtonReplyMessage.selectedDisplayText || "" }
  if (m.imageMessage) return { tipo: "image", texto: "📷 Imagem" + (m.imageMessage.caption ? ": " + m.imageMessage.caption : "") }
  if (m.videoMessage) return { tipo: "video", texto: "🎬 Vídeo" + (m.videoMessage.caption ? ": " + m.videoMessage.caption : "") }
  if (m.audioMessage) return { tipo: "audio", texto: "🎤 Áudio" }
  if (m.documentMessage) return { tipo: "document", texto: "📄 " + (m.documentMessage.fileName || "Documento") }
  if (m.documentWithCaptionMessage) { const dm = m.documentWithCaptionMessage.message?.documentMessage || {}
    return { tipo: "document", texto: "📄 " + (dm.fileName || "Documento") + (dm.caption ? ": " + dm.caption : "") } }
  if (m.stickerMessage) return { tipo: "sticker", texto: "🙂 Figurinha" }
  if (m.locationMessage) return { tipo: "location", texto: "📍 Localização" }
  if (m.contactMessage || m.contactsArrayMessage) return { tipo: "contacts", texto: "👤 Contato compartilhado" }
  if (m.reactionMessage) return { tipo: "reaction", texto: "Reagiu " + (m.reactionMessage.text || "") }
  if (m.ephemeralMessage) return lerMensagem(m.ephemeralMessage.message)
  if (m.viewOnceMessage) return lerMensagem(m.viewOnceMessage.message)
  if (m.viewOnceMessageV2) return lerMensagem(m.viewOnceMessageV2.message)
  return { tipo: "outro", texto: "" }
}

// telefone real (versoes novas do WhatsApp podem mandar @lid no remoteJid)
// ultimo JID de cada cliente (pode ser @lid): responder no mesmo JID evita "bad-request"
const jidPorTel = new Map()
function variantesBR(num) { // celular BR com e sem o 9
  const v = [num]
  if (/^55\d{2}9\d{8}$/.test(num)) v.push(num.slice(0, 4) + num.slice(5))
  else if (/^55\d{2}\d{8}$/.test(num)) v.push(num.slice(0, 4) + "9" + num.slice(4))
  return v
}
async function jidsPara(to) {
  if (String(to).includes("@")) return [String(to)]
  const num = String(to).replace(/\D/g, "")
  const lista = []
  for (const n of variantesBR(num)) if (jidPorTel.get(n)) lista.push(jidPorTel.get(n))
  try { // pergunta ao WhatsApp qual e o JID certo desse numero
    for (const n of variantesBR(num)) {
      const r = await sock.onWhatsApp(n)
      for (const x of r || []) if (x?.exists && x.jid) lista.push(x.jid)
    }
  } catch (e) { console.error("onWhatsApp:", e.message) }
  for (const n of variantesBR(num)) lista.push(`${n}@s.whatsapp.net`)
  return [...new Set(lista)]
}

function telefoneDa(msg) {
  const k = msg.key || {}
  const jid = [k.remoteJid, k.remoteJidAlt, k.senderPn, k.participantPn].find(j => j && j.endsWith("@s.whatsapp.net"))
  return jid ? jid.split("@")[0].split(":")[0] : null
}

async function conectar() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_FOLDER)
  const { version } = await fetchLatestBaileysVersion()
  sock = makeWASocket({ version, logger: pino({ level: "silent" }), printQRInTerminal: false, auth: state, browser: ["OPERAX", "Chrome", "1.0"] })
  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (qr) { qrCode = qr; qrReady = true; connected = false; io.emit("qr", { qr }) }
    if (connection === "close") {
      connected = false; qrReady = false; qrCode = null; pairingCode = null
      const deslogado = (lastDisconnect?.error instanceof Boom) && lastDisconnect.error.output?.statusCode === DisconnectReason.loggedOut
      if (deslogado) {
        console.log("Deslogado do WhatsApp — apagando sessao pra gerar QR novo")
        limparSessao()
      }
      setTimeout(() => conectar(), 3000)
    }
    if (connection === "open") {
      connected = true; qrReady = false; qrCode = null; pairingCode = null
      meuNumero = (sock.user?.id || "").split(":")[0].split("@")[0] || null
      io.emit("connected", { status: "connected" })
      console.log("Conectado!", meuNumero)
    }
  })
  sock.ev.on("creds.update", saveCreds)
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    for (const msg of messages) {
      try {
        const jid = msg.key?.remoteJid
        if (!jid || jid.endsWith("@g.us") || jid === "status@broadcast" || jid.endsWith("@newsletter") || !msg.message) continue
        const ts = Number(msg.messageTimestamp || 0) * 1000
        if (ts && Date.now() - ts > 120000) continue // ignora historico antigo ao reconectar
        const tel = telefoneDa(msg)
        if (!tel) continue
        if (!msg.key.fromMe) jidPorTel.set(tel, jid)
        const { tipo, texto } = lerMensagem(msg.message)
        if (tipo === "outro" || (tipo === "text" && !texto)) continue
        if (msg.key.fromMe) {
          if (enviadasPorMim.has(msg.key.id)) { enviadasPorMim.delete(msg.key.id); continue }
          // alguem respondeu direto pelo celular -> aparece no Atendimento e o robo se cala
          await repassar({ fromMe: true, telefone: tel, texto, tipo, id: msg.key.id })
          continue
        }
        if (type !== "notify") continue
        // documento/foto (ex.: extrato do INSS): baixa e manda junto pra IA ler
        let midia = null
        if (tipo === "document" || tipo === "image") {
          try {
            const buf = await downloadMediaMessage(msg, "buffer", {}, { logger: pino({ level: "silent" }), reuploadRequest: sock.updateMediaMessage })
            const m = msg.message.documentMessage || msg.message.documentWithCaptionMessage?.message?.documentMessage || msg.message.imageMessage
              || msg.message.ephemeralMessage?.message?.documentMessage || msg.message.ephemeralMessage?.message?.imageMessage || {}
            if (buf && buf.length <= 12 * 1024 * 1024)
              midia = { base64: buf.toString("base64"), mimetype: m.mimetype || (tipo === "image" ? "image/jpeg" : "application/pdf"), nome: m.fileName || null }
          } catch (e) { console.error("download midia:", e.message) }
        }
        await repassar({ telefone: tel, nome: msg.pushName || "", texto, tipo, id: msg.key.id, midia })
        io.emit("nova_mensagem", { telefone: tel })
      } catch (e) { console.error("Erro na mensagem:", e.message) }
    }
  })
}

// ================= ROTAS (o Atendimento chama, com x-operax-key) =================
app.get("/", (req, res) => res.json({ ok: true, servico: "operax-whatsapp v54", connected }))

app.get("/status", exigeChave, (req, res) =>
  res.json({ connected, status: connected ? "connected" : (qrCode ? "aguardando_qr" : "iniciando"), has_qr: !!qrCode, numero: meuNumero }))

app.get("/qr-data", exigeChave, (req, res) => res.json({ connected, qr: connected ? null : qrCode, pairing: pairingCode }))

app.post("/send", exigeChave, async (req, res) => {
  const { to, message } = req.body || {}
  if (!sock || !connected) return res.status(503).json({ error: "WhatsApp QR desconectado" })
  if (!to || !message) return res.status(400).json({ error: "to e message obrigatorios" })
  const tentativas = []
  for (const jid of await jidsPara(to)) {
    try {
      const r = await sock.sendMessage(jid, { text: String(message) })
      if (r?.key?.id) { enviadasPorMim.add(r.key.id); setTimeout(() => enviadasPorMim.delete(r.key.id), 120000) }
      return res.json({ ok: true, id: r?.key?.id || null, jid })
    } catch (e) { tentativas.push(`${jid}: ${e.message}`); console.error("send", jid, e.message) }
  }
  res.status(500).json({ error: "nao enviou — " + tentativas.join(" | ") })
})

// envia video/imagem/documento por URL publica (videos da Atendente IA ficam no Supabase Storage)
app.post("/send-media", exigeChave, async (req, res) => {
  const { to, url, caption, tipo, fileName } = req.body || {}
  if (!sock || !connected) return res.status(503).json({ error: "WhatsApp QR desconectado" })
  if (!to || !url) return res.status(400).json({ error: "to e url obrigatorios" })
  const t = tipo || "video"
  const conteudo = t === "image" ? { image: { url }, caption: caption || undefined }
    : t === "document" ? { document: { url }, fileName: fileName || "arquivo.pdf", mimetype: "application/pdf", caption: caption || undefined }
    : { video: { url }, caption: caption || undefined, mimetype: "video/mp4" }
  const tentativas = []
  for (const jid of await jidsPara(to)) {
    try {
      const r = await sock.sendMessage(jid, conteudo)
      if (r?.key?.id) { enviadasPorMim.add(r.key.id); setTimeout(() => enviadasPorMim.delete(r.key.id), 120000) }
      return res.json({ ok: true, id: r?.key?.id || null, jid })
    } catch (e) { tentativas.push(`${jid}: ${e.message}`); console.error("send-media", jid, e.message) }
  }
  res.status(500).json({ error: "nao enviou — " + tentativas.join(" | ") })
})

app.post("/request-pairing", exigeChave, async (req, res) => {
  const phoneClean = String(req.body?.phone || "").replace(/\D/g, "")
  if (phoneClean.length < 10) return res.status(400).json({ error: "Numero invalido" })
  if (connected) return res.json({ error: "Ja conectado" })
  if (!sock) return res.status(503).json({ error: "Servidor nao iniciado" })
  try {
    let t = 0
    while (!qrReady && t < 60) { await new Promise(r => setTimeout(r, 500)); t++ }
    if (!qrReady) return res.json({ error: "Tente novamente em 10 segundos" })
    await new Promise(r => setTimeout(r, 1000))
    pairingCode = await sock.requestPairingCode(phoneClean)
    io.emit("pairing_code", { code: pairingCode })
    res.json({ code: pairingCode })
  } catch (e) { res.json({ error: e.message }) }
})

app.post("/logout", exigeChave, async (req, res) => {
  try {
    try { if (sock && connected) await sock.logout() } catch (e) {}
    limparSessao()
    connected = false; qrReady = false; qrCode = null; pairingCode = null; meuNumero = null
    res.json({ ok: true })
    setTimeout(() => conectar(), 2000)
  } catch (e) { res.status(500).json({ error: e.message }) }
})

const PORT = process.env.PORT || 3000
server.listen(PORT, () => { console.log("operax-whatsapp v51 na porta " + PORT); conectar() })
