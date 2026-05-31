
import "dotenv/config";
import { createClient } from "@supabase/supabase-js";
import pdfParse from "pdf-parse";
import mammoth from "mammoth";
import { createWorker } from "tesseract.js";

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const INTERVALO = Number(process.env.OCR_WORKER_INTERVAL_MS || 60000);
const MAX_ITENS = Number(process.env.OCR_WORKER_MAX_ITENS || 3);
let rodando = false;

function esperar(ms){ return new Promise(resolve => setTimeout(resolve, ms)); }
function limparNumero(v){ return String(v || "").replace(/\D/g, ""); }
function normalizarTexto(texto){
  return String(texto || "").replace(/\r/g, "\n").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

function detectarTipoDocumento(texto, titulo = ""){
  const base = `${titulo}\n${texto}`.toLowerCase();
  if(base.includes("programa de gerenciamento de riscos") || /\bpgr\b/.test(base)) return "PGR";
  if(base.includes("programa de controle médico") || /\bpcmso\b/.test(base)) return "PCMSO";
  if(base.includes("laudo técnico das condições ambientais") || /\bltcat\b/.test(base)) return "LTCAT";
  if(base.includes("atestado de saúde ocupacional") || /\baso\b/.test(base)) return "ASO";
  if(base.includes("comunicação de acidente") || /\bcat\b/.test(base)) return "CAT";
  if(base.includes("perfil profissiográfico previdenciário") || /\bppp\b/.test(base)) return "PPP";
  if(base.includes("ficha de epi") || base.includes("equipamento de proteção individual")) return "Ficha EPI";
  if(base.includes("certificado") && base.includes("treinamento")) return "Certificado de Treinamento";
  if(base.includes("análise preliminar de risco") || /\bapr\b/.test(base)) return "APR";
  if(base.includes("ordem de serviço")) return "Ordem de Serviço";
  return "Documento SST";
}

function detectarCPF(texto){
  const match = String(texto || "").match(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/);
  return match ? limparNumero(match[0]) : null;
}

function detectarCNPJ(texto){
  const match = String(texto || "").match(/\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/);
  return match ? limparNumero(match[0]) : null;
}

function detectarDatas(texto){
  const matches = [...String(texto || "").matchAll(/\b(\d{2})\/(\d{2})\/(\d{4})\b/g)]
    .map(m => `${m[3]}-${m[2]}-${m[1]}`);
  return [...new Set(matches)];
}

function detectarValidade(texto){
  const linhas = String(texto || "").toLowerCase().split("\n");
  for(const linha of linhas){
    if(linha.includes("validade") || linha.includes("válido até") || linha.includes("vencimento")){
      const m = linha.match(/\b(\d{2})\/(\d{2})\/(\d{4})\b/);
      if(m) return `${m[3]}-${m[2]}-${m[1]}`;
    }
  }
  const datas = detectarDatas(texto);
  return datas.length ? datas[datas.length - 1] : null;
}

function detectarEmissao(texto){
  const linhas = String(texto || "").toLowerCase().split("\n");
  for(const linha of linhas){
    if(linha.includes("emissão") || linha.includes("emitido em") || linha.includes("data:")){
      const m = linha.match(/\b(\d{2})\/(\d{2})\/(\d{4})\b/);
      if(m) return `${m[3]}-${m[2]}-${m[1]}`;
    }
  }
  const datas = detectarDatas(texto);
  return datas.length ? datas[0] : null;
}

function detectarAssinatura(texto){
  const t = String(texto || "").toLowerCase();
  return t.includes("assinado digitalmente") || t.includes("assinatura digital") ||
         t.includes("responsável técnico") || t.includes("crm") ||
         t.includes("crea") || t.includes("registro profissional");
}

function detectarAgentes(texto){
  const t = String(texto || "").toLowerCase();
  const agentes = ["ruído","calor","frio","vibração","radiação","poeira","sílica","benzeno","hidrocarbonetos","solventes","agentes biológicos","vírus","bactérias","fungos","postura","ergonômico","psicossocial"];
  return agentes.filter(a => t.includes(a));
}

function detectarRiscos(texto){
  const t = String(texto || "").toLowerCase();
  const riscos = [];
  if(t.includes("físico") || t.includes("ruído") || t.includes("calor") || t.includes("frio")) riscos.push("Físico");
  if(t.includes("químico") || t.includes("solvente") || t.includes("poeira") || t.includes("benzeno")) riscos.push("Químico");
  if(t.includes("biológico") || t.includes("vírus") || t.includes("bactéria")) riscos.push("Biológico");
  if(t.includes("ergonômico") || t.includes("postura") || t.includes("repetitivo")) riscos.push("Ergonômico");
  if(t.includes("acidente") || t.includes("queda") || t.includes("máquina")) riscos.push("Acidente");
  if(t.includes("psicossocial") || t.includes("assédio") || t.includes("burnout")) riscos.push("Psicossocial");
  return [...new Set(riscos)];
}

function gerarInconsistencias({ tipo, texto, validade, assinatura, cpf, cnpj, agentes }){
  const inc = [];
  if(["PGR","PCMSO","LTCAT","ASO"].includes(tipo) && !validade) inc.push({tipo:"validade",severidade:"media",titulo:"Data de validade não identificada",descricao:"O documento exige controle de validade, mas a validade não foi detectada automaticamente."});
  if(["PGR","PCMSO","LTCAT","PPP","ASO"].includes(tipo) && !assinatura) inc.push({tipo:"assinatura",severidade:"alta",titulo:"Assinatura/responsável não identificado",descricao:"Não foram encontrados indícios de assinatura, CRM, CREA ou responsável técnico."});
  if(["ASO","PPP","CAT"].includes(tipo) && !cpf) inc.push({tipo:"cpf",severidade:"alta",titulo:"CPF não identificado",descricao:"Documento relacionado a trabalhador sem CPF detectado."});
  if(["PGR","PCMSO","LTCAT"].includes(tipo) && !cnpj) inc.push({tipo:"cnpj",severidade:"media",titulo:"CNPJ não identificado",descricao:"Documento empresarial sem CNPJ detectado."});
  if(["LTCAT","PPP"].includes(tipo) && !agentes.length) inc.push({tipo:"agentes",severidade:"media",titulo:"Agentes nocivos não identificados",descricao:"Documento técnico sem agentes nocivos reconhecidos."});
  if(String(texto || "").length < 100) inc.push({tipo:"ocr",severidade:"media",titulo:"Texto extraído muito curto",descricao:"A extração de texto foi baixa. O arquivo pode ser imagem escaneada ou PDF sem texto."});
  return inc;
}

function scoreConfianca({ texto, tipo, validade, assinatura, cpf, cnpj }){
  let score = 35;
  if(texto.length > 300) score += 20;
  if(texto.length > 1500) score += 15;
  if(tipo !== "Documento SST") score += 15;
  if(validade) score += 5;
  if(assinatura) score += 5;
  if(cpf || cnpj) score += 5;
  return Math.max(0, Math.min(98, score));
}

function gerarResumo({ tipo, texto, agentes, riscos, validade, assinatura }){
  const palavras = texto.split(/\s+/).filter(Boolean).length;
  return [
    `Documento classificado como ${tipo}.`,
    `Texto extraído com aproximadamente ${palavras} palavras.`,
    validade ? `Validade detectada: ${validade}.` : `Validade não detectada automaticamente.`,
    assinatura ? `Há indícios de assinatura/responsável técnico.` : `Não foram encontrados indícios claros de assinatura.`,
    agentes.length ? `Agentes detectados: ${agentes.join(", ")}.` : `Nenhum agente nocivo detectado automaticamente.`,
    riscos.length ? `Riscos detectados: ${riscos.join(", ")}.` : `Nenhum grupo de risco identificado automaticamente.`
  ].join(" ");
}

async function baixarArquivo(doc){
  const bucket = doc.bucket_storage || "sgi-documentos";
  const { data, error } = await supabase.storage.from(bucket).download(doc.caminho_arquivo);
  if(error) throw new Error(`Erro ao baixar arquivo: ${error.message}`);
  return Buffer.from(await data.arrayBuffer());
}

async function extrairTexto(doc, buffer){
  const mime = String(doc.mime_type || "").toLowerCase();
  const nome = String(doc.nome_arquivo || "").toLowerCase();
  if(mime.includes("pdf") || nome.endsWith(".pdf")) return (await pdfParse(buffer)).text || "";
  if(nome.endsWith(".docx")) return (await mammoth.extractRawText({ buffer })).value || "";
  if(mime.startsWith("text/") || nome.endsWith(".txt")) return buffer.toString("utf8");
  if(mime.startsWith("image/") || /\.(png|jpg|jpeg|webp)$/i.test(nome)){
    const worker = await createWorker("por");
    try{
      const { data } = await worker.recognize(buffer);
      return data.text || "";
    }finally{
      await worker.terminate();
    }
  }
  return "";
}

async function buscarFila(){
  const { data, error } = await supabase
    .from("ged_ocr_fila")
    .select("*, ged_documentos_enterprise(*)")
    .eq("status", "fila")
    .order("created_at", { ascending: true })
    .limit(MAX_ITENS);
  if(error) throw error;
  return data || [];
}

async function criarInconsistencias(doc, inconsistencias){
  for(const i of inconsistencias){
    await supabase.from("ged_inconsistencias_documentais").insert([{
      documento_id: doc.id,
      empresa_id: doc.empresa_id,
      tipo: i.tipo,
      severidade: i.severidade,
      titulo: i.titulo,
      descricao: i.descricao,
      status: "aberta",
      payload: i
    }]);
  }
}

async function processarItem(item){
  const doc = item.ged_documentos_enterprise;
  if(!doc) throw new Error("Documento não encontrado na fila.");

  console.log("Processando OCR real:", doc.titulo || doc.nome_arquivo);

  await supabase.from("ged_ocr_fila").update({
    status: "processando",
    started_at: new Date().toISOString(),
    tentativas: (item.tentativas || 0) + 1,
    updated_at: new Date().toISOString()
  }).eq("id", item.id);

  try{
    const buffer = await baixarArquivo(doc);
    const texto = normalizarTexto(await extrairTexto(doc, buffer));
    const tipo = detectarTipoDocumento(texto, doc.titulo || doc.nome_arquivo);
    const cpf = detectarCPF(texto);
    const cnpj = detectarCNPJ(texto);
    const validade = detectarValidade(texto);
    const emissao = detectarEmissao(texto);
    const assinatura = detectarAssinatura(texto);
    const agentes = detectarAgentes(texto);
    const riscos = detectarRiscos(texto);
    const inconsistencias = gerarInconsistencias({ tipo, texto, validade, assinatura, cpf, cnpj, agentes });
    const score = scoreConfianca({ texto, tipo, validade, assinatura, cpf, cnpj });
    const resumo = gerarResumo({ tipo, texto, agentes, riscos, validade, assinatura });

    await supabase.from("ged_ocr_resultados").insert([{
      documento_id: doc.id,
      empresa_id: doc.empresa_id,
      texto_extraido: texto,
      tipo_documento_detectado: tipo,
      cpf_detectado: cpf,
      cnpj_detectado: cnpj,
      data_emissao_detectada: emissao,
      data_validade_detectada: validade,
      assinatura_detectada: assinatura,
      riscos_detectados: riscos,
      agentes_detectados: agentes,
      resumo_ia: resumo,
      inconsistencias,
      sugestoes: [
        { acao: "validar_metadados", descricao: "Conferir classificação e datas detectadas." },
        { acao: "atualizar_documento", descricao: "Atualizar tipo, validade e OCR no GED." }
      ],
      score_confianca: score,
      modelo_ia: "ocr-real-regex-sgi-v1",
      payload: { mime_type: doc.mime_type, nome_arquivo: doc.nome_arquivo, tamanho_texto: texto.length }
    }]);

    await criarInconsistencias(doc, inconsistencias);

    await supabase.from("ged_documentos_enterprise").update({
      possui_ocr: true,
      ocr_processado: true,
      texto_ocr: texto,
      classificacao_ia: tipo,
      tipo_documento: doc.tipo_documento || tipo,
      data_validade: doc.data_validade || validade,
      data_emissao: doc.data_emissao || emissao,
      assinatura_digital: doc.assinatura_digital || assinatura,
      risco_documental: inconsistencias.some(i => i.severidade === "alta") ? "alto" : inconsistencias.length ? "medio" : "baixo",
      updated_at: new Date().toISOString()
    }).eq("id", doc.id);

    await supabase.from("ged_documentos_logs").insert([{
      documento_id: doc.id,
      empresa_id: doc.empresa_id,
      acao: "OCR_REAL_CONCLUIDO",
      mensagem: `OCR real concluído. Tipo detectado: ${tipo}. Confiança: ${score}%.`,
      payload: { tipo, score, inconsistencias }
    }]);

    await supabase.from("ged_ocr_fila").update({
      status: "concluido",
      finished_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    }).eq("id", item.id);

    console.log("Concluído:", doc.titulo || doc.nome_arquivo);

  }catch(err){
    console.error("Erro OCR:", err.message);

    await supabase.from("ged_ocr_fila").update({
      status: "erro",
      erro_mensagem: err.message,
      finished_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    }).eq("id", item.id);

    await supabase.from("ged_documentos_logs").insert([{
      documento_id: doc.id,
      empresa_id: doc.empresa_id,
      acao: "OCR_REAL_ERRO",
      mensagem: err.message,
      payload: { erro: err.message }
    }]);
  }
}

async function ciclo(){
  if(rodando) return;
  rodando = true;
  try{
    const fila = await buscarFila();
    if(!fila.length) console.log(`[${new Date().toLocaleString("pt-BR")}] Nenhum documento na fila OCR real.`);
    for(const item of fila) await processarItem(item);
  }catch(err){
    console.error("Erro no ciclo OCR real:", err);
  }finally{
    rodando = false;
  }
}

async function main(){
  console.log("SGI Renovar OCR REAL Worker iniciado.");
  console.log(`Intervalo: ${INTERVALO}ms | Máx itens por ciclo: ${MAX_ITENS}`);
  await ciclo();
  while(true){
    await esperar(INTERVALO);
    await ciclo();
  }
}

main().catch(err => {
  console.error("Erro fatal:", err);
  process.exit(1);
});
