import { NextRequest, NextResponse } from 'next/server'
import { unstable_noStore } from 'next/cache'
import { createClient, createServiceClient } from '@/lib/supabase/serverClient'
import { getCountryLabel } from '@/lib/countries'
import { CURRENT_EVENT_YEAR } from '@/lib/eventYear'
import { normalizeDocument } from '@/lib/document'
import { checkRateLimit, getClientIp } from '@/lib/rateLimit'
import { fetchAllRows } from '@/lib/supabase/fetchAllRows'

export const dynamic = 'force-dynamic'

const ADMIN_REGISTRATION_SELECT = `
  id, athlete_id, category_id, registration_number, confirmation_code, status, payment_status, bib_number, notes,
  athlete:athletes(id, full_name, email, phone, birth_date, gender, city, state, country, team_name, tshirt_size, document_number)
`

/** Só o necessário para a lista pública (sem e-mail, telefone ou observações). */
const PUBLIC_REGISTRATION_SELECT = `
  id, athlete_id, category_id, registration_number, confirmation_code, status,
  athlete:athletes(full_name, birth_date, gender, city, state, country, document_number)
`

const SEARCH_RATE_LIMIT_MAX = 30
const SEARCH_RATE_LIMIT_WINDOW_MS = 60 * 1000
/** Abaixo disso não é um CPF/RG completo. */
const MIN_DOCUMENT_DIGITS = 7

async function fetchAllEventRegistrations(
  supabaseService: ReturnType<typeof createServiceClient>,
  eventId: string,
  isAdmin: boolean
): Promise<Record<string, unknown>[]> {
  return fetchAllRows<Record<string, unknown>>((from, to) =>
    supabaseService
      .from('registrations')
      .select(isAdmin ? ADMIN_REGISTRATION_SELECT : PUBLIC_REGISTRATION_SELECT)
      .eq('event_id', eventId)
      .order('registered_at', { ascending: !isAdmin })
      .order('id')
      .range(from, to)
      .returns<Record<string, unknown>[]>()
  )
}

/**
 * Cache em memória (por instância) da lista pública: evita reler todas as inscrições
 * a cada acesso. Contém documentos, então nunca deve ir para cache persistente.
 */
const PUBLIC_CACHE_TTL_MS = 30 * 1000
let publicCache: {
  eventId: string
  expiresAt: number
  rows: Promise<Record<string, unknown>[]>
} | null = null

function getPublicRegistrations(
  supabaseService: ReturnType<typeof createServiceClient>,
  eventId: string
) {
  if (publicCache && publicCache.eventId === eventId && publicCache.expiresAt > Date.now()) {
    return publicCache.rows
  }
  const rows = fetchAllEventRegistrations(supabaseService, eventId, false)
  const entry = { eventId, expiresAt: Date.now() + PUBLIC_CACHE_TTL_MS, rows }
  publicCache = entry
  // Falha não fica em cache
  rows.catch(() => {
    if (publicCache === entry) publicCache = null
  })
  return rows
}

/** Idade que o atleta completa no ano do evento (mesma regra das categorias). */
function ageInEventYear(birthDate: string | number | null | undefined): number | null {
  const year = Number(/^(\d{4})-/.exec(String(birthDate ?? ''))?.[1])
  return year ? CURRENT_EVENT_YEAR - year : null
}

/** Top N exibido na lista pública (municípios BR e países). */
const TOP_MUNICIPIOS = 5
const TOP_PAISES = 5

/** Município (BR): cidade - UF ou cidade. Estrangeiros não entram aqui. */
function formatMunicipio(athlete: {
  city?: string | null
  state?: string | null
  country?: string | null
}): string | null {
  if (athlete?.country && athlete.country !== 'BRA') return null
  if (athlete?.city && athlete?.state) return `${athlete.city} - ${athlete.state}`
  if (athlete?.city) return athlete.city
  return null
}

function formatPais(athlete: { country?: string | null }): string | null {
  if (!athlete?.country) return null
  return getCountryLabel(athlete.country)
}

type AthleteRow = {
  gender?: string | null
  city?: string | null
  state?: string | null
  country?: string | null
}

type RegItem = {
  id: string
  athlete_id: string
  category_id?: string
  registration_number: string | null
  confirmation_code: string | null
  status: string
  payment_status?: string | null
  bib_number: number | null
  notes: string | null
}

function buildPublicRankings(
  allRegs: RegItem[],
  athleteMap: Map<string, unknown>,
  isConfirmed: (s: string) => boolean
) {
  const confirmedList = allRegs.filter((r) => isConfirmed(r.status))
  const totalConfirmados = confirmedList.length

  const byMunicipio: Record<string, number> = {}
  const byPais: Record<string, number> = {}
  let masculino = 0
  let feminino = 0
  let outros = 0

  for (const r of confirmedList) {
    const a = athleteMap.get(r.athlete_id) as AthleteRow | undefined
    if (!a) continue
    const muni = formatMunicipio(a)
    if (muni) byMunicipio[muni] = (byMunicipio[muni] || 0) + 1
    const pais = formatPais(a)
    if (pais) byPais[pais] = (byPais[pais] || 0) + 1
    const g = (a.gender ?? 'M').toUpperCase()
    if (g === 'M') masculino++
    else if (g === 'F') feminino++
    else outros++
  }

  const topN = (rec: Record<string, number>, n: number) =>
    Object.entries(rec)
      .sort(([, a], [, b]) => b - a)
      .slice(0, n)
      .map(([label, count]) => ({ label, count }))

  return {
    totalConfirmados,
    municipios: topN(byMunicipio, TOP_MUNICIPIOS),
    paises: topN(byPais, TOP_PAISES),
    genero: { masculino, feminino, outros },
  }
}

/**
 * Lista inscritos por categoria para o evento atual.
 * - Público (sem ?admin=1): retorna apenas confirmados, agrupados por categoria.
 * - Admin (?admin=1 + auth SITE_ADMIN): retorna todos com dados completos.
 */
export async function GET(request: NextRequest) {
  unstable_noStore()
  try {
    const { searchParams } = new URL(request.url)
    const categorySlug = searchParams.get('categoria')?.trim()
    const search = searchParams.get('search')?.trim() || ''
    const isAdmin = searchParams.get('admin') === '1'

    const supabaseService = createServiceClient()

    if (!isAdmin && search) {
      const allowed = await checkRateLimit(
        supabaseService,
        'lista',
        getClientIp(request),
        SEARCH_RATE_LIMIT_MAX,
        SEARCH_RATE_LIMIT_WINDOW_MS
      )
      if (!allowed) {
        return NextResponse.json(
          { error: 'Muitas buscas. Aguarde um minuto e tente novamente.' },
          { status: 429 }
        )
      }
    }

    const { data: event } = await supabaseService
      .from('events')
      .select('id, edition')
      .eq('year', CURRENT_EVENT_YEAR)
      .single()

    if (!event) {
      return NextResponse.json({ error: 'Evento não encontrado' }, { status: 404 })
    }

    if (isAdmin) {
      const supabaseAuth = createClient()
      const { data: { user }, error: authError } = await supabaseAuth.auth.getUser()
      if (authError || !user) {
        return NextResponse.json({ error: 'Não autorizado' }, { status: 401 })
      }
      const { data: profile } = await supabaseAuth
        .from('admin_users')
        .select('role')
        .eq('user_id', user.id)
        .maybeSingle()
      const ALLOWED_ADMIN_ROLES = ['SITE_ADMIN', 'CHIP_ADMIN', 'ORG_ADMIN']
      if (!profile || !ALLOWED_ADMIN_ROLES.includes(profile.role)) {
        return NextResponse.json({ error: 'Acesso negado' }, { status: 403 })
      }
    }

    // Para admin: só categorias ativas. Para lista pública: todas (inclui Infantil mesmo se inativa por engano)
    const { data: cats } = await supabaseService
      .from('categories')
      .select('id, name, slug, is_active')
      .eq('event_id', event.id)
      .order('name')

    let regsRaw: Record<string, unknown>[]
    try {
      regsRaw = isAdmin
        ? await fetchAllEventRegistrations(supabaseService, event.id, true)
        : await getPublicRegistrations(supabaseService, event.id)
    } catch (error) {
      console.error('Erro ao listar inscritos:', error)
      return NextResponse.json({ error: 'Erro ao listar inscritos' }, { status: 500 })
    }

    const regs = (regsRaw || []).map((r: any) => ({
      ...r,
      athlete: Array.isArray(r.athlete) ? r.athlete[0] : r.athlete,
    }))

    const athleteMap = new Map<string, unknown>()
    for (const r of regs) {
      if ((r as any).athlete) athleteMap.set((r as any).athlete_id, (r as any).athlete)
    }

    const catMap = new Map((cats || []).map((c: { id: string; name: string; slug?: string }) => [c.id, { id: c.id, name: c.name, slug: c.slug || '' }]))

    const isConfirmed = (s: string) => {
      const v = (s || '').toLowerCase().trim()
      return v === 'confirmed' || v === 'confirmado' || v.includes('confirm')
    }

    const allRegs = (regs || []) as RegItem[]

    if (isAdmin) {
      const merged = allRegs.map((r: any) => {
        const cat = r.category_id ? catMap.get(r.category_id) : null
        return {
          ...r,
          category: cat ? { id: cat.id, name: cat.name } : null,
        }
      })
      const total = merged.length
      const confirmed = merged.filter((r) => isConfirmed(r.status)).length
      const pending = merged.filter((r) =>
        ['pending', 'pending_payment', 'pending_documents', 'under_review'].includes(r.status)
      ).length
      const numerados = merged.filter((r) => r.bib_number != null).length

      return NextResponse.json({
        registrations: merged,
        categories: (cats || []).map((c: { id: string; name: string }) => ({ id: c.id, name: c.name })),
        stats: { total, confirmed, pending, numerados },
        edition: event.edition ?? 51,
      })
    }

    // Lista pública: iterar por categorias do banco (fonte da verdade) e incluir inscritos confirmados
    const confirmedRegs = allRegs.filter((r: any) => isConfirmed(r.status)).map((r: any) => {
      const athlete = r.athlete as { full_name?: string; birth_date?: string | number; document_number?: string } | undefined
      const cat = r.category_id ? catMap.get(r.category_id) : null
      return {
        id: r.id,
        registration_number: r.registration_number,
        confirmation_code: r.confirmation_code ?? null,
        status: r.status,
        full_name: athlete?.full_name ?? '',
        age: ageInEventYear(athlete?.birth_date),
        document_number: athlete?.document_number ?? null,
        category_id: r.category_id,
        category_slug: cat?.slug ?? 'outros',
        category_name: cat?.name ?? 'Outros',
      }
    })

    // Filtro de busca: nome, código ou CPF/RG completo.
    // Documento só por igualdade: busca parcial permitiria descobrir o CPF de um inscrito.
    let regsToUse = confirmedRegs
    if (search) {
      const term = search.toLowerCase().trim()
      const termDocument = /^[\d.\-\/\s]+x?$/i.test(search) ? normalizeDocument(search) : ''
      regsToUse = confirmedRegs.filter((r) => {
        if (r.full_name?.toLowerCase().includes(term)) return true
        if (r.confirmation_code?.toLowerCase() === term) return true
        return (
          termDocument.length >= MIN_DOCUMENT_DIGITS &&
          normalizeDocument(String(r.document_number ?? '')) === termDocument
        )
      })
    }

    // Lista pública: apenas estas categorias, na ordem definida
    const PUBLIC_CATEGORY_SLUGS = ['geral-10k', '60-mais-10k', 'morador-10k', 'infantil-2k']
    const CATEGORY_ORDER = ['geral-10k', '60-mais-10k', 'morador-10k', 'infantil-2k']
    const categoriesList = (cats || []) as { id: string; name: string; slug?: string }[]
    const categoriesRaw = categoriesList
      .filter((c) => PUBLIC_CATEGORY_SLUGS.includes(c.slug || ''))
      .filter((c) => !categorySlug || categorySlug === (c.slug || ''))
      .map((c) => {
        const slug = c.slug || c.id
        const items = regsToUse.filter((r) => r.category_id && String(r.category_id) === String(c.id))
        const inscritosOrdenados = [...items].sort((a, b) => {
          const nameA = (a.full_name || '').toLowerCase().trim()
          const nameB = (b.full_name || '').toLowerCase().trim()
          return nameA.localeCompare(nameB, 'pt-BR')
        })
        return {
          slug,
          name: c.name,
          count: items.length,
          inscritos: inscritosOrdenados.map((i) => ({
            id: i.id,
            registration_number: i.registration_number,
            full_name: i.full_name,
            age: i.age,
          })),
        }
      })
      .filter((cat) => cat.count > 0 || (categorySlug && categorySlug === cat.slug))

    // Ordenar por CATEGORY_ORDER para garantir ordem consistente
    const categories = [...categoriesRaw].sort((a, b) => {
      const idxA = CATEGORY_ORDER.indexOf(a.slug)
      const idxB = CATEGORY_ORDER.indexOf(b.slug)
      return (idxA >= 0 ? idxA : 99) - (idxB >= 0 ? idxB : 99)
    })

    // Incluir em "outros" todos os confirmados que não estão nas 4 categorias principais
    const regsWithUnknownCategory = regsToUse.filter((r) => {
      if (!r.category_id) return true
      const cat = catMap.get(r.category_id)
      if (!cat) return true
      return !PUBLIC_CATEGORY_SLUGS.includes(cat.slug)
    })
    if (regsWithUnknownCategory.length > 0) {
      const outrosSlug = 'outros'
      if (!categories.some((c) => c.slug === outrosSlug)) {
        const outrosOrdenados = [...regsWithUnknownCategory].sort((a, b) => {
          const nameA = (a.full_name || '').toLowerCase().trim()
          const nameB = (b.full_name || '').toLowerCase().trim()
          return nameA.localeCompare(nameB, 'pt-BR')
        })
        categories.push({
          slug: outrosSlug,
          name: 'Outros',
          count: regsWithUnknownCategory.length,
          inscritos: outrosOrdenados.map((i) => ({
            id: i.id,
            registration_number: i.registration_number,
            full_name: i.full_name,
            age: i.age,
          })),
        })
      }
    }

    const rankings = buildPublicRankings(allRegs, athleteMap, isConfirmed)

    const payload = {
      data: categories,
      edition: event.edition ?? 51,
      rankings,
    }

    return NextResponse.json(payload, {
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        Pragma: 'no-cache',
      },
    })
  } catch (err: unknown) {
    console.error('Erro:', err)
    return NextResponse.json(
      { error: 'Erro interno' },
      { status: 500 }
    )
  }
}
