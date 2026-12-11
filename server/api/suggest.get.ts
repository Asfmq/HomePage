import { getSuggestions } from '~~/server/utils/suggest'

/**
 * 搜索联想词。
 *
 * GET /api/suggest?engine=<搜索引擎 url>&q=<关键词>
 * 未收录的搜索引擎返回空数组（前端会退回本地搜索历史）。
 */
export default defineEventHandler(async (event) => {
  const query = getQuery(event)
  const engine = typeof query.engine === 'string' ? query.engine : ''
  const keyword = (typeof query.q === 'string' ? query.q : '').trim().slice(0, 50)

  setHeader(event, 'cache-control', 'public, max-age=60')

  if (!keyword) {
    return { suggestions: [] }
  }

  const suggestions = await getSuggestions(engine, keyword)
  return { suggestions }
})
