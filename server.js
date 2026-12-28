const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 8000);
const DATA_DIR = process.env.DATA_DIR || __dirname;
const DB_FILE = path.join(DATA_DIR, "banco_entregas.json");
const SESSIONS_FILE = path.join(DATA_DIR, "sessoes.json");
const UPLOAD_DIR = path.join(DATA_DIR, "uploads");
const HTML_FILE = path.join(__dirname, "index.html");
const MAX_BODY_BYTES = 15 * 1024 * 1024;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const ALLOWED_ORIGIN =
  process.env.ALLOWED_ORIGIN ||
  "https://mult-transporte-express-sistema-de-skaf.onrender.com";

function normalizeCpf(val) {
  return String(val || "").replace(/\D/g, "");
}

const OWNER_CPF = normalizeCpf(process.env.OWNER_CPF || "05020716219");

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const derived = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(":")) return false;
  const [salt, expectedHex] = stored.split(":");
  const actual = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

const DEFAULT_ADMINS = [
  {
    id: "adm-principal",
    nome: "Wagner (ADM Principal)",
    cpf: "05020716219",
    senha_hash: hashPassword(process.env.ADM1_PASS || "3121"),
    role: "admin",
    pode_gerar_parceiro: true,
    ativo: true,
  },
  {
    id: "adm-secundario",
    nome: "Operador ADM",
    cpf: "037001",
    senha_hash: hashPassword(process.env.ADM2_PASS || "3127"),
    role: "admin",
    pode_gerar_parceiro: false,
    ativo: true,
  },
];

const DEFAULT_PARTNERS = [
  {
    id: "parc-adonai",
    nome: "ADONAI TRANSPORTE E LOGISTICA LTDA",
    parceiro_nome: "ADONAI TRANSPORTE E LOGISTICA LTDA",
    cpf: "46670476000130",
    cidade: "Tucuruí/PA",
    senha_hash: hashPassword(process.env.PARC_ADONAI_PASS || "adonai123"),
    role: "parceiro",
    pode_gerar_parceiro: false,
    ativo: true,
    criado_em: "2026-12-27T00:00:00.000Z",
  },
];

function parseMoney(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
  if (raw === null || raw === undefined || raw === "") return 0;
  const cleaned = String(raw)
    .replace(/[^\d,.-]/g, "")
    .replace(/\.(?=\d{3}(?:,|$))/g, "")
    .replace(",", ".");
  const num = Number.parseFloat(cleaned);
  return Number.isFinite(num) ? num : 0;
}

function isOwner(session) {
  return Boolean(session && session.role === "admin" && normalizeCpf(session.cpf) === OWNER_CPF);
}

function gerarProximoCte(entregas, sigla = "PRG") {
  const prefixo = String(sigla || "PRG").toUpperCase().replace(/[^A-Z]/g, "") || "PRG";
  let maior = 0;

  for (const e of entregas) {
    const cteStr = String(e.cte || "").toUpperCase().trim();
    const match = cteStr.match(new RegExp(`^${prefixo}(\\d+)$`));
    if (match) {
      const num = parseInt(match[1], 10);
      if (num > maior) maior = num;
    }
  }

  return `${prefixo}${String(maior + 1).padStart(4, "0")}`;
}

function writeAtomicJSON(filePath, data) {
  const tmpFile = `${filePath}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2));
  fs.renameSync(tmpFile, filePath);
}

function loadInitialDB() {
  return {
    entregas: [],
    ocorrencias: [],
    despesas: [],
    usuarios: [...DEFAULT_ADMINS, ...DEFAULT_PARTNERS],
    mensagens: [],
  };
}

function readDB() {
  if (!fs.existsSync(DB_FILE)) {
    const initial = loadInitialDB();
    writeAtomicJSON(DB_FILE, initial);
    return initial;
  }
  const db = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
  db.entregas = Array.isArray(db.entregas) ? db.entregas : [];
  db.ocorrencias = Array.isArray(db.ocorrencias) ? db.ocorrencias : [];
  db.despesas = Array.isArray(db.despesas) ? db.despesas : [];
  db.mensagens = Array.isArray(db.mensagens) ? db.mensagens : [];
  db.usuarios = Array.isArray(db.usuarios) && db.usuarios.length
    ? db.usuarios
    : [...DEFAULT_ADMINS, ...DEFAULT_PARTNERS];

  let mutated = false;
  for (const adm of DEFAULT_ADMINS) {
    if (!db.usuarios.some((u) => normalizeCpf(u.cpf) === normalizeCpf(adm.cpf))) {
      db.usuarios.push(adm);
      mutated = true;
    }
  }
  for (const parc of DEFAULT_PARTNERS) {
    if (!db.usuarios.some((u) => normalizeCpf(u.cpf) === normalizeCpf(parc.cpf))) {
      db.usuarios.push(parc);
      mutated = true;
    }
  }
  if (mutated) writeAtomicJSON(DB_FILE, db);

  return db;
}

function writeDB(data) {
  writeAtomicJSON(DB_FILE, data);
}

function readSessionsMap() {
  try {
    if (!fs.existsSync(SESSIONS_FILE)) return new Map();
    const raw = JSON.parse(fs.readFileSync(SESSIONS_FILE, "utf8"));
    const now = Date.now();
    const map = new Map();
    for (const [token, sess] of Object.entries(raw || {})) {
      if (sess && sess.expira_em > now) map.set(token, sess);
    }
    return map;
  } catch {
    return new Map();
  }
}

const SESSIONS = readSessionsMap();

function persistSessions() {
  const obj = {};
  const now = Date.now();
  for (const [token, sess] of SESSIONS.entries()) {
    if (sess.expira_em > now) obj[token] = sess;
  }
  writeAtomicJSON(SESSIONS_FILE, obj);
}

function createSession(user) {
  const token = crypto.randomBytes(24).toString("hex");
  SESSIONS.set(token, {
    id: user.id,
    nome: user.nome,
    cpf: user.cpf,
    role: user.role,
    pode_gerar_parceiro: Boolean(user.pode_gerar_parceiro),
    parceiro_nome: user.parceiro_nome || "",
    criado_em: Date.now(),
    expira_em: Date.now() + SESSION_TTL_MS,
  });
  persistSessions();
  return token;
}

function getSession(req) {
  const auth = req.headers["authorization"] || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token) return null;
  const sess = SESSIONS.get(token);
  if (!sess) return null;
  if (Date.now() > sess.expira_em) {
    SESSIONS.delete(token);
    persistSessions();
    return null;
  }
  return sess;
}

const LOGIN_ATTEMPTS = new Map();

function checkLoginRateLimit(key) {
  const entry = LOGIN_ATTEMPTS.get(key);
  if (!entry) return { blocked: false };
  if (Date.now() > entry.until) {
    LOGIN_ATTEMPTS.delete(key);
    return { blocked: false };
  }
  return {
    blocked: entry.count >= 5,
    retryAfterSec: Math.ceil((entry.until - Date.now()) / 1000),
  };
}

function recordLoginFailure(key) {
  const current = LOGIN_ATTEMPTS.get(key) || { count: 0, until: Date.now() + 15 * 60 * 1000 };
  current.count += 1;
  current.until = Date.now() + 15 * 60 * 1000;
  LOGIN_ATTEMPTS.set(key, current);
}

function clearLoginFailures(key) {
  LOGIN_ATTEMPTS.delete(key);
}

function getAllowedOrigin(req) {
  const origin = req.headers["origin"] || "";
  if (!origin) return ALLOWED_ORIGIN;
  if (origin === ALLOWED_ORIGIN || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
    return origin;
  }
  return ALLOWED_ORIGIN;
}

function sendJSON(req, res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": getAllowedOrigin(req),
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let totalBytes = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        reject(new Error("PAYLOAD_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("INVALID_JSON"));
      }
    });
    req.on("error", reject);
  });
}

function detectImageExtension(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return ".jpg";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return ".png";
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    return ".webp";
  }
  return null;
}

function saveBase64Image(base64Data, prefix) {
  if (!base64Data || typeof base64Data !== "string" || !base64Data.includes("base64,")) {
    return null;
  }
  const [, raw] = base64Data.split("base64,");
  const buf = Buffer.from(raw, "base64");
  const ext = detectImageExtension(buf);
  if (!ext) {
    throw new Error("INVALID_IMAGE_TYPE");
  }
  const safePrefix = String(prefix || "canhoto").replace(/[^a-zA-Z0-9_-]/g, "_");
  const fileName = `${safePrefix}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, fileName), buf);
  return `/uploads/${fileName}`;
}

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  return "image/jpeg";
}

function sanitizeUser(u) {
  const { senha, senha_hash, ...safe } = u;
  return safe;
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") return sendJSON(req, res, 200, { ok: true });

  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (req.method === "GET" && url.pathname === "/health") {
    return sendJSON(req, res, 200, { ok: true, servico: "MULT Transporte Express" });
  }

  if (req.method === "GET" && url.pathname === "/") {
    if (fs.existsSync(HTML_FILE)) {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      });
      return fs.createReadStream(HTML_FILE).pipe(res);
    }
    return sendJSON(req, res, 404, { erro: "index.html não encontrado." });
  }

  if (req.method === "GET" && url.pathname.startsWith("/uploads/")) {
    const fileName = path.basename(url.pathname);
    const filePath = path.join(UPLOAD_DIR, fileName);
    if (fs.existsSync(filePath)) {
      res.writeHead(200, {
        "Content-Type": getMimeType(filePath),
        "Access-Control-Allow-Origin": getAllowedOrigin(req),
        "X-Content-Type-Options": "nosniff",
      });
      return fs.createReadStream(filePath).pipe(res);
    }
    return sendJSON(req, res, 404, { erro: "Foto não encontrada." });
  }

  // Login por CPF/CNPJ + senha (com rate limit e migração automática de hash)
  if (req.method === "POST" && url.pathname === "/auth/login") {
    try {
      const body = await readBody(req);
      const cpfLimpo = normalizeCpf(body.cpf);
      const senha = String(body.senha || "");
      const ip = req.socket.remoteAddress || "local";
      const rateKey = `${ip}:${cpfLimpo}`;

      const limit = checkLoginRateLimit(rateKey);
      if (limit.blocked) {
        return sendJSON(req, res, 429, {
          erro: `Muitas tentativas inválidas. Tente novamente em ${limit.retryAfterSec}s.`,
        });
      }

      const db = readDB();
      const user = db.usuarios.find(
        (u) => u.ativo !== false && normalizeCpf(u.cpf) === cpfLimpo
      );

      let valid = false;
      if (user) {
        if (user.senha_hash) {
          valid = verifyPassword(senha, user.senha_hash);
        } else if (typeof user.senha === "string") {
          valid = user.senha === senha;
          if (valid) {
            user.senha_hash = hashPassword(senha);
            delete user.senha;
            writeDB(db);
          }
        }
      }

      if (!valid) {
        recordLoginFailure(rateKey);
        return sendJSON(req, res, 401, { erro: "CPF/CNPJ ou senha inválidos." });
      }

      clearLoginFailures(rateKey);
      const token = createSession(user);
      return sendJSON(req, res, 200, {
        token,
        usuario: {
          id: user.id,
          nome: user.nome,
          cpf: user.cpf,
          role: user.role,
          pode_gerar_parceiro: Boolean(user.pode_gerar_parceiro),
          parceiro_nome: user.parceiro_nome || "",
        },
      });
    } catch {
      return sendJSON(req, res, 400, { erro: "Requisição inválida." });
    }
  }

  const session = getSession(req);
  if (!session) {
    return sendJSON(req, res, 401, { erro: "Faça login para continuar." });
  }

  if (req.method === "POST" && url.pathname === "/auth/logout") {
    const auth = req.headers["authorization"] || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (token) {
      SESSIONS.delete(token);
      persistSessions();
    }
    return sendJSON(req, res, 200, { ok: true });
  }

  if (req.method === "GET" && url.pathname === "/auth/me") {
    return sendJSON(req, res, 200, { usuario: session });
  }

  // GASTOS RESTRITOS (SOMENTE PROPRIETÁRIO)
  if (req.method === "GET" && url.pathname === "/despesas") {
    if (!isOwner(session)) {
      return sendJSON(req, res, 403, { erro: "Acesso restrito ao proprietário." });
    }
    const db = readDB();
    return sendJSON(req, res, 200, db.despesas);
  }

  if (req.method === "POST" && url.pathname === "/despesas") {
    if (!isOwner(session)) {
      return sendJSON(req, res, 403, { erro: "Acesso restrito ao proprietário." });
    }
    try {
      const body = await readBody(req);
      const valor = parseMoney(body.valor);
      const descricao = String(body.descricao || "").trim();
      if (valor <= 0 || !descricao) {
        return sendJSON(req, res, 400, { erro: "Informe descrição e valor maior que zero." });
      }

      const db = readDB();
      const novaDespesa = {
        id: db.despesas.length ? Math.max(...db.despesas.map((d) => Number(d.id) || 0)) + 1 : 1,
        categoria: String(body.categoria || "outros").trim(),
        valor,
        data: String(body.data || new Date().toISOString().slice(0, 10)).trim(),
        referencia: String(body.referencia || "").trim(),
        descricao,
        criado_por: normalizeCpf(session.cpf),
        criado_em: new Date().toISOString(),
      };

      db.despesas.unshift(novaDespesa);
      writeDB(db);
      return sendJSON(req, res, 201, novaDespesa);
    } catch {
      return sendJSON(req, res, 400, { erro: "Dados de despesa inválidos." });
    }
  }

  const delDespesaMatch = url.pathname.match(/^\/despesas\/(\d+)$/);
  if (req.method === "DELETE" && delDespesaMatch) {
    if (!isOwner(session)) {
      return sendJSON(req, res, 403, { erro: "Acesso restrito ao proprietário." });
    }
    const id = Number(delDespesaMatch[1]);
    const db = readDB();
    const antes = db.despesas.length;
    db.despesas = db.despesas.filter((d) => Number(d.id) !== id);
    if (db.despesas.length === antes) {
      return sendJSON(req, res, 404, { erro: "Despesa não encontrada." });
    }
    writeDB(db);
    return sendJSON(req, res, 200, { ok: true });
  }

  // Parceiros
  if (req.method === "GET" && url.pathname === "/parceiros") {
    if (session.role !== "admin") return sendJSON(req, res, 403, { erro: "Acesso negado." });
    const db = readDB();
    const parceiros = db.usuarios.filter((u) => u.role === "parceiro").map(sanitizeUser);
    return sendJSON(req, res, 200, parceiros);
  }

  if (req.method === "POST" && url.pathname === "/parceiros") {
    if (session.role !== "admin" || !session.pode_gerar_parceiro) {
      return sendJSON(req, res, 403, { erro: "Apenas o ADM principal pode gerar logins de parceiros." });
    }
    try {
      const body = await readBody(req);
      const cpfLimpo = normalizeCpf(body.cpf);
      const senha = String(body.senha || "").trim();
      const nome = String(body.nome || "").trim();
      const parceiroNome = String(body.parceiro_nome || nome).trim();
      if (!cpfLimpo || senha.length < 4 || !nome) {
        return sendJSON(req, res, 400, { erro: "Nome, CPF/CNPJ e senha (mín. 4 chars) são obrigatórios." });
      }
      const db = readDB();
      if (db.usuarios.some((u) => normalizeCpf(u.cpf) === cpfLimpo)) {
        return sendJSON(req, res, 409, { erro: "Já existe usuário com esse CPF/CNPJ." });
      }
      const novoParceiro = {
        id: `parc-${Date.now()}`,
        nome,
        parceiro_nome: parceiroNome,
        cpf: cpfLimpo,
        senha_hash: hashPassword(senha),
        role: "parceiro",
        pode_gerar_parceiro: false,
        ativo: true,
        criado_por: session.cpf,
        criado_em: new Date().toISOString(),
      };
      db.usuarios.push(novoParceiro);
      writeDB(db);
      return sendJSON(req, res, 201, sanitizeUser(novoParceiro));
    } catch {
      return sendJSON(req, res, 400, { erro: "Dados inválidos." });
    }
  }

  // Próximo CT-e
  if (req.method === "GET" && url.pathname === "/entregas/proximo-cte") {
    if (session.role !== "admin") return sendJSON(req, res, 403, { erro: "Acesso negado." });
    const db = readDB();
    const sigla = url.searchParams.get("sigla") || "PRG";
    return sendJSON(req, res, 200, { cte: gerarProximoCte(db.entregas, sigla) });
  }

  // Listar entregas
  if (req.method === "GET" && url.pathname === "/entregas") {
    const db = readDB();
    const status = url.searchParams.get("status");
    const busca = (url.searchParams.get("busca") || "").toLowerCase();

    let lista = db.entregas.map((e) => {
      const ultimas = db.ocorrencias
        .filter((o) => o.entrega_id === e.id)
        .sort((a, b) => b.id - a.id);
      const ultima = ultimas[0] || {};
      const historicoFotos = Array.isArray(e.canhotos_historico) ? e.canhotos_historico : [];

      const ultimoCanhoto =
        ultima.caminho_foto_canhoto ||
        e.foto_canhoto_atual ||
        (historicoFotos.find((a) => a.tipo === "canhoto") || {}).url ||
        null;

      const ultimaAvaria =
        ultima.caminho_foto_avaria ||
        e.foto_avaria_atual ||
        (historicoFotos.find((a) => a.tipo === "avaria") || {}).url ||
        null;

      return {
        ...e,
        valor_frete: parseMoney(e.valor_frete ?? e.frete ?? e.valor ?? 0),
        foto_canhoto: ultimoCanhoto,
        foto_avaria: ultimaAvaria,
        canhotos_historico: historicoFotos,
        recebedor_nome: ultima.recebedor_nome || "",
        ultima_obs: ultima.observacao || "",
        historico: ultimas,
      };
    });

    if (session.role === "parceiro" && session.parceiro_nome) {
      const pNome = session.parceiro_nome.toLowerCase();
      const filtradasParceiro = lista.filter(
        (e) =>
          (e.parceiro_cpf && normalizeCpf(e.parceiro_cpf) === normalizeCpf(session.cpf)) ||
          (e.parceiro || "").toLowerCase().includes(pNome)
      );
      if (filtradasParceiro.length > 0) lista = filtradasParceiro;
    }

    if (status) lista = lista.filter((e) => e.status_codigo === status);
    if (busca) {
      lista = lista.filter(
        (e) =>
          (e.cte || "").toLowerCase().includes(busca) ||
          (e.nota_fiscal || "").toLowerCase().includes(busca) ||
          (e.destinatario || "").toLowerCase().includes(busca) ||
          (e.parceiro || "").toLowerCase().includes(busca)
      );
    }
    return sendJSON(req, res, 200, lista);
  }

  // Cadastrar entrega (somente equipe admin)
  if (req.method === "POST" && url.pathname === "/entregas") {
    if (session.role !== "admin") return sendJSON(req, res, 403, { erro: "Parceiro não pode cadastrar CT-e." });
    try {
      const body = await readBody(req);
      const db = readDB();
      if (!body.nota_fiscal || !body.destinatario) {
        return sendJSON(req, res, 400, { erro: "Nota Fiscal e Destinatário são obrigatórios." });
      }
      const cteFinal =
        String(body.cte || "").trim().toUpperCase() ||
        gerarProximoCte(db.entregas, body.sigla || "PRG");
      if (db.entregas.some((e) => String(e.cte).toUpperCase() === cteFinal)) {
        return sendJSON(req, res, 400, { erro: `CT-e ${cteFinal} já cadastrado.` });
      }
      const nova = {
        id: db.entregas.length ? Math.max(...db.entregas.map((e) => e.id)) + 1 : 1,
        cte: cteFinal,
        nota_fiscal: String(body.nota_fiscal).trim(),
        destinatario: String(body.destinatario).trim(),
        cidade: body.cidade || "",
        rota: body.rota || "",
        tipo_frete: body.tipo_frete || "CIF",
        valor_frete: parseMoney(body.valor_frete ?? body.frete ?? body.valor ?? 0),
        colaborador: body.colaborador || "",
        placa: body.placa || "",
        parceiro: body.parceiro || "",
        parceiro_cpf: normalizeCpf(body.parceiro_cpf || ""),
        chave_nfe: String(body.chave_nfe || "").replace(/\D/g, "").slice(0, 44),
        volumes: String(body.volumes || "").trim(),
        peso_kg: String(body.peso_kg || "").trim(),
        itens_nfe: Array.isArray(body.itens_nfe) ? body.itens_nfe : [],
        canhotos_historico: [],
        foto_canhoto_atual: null,
        foto_avaria_atual: null,
        status_codigo: "06",
        cancelado: false,
        atualizado_em: new Date().toISOString(),
      };
      db.entregas.unshift(nova);
      writeDB(db);
      return sendJSON(req, res, 201, nova);
    } catch {
      return sendJSON(req, res, 400, { erro: "JSON inválido." });
    }
  }

  // Editar CT-e (somente equipe admin)
  const editMatch = url.pathname.match(/^\/entregas\/(\d+)$/);
  if (req.method === "PATCH" && editMatch) {
    if (session.role !== "admin") return sendJSON(req, res, 403, { erro: "Parceiro não pode editar CT-e." });
    const id = Number(editMatch[1]);
    const body = await readBody(req);
    const db = readDB();
    const entrega = db.entregas.find((e) => e.id === id);
    if (!entrega) return sendJSON(req, res, 404, { erro: "Entrega não encontrada." });
    if (entrega.cancelado) return sendJSON(req, res, 400, { erro: "CT-e cancelado não pode ser editado." });

    const campos = ["nota_fiscal", "destinatario", "cidade", "rota", "tipo_frete", "colaborador", "placa", "parceiro", "volumes", "peso_kg"];
    for (const c of campos) {
      if (body[c] !== undefined) entrega[c] = String(body[c]).trim();
    }
    if (body.chave_nfe !== undefined) entrega.chave_nfe = String(body.chave_nfe).replace(/\D/g, "").slice(0, 44);
    if (body.parceiro_cpf !== undefined) entrega.parceiro_cpf = normalizeCpf(body.parceiro_cpf);
    if (Array.isArray(body.itens_nfe)) entrega.itens_nfe = body.itens_nfe;

    const temFrete =
      Object.prototype.hasOwnProperty.call(body, "valor_frete") ||
      Object.prototype.hasOwnProperty.call(body, "frete") ||
      Object.prototype.hasOwnProperty.call(body, "valor");
    entrega.valor_frete = temFrete
      ? parseMoney(body.valor_frete ?? body.frete ?? body.valor)
      : parseMoney(entrega.valor_frete ?? entrega.frete ?? 0);

    entrega.editado_por = session.cpf;
    entrega.atualizado_em = new Date().toISOString();
    writeDB(db);
    return sendJSON(req, res, 200, entrega);
  }

  // Conferência de carga (somente equipe admin)
  const confMatch = url.pathname.match(/^\/entregas\/(\d+)\/conferencia$/);
  if (req.method === "POST" && confMatch) {
    if (session.role !== "admin") return sendJSON(req, res, 403, { erro: "Parceiro não pode conferir carga." });
    try {
      const entregaId = Number(confMatch[1]);
      const body = await readBody(req);
      const db = readDB();
      const entrega = db.entregas.find((e) => e.id === entregaId);
      if (!entrega) return sendJSON(req, res, 404, { erro: "Entrega não encontrada." });

      const fotoNf = saveBase64Image(body.foto_nf, `nf_conf_${entregaId}`);
      const avarias = Array.isArray(body.avarias)
        ? body.avarias.map((av, i) => ({
            item: String(av.item || "").trim(),
            quantidade_avariada: String(av.quantidade_avariada || "").trim(),
            descricao: String(av.descricao || "").trim(),
            foto_item: saveBase64Image(av.foto_item, `avaria_item_${entregaId}_${i}`),
          }))
        : [];

      entrega.foto_nf_conferencia = fotoNf || entrega.foto_nf_conferencia || null;
      entrega.volumes_conferidos = String(body.volumes_conferidos || entrega.volumes || "").trim();
      entrega.avarias_conferencia = avarias;
      entrega.conferencia_obs = String(body.observacao || "").trim();
      entrega.conferido_em = new Date().toISOString();
      entrega.atualizado_em = new Date().toISOString();
      writeDB(db);
      return sendJSON(req, res, 200, { ok: true, entrega });
    } catch (err) {
      if (err.message === "INVALID_IMAGE_TYPE") return sendJSON(req, res, 400, { erro: "Envie apenas imagem JPG, PNG ou WEBP." });
      if (err.message === "PAYLOAD_TOO_LARGE") return sendJSON(req, res, 413, { erro: "Imagem muito grande (limite de 15 MB)." });
      return sendJSON(req, res, 400, { erro: "Erro ao salvar conferência." });
    }
  }

  // Cancelar CT-e (somente equipe admin)
  const cancelMatch = url.pathname.match(/^\/entregas\/(\d+)\/cancelar$/);
  if (req.method === "POST" && cancelMatch) {
    if (session.role !== "admin") return sendJSON(req, res, 403, { erro: "Parceiro não pode cancelar CT-e." });
    const id = Number(cancelMatch[1]);
    const body = await readBody(req);
    const db = readDB();
    const entrega = db.entregas.find((e) => e.id === id);
    if (!entrega) return sendJSON(req, res, 404, { erro: "Entrega não encontrada." });

    entrega.cancelado = true;
    entrega.status_codigo = "CAN";
    entrega.motivo_cancelamento = String(body.motivo || "Cancelado pela administração");
    entrega.cancelado_por = session.cpf;
    entrega.atualizado_em = new Date().toISOString();

    db.ocorrencias.push({
      id: db.ocorrencias.length ? Math.max(...db.ocorrencias.map((o) => o.id)) + 1 : 1,
      entrega_id: id,
      codigo_ocorrencia: "CAN",
      recebedor_nome: "",
      recebedor_doc: "",
      observacao: `CANCELADO: ${entrega.motivo_cancelamento}`,
      caminho_foto_canhoto: null,
      caminho_foto_avaria: null,
      data_ocorrencia: new Date().toISOString(),
    });
    writeDB(db);
    return sendJSON(req, res, 200, { mensagem: "CT-e cancelado.", entrega });
  }

  // Dar baixa / adicionar canhoto (SOMENTE equipe admin)
  const baixaMatch = url.pathname.match(/^\/entregas\/(\d+)\/baixa$/);
  if (req.method === "POST" && baixaMatch) {
    if (session.role !== "admin") {
      return sendJSON(req, res, 403, { erro: "Apenas a equipe interna pode adicionar ou alterar canhoto." });
    }
    try {
      const entregaId = Number(baixaMatch[1]);
      const body = await readBody(req);
      const db = readDB();
      const entrega = db.entregas.find((e) => e.id === entregaId);
      if (!entrega) return sendJSON(req, res, 404, { erro: "Entrega não encontrada." });
      if (entrega.cancelado) return sendJSON(req, res, 400, { erro: "CT-e cancelado." });

      const caminho_foto_canhoto = saveBase64Image(body.foto_canhoto, `canhoto_${entregaId}`);
      const caminho_foto_avaria = saveBase64Image(body.foto_avaria, `avaria_${entregaId}`);

      const ocorrencia = {
        id: db.ocorrencias.length ? Math.max(...db.ocorrencias.map((o) => o.id)) + 1 : 1,
        entrega_id: entregaId,
        codigo_ocorrencia: body.codigo_ocorrencia || "01",
        recebedor_nome: body.recebedor_nome || "",
        recebedor_doc: body.recebedor_doc || "",
        observacao: body.observacao || "",
        caminho_foto_canhoto,
        caminho_foto_avaria,
        registrado_por_cpf: normalizeCpf(session.cpf),
        registrado_por_nome: session.nome,
        data_ocorrencia: new Date().toISOString(),
      };
      db.ocorrencias.push(ocorrencia);

      const anexos = [];
      if (caminho_foto_canhoto) {
        anexos.push({
          tipo: "canhoto",
          url: caminho_foto_canhoto,
          codigo_ocorrencia: ocorrencia.codigo_ocorrencia,
          recebedor_nome: ocorrencia.recebedor_nome,
          registrado_por_cpf: ocorrencia.registrado_por_cpf,
          registrado_por_nome: ocorrencia.registrado_por_nome,
          data_ocorrencia: ocorrencia.data_ocorrencia,
        });
      }
      if (caminho_foto_avaria) {
        anexos.push({
          tipo: "avaria",
          url: caminho_foto_avaria,
          codigo_ocorrencia: ocorrencia.codigo_ocorrencia,
          registrado_por_cpf: ocorrencia.registrado_por_cpf,
          data_ocorrencia: ocorrencia.data_ocorrencia,
        });
      }

      entrega.canhotos_historico = [
        ...anexos,
        ...(Array.isArray(entrega.canhotos_historico) ? entrega.canhotos_historico : []),
      ];
      if (caminho_foto_canhoto) entrega.foto_canhoto_atual = caminho_foto_canhoto;
      if (caminho_foto_avaria) entrega.foto_avaria_atual = caminho_foto_avaria;

      entrega.status_codigo = ocorrencia.codigo_ocorrencia;
      entrega.atualizado_em = new Date().toISOString();
      writeDB(db);
      return sendJSON(req, res, 200, { mensagem: "Baixa salva!", ocorrencia, entrega });
    } catch (err) {
      if (err.message === "INVALID_IMAGE_TYPE") return sendJSON(req, res, 400, { erro: "Envie apenas imagem JPG, PNG ou WEBP." });
      if (err.message === "PAYLOAD_TOO_LARGE") return sendJSON(req, res, 413, { erro: "Imagem muito grande (limite de 15 MB)." });
      return sendJSON(req, res, 500, { erro: "Erro ao registrar baixa." });
    }
  }

  // Chat
  if (req.method === "GET" && url.pathname === "/chat") {
    const db = readDB();
    const parceiroCpf = normalizeCpf(url.searchParams.get("parceiro_cpf") || "");
    let msgs = db.mensagens;
    if (session.role === "parceiro") {
      msgs = msgs.filter((m) => normalizeCpf(m.parceiro_cpf) === normalizeCpf(session.cpf));
    } else if (parceiroCpf) {
      msgs = msgs.filter((m) => normalizeCpf(m.parceiro_cpf) === parceiroCpf);
    }
    return sendJSON(req, res, 200, msgs);
  }

  if (req.method === "POST" && url.pathname === "/chat") {
    try {
      const body = await readBody(req);
      const texto = String(body.texto || "").trim();
      if (!texto) return sendJSON(req, res, 400, { erro: "Mensagem vazia." });
      const db = readDB();
      const parceiroCpf =
        session.role === "parceiro" ? normalizeCpf(session.cpf) : normalizeCpf(body.parceiro_cpf || "");
      if (!parceiroCpf) return sendJSON(req, res, 400, { erro: "Selecione o parceiro destinatário do chat." });

      const msg = {
        id: db.mensagens.length ? Math.max(...db.mensagens.map((m) => m.id)) + 1 : 1,
        parceiro_cpf: parceiroCpf,
        autor_nome: session.nome,
        autor_role: session.role,
        autor_cpf: session.cpf,
        texto,
        enviado_em: new Date().toISOString(),
      };
      db.mensagens.push(msg);
      writeDB(db);
      return sendJSON(req, res, 201, msg);
    } catch {
      return sendJSON(req, res, 400, { erro: "Erro ao enviar mensagem." });
    }
  }

  return sendJSON(req, res, 404, { erro: "Rota não encontrada." });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`MULT Transporte Express API rodando na porta ${PORT}`);
});