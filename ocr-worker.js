import "dotenv/config";
import { createClient } from "@supabase/supabase-js";

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const INTERVALO = Number(process.env.OCR_WORKER_INTERVAL_MS || 60000);

let rodando = false;

function esperar(ms){ return new Promise(r => setTimeout(r, ms)); }

function detectarTipo(titulo){
  const t = String(titulo || "").toLowerCase();
  if(t.includes("pgr")) return "PGR";
  if(t.includes("pcmso")) return "PCMSO";
  if(t.includes("ltcat")) return "LTCAT";
  if(t.includes("aso")) return "ASO";
  if(t.includes("ppp")) return "PPP";
  if(t.includes("cat")) return "CAT";
  if(t.includes("epi")) return "Ficha EPI";
  return "Documento SST";
}

async function buscarFila(){
  const {data,error} = await supabase
    .from("ged_ocr_fila")
    .select("*, ged_documentos_enterprise(*)")
    .eq("status","fila")
    .order("created_at",{ascending:true})
    .limit(5);

  if(error) throw error;
  return data || [];
}

async function processar(item){
  const doc = item.ged_documentos_enterprise;

  console.log("Processando OCR/IA:", doc?.titulo);

  await supabase.from("ged_ocr_fila").update({
    status:"processando",
    started_at:new Date().toISOString(),
    tentativas:(item.tentativas || 0) + 1
  }).eq("id",item.id);

  try{
    const tipo = detectarTipo(doc?.titulo || doc?.nome_arquivo);

    const inconsistencias = [];

    if(!doc?.data_validade && ["PGR","PCMSO","LTCAT","ASO"].includes(tipo)){
      inconsistencias.push({
        tipo:"validade",
        severidade:"media",
        descricao:"Documento sem data de validade cadastrada."
      });
    }

    const texto = `OCR simulado do arquivo ${doc?.nome_arquivo || ""}. Tipo detectado: ${tipo}.`;
    const resumo = `Documento classificado como ${tipo}. Processamento simulado concluído pelo worker OCR/IA.`;

    await supabase.from("ged_ocr_resultados").insert([{
      documento_id:doc.id,
      empresa_id:doc.empresa_id,
      texto_extraido:texto,
      tipo_documento_detectado:tipo,
      resumo_ia:resumo,
      assinatura_detectada:false,
      inconsistencias,
      sugestoes:[{acao:"validar_dados",descricao:"Revisar dados extraídos e complementar metadados."}],
      score_confianca:80,
      modelo_ia:"worker-simulado-sgi-v1"
    }]);

    for(const inc of inconsistencias){
      await supabase.from("ged_inconsistencias_documentais").insert([{
        documento_id:doc.id,
        empresa_id:doc.empresa_id,
        tipo:inc.tipo,
        severidade:inc.severidade,
        titulo:"Inconsistência documental detectada",
        descricao:inc.descricao,
        status:"aberta",
        payload:inc
      }]);
    }

    await supabase.from("ged_documentos_enterprise").update({
      possui_ocr:true,
      ocr_processado:true,
      texto_ocr:texto,
      classificacao_ia:tipo,
      updated_at:new Date().toISOString()
    }).eq("id",doc.id);

    await supabase.from("ged_ocr_fila").update({
      status:"concluido",
      finished_at:new Date().toISOString()
    }).eq("id",item.id);

    console.log("OCR/IA concluído:", doc?.titulo);

  }catch(err){
    console.error(err);

    await supabase.from("ged_ocr_fila").update({
      status:"erro",
      erro_mensagem:err.message,
      finished_at:new Date().toISOString()
    }).eq("id",item.id);
  }
}

async function ciclo(){
  if(rodando) return;
  rodando = true;

  try{
    const fila = await buscarFila();

    if(!fila.length){
      console.log(`[${new Date().toLocaleString("pt-BR")}] Nenhum documento na fila OCR/IA.`);
    }

    for(const item of fila){
      await processar(item);
    }

  }catch(err){
    console.error("Erro no ciclo OCR:", err);
  }finally{
    rodando = false;
  }
}

async function main(){
  console.log("SGI Renovar OCR/IA Worker iniciado.");
  console.log(`Intervalo: ${INTERVALO}ms`);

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
