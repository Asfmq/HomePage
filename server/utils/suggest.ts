/**
 * 搜索引擎联想词代理。
 *
 * 各引擎的联想接口都不允许浏览器跨域直接调用，所以由服务端代取、统一成 string[]。
 * 安全上只访问本文件里写死的固定端点，用户输入仅作为查询参数拼接，
 * 不接受任意 URL，因此不存在 SSRF 面。
 */

const MAX_ITEMS = 10
const CACHE_TTL_MS = 60_000
const CACHE_MAX_ENTRIES = 500
const FETCH_TIMEOUT_MS = 3500

interface SuggestProvider {
  /** 匹配的域名片段（小写）。同时匹配 hostname 与完整 URL，兼容镜像站。 */
  hosts: string[]
  /** 构造联想接口地址 */
  url: (keyword: string) => string
  /** 解析响应文本为候选词 */
  parse: (text: string) => string[]
  /** 响应编码，默认 utf-8 */
  charset?: 'gbk'
}

/**
 * 解析 JSONP：从回调标记之后开始，用括号配对截出 JSON 本体。
 * 不能简单取首尾括号 —— Bing 前缀 `if(typeof x == 'function')` 就带括号，
 * 尾部还带 `/* pageview_candidate *\/`；搜狗尾部带 `,-1`。
 */
function parseJsonp(text: string, marker: string): unknown {
  const at = text.indexOf(marker)
  if (at < 0) throw new Error('invalid jsonp payload')

  let start = at + marker.length
  while (start < text.length && /\s/.test(text[start])) start++

  const open = text[start]
  const close = open === '{' ? '}' : open === '[' ? ']' : ''
  if (!close) throw new Error('invalid jsonp payload')

  let depth = 0
  let inString = false
  let escaped = false

  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === open) {
      depth++
    } else if (ch === close) {
      depth--
      if (depth === 0) return JSON.parse(text.slice(start, i + 1))
    }
  }

  throw new Error('invalid jsonp payload')
}

/** 去掉高亮标签与常见实体（B 站返回 <em> 包裹的关键词） */
function stripTags(value: string): string {
  return value
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim()
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => (typeof item === 'string' ? stripTags(item) : ''))
    .filter((item) => item.length > 0)
}

const PROVIDERS: SuggestProvider[] = [
  {
    hosts: ['baidu.com'],
    url: (q) => `https://www.baidu.com/sugrec?prod=pc&wd=${encodeURIComponent(q)}&json=1`,
    parse: (text) => {
      const data = JSON.parse(text) as { g?: { q?: string }[] }
      return asStringArray((data.g ?? []).map((item) => item.q))
    }
  },
  {
    hosts: ['bing.com'],
    url: (q) =>
      `https://www.bing.com/qsonhs.aspx?type=cb&cb=x&mkt=zh-CN&q=${encodeURIComponent(q)}`,
    parse: (text) => {
      const data = parseJsonp(text, 'x(') as {
        AS?: { Results?: { Suggests?: { Txt?: string }[] }[] }
      }
      const groups = data.AS?.Results ?? []
      return asStringArray(groups.flatMap((group) => (group.Suggests ?? []).map((s) => s.Txt)))
    }
  },
  {
    hosts: ['sogou.com'],
    url: (q) => `https://sor.html5.qq.com/api/getsug?key=${encodeURIComponent(q)}`,
    charset: 'gbk',
    parse: (text) => {
      const data = parseJsonp(text, 'sug(') as unknown[]
      return asStringArray(Array.isArray(data[1]) ? data[1] : [])
    }
  },
  {
    hosts: ['so.com', '360.cn'],
    url: (q) =>
      `https://sug.so.360.cn/suggest?word=${encodeURIComponent(q)}&encodein=utf-8&encodeout=utf-8`,
    parse: (text) => {
      const data = JSON.parse(text) as { result?: { word?: string }[] }
      return asStringArray((data.result ?? []).map((item) => item.word))
    }
  },
  {
    hosts: ['google.com', 'google.com.hk', 'google.cn'],
    url: (q) =>
      'https://suggestqueries.google.com/complete/search' +
      `?client=firefox&hl=zh-CN&gl=cn&q=${encodeURIComponent(q)}`,
    parse: (text) => {
      const data = JSON.parse(text) as unknown[]
      return asStringArray(Array.isArray(data[1]) ? data[1] : [])
    }
  },
  {
    hosts: ['duckduckgo.com'],
    url: (q) => `https://duckduckgo.com/ac/?type=list&q=${encodeURIComponent(q)}`,
    parse: (text) => {
      const data = JSON.parse(text) as unknown[]
      return asStringArray(Array.isArray(data[1]) ? data[1] : [])
    }
  },
  {
    hosts: ['bilibili.com'],
    url: (q) => `https://s.search.bilibili.com/main/suggest?term=${encodeURIComponent(q)}`,
    parse: (text) => {
      const data = JSON.parse(text) as { result?: { tag?: { term?: string }[] } }
      return asStringArray((data.result?.tag ?? []).map((item) => item.term))
    }
  }
]

/** 根据搜索引擎的配置 URL 找到对应联想提供方；未收录的引擎返回 null */
export function resolveSuggestProvider(rawUrl: string): SuggestProvider | null {
  if (!rawUrl) return null
  const lower = rawUrl.toLowerCase()
  let hostname: string
  try {
    hostname = new URL(lower).hostname
  } catch {
    hostname = ''
  }

  for (const provider of PROVIDERS) {
    for (const host of provider.hosts) {
      if (hostname === host || hostname.endsWith(`.${host}`) || lower.includes(host)) {
        return provider
      }
    }
  }
  return null
}

const cache = new Map<string, { at: number; items: string[] }>()

function cacheGet(key: string): string[] | null {
  const hit = cache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(key)
    return null
  }
  return hit.items
}

function cacheSet(key: string, items: string[]) {
  if (cache.size >= CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest) cache.delete(oldest)
  }
  cache.set(key, { at: Date.now(), items })
}

/**
 * 取联想词。任何失败都返回空数组 —— 搜索本身不能被联想接口拖垮。
 */
export async function getSuggestions(engineUrl: string, keyword: string): Promise<string[]> {
  const provider = resolveSuggestProvider(engineUrl)
  if (!provider) return []

  const cacheKey = `${provider.hosts[0]}:${keyword}`
  const cached = cacheGet(cacheKey)
  if (cached) return cached

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)

  try {
    const response = await fetch(provider.url(keyword), {
      headers: {
        'user-agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
          '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        accept: '*/*',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8'
      },
      signal: controller.signal
    })
    if (!response.ok) return []

    const bytes = new Uint8Array(await response.arrayBuffer())
    const text = new TextDecoder(provider.charset ?? 'utf-8').decode(bytes)

    const items = provider
      .parse(text)
      .filter((item, index, list) => list.indexOf(item) === index)
      .slice(0, MAX_ITEMS)

    if (items.length) cacheSet(cacheKey, items)
    return items
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}
