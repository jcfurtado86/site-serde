import { writeFileSync } from "fs"
import { resolve } from "path"
import { fetchLattesApi, parseLattesApi, LATTES_ID } from "./lattes-api"
import { generatePublicationsFile, generateProjectsFile, generateTccsFile } from "./ts-generator"
import type { PublicationProps, PatentProps, Project, TCCProps } from "../src/app/context/types"

const MIN_YEAR = 2016
const DATA_DIR = resolve(__dirname, "../src/app/context/data")
const PUBLICATIONS_PATH = resolve(DATA_DIR, "publications.ts")
const PROJECTS_PATH = resolve(DATA_DIR, "projects.ts")
const TCCS_PATH = resolve(DATA_DIR, "tccs.ts")

function normalizeForComparison(s: string): string {
  return s.toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

// --- Merge utilities ---

function pubKey(p: PublicationProps): string {
  const year = typeof p.year === "number" ? p.year : parseInt(String(p.year), 10)
  return normalizeForComparison(p.title) + "|" + year + "|" + p.type
}

function patentKey(p: PatentProps): string {
  if (p.patentNumber) return p.patentNumber
  return normalizeForComparison(p.title)
}

function projectKey(p: Project): string {
  return normalizeForComparison(p.title)
}

function tccKey(t: TCCProps): string {
  return normalizeForComparison(t.title)
}

/**
 * Mantém a ordem atual dos arquivos de dados (a API do Lattes lista em outra ordem,
 * e algumas páginas exibem na ordem do arquivo). Itens novos vão para o topo.
 */
function keepLocalOrder<T>(merged: T[], local: T[], key: (x: T) => string): T[] {
  const localIndex = new Map(local.map((x, i) => [key(x), i]))
  return merged
    .map((item, i) => ({ item, i, l: localIndex.get(key(item)) ?? -1 }))
    .sort((a, b) => a.l - b.l || a.i - b.i)
    .map((o) => o.item)
}

/** A API do Lattes nem sempre devolve os coautores na mesma ordem. */
function sameAuthors(a: string[] = [], b: string[] = []): boolean {
  const key = (xs: string[]) => xs.map(normalizeForComparison).sort().join("|")
  return key(a) === key(b)
}

async function loadLocalData() {
  try {
    const pubs = await import("../src/app/context/data/publications")
    const projs = await import("../src/app/context/data/projects")
    const tccsModule = await import("../src/app/context/data/tccs")
    return {
      publications: pubs.publications as PublicationProps[],
      patents: pubs.patents as PatentProps[],
      projects: projs.projectsData as Project[],
      tccs: tccsModule.tccs as TCCProps[],
    }
  } catch {
    console.log("⚠ Dados locais não encontrados, criando do zero")
    return { publications: [], patents: [], projects: [], tccs: [] }
  }
}

function mergePublications(imported: PublicationProps[], local: PublicationProps[]): PublicationProps[] {
  const localMap = new Map<string, PublicationProps>()
  for (const p of local) localMap.set(pubKey(p), p)

  const matched = new Set<string>()
  const merged: PublicationProps[] = []

  for (const imp of imported) {
    const key = pubKey(imp)
    const loc = localMap.get(key)
    if (loc) {
      matched.add(key)
      merged.push({
        // Campos que a API não traz (ex.: título do livro de um capítulo) ficam como estão no local
        ...loc,
        ...imp,
        // Se a diferença for só de maiúsculas/minúsculas, mantém a grafia do site
        title: loc.title.toLowerCase() === imp.title.toLowerCase() ? loc.title : imp.title,
        // Preservar do local se existir
        link: (loc.link && loc.link !== "#") ? loc.link : imp.link,
        importance: loc.importance ?? imp.importance,
        scieloCitations: loc.scieloCitations ?? imp.scieloCitations,
        authors: sameAuthors(loc.authors, imp.authors) ? loc.authors : imp.authors,
        jcrImpact: loc.jcrImpact ?? imp.jcrImpact,
      })
    } else {
      merged.push(imp)
    }
  }

  // Manter publicações que só existem no local
  let localOnly = 0
  for (const [key, loc] of localMap) {
    if (!matched.has(key)) {
      merged.push(loc)
      localOnly++
      console.log(`  ⚠ Local-only: ${loc.title.slice(0, 60)}...`)
    }
  }

  console.log(`  Publicações: ${matched.size} matched, ${imported.length - matched.size} new, ${localOnly} local-only`)
  return merged
}

function mergePatents(imported: PatentProps[], local: PatentProps[]): PatentProps[] {
  const localMap = new Map<string, PatentProps>()
  for (const p of local) localMap.set(patentKey(p), p)

  const matched = new Set<string>()
  const merged: PatentProps[] = []

  for (const imp of imported) {
    const key = patentKey(imp)
    const loc = localMap.get(key)
    if (loc) {
      matched.add(key)
      merged.push({
        ...imp,
        authors: sameAuthors(loc.authors, imp.authors) ? loc.authors : imp.authors,
        link: (loc.link && loc.link !== "#") ? loc.link : imp.link,
      })
    } else {
      merged.push(imp)
    }
  }

  for (const [key, loc] of localMap) {
    if (!matched.has(key)) merged.push(loc)
  }

  console.log(`  Patentes: ${matched.size} matched, ${imported.length - matched.size} new, ${localMap.size - matched.size} local-only`)
  return merged
}

function mergeProjects(imported: Project[], local: Project[]): Project[] {
  const localMap = new Map<string, Project>()
  for (const p of local) localMap.set(projectKey(p), p)

  const matched = new Set<string>()
  const merged: Project[] = []

  for (const imp of imported) {
    const key = projectKey(imp)
    const loc = localMap.get(key)
    if (loc) {
      matched.add(key)
      merged.push({
        ...imp,
        documentation: loc.documentation || [],
        link: imp.link,
        title_en: loc.title_en,
        description_en: loc.description_en,
        // O Lattes não garante a ordem dos financiadores; só troca se o conjunto mudou
        ...(sameParts(loc.funding, imp.funding) ? { funding: loc.funding } : {}),
        // Preserve local team for SERDE project (manually managed with all members)
        ...(loc.title.includes("SERDE") && loc.team && loc.team.length > 0 ? { team: loc.team } : {}),
      })
    } else {
      merged.push(imp)
    }
  }

  let localOnly = 0
  for (const [key, loc] of localMap) {
    if (!matched.has(key)) {
      merged.push(loc)
      localOnly++
      console.log(`  ⚠ Projeto local-only: ${loc.title.slice(0, 60)}`)
    }
  }

  console.log(`  Projetos: ${matched.size} matched, ${imported.length - matched.size} new, ${localOnly} local-only`)
  return merged
}

function sameParts(a?: string, b?: string): boolean {
  const parts = (s?: string) => (s ?? "").split(" / ").map(normalizeForComparison).filter(Boolean).sort().join("|")
  return parts(a) === parts(b)
}

function studentsKey(t: TCCProps): string {
  return t.students.map(normalizeForComparison).sort().join("|") + "#" + (t.degree || "Graduação")
}

function mergeTccs(imported: TCCProps[], local: TCCProps[]): TCCProps[] {
  const localMap = new Map<string, TCCProps>()
  for (const t of local) localMap.set(tccKey(t), t)

  const matched = new Set<string>()
  const merged: TCCProps[] = []

  // Quando o aluno defende, o título no Lattes costuma mudar para o título final.
  // Sem isso o trabalho apareceria duas vezes (o antigo "em andamento" e o novo).
  const importedKeys = new Set(imported.map(tccKey))
  const renamedCandidates = new Map<string, TCCProps[]>()
  for (const [key, loc] of localMap) {
    if (importedKeys.has(key) || loc.students.length === 0) continue
    const sk = studentsKey(loc)
    renamedCandidates.set(sk, [...(renamedCandidates.get(sk) ?? []), loc])
  }

  for (const imp of imported) {
    let key = tccKey(imp)
    let loc = localMap.get(key)
    let renamed = false
    if (!loc && imp.students.length > 0) {
      const candidates = renamedCandidates.get(studentsKey(imp)) ?? []
      if (candidates.length === 1 && !matched.has(tccKey(candidates[0]))) {
        loc = candidates[0]
        key = tccKey(loc)
        renamed = true
        console.log(`  ↻ Título mudou: "${loc.title.slice(0, 50)}" → "${imp.title.slice(0, 50)}"`)
      }
    }
    if (loc) {
      matched.add(key)
      if (renamed) {
        // Título novo: as traduções e o link do título antigo não valem mais
        merged.push({
          ...imp,
          description: (loc.description && loc.description.trim() !== "") ? loc.description : imp.description,
          keywords: (loc.keywords && loc.keywords.trim() !== "") ? loc.keywords : imp.keywords,
          documentation: loc.documentation,
          course_en: loc.course_en,
        })
        continue
      }
      merged.push({
        ...imp,
        // Preserve local data that may have been manually enriched or filled from PDFs/repository
        description: (loc.description && loc.description.trim() !== "") ? loc.description : imp.description,
        keywords: (loc.keywords && loc.keywords.trim() !== "") ? loc.keywords : imp.keywords,
        documentation: loc.documentation,
        title_en: loc.title_en,
        description_en: loc.description_en,
        keywords_en: loc.keywords_en,
        course_en: loc.course_en,
        link: (loc.link && loc.link !== imp.link) ? loc.link : imp.link,
      })
    } else {
      merged.push(imp)
    }
  }

  let localOnly = 0
  for (const [key, loc] of localMap) {
    if (!matched.has(key)) {
      merged.push(loc)
      localOnly++
      console.log(`  ⚠ TCC local-only: ${loc.title.slice(0, 60)}`)
    }
  }

  console.log(`  TCCs: ${matched.size} matched, ${imported.length - matched.size} new, ${localOnly} local-only`)
  return merged
}

// --- Main ---


async function main() {
  console.log(`🌐 Buscando currículo ${LATTES_ID} na API do Lattes...`)
  const data = await fetchLattesApi()

  console.log("🔍 Convertendo dados do Lattes...")
  const { publications, patents, projects, orientations } = parseLattesApi(data, MIN_YEAR)

  // Erro de digitação que está no próprio Lattes ("eminário" em vez de "Seminário")
  for (const pub of publications) {
    for (const field of ["title", "event", "proceedings", "publisher"] as const) {
      if (pub[field]) pub[field] = (pub[field] as string).replace(/(^|[^\p{L}])eminário/giu, "$1Seminário")
    }
  }

  // Load local data for merge
  console.log("\n📂 Carregando dados locais para merge...")
  const localData = await loadLocalData()

  // Summary - Publications
  const byType: Record<string, number> = {}
  for (const p of publications) {
    byType[p.type] = (byType[p.type] || 0) + 1
  }

  console.log("\n📊 Resumo:")
  console.log("   --- Publicações ---")
  console.log(`   Patentes: ${patents.length}`)
  for (const [type, count] of Object.entries(byType)) {
    console.log(`   ${type}: ${count}`)
  }
  console.log(`   Total publicações: ${publications.length}`)

  // Summary - Projects
  console.log(`\n   --- Projetos ---`)
  console.log(`   Total: ${projects.length}`)
  const byProjectType: Record<string, number> = {}
  for (const p of projects) {
    byProjectType[p.type] = (byProjectType[p.type] || 0) + 1
  }
  for (const [type, count] of Object.entries(byProjectType)) {
    console.log(`   ${type}: ${count}`)
  }

  // Summary - Orientations
  console.log(`\n   --- Orientações ---`)
  console.log(`   Total: ${orientations.length}`)
  const byDegree: Record<string, number> = {}
  for (const o of orientations) {
    const key = o.degree || "Graduação"
    byDegree[key] = (byDegree[key] || 0) + 1
  }
  for (const [degree, count] of Object.entries(byDegree)) {
    console.log(`   ${degree}: ${count}`)
  }

  // Transfer local links to imported publications
  const localPubMap = new Map<string, PublicationProps>()
  for (const p of localData.publications) localPubMap.set(pubKey(p), p)

  let linksFromLocal = 0
  for (const pub of publications) {
    if (!pub.link || pub.link === "#") {
      const local = localPubMap.get(pubKey(pub))
      if (local?.link && local.link !== "#") {
        pub.link = local.link
        linksFromLocal++
      }
    }
  }
  if (linksFromLocal > 0) {
    console.log(`\n🔗 ${linksFromLocal} links preservados do local`)
  }

  // Safety check: don't overwrite with empty data if parsing returned nothing
  if (publications.length === 0 && localData.publications.length > 0) {
    console.error("\n❌ Parse retornou 0 publicações! Abortando para não apagar a base local.")
    console.error("   A API do Lattes pode ter mudado de formato.")
    process.exit(1)
  }

  // Merge with local data and write
  console.log("\n🔀 Merging com dados locais...")
  const mergedPubs = keepLocalOrder(mergePublications(publications, localData.publications), localData.publications, pubKey)
  const mergedPatents = keepLocalOrder(mergePatents(patents, localData.patents), localData.patents, patentKey)
  const mergedProjects = keepLocalOrder(mergeProjects(projects, localData.projects), localData.projects, projectKey)
  const mergedTccs = keepLocalOrder(mergeTccs(orientations, localData.tccs), localData.tccs, tccKey)

  writeFileSync(PUBLICATIONS_PATH, generatePublicationsFile(mergedPubs, mergedPatents), "utf-8")
  console.log(`\n✅ ${PUBLICATIONS_PATH}`)

  writeFileSync(PROJECTS_PATH, generateProjectsFile(mergedProjects), "utf-8")
  console.log(`✅ ${PROJECTS_PATH}`)

  writeFileSync(TCCS_PATH, generateTccsFile(mergedTccs), "utf-8")
  console.log(`✅ ${TCCS_PATH}`)
}

main().catch((err) => {
  console.error("Error:", err)
  process.exit(1)
})
