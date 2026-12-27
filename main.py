import os
import shutil
import sqlite3
from datetime import datetime
from typing import Optional
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

app = FastAPI(title="MULT Transporte Express - API Canhotos")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

DB_PATH = "mult_entregas.db"
UPLOAD_DIR = "uploads"
os.makedirs(UPLOAD_DIR, exist_ok=True)

app.mount("/uploads", StaticFiles(directory=UPLOAD_DIR), name="uploads")

def get_db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn

def init_db():
    with get_db() as conn:
        conn.executescript("""
            CREATE TABLE IF NOT EXISTS entregas (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                cte TEXT NOT NULL UNIQUE,
                nota_fiscal TEXT NOT NULL,
                destinatario TEXT NOT NULL,
                cidade TEXT,
                rota TEXT,
                tipo_frete TEXT,
                colaborador TEXT,
                placa TEXT,
                status_codigo TEXT NOT NULL DEFAULT '06',
                data_emissao DATE DEFAULT CURRENT_DATE,
                atualizado_em DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS ocorrencias (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                entrega_id INTEGER NOT NULL,
                codigo_ocorrencia TEXT NOT NULL,
                recebedor_nome TEXT,
                recebedor_doc TEXT,
                observacao TEXT,
                caminho_foto_canhoto TEXT,
                caminho_foto_avaria TEXT,
                data_ocorrencia DATETIME DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (entrega_id) REFERENCES entregas(id) ON DELETE CASCADE
            );
        """)

init_db()

@app.get("/entregas")
def listar_entregas(status: Optional[str] = None, busca: Optional[str] = None):
    query = """
        SELECT e.*,
               (SELECT o.caminho_foto_canhoto FROM ocorrencias o
                WHERE o.entrega_id = e.id ORDER BY o.id DESC LIMIT 1) AS foto_canhoto,
               (SELECT o.recebedor_nome FROM ocorrencias o
                WHERE o.entrega_id = e.id ORDER BY o.id DESC LIMIT 1) AS recebedor_nome,
               (SELECT o.observacao FROM ocorrencias o
                WHERE o.entrega_id = e.id ORDER BY o.id DESC LIMIT 1) AS ultima_obs
        FROM entregas e
        WHERE 1=1
    """
    params = []
    if status:
        query += " AND e.status_codigo = ?"
        params.append(status)
    if busca:
        query += " AND (e.cte LIKE ? OR e.nota_fiscal LIKE ? OR e.destinatario LIKE ?)"
        termo = f"%{busca}%"
        params.extend([termo, termo, termo])

    query += " ORDER BY e.atualizado_em DESC"
    with get_db() as conn:
        rows = conn.execute(query, params).fetchall()
        return [dict(row) for row in rows]

@app.post("/entregas")
def criar_entrega(
    cte: str = Form(...),
    nota_fiscal: str = Form(...),
    destinatario: str = Form(...),
    cidade: str = Form(""),
    rota: str = Form(""),
    tipo_frete: str = Form("CIF"),
    colaborador: str = Form(""),
    placa: str = Form(""),
):
    with get_db() as conn:
        try:
            cur = conn.execute(
                """INSERT INTO entregas (cte, nota_fiscal, destinatario, cidade, rota, tipo_frete, colaborador, placa)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (cte, nota_fiscal, destinatario, cidade, rota, tipo_frete, colaborador, placa),
            )
            return {"id": cur.lastrowid, "mensagem": "Entrega cadastrada com sucesso"}
        except sqlite3.IntegrityError:
            raise HTTPException(status_code=400, detail="CT-e já cadastrado.")

@app.post("/entregas/{entrega_id}/baixa")
def dar_baixa(
    entrega_id: int,
    codigo_ocorrencia: str = Form(...),
    recebedor_nome: str = Form(""),
    recebedor_doc: str = Form(""),
    observacao: str = Form(""),
    foto_canhoto: Optional[UploadFile] = File(None),
    foto_avaria: Optional[UploadFile] = File(None),
):
    caminho_canhoto = None
    caminho_avaria = None
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")

    if foto_canhoto and foto_canhoto.filename:
        ext = os.path.splitext(foto_canhoto.filename)[1] or ".jpg"
        nome_arq = f"canhoto_{entrega_id}_{timestamp}{ext}"
        destino = os.path.join(UPLOAD_DIR, nome_arq)
        with open(destino, "wb") as buffer:
            shutil.copyfileobj(foto_canhoto.file, buffer)
        caminho_canhoto = f"/uploads/{nome_arq}"

    if foto_avaria and foto_avaria.filename:
        ext = os.path.splitext(foto_avaria.filename)[1] or ".jpg"
        nome_arq = f"avaria_{entrega_id}_{timestamp}{ext}"
        destino = os.path.join(UPLOAD_DIR, nome_arq)
        with open(destino, "wb") as buffer:
            shutil.copyfileobj(foto_avaria.file, buffer)
        caminho_avaria = f"/uploads/{nome_arq}"

    with get_db() as conn:
        entrega = conn.execute("SELECT id FROM entregas WHERE id = ?", (entrega_id,)).fetchone()
        if not entrega:
            raise HTTPException(status_code=404, detail="Entrega não encontrada.")

        conn.execute(
            """INSERT INTO ocorrencias
               (entrega_id, codigo_ocorrencia, recebedor_nome, recebedor_doc, observacao, caminho_foto_canhoto, caminho_foto_avaria)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (entrega_id, codigo_ocorrencia, recebedor_nome, recebedor_doc, observacao, caminho_canhoto, caminho_avaria),
        )
        conn.execute(
            "UPDATE entregas SET status_codigo = ?, atualizado_em = CURRENT_TIMESTAMP WHERE id = ?",
            (codigo_ocorrencia, entrega_id),
        )

    return {"mensagem": "Baixa registrada no banco de dados!", "foto_canhoto": caminho_canhoto}