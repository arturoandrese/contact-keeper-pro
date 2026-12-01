// Verifies whether a company is an advertising/creative/marketing agency serving third parties,
// using ONLY its official website (SSRF-guarded fetch) and a quote-checked AI verdict. Cached per domain.
import { generateResponse } from 'npm:@lovable.dev/ai-gateway'
import { norm, companyKey, cleanDomain } from './lib.ts'

export type AgencyClass = 'agencia' | 'no_agencia' | 'pendiente'
export const AGENCY_TTL_DAYS = 90
export const PENDING_TTL_DAYS = 7
const MAX_BYTES = 400_000, TIMEOUT_MS = 8000, MAX_REDIRECTS = 3
export const FREE_MAIL = new Set(['gmail.com', 'hotmail.com', 'outlook.com', 'yahoo.com', 'live.com', 'icloud.com', 'yahoo.es', 'hotmail.es', 'gmail.cl', 'msn.com', 'proton.me', 'protonmail.com'])

/** Private, loopback, link-local, CGNAT, multicast or reserved addresses are never fetched. */
export function isPrivateIp(ip: string): boolean {
  const v = ip.trim().toLowerCase()
  if (v.includes(':')) {
    if (v === '::' || v === '::1') return true
    const m = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/); if (m) return isPrivateIp(m[1])
    return /^(fc|fd|fe8|fe9|fea|feb|ff|2001:db8|64:ff9b)/.test(v)
  }
  const p = v.split('.').map(Number)
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = p
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19))
}

/** Only public DNS hostnames (no IP literals, no ports, no internal suffixes). */
export function isAllowedHost(host: string): boolean {
  const h = host.toLowerCase()
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(h)) return false
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return false
  return !/(^|\.)(localhost|local|internal|lan|home|corp|supabase\.co|supabase\.in)$/.test(h)
}

async function hostResolvesPublic(host: string): Promise<boolean> {
  const ips: string[] = []
  for (const t of ['A', 'AAAA'] as const) { try { ips.push(...await Deno.resolveDns(host, t)) } catch { /* none */ } }
  return ips.length > 0 && ips.every((ip) => !isPrivateIp(ip))
}

/** GET with SSRF checks on every hop, manual redirects, timeout and size cap. HTML only. */
export async function safeFetchHtml(startUrl: string): Promise<{ url: string; html: string } | { error: string }> {
  let url = startUrl
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let u: URL
    try { u = new URL(url) } catch { return { error: 'URL inválida' } }
    if (!['http:', 'https:'].includes(u.protocol) || u.port || u.username || !isAllowedHost(u.hostname)) return { error: `Destino no permitido: ${u.hostname}` }
    if (!(await hostResolvesPublic(u.hostname))) return { error: `El dominio no resuelve a una dirección pública: ${u.hostname}` }
    const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), TIMEOUT_MS)
    try {
      const r = await fetch(u, { redirect: 'manual', signal: ctl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CCP-verificador/1.0)', Accept: 'text/html' } })
      if (r.status >= 300 && r.status < 400) { const loc = r.headers.get('location'); await r.body?.cancel(); if (!loc) return { error: 'Redirección sin destino' }; url = new URL(loc, u).toString(); continue }
      if (!r.ok) { await r.body?.cancel(); return { error: `El sitio respondió ${r.status}` } }
      if (!/text\/html|application\/xhtml/i.test(r.headers.get('content-type') ?? '')) { await r.body?.cancel(); return { error: 'El sitio no devolvió una página web' } }
      const reader = r.body!.getReader(); const chunks: Uint8Array[] = []; let n = 0
      while (true) { const { done, value } = await reader.read(); if (done) break; n += value.length; chunks.push(value); if (n >= MAX_BYTES) { await reader.cancel(); break } }
      const buf = new Uint8Array(n); let o = 0; for (const c of chunks) { buf.set(c.subarray(0, Math.min(c.length, n - o)), o); o += c.length; if (o >= n) break }
      return { url: u.toString(), html: new TextDecoder().decode(buf) }
    } catch (e) { return { error: (e as Error).name === 'AbortError' ? 'El sitio tardó demasiado' : `No se pudo abrir el sitio: ${(e as Error).message.slice(0, 80)}` } }
    finally { clearTimeout(tm) }
  }
  return { error: 'Demasiadas redirecciones' }
}

export function htmlToText(html: string): string {
  const meta = [...html.matchAll(/<meta[^>]+(?:name|property)=["'](?:description|og:description|og:title)["'][^>]*content=["']([^"']+)["']/gi)].map((m) => m[1])
  const title = html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? ''
  const body = html.replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')
  const dec = (t: string) => t.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&[a-z]+;|&#\d+;/gi, ' ')
  return dec([title, ...meta, body].join(' \n ')).replace(/\s+/g, ' ').trim().slice(0, 6000)
}

export interface Verdict { clasificacion: 'agencia' | 'no_agencia' | 'indeterminado'; confianza: number; evidencia: string; empresa_coincide: boolean }

/** Accept an AI verdict only when its evidence is a literal quote of the page and the site belongs to the company. */
export function acceptVerdict(v: Verdict, pageText: string, empresa: string | null, domain: string): { classification: AgencyClass; evidence: string } {
  const page = norm(pageText), quote = norm(v.evidencia ?? '')
  const quoted = quote.length >= 12 && page.includes(quote)
  const ck = companyKey(empresa ?? '')
  const owns = v.empresa_coincide || (ck.length >= 3 && (page.replace(/\s/g, '').includes(ck) || domain.replace(/[^a-z0-9]/g, '').includes(ck.slice(0, 6))))
  if (!quoted) return { classification: 'pendiente', evidence: 'La evidencia propuesta no aparece en el sitio: requiere revisión manual' }
  if (!owns) return { classification: 'pendiente', evidence: `No se pudo confirmar que el sitio sea de la empresa. Cita: «${v.evidencia.slice(0, 200)}»` }
  if (v.clasificacion === 'indeterminado' || v.confianza < 0.7) return { classification: 'pendiente', evidence: `Evidencia insuficiente: «${v.evidencia.slice(0, 200)}»` }
  return { classification: v.clasificacion, evidence: v.evidencia.slice(0, 300) }
}

const SYSTEM = 'Determinas si una empresa es una AGENCIA que presta servicios de publicidad, creatividad, marketing, medios, branding, digital o producción publicitaria A TERCEROS (clientes). NO es agencia: un anunciante o marca con su propio departamento de marketing, bancos, retail, agencias inmobiliarias, de viajes, de empleo, de aduanas, de seguros u otras que usan la palabra "agencia" para otro rubro. Usa EXCLUSIVAMENTE el texto del sitio entregado; no uses conocimiento previo ni el cargo de ninguna persona. "evidencia" debe ser una cita LITERAL y breve (una frase) copiada del texto. Si el texto no permite decidir, usa "indeterminado". empresa_coincide = el sitio pertenece claramente a la empresa indicada.'

export async function classifySite(empresa: string | null, domain: string, text: string): Promise<Verdict> {
  // deno-lint-ignore no-explicit-any
  const res = await (generateResponse as any)({
    model: 'openai/gpt-6-astra',
    instructions: SYSTEM,
    reasoning: { effort: 'low' },
    input: [{ role: 'user', content: JSON.stringify({ empresa, dominio: domain, texto_sitio: text }) }],
    text: { format: { type: 'json_schema', name: 'agencia', strict: true, schema: {
      type: 'object', additionalProperties: false, required: ['clasificacion', 'confianza', 'evidencia', 'empresa_coincide'],
      properties: { clasificacion: { type: 'string', enum: ['agencia', 'no_agencia', 'indeterminado'] }, confianza: { type: 'number' }, evidencia: { type: 'string' }, empresa_coincide: { type: 'boolean' } } } } },
  })
  // deno-lint-ignore no-explicit-any
  const r = res as any
  const txt: string = r.output_text ?? r.output?.flatMap((o: any) => o.content ?? []).find((c: any) => c.type === 'output_text')?.text ?? ''
  if (!txt) throw new Error('IA sin respuesta')
  return JSON.parse(txt)
}

/** Company domain for a queue row: corporate email domain first, then web. Free-mail never counts. */
export function companyDomain(row: { current_email?: string | null; mail1?: string | null; web?: string | null }): string | null {
  for (const v of [row.current_email, row.mail1]) { const d = cleanDomain((v ?? '').split('@')[1] ?? ''); if (d && !FREE_MAIL.has(d)) return d }
  const w = cleanDomain(row.web ?? ''); return w && !FREE_MAIL.has(w) ? w : null
}

export function isFresh(row: { classification: string; manual: boolean; checked_at: string }, now = Date.now()): boolean {
  if (row.manual) return true
  const ttl = row.classification === 'pendiente' ? PENDING_TTL_DAYS : AGENCY_TTL_DAYS
  return now - new Date(row.checked_at).getTime() < ttl * 86400000
}

// deno-lint-ignore no-explicit-any
type Db = any
/** Cached status; verifies the official site only when the cache is missing or expired (or force). Never throws. */
export async function agencyStatus(db: Db, domain: string | null, empresa: string | null, opts: { force?: boolean; cacheOnly?: boolean } = {}) {
  if (!domain) return { domain: null, classification: 'pendiente' as AgencyClass, evidence: 'Sin dominio corporativo para verificar', source_url: null, manual: false }
  const { data: cached } = await db.from('company_agency_checks').select('*').eq('domain', domain).maybeSingle()
  if (cached && (opts.cacheOnly || (!opts.force && isFresh(cached)) || (cached.manual && !opts.force))) return cached
  if (opts.cacheOnly) return { domain, classification: 'pendiente' as AgencyClass, evidence: 'Sin verificar', source_url: null, manual: false }
  let classification: AgencyClass = 'pendiente', evidence = '', source_url: string | null = null
  const page = await safeFetchHtml(`https://${domain}/`)
  const page2 = 'error' in page ? await safeFetchHtml(`http://${domain}/`) : page
  if ('error' in page2) evidence = page2.error
  else {
    source_url = page2.url
    const text = htmlToText(page2.html)
    if (text.length < 80) evidence = 'El sitio casi no tiene texto legible: requiere revisión manual'
    else {
      try { const a = acceptVerdict(await classifySite(empresa, domain, text), text, empresa, domain); classification = a.classification; evidence = a.evidence }
      catch (e) { evidence = `No se pudo analizar el sitio: ${(e as Error).message.slice(0, 100)}` }
    }
  }
  const row = { domain, empresa, classification, evidence, source_url, method: 'sitio_oficial', manual: false, checked_at: new Date().toISOString() }
  await db.from('company_agency_checks').upsert(row, { onConflict: 'domain' })
  return row
}
