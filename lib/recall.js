// ============================================================
//  recall.js —— dsh-history-fold 的第二个模块：自动回忆
// ============================================================
//  fold.js 把老历史折成索引，原文留在 archive；索引里写着"可以来查"。
//  但"要不要查"一直由模型自己决定 —— 这是最不可靠的一环
//  （实测：插件装了 10 天，folding 0 次，一次都没翻过日志）。
//
//  本模块把它变成默认动作：每轮第一步取用户消息 → 抽关键词 →
//  查 archive + 笔记 → 命中就注入一小段（带来源路径）。
//  没命中什么都不加，零开销。
//
//  与 fold 模块的关系：
//    - 各自独立 try/catch，一个模块抛错不能拖垮另一个
//    - 共用同一份 config.json，本模块只读其中的 `recall` 段（和 archiveDir）
//    - 各自有 enabled 开关
//
//  ASCII ONLY on purpose -- this box runs a GBK code page.
// ============================================================

import fs from 'node:fs'
import path from 'node:path'
import { semanticSearch, SEM_DEFAULTS } from './semantic.js'
import { makeGate } from './gate.js'

export const name = 'dsh-history-fold:recall'

export // 2026-11-07: 目录（实体表）。用户说的"我们的仓库"这种通用词靠向量是找不到的，
// 得有一张"名字 -> 别名"的表，检索前先查它。
const ENTITY_DIR = path.join(process.env.USERPROFILE || 'C:\\Users\\Administrator', '..', '..', 'AI_Workspace', 'entity-dir.json')
let entityCache = null

function loadEntityDir() {
    if (entityCache) return entityCache
    const p = 'E:\\AI_Workspace\\entity-dir.json'
    try {
        entityCache = JSON.parse(fs.readFileSync(p, 'utf8'))
    } catch { entityCache = [] }
    return entityCache
}

// 2026-11-07: 语义门控 —— 判断"这句话值不值得去记忆里查"。
// 做法：embed 用户消息，和 notes 向量库算最高余弦相似度。
// 阈值 0.48 是实测的（该查中位 0.502 / 不该查中位 0.422，重叠区取中间）。
const SEMANTIC_GATE_THRESHOLD = 0.30
const SEMANTIC_EMBED_URL = 'http://127.0.0.1:8021/v1/embeddings'
const SEMANTIC_VECTOR_DB = 'E:\\AI_Workspace\\notes-vectors.db'
let semanticVecCache = null

// 2026-11-07: 查 notes 向量库（notes-vectors.db），补 notes 段落进注入。
// 和 semanticGate 共用 embed 和向量缓存。
// 2026-11-08: 快速语义门控 —— 先问沙丁鱼"你在吗"(200ms)，忙就放弃。
// 慢的 embed 不阻塞消息提交（pre-step 是同步钩子，卡住就是用户等）。
// 2026-11-08: 查切块库（notes-chunks.db，120 字块）。
// 复用 searchNotesVectors 里已经算好的 query 向量（emb/qn），不重复 embed。
async function searchChunkVectors(emb, qn, k) {
    if (!chunkCache) {
        try {
            const { DatabaseSync } = await import('node:sqlite')
            const db = new DatabaseSync('E:\\AI_Workspace\\notes-chunks.db', { readOnly: true })
            const rows = db.prepare('SELECT text, heading, file, path, vec FROM chunks').all()
            const out = []
            for (const r of rows) {
                try {
                    const raw = (typeof r.vec === 'string') ? r.vec : Buffer.from(r.vec).toString('utf8')
                    out.push({ vec: JSON.parse(raw), heading: r.heading, text: r.text, file: r.file, path: r.path })
                } catch { /* skip */ }
            }
            chunkCache = out
            db.close()
        } catch { return [] }
    }
    if (!chunkCache || !chunkCache.length) return []
    const scored = []
    for (const c of chunkCache) {
        let dot = 0
        let vn = 0
        for (let i = 0; i < c.vec.length; i++) {
            dot += (emb[i] / qn) * c.vec[i]
            vn += c.vec[i] * c.vec[i]
        }
        scored.push({ score: dot / (Math.sqrt(vn) || 1), c })
    }
    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, k).filter((s) => s.score >= 0.30).map((s) => ({
        score: s.score,
        heading: String(s.c.heading || ''),
        body: String(s.c.text || '').slice(0, 300),
        file: String(s.c.file || ''),
        path: String(s.c.path || ''),
    }))
}

let chunkCache = null

async function semanticGateFast(text, c) {
    const q = String(text || '').trim()
    if (!q || q.length < 2) return null
    try {
        const t0 = Date.now()
        const health = await fetch('http://127.0.0.1:8021/health', { signal: AbortSignal.timeout(200) })
        if (!health.ok) return null
        if (Date.now() - t0 > 400) return null // 探活都慢，别指望 embed 快
        return await semanticGate(q, c)
    } catch { return null }
}

async function searchNotesVectors(text, k) {
    const q = String(text || '').trim()
    if (!q || q.length < 4) return []
    // 2026-11-15 三文鱼：语义向量库（AI_Workspace\notes 的旧笔记）是全局公共库，
    // 只有主窗口（7a8a2b18）可以用；其他会话一律跳过（否则就是跨窗口混记忆）。
    try {
        const sid = globalThis.__currentSessionId
        if (sid && !String(sid).includes('7a8a2b18')) {
            return []
        }
    } catch { /* 隔离失败不阻断 */ }
    const prefix = '为这个句子生成表示以用于检索相关文章：'
    const resp = await fetch(SEMANTIC_EMBED_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'probe', input: [prefix + q] }),
        signal: AbortSignal.timeout ? AbortSignal.timeout(1200) : undefined,
    })
    if (!resp.ok) return []
    const emb = (await resp.json()).data[0].embedding
    let qn = 0
    for (const v of emb) qn += v * v
    qn = Math.sqrt(qn) || 1
    // 懒加载向量 + 元数据（id -> 段落文本/文件）
    if (!notesMetaCache) {
        try {
            const { DatabaseSync } = await import('node:sqlite')
            const db = new DatabaseSync(SEMANTIC_VECTOR_DB, { readOnly: true })
            const rows = db.prepare('SELECT v.sec_id, v.vec, s.heading, s.body, s.file FROM vectors v JOIN sections s ON s.id = v.sec_id').all()
            const out = []
            for (const r of rows) {
                try {
                    const raw = (typeof r.vec === 'string') ? r.vec : Buffer.from(r.vec).toString('utf8')
                    out.push({ vec: JSON.parse(raw), heading: r.heading, body: r.body, file: r.file })
                } catch { /* skip */ }
            }
            notesMetaCache = out
            db.close()
        } catch { return [] }
    }
    const scored = []
    for (const n of notesMetaCache) {
        let dot = 0
        let vn = 0
        for (let i = 0; i < n.vec.length; i++) {
            dot += (emb[i] / qn) * n.vec[i]
            vn += n.vec[i] * n.vec[i]
        }
        scored.push({ score: dot / (Math.sqrt(vn) || 1), n })
    }
    scored.sort((a, b) => b.score - a.score)
    const minScore = 0.30
    // 2026-11-08: 同时查切块库（120 字块，12400 条）——冷门词（虎鼠这种）在原段落里
    // 会被长段落稀释，切块里更集中。失败不影响原段落结果。
    try {
        const chunkHits = await searchChunkVectors(emb, qn, k).catch(() => [])
        for (const h of chunkHits) scored.push({ score: h.score, n: { heading: h.heading, body: h.body, file: h.file, chunk: true } })
    } catch { /* 切块失败不影响 */ }
    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, k).filter((s) => s.score >= minScore).map((s) => ({
        source: '要点',
        snippet: String(s.n.heading || '') + '。' + String(s.n.body || '').slice(0, 300),
        path: 'E:\\AI_Workspace\\notes\\' + String(s.n.file || ''),
        score: s.score,
    }))
}

let notesMetaCache = null

async function semanticGate(text, c) {
    const q = String(text || '').trim()
    if (!q || q.length < 2) return false
    const threshold = typeof c.semanticThreshold === 'number' ? c.semanticThreshold : SEMANTIC_GATE_THRESHOLD
    // 1) embed（BGE 要前缀）
    const prefix = '为这个句子生成表示以用于检索相关文章：'
    const resp = await fetch(SEMANTIC_EMBED_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'probe', input: [prefix + q] }),
        signal: AbortSignal.timeout ? AbortSignal.timeout(1200) : undefined,
    })
    if (!resp.ok) return null
    const emb = (await resp.json()).data[0].embedding
    // 2) 向量库（懒加载 + 缓存）
    if (!semanticVecCache) {
        try {
            const { DatabaseSync } = await import('node:sqlite')
            const db = new DatabaseSync(SEMANTIC_VECTOR_DB, { readOnly: true })
            const rows = db.prepare('SELECT vec FROM vectors').all()
            const mat = []
            for (const r of rows) {
                try { mat.push(JSON.parse(r.vec)) } catch { /* skip */ }
            }
            semanticVecCache = mat
            db.close()
        } catch { return null }
    }
    if (!semanticVecCache || semanticVecCache.length === 0) return null
    // 3) 相似度（归一化后点积）
    let qn = 0
    for (const v of emb) qn += v * v
    qn = Math.sqrt(qn) || 1
    let best = 0
    for (const vec of semanticVecCache) {
        let dot = 0
        let vn = 0
        for (let i = 0; i < vec.length; i++) {
            dot += (emb[i] / qn) * vec[i]
            vn += vec[i] * vec[i]
        }
        const sim = dot / (Math.sqrt(vn) || 1)
        if (sim > best) best = sim
    }
    return best >= threshold
}

// 2026-11-17 语义检索（本地 notes 向量库）：按"意思"找旧记忆，不靠字面关键词。
// 依赖：沙丁鱼 embedding 服务（127.0.0.1:8021，bge 768维）+ notes-local-vectors.db。
// 数据库由 E:\AI_Workspace\textpick\notes_vectors.py 构建（notes 分节 embedding）。
let localVecCache = null // { rows: [{file,heading,text,vec}] }

async function loadLocalVectors(c) {
    if (localVecCache) return localVecCache
    const dbPath = cls(c && c.semanticLocalDb) || 'E:\\AI_Workspace\\notes-local-vectors.db'
    try {
        const fs = await import('node:fs')
        if (!fs.existsSync(dbPath)) return { rows: [] }
        const { DatabaseSync } = await import('node:sqlite')
        const db = new DatabaseSync(dbPath, { readOnly: true })
        const rows = db.prepare('SELECT file, heading, text, vec FROM sections').all()
        db.close()
        localVecCache = { rows, dbPath }
        return localVecCache
    } catch {
        return { rows: [] }
    }
}

function cls(v) {
    return typeof v === 'string' ? v : ''
}

function cosineN(a, b) {
    let dot = 0
    let na = 0
    let nb = 0
    const n = Math.min(a.length, b.length)
    for (let i = 0; i < n; i++) {
        dot += a[i] * b[i]
        na += a[i] * a[i]
        nb += b[i] * b[i]
    }
    return dot / (Math.sqrt(na) * Math.sqrt(nb) + 1e-9)
}

export async function searchLocalSemantic(userText, c) {
    const q = String(userText || '').trim()
    if (!q || q.length < 4) return []
    const cfg = c || {}
    const cache = await loadLocalVectors(cfg)
    if (!cache || !cache.rows || !cache.rows.length) return []
    // embed 查询
    let qvec = null
    try {
        const body = JSON.stringify({ model: 'probe', input: [q] })
        const resp = await fetch('http://127.0.0.1:8021/v1/embeddings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
            signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(2500) : undefined,
        })
        if (resp.ok) {
            const data = await resp.json()
            qvec = data && data.data && data.data[0] && data.data[0].embedding
        }
    } catch { /* 沙丁鱼不在 -> 没有语义，退回原逻辑 */ }
    if (!qvec || !qvec.length) return []
    const threshold = typeof cfg.semanticLocalThreshold === 'number' ? cfg.semanticLocalThreshold : 0.45
    const limit = typeof cfg.semanticLocalHits === 'number' ? cfg.semanticLocalHits : 3
    const top = []
    for (const row of cache.rows) {
        let vec
        try {
            vec = JSON.parse(row.vec)
        } catch {
            continue
        }
        if (!Array.isArray(vec) || vec.length !== qvec.length) continue
        const score = cosineN(qvec, vec)
        if (score >= threshold) top.push({ score, file: row.file, heading: row.heading, text: row.text })
    }
    top.sort((x, y) => y.score - x.score)
    return top.slice(0, limit).map((t) => ({
        path: t.file,
        snippet: String(t.heading || '').slice(0, 80) + ' :: ' + String(t.text || '').slice(0, 140),
        score: t.score,
        source: '语义',
        via: 'semantic:local',
    }))
}

export function matchEntities(text) {
    const dir = loadEntityDir()
    const out = []
    const t = String(text || '').toLowerCase()
    for (const e of dir) {
        for (const a of (e.aliases || [])) {
            if (a && t.includes(String(a).toLowerCase())) {
                out.push(e)
                break
            }
        }
    }
    return out
}

const DEFAULTS = {
    // On by default: a recall helper that ships switched off is one that never runs.
    enabled: true,
    // Observe and log what WOULD be injected, without steering anything.
    dryRun: false,
    // Total characters of the injected block.
    maxChars: 1200,
    maxArchiveHits: 8,
    maxNoteHits: 3,
    // A snippet is the cut around the match.
    // 2026-11-01: raised 220 -> 420. The injected block now carries the text itself (the model
    // is meant to answer from it, not go read the file), and 220 chars was often too short to
    // contain the actual conclusion.
    snippetChars: 420,
    // Fewer distinct keywords than this and the turn is treated as chit-chat.
    minKeywords: 2,
    minKeywordChars: 2,
    maxKeywords: 10,
    // Same session cannot be recalled twice inside this window (ms).
    semantic: { ...SEM_DEFAULTS },
    minIntervalMs: 20000,
    // Optional: an absolute directory of markdown notes to search alongside the archive.
    notesDir: '',
    // false = only this window's own notes folder (per-session isolation).
    // true  = search every session's notes folder, i.e. "remember everything, everywhere".
    crossSession: false,
}

// 2026-11-24 三文鱼：主窗口虽然能混全部记忆，但这些会话（DeepSeek App 导进来的外来会话）
// 的笔记不参与检索 —— 它是另一个世界的东西，不该和本机记忆混。
const RECALL_EXCLUDE_SIDS = ['b2620346']

// ============================================================
// 2026-11-24 新增两件提升命中率的东西（三文鱼要求，方案 1 + 2）：
//
//   1. expandKeywordsByEntity —— 查询扩展：用户说"散兵"，自动补上"流浪者"；
//      说"折叠线"，补上 triggerSurfaceTokens。靠 entity-map 里已有的别名表。
//   2. rrfFuse —— Reciprocal Rank Fusion：关键词、archive 语义、notes 向量
//      三路原本是"谁先到谁排前面"的拼接，改按排名融合（k=60 标准值），
//      避免某一路独占前排。
// ============================================================

// 把 query 里出现的实体别名扩展成同实体的所有叫法
function expandKeywordsByEntity(query, entities, existing) {
    if (!query || !Array.isArray(entities) || !entities.length) return []
    const q = String(query).toLowerCase()
    const extra = []
    for (const e of entities) {
        const names = [e.key, ...(e.aliases || [])].filter((x) => typeof x === 'string' && x)
        if (!names.length) continue
        const hitByName = names.some((n) => q.includes(n.toLowerCase()))
        const hitByKeyword = (existing || []).some((k) => names.some((n) => String(n).toLowerCase() === String(k).toLowerCase()))
        if (!hitByName && !hitByKeyword) continue
        for (const n of names) extra.push(n)
    }
    const seen = new Set((existing || []).map((k) => String(k).toLowerCase()))
    const out = []
    for (const n of extra) {
        const low = n.toLowerCase()
        if (low.length < 2 || seen.has(low)) continue
        seen.add(low)
        out.push(n)
    }
    return out.slice(0, 8)
}

// 懒加载 entity-map（带 aliases 的那份，不是 entity-dir）
let entityMapCache = null
function loadEntityMap(home, cfgFile) {
    const p = cfgFile || path.join(home, 'dsh-history-fold', 'entity-map.json')
    if (entityMapCache && entityMapCache.path === p) return entityMapCache.data
    let data = []
    try {
        const raw = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')
        const parsed = JSON.parse(raw)
        if (Array.isArray(parsed)) data = parsed
    } catch { data = [] }
    entityMapCache = { path: p, data }
    return data
}

// Reciprocal Rank Fusion：lists 是若干路各自排好序的结果数组
function rrfFuse(lists, opts = {}) {
    const k = Number(opts.k) || 60
    const maxPerList = Number(opts.maxPerList) || 20
    const byKey = new Map()
    lists.forEach((list, routeIdx) => {
        if (!Array.isArray(list)) return
        list.slice(0, maxPerList).forEach((h, idx) => {
            if (!h) return
            const key = String(h.path || h.source || h.file || idx)
            const score = 1 / (k + idx + 1)
            const prev = byKey.get(key)
            if (prev) {
                prev.score += score
                if (!prev.routes.includes(routeIdx)) prev.routes.push(routeIdx)
            } else {
                byKey.set(key, { hit: h, score, routes: [routeIdx] })
            }
        })
    })
    return [...byKey.values()]
        .sort((a, b) => b.score - a.score)
        .map((x) => Object.assign({}, x.hit, { _rrf: Math.round(x.score * 10000) / 10000, _routes: x.routes.length }))
}

// 2026-11-24：recall_memory 工具当初直接扫 archive 目录下所有 .jsonl，等于每个窗口
// 都能翻到别人的归档。这里按会话隔离：
//   - 主窗口（7a8a2b18）：全部，但排除 RECALL_EXCLUDE_SIDS
//   - 其他窗口：只给自己的 archive
//   - 拿不到 sid 时退回"全部"（宁可能用，也不静默失忆）
function allowArchiveFiles(files) {
    let sid = ''
    try { sid = String(globalThis.__currentSessionId || '') } catch { sid = '' }
    // 2026-12-01 三文鱼：主窗口全部、其他独立（原设计）。但原来这里拿不到 sid 就退回"全部"，
    // 结果非主窗口（如 wotb）一旦取不到 sid 也会跨窗口翻。改成：拿不到 sid 就什么都不给。
    if (!sid) return []
    const isMain = sid.includes('7a8a2b18')
    if (isMain) return files.filter((f) => !RECALL_EXCLUDE_SIDS.some((x) => String(f).includes(x)))
    const own = files.filter((f) => String(f).includes(sid))
    return own
}

// Function words carry no retrieval signal. Deliberately short list.
const STOP = new Set([
    'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'has', 'was', 'were', 'are', 'you',
    '你的', '我的', '我们', '你们', '他们', '这个', '那个', '什么', '怎么', '为什么', '可以', '是不',
    '就是', '还是', '但是', '因为', '所以', '如果', '已经', '现在', '时候', '一个', '不是', '没有',
    '这些', '那些', '一下', '有点', '感觉', '应该', '需要', '然后', '而且', '或者',
    // Question words: a turn made of questions retrieves nothing, and matching them pulled back
    // the "为什么为什么为什么…" spam verbatim (2026-10-18).
    '多少', '哪些', '是否', '能不能', '是不是', '怎么办', '为何', '怎样', '什么样', '好不好',
])

// Single characters that carry no retrieval signal on their own. STOP_GRAMS removed whole-word
// fragments ("为什" from "为什么"), but a 2-gram straddling a function word and a content word
// survived -- "那个新机子" yielded 个新 / 的新 / 个未, and those match almost any paragraph.
// Measured 2026-10-29 on 200 real turns: dropping 2-grams where more than half the characters are
// function characters moved note recall from 42% related to 51%.
//
// Deliberately conservative: "目的" keeps 目 as content, only all-function tokens vanish. A 2-gram
// with exactly one real character is dropped too, because it still matches far too much.
const STOP_CHARS = new Set(
    '的了是在我你他她它们个这那和与就都很太不没有会能要想说看帮请吗呢吧啊呀哦嗯什么怎为把被给让从到对着过还又再才只但而如果因所以之其此上下里外去来'.split(''),
)

// A token survives only when more than half its characters are content characters.
function hasEnoughContent(word) {
    if (!word) return false
    let content = 0
    for (const ch of word) if (!STOP_CHARS.has(ch)) content++
    return content * 2 > word.length
}

// A run that is one short pattern repeated over and over ("为什么为什么为什么…") carries no
// retrieval signal either, and its 2-char grams are pure noise. Measured 2026-10-18: exactly that
// text produced the keywords 为什/什么/么为 and returned the spam message itself.
export function isRepetitiveRun(run) {
    const s = String(run || '')
    for (let unit = 1; unit <= 4; unit++) {
        if (s.length < unit * 3) continue
        const pattern = s.slice(0, unit)
        let ok = true
        for (let i = 0; i + unit <= s.length; i += unit) {
            if (s.slice(i, i + unit) !== pattern) { ok = false; break }
        }
        if (ok) return true
    }
    return false
}

// Every substring of length >= 2 that appears inside a stopword. Cheap to build once, and it stops
// the CJK gram splitter from turning "为什么" into "为什" and "么是".
const STOP_GRAMS = (() => {
    const set = new Set()
    for (const w of STOP) {
        for (let i = 0; i + 2 <= w.length; i++) set.add(w.slice(i, i + 2))
    }
    return set
})()

// Meme captions ride along in the user's messages as `[表情: ...]`. Those words describe a
// picture, not the conversation, so they must never become search terms and an archive row that
// only contains them must never count as a hit. Measured 2026-10-18: a single "好" plus a meme
// produced the keywords 表情/室内/内实/实景/景背/背景 and pulled back three meme captions.
export function stripMemeText(text) {
    return String(text || '')
        .replace(/\[表情[:：][^\]]*\]/g, ' ')
        .replace(/\[emote[:：][^\]]*\]/gi, ' ')
}

export function extractKeywords(text, cfg = DEFAULTS) {
    const out = []
    const seen = new Set()
    // Every 2-gram that appears inside a stopword is junk too ("为什", "么是" from "为什么").
    const stopGrams = STOP_GRAMS
    const push = (w) => {
        const k = w.toLowerCase()
        if (k.length < cfg.minKeywordChars) return
        if (STOP.has(k)) return
        if (stopGrams.has(k)) return
        // Half-function shards ("个新", "子的") survive the two checks above but match almost any
        // paragraph in the notes; see hasEnoughContent() for the measurement.
        if (!hasEnoughContent(k)) return
        if (seen.has(k)) return
        seen.add(k)
        out.push(k)
    }
    const src = stripMemeText(text)
    // 2026-11-25: 英文词 4+ 字符 -> 3+ 字符。实测（20 题）top1 11->14、top3 15->18：
    //   "DDR 内存涨价" / "API key 在哪配" / "gba 游戏模拟器" 这类短英文词原来全被丢了。
    for (const m of src.matchAll(/[A-Za-z][A-Za-z0-9_.-]{2,}/g)) push(m[0])
    // Chinese has no spaces: a whole clause never matches, so use overlapping 2-char grams.
    for (const m of src.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
        const run = m[0]
        if (isRepetitiveRun(run)) continue
        if (run.length <= 4) { push(run); continue }
        // 2026-11-10: 2-gram alone shatters 3-char words ('沙丁鱼' -> '沙丁/丁鱼').
        // Emit 3-grams first (they can be whole words), then 2-grams as backstop.
        for (let i = 0; i + 3 <= run.length; i++) push(run.slice(i, i + 3))
        for (let i = 0; i + 2 <= run.length; i++) push(run.slice(i, i + 2))
    }
    return out.slice(0, cfg.maxKeywords)
}

function countHits(haystack, keyword) {
    if (!keyword) return 0
    let n = 0
    let i = haystack.indexOf(keyword)
    while (i !== -1 && n < 50) { n++; i = haystack.indexOf(keyword, i + keyword.length) }
    return n
}

export function snippetOf(line, keyword, chars = 220) {
    const text = String(line)
    const i = text.indexOf(keyword)
    const start = i <= 0 ? 0 : Math.max(0, i - Math.floor(chars / 3))
    const cut = text.slice(start, start + chars)
    return (start > 0 ? '...' : '') + cut + (start + chars < text.length ? '...' : '')
}

// Search one JSONL archive produced by the fold module: every line is one archived node.
export function searchArchive(file, keywords, cfg = DEFAULTS) {
    let raw
    try { raw = fs.readFileSync(file, 'utf8') } catch { return [] }
    const lines = raw.split('\n').filter(Boolean)
    const scored = []
    for (const line of lines) {
        let row
        try { row = JSON.parse(line) } catch { continue }
        const text = typeof row.text === 'string' ? row.text : ''
        if (!text) continue
        // Score against the text with meme captions removed, so a row that only carries a
        // caption cannot look like a hit. The snippet still comes from the original text.
        const lower = stripMemeText(text).toLowerCase()
        let score = 0
        let best = null
        let bestScore = 0
        for (const k of keywords) {
            const c = countHits(lower, k)
            if (c === 0) continue
            score += c
            if (c > bestScore) { bestScore = c; best = k }
        }
        if (score > 0) scored.push({ score, text, best, seq: row.seq })
    }
    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, cfg.maxArchiveHits).map((h) => ({
        source: path.basename(file) + '#seq' + (h.seq === undefined ? '?' : h.seq),
        path: file,
        keyword: h.best,
        // Kept so cross-file ranking can merge results from several archives without guessing.
        score: h.score,
        snippet: snippetOf(h.text.replace(/\s+/g, ' '), h.best, cfg.snippetChars),
    }))
}

// Search EVERY archive in a directory, not just the current session's.
//
// WHY THIS EXISTS
//   searchArchive() takes one file. On a machine with a single archive nobody noticed; on a
//   machine with 54 archives it means a fact stated in another session is unreachable through the
//   archive layer entirely. Measured on the sandbox's 54 archives: "之前那个报错是怎么解决的"
//   returns 0 hits from the current session's archive and 5 from the others.
//
// COST
//   Straight reading of every file is O(total MB) per turn. The cap below stops after
//   `maxArchiveHits * 4` candidates so a large history cannot stall a turn; if that ever proves
//   too slow, cache parsed lines by (file, mtime, size) exactly like noteCache does.
export function searchArchives(dir, keywords, cfg = DEFAULTS) {
    let names
    try {
        names = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
    } catch {
        return []
    }
    const want = cfg.maxArchiveHits || 4
    // Rank across files with BM25-style length normalisation.
    //
    // Earlier attempts failed for one reason: `score` is a raw keyword count, so a 3.4 MB archive
    // beats a 300 KB one for the same question purely because the term occurs more often in more
    // text. Asking each file for one candidate did not help -- that traded one bias for another.
    // The fix is to divide by the document's own size, which is what BM25's `b` term does:
    //
    //   norm = 1 - b + b * (dl / avgdl)     b = 0.75
    //   adj  = (score * (k1 + 1)) / (score + k1 * norm)     k1 = 1.2
    //
    // dl is the number of archived rows in that file -- the natural document length here.
    const k1 = 1.2
    const b = cfg.bm25b ?? 0.75
    const perFile = cfg.perFileHits || 3
    const raw = [] // { hit, dl }
    let totalLen = 0
    let used = 0
    for (const name of names) {
        try {
            const file = path.join(dir, name)
            const hits = searchArchive(file, keywords, { ...cfg, maxArchiveHits: perFile })
            if (!hits.length) continue
            let dl = 0
            try {
                dl = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length
            } catch {
                continue
            }
            used += 1
            totalLen += dl
            for (const h of hits) raw.push({ hit: h, dl })
        } catch {
            /* a broken archive must not take the whole recall down */
        }
    }
    if (!raw.length) return []
    const avgdl = totalLen / (used || 1) || 1

    const adj = raw.map(({ hit, dl }) => {
        const norm = 1 - b + b * (dl / avgdl)
        const s = hit.score || 0
        const denom = s + k1 * norm
        return { hit, score: denom > 0 ? (s * (k1 + 1)) / denom : 0 }
    })

    adj.sort((x, y) => y.score - x.score)
    return adj.slice(0, want).map((x) => ({ ...x.hit, bm25: Number(x.score.toFixed(3)) }))
}

// Notes are rewritten wholesale whenever the session log changes (every few minutes), so the same
// few megabytes get re-read and re-lowercased on every turn. Measured 2026-10-22: 3.6 MB / 52 files
// cost ~100 ms per turn, all of it spent on files that did not change. Key the parsed form on
// (file, mtime, size) and the steady-state cost drops to a stat per file.
const noteCache = new Map() // file -> { mtimeMs, size, lines, lowerAll }
function loadNote(file) {
    let st
    try { st = fs.statSync(file) } catch { return null }
    const hit = noteCache.get(file)
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit
    let raw
    try { raw = fs.readFileSync(file, 'utf8') } catch { return null }
    // stripMemeText only rewrites inline [表情: ...] markers and leaves newlines alone, so the
    // stripped body and the raw lines share line boundaries -- an offset in one maps to the other.
    const lowerAll = stripMemeText(raw).toLowerCase()
    const newlines = []
    for (let i = 0; i < lowerAll.length; i++) if (lowerAll.charCodeAt(i) === 10) newlines.push(i)
    const lines = raw.split('\n')
    // 章节标题（## …）单独存一份小写文本：标题就是"我当时怎么问的"，它命中关键词是极强的信号。
    // 一天笔记里正文可能提到某个词几十次，而标题只在讲那件事时才出现。
    const titlesLower = lines.filter((l) => /^\s{0,3}#{1,6}\s/.test(l)).join('\n').toLowerCase()
    const entry = { mtimeMs: st.mtimeMs, size: st.size, lines, lowerAll, newlines, titlesLower }
    noteCache.set(file, entry)
    return entry
}

// Which line contains this character offset of the lowercased body (binary search on newlines).
function lineAtOffset(note, offset) {
    const nl = note.newlines
    if (!nl.length) return 0
    let lo = 0
    let hi = nl.length - 1
    let idx = nl.length
    while (lo <= hi) {
        const mid = (lo + hi) >> 1
        if (nl[mid] >= offset) { idx = mid; hi = mid - 1 } else { lo = mid + 1 }
    }
    return idx
}

// The line that mentions the winning keyword most often (first on a tie) -- that is the line a
// reader wants quoted, not merely the first one that happens to contain it.
function densestLine(note, offsets) {
    const counts = new Map()
    for (const off of offsets) {
        const idx = lineAtOffset(note, off)
        counts.set(idx, (counts.get(idx) || 0) + 1)
    }
    let bestIdx = -1
    let bestN = 0
    for (const [idx, n] of counts) {
        if (n > bestN || (n === bestN && bestIdx >= 0 && idx < bestIdx)) { bestN = n; bestIdx = idx }
    }
    return bestIdx >= 0 ? (note.lines[bestIdx] || '') : ''
}

// Exposed for tests: a cache that silently grows or never invalidates is worse than no cache.
export function noteCacheSize() { return noteCache.size }
export function noteCacheClear() { noteCache.clear() }

// Notes live per session: <base>/<sid>. A missing folder just means "not mined yet", and notes
// written before the split are still in the root, so fall back to it.
// The two sides spell the id differently -- the session header says "session-<uuid>" while the
// miner names the folder "<uuid>" -- so both are normalised here. Without this the lookup missed
// every time and silently fell back to the shared root (found by review 2026-10-22).
export function shortSessionId(sid) {
    return String(sid || '').replace(/^session-/, '').replace(/[^A-Za-z0-9._-]/g, '_')
}

export function ownNotesDir(base, sid) {
    if (!base) return ''
    const own = shortSessionId(sid)
    if (!own) return base
    const dir = path.join(base, own)
    try { if (fs.statSync(dir).isDirectory()) return dir } catch { /* not mined yet */ }
    return base
}

function listNoteFiles(dir, recursive) {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return [] }
    const files = []
    for (const e of entries) {
        if (e.isFile() && e.name.toLowerCase().endsWith('.md')) { files.push({ file: path.join(dir, e.name), source: e.name }); continue }
        if (recursive && e.isDirectory()) {
            let sub
            try { sub = fs.readdirSync(path.join(dir, e.name), { withFileTypes: true }) } catch { continue }
            for (const f of sub) {
                if (!f.isFile() || !f.name.toLowerCase().endsWith('.md')) continue
                files.push({ file: path.join(dir, e.name, f.name), source: e.name + '/' + f.name })
            }
        }
    }
    return files
}

// Search plain markdown notes: one snippet per file, the best matching line wins.
// cfg.recursive also walks one level of session folders (used by the explicit recall_memory tool).
export function searchNotes(dir, keywords, cfg = DEFAULTS) {
    const candidates = listNoteFiles(dir, !!cfg.recursive)
    if (!candidates.length) return []
    const seen = new Set()
    // 第一遍：收集每个文件的关键词命中位置，顺便统计 df（关键词出现在多少个文件里）。
    // 旧实现直接按"命中次数"排序，于是 `的卡`/`个学` 这种碎片在长文件里出现几十次就让长文件通吃；
    // 2026-10-28 实测：那种打分下真实 20 题 top1 只有 2/20，而同样语料改成 TF-IDF 后是 9/20。
    const rows = []
    const df = new Map()
    for (const { file, source } of candidates) {
        seen.add(file)
        const note = loadNote(file)
        if (!note) continue
        const { lowerAll } = note
        // Count occurrences straight in the lowercased body instead of lowercasing every line per
        // keyword: 52 files x ~2000 lines x 5 keywords was the remaining ~25 ms per turn.
        const hits = new Map()
        for (const k of keywords) {
            const offsets = []
            let i = lowerAll.indexOf(k)
            while (i !== -1 && offsets.length < 50) { offsets.push(i); i = lowerAll.indexOf(k, i + k.length) }
            if (!offsets.length) continue
            hits.set(k, offsets)
            df.set(k, (df.get(k) || 0) + 1)
        }
        if (!hits.size) continue
        rows.push({ file, source, note, hits })
    }
    // Drop cached files that disappeared, so a pruned notes dir cannot pin memory forever.
    if (noteCache.size > seen.size) {
        for (const key of noteCache.keys()) if (!seen.has(key)) noteCache.delete(key)
    }
    const N = rows.length || 1
    const scored = []
    for (const { file, source, note, hits } of rows) {
        let score = 0
        let best = null
        let bestWeight = -1
        for (const [k, offsets] of hits) {
            // 1+log 抑制"同一个词出现几十次"的刷分；idf 让稀有名（瓦特/00381）压过常见碎片；
            // 标题命中再乘一个权重 —— 这三条都是评测里验证过方向的。
            const idf = Math.log((N + 1) / ((df.get(k) || 0) + 1)) + 1
            const inTitle = note.titlesLower && note.titlesLower.includes(k)
            // ignoreCounts: 完全忽略"出现几次"（纯 idf）。碎片词靠出现次数刷分是主要噪声来源，
            // 实测把它关掉比 1+log(n) 更好或持平。
            const tf = cfg.ignoreCounts ? 1 : 1 + Math.log(offsets.length)
            const w = tf * idf * (inTitle ? (cfg.titleWeight ?? 2) : 1)
            score += w
            if (w > bestWeight) { bestWeight = w; best = { keyword: k, offsets } }
        }
        const line = densestLine(note, best.offsets)
        if (!line) continue
        scored.push({
            score,
            source,
            path: file,
            keyword: best.keyword,
            snippet: snippetOf(line.trim(), best.keyword, cfg.snippetChars),
        })
    }
    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, cfg.maxNoteHits)
}

// ---------------------------------------------------------------- inverted index (2026-11-26)
// 工具用：先查倒排索引得到候选文件（跳过无关文件），再交给 searchNotes 精排。
// 索引文件由 tools 里的 build-inverted 脚本生成；不存在时退化为全量 searchNotes。
let _idxCache = null
function loadInvertedIndex(home) {
    if (_idxCache) return _idxCache
    const p = path.join(home, 'history-fold', 'inverted-index.json')
    try {
        _idxCache = JSON.parse(fs.readFileSync(p, 'utf8'))
    } catch { _idxCache = null }
    return _idxCache
}

export function searchNotesWithIndex(dir, keywords, cfg = DEFAULTS) {
    // 2026-11-27: 索引方案实测无提速，保留此名做转发（避免外部引用断裂）
    return searchNotes(dir, keywords, cfg)
}

// ---------------------------------------------------------------- explicit search tool
// Until now the model could only be fed: the hook decided what to inject. This tool gives the
// decision back to the model -- when a question is about something that happened earlier, it can
// ask instead of hoping the next injection lands.
export function buildRecallTool(services) {
    return {
        name: 'recall_memory',
        description: 'Search this session\'s folded history (the archive) for passages relevant to '
            + 'a query. Use it when the user asks about something discussed earlier, or when you '
            + 'suspect an old decision matters. Returns excerpts with the path of the source file, '
            + 'so details can be read verbatim afterwards.',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'What to look for, in natural language or keywords.' },
                limit: { type: 'integer', description: 'How many excerpts to return (1-8, default 4).' },
            },
            required: ['query'],
            additionalProperties: false,
        },
        // The host refuses a tool without an output contract ("must declare output { schema,
        // render, presentationMeta? }" -- sandbox, 2026-10-18 10:42:38).
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                // required belongs at the object level; inside a property it is rejected with
                // "schema.properties.ok.required is not supported on type boolean" (10:44:21).
                required: ['ok', 'text'],
                properties: {
                    ok: { type: 'boolean' },
                    route: { type: 'string' },
                    hits: { type: 'number' },
                    text: { type: 'string' },
                },
            },
            render: (_args, value) => [{ type: 'text', text: String((value && value.text) || '') }],
        },
        async execute(args) {
            const query = String((args && args.query) || '').trim()
            const limit = Math.max(1, Math.min(8, Number((args && args.limit) || 4)))
            if (!query) return { ok: false, error: 'query is required' }

            const conf = services.readConfig()
            const rel = typeof conf.archiveDir === 'string' ? conf.archiveDir : 'history-fold/archive'
            const archiveDir = path.isAbsolute(rel) ? rel : path.join(services.home(), rel)
            const c = { ...DEFAULTS, ...(conf.recall || {}) }

            const hits = []
            let route = 'gram'
            // 2026-11-26: 工具也搜 notes（之前只搜 archive，笔记里的信息找不到）。
            // 顺序：先 notes（概括性好、命中率高），再 archive（原文兜底）。
            const notesDir = path.isAbsolute(c.notesDir)
                ? c.notesDir
                : path.join(services.home(), String(c.notesDir || 'history-fold/notes'))
            try {
                const baseKws = extractKeywords(query, c)
                // 2026-11-27: 用 searchNotes（带 noteCache，二次查询 8-15ms）。
                // 曾试 searchNotesWithIndex（倒排索引），实测没有提速且多占 22MB，已删。
                const noteHits = searchNotes(notesDir, baseKws, { ...c, recursive: true, maxNoteHits: limit })
                if (noteHits && noteHits.length) {
                    for (const h of noteHits) hits.push(h)
                    route = 'notes'
                }
            } catch { /* fall through */ }
            // notes 不够再补 archive（原文）
            if (hits.length < limit) {
                try {
                    const files = allowArchiveFiles(fs.readdirSync(archiveDir).filter((f) => f.endsWith('.jsonl')))
                    for (const f of files.slice(0, 5)) {
                        const r = await semanticSearch(path.join(archiveDir, f), query, { ...SEM_DEFAULTS, ...(c.semantic || {}), topK: limit,
                            // The model asked explicitly, so show lower-confidence rows too: the hook's
                            // 0.50 threshold is for unasked injections, not for a deliberate search.
                            minScore: 0.35, minMargin: 0 })
                        if (r && r.hits && r.hits.length) { hits.push(...r.hits); if (route === 'gram') route = 'semantic' }
                    }
                } catch { /* fall through */ }
            }

            if (!hits.length) {
                const keywords = extractKeywords(query, c)
                // 2026-11-24：工具这边也做实体别名扩展，跟自动注入保持一致
                try {
                    const ents = loadEntityMap(services.home(), c.entityMapFile)
                    const extraKw = expandKeywordsByEntity(query, ents, keywords)
                    if (extraKw.length) keywords.push(...extraKw)
                } catch { /* ignore */ }
                route = 'gram'
                try {
                    const files = allowArchiveFiles(fs.readdirSync(archiveDir).filter((f) => f.endsWith('.jsonl')))
                    for (const f of files.slice(0, 5)) {
                        hits.push(...searchArchive(path.join(archiveDir, f), keywords, { ...c, maxArchiveHits: limit }))
                    }
                } catch { /* nothing */ }
            }
            try {
                services.log({ mark: 'recall-tool', route, query: query.slice(0, 80), hits: hits.length })
            } catch { /* logging is optional */ }

            if (!hits.length) return { ok: true, route, hits: 0, text: 'No matching passage in the archived history for: ' + query }
            const text = hits.slice(0, limit).map((h) => '- [' + h.source + '] ' + h.snippet + '\n  path: ' + h.path).join('\n')
            return { ok: true, route, hits: hits.length, text }
        },
    }
}

export function registerRecallTool(ctx, services) {
    if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') return false
    const def = buildRecallTool(services)
    let d
    if (typeof ctx.tools.defineTool === 'function') d = ctx.tools.defineTool(def)
    else d = def
    ctx.tools.register(d)
    return true
}

export function formatBlock(hits, cfg = DEFAULTS) {
    if (!hits.length) return ''
    // 2026-11-01: switch from "pointer" to "answer". Measured: only 41% of injections were
    // actually used (130/314) -- the old block gave a path plus a 200-char fragment, so the
    // model had to go read the file to get anything usable. Now the block carries the text
    // itself; the path stays on the last line as provenance.
    const head = '[记忆] 以下是历史笔记（不是本次对话内容，可用于回答）'
    // Budget: the caller's maxChars wins when it is tighter; otherwise the default.
    // Raised from 600 to 1400 because every entry now carries real content, not a one-liner.
    const cap = Math.min(cfg.maxChars || 2500, cfg.compactMaxChars || 2500)
    let out = head
    let n = 0
    for (const h of hits) {
        const body = String(h.snippet || '').replace(/\s+/g, ' ').trim()
        if (!body) continue
        const item = '\n· ' + body + '\n  └ ' + String(h.path || '').slice(-70)
        if (out.length + item.length > cap) break
        out += item
        n++
    }
    return n === 0 ? '' : out
}

// The last human-authored message on the visible surface.
export function lastUserText(session) {
    const events = session && Array.isArray(session.events) ? session.events : []
    const nodes = session && session.surface && Array.isArray(session.surface.nodes) ? session.surface.nodes : null
    const seqs = nodes || events.map((e) => e.seq)
    for (let i = seqs.length - 1; i >= 0; i--) {
        const seq = seqs[i]
        const ev = events[seq] || events.find((e) => e.seq === seq)
        if (!ev || ev.type !== 'user/message') continue
        const data = ev.data || {}
        const src = data.source && data.source.kind
        if (src && src !== 'user') continue
        const text = textOf(data)
        if (text) return text
    }
    return ''
}

// Pull text out of whatever shape this build used. Tolerant on purpose: returning "" here looks
// exactly like "the plugin is broken", which is the failure mode this module exists to remove.
export function textOf(data) {
    if (!data || typeof data !== 'object') return ''
    for (const h of [data, data.message, data.payload]) {
        if (!h || typeof h !== 'object') continue
        if (typeof h.text === 'string' && h.text.trim()) return h.text
        if (typeof h.content === 'string' && h.content.trim()) return h.content
        if (Array.isArray(h.content)) {
            const parts = h.content.filter((c) => c && c.type === 'text' && typeof c.text === 'string')
            if (parts.length) return parts.map((c) => c.text).join('\n')
        }
    }
    return ''
}

// How much of this turn's vocabulary is already present in the recent conversation?
//
// 结果-20261027.md's closing suggestion: "要不要查" depends on whether the turn is continuing the
// current topic or introducing a new one. High coverage = the words are already on screen, so the
// current context answers it; low coverage = new subject, and that is when old notes are worth
// looking up. This computes coverage from the last `turns` surface nodes.
//
// It is deliberately a ratio over *distinct* keywords, not a count: one long question and one short
// question both produce a bounded set, and repeated mentions of the same word must not inflate it.
export function contextCoverage(session, keywords, cfg = DEFAULTS) {
    try {
        if (!Array.isArray(keywords) || !keywords.length) return null
        const events = session && Array.isArray(session.events) ? session.events : []
        const nodes = session && session.surface && Array.isArray(session.surface.nodes) ? session.surface.nodes : null
        if (!events.length) return null
        const seqs = (nodes || events.map((e) => e.seq)).slice(-(cfg.coverageTurns || 8))
        const recentKws = new Set()
        for (const seq of seqs) {
            const ev = events[seq] || events.find((e) => e.seq === seq)
            if (!ev) continue
            const text = textOf(ev.data || {})
            if (!text) continue
            for (const k of extractKeywords(text, { ...cfg, maxKeywords: 40 })) recentKws.add(k)
        }
        if (!recentKws.size) return 0
        let hit = 0
        for (const k of keywords) if (recentKws.has(k)) hit++
        return hit / keywords.length
    } catch {
        return null
    }
}

// One-line shape signature of the visible tail, used ONLY in a skip log line, so that
// "skipped" and "broken" never look the same in the log.
export function surfaceSignature(session) {
    try {
        const events = session && Array.isArray(session.events) ? session.events : []
        const nodes = session && session.surface && Array.isArray(session.surface.nodes) ? session.surface.nodes : null
        const seqs = (nodes || events.map((e) => e.seq)).slice(-3)
        return seqs.map((seq) => {
            const ev = events[seq] || events.find((e) => e.seq === seq)
            if (!ev) return 'seq' + seq + ':missing'
            const d = ev.data || {}
            const kinds = Array.isArray(d.content) ? d.content.map((c) => (c && c.type) || '?').join('+') : typeof d.text
            return (ev.type || '?') + '/' + ((d.source && d.source.kind) || '-') + '/' + kinds
        }).join(' | ')
    } catch {
        return 'unreadable'
    }
}

export function register(ctx, services) {
    const state = new Map() // sid -> last recall timestamp
    // sid -> Map(notePath -> lastInjectedAt). Short-lived on purpose: see the dedup block below.
    const injectedPaths = new Map()

    // Feedback loop (2026-10-30). Every recall already logs "question -> which notes", which is the
    // training shape we cannot synthesise (see HF-23/26: mined paraphrases were unusable). What was
    // missing is whether the recall actually helped. There is no explicit signal, so infer one:
    // if the NEXT user turn reuses words from the recalled notes, that recall probably landed; if
    // the next turn is about something else, it probably did not.
    //
    // This is a weak label and is logged only -- nothing reads it back yet. It exists so that after
    // a few weeks there is a real-distribution dataset of (question, recalled notes, kept-or-not).
    const pendingFeedback = new Map() // sid -> { q, keywords, paths, ts }
    const FEEDBACK_TTL_MS = 30 * 60 * 1000 // a turn 30 min later is not feedback on this recall

    const handler = async (payload, next) => {
        try {
            const conf = services.readConfig()
            const c = { ...DEFAULTS, ...(conf.recall || {}) }
            if (conf.enabled === false) return next()
            if (!c.enabled) return next()
            const step = payload && payload.step
            if (step !== undefined && step !== 1) return next()

            const agent = payload && payload.agent
            const session = agent && agent.session
            if (!session) return next()

            const sid = (session.header && session.header.id) || 'unknown'
            const now = Date.now()
            if (now - (state.get(sid) || 0) < c.minIntervalMs) return next()

            // Prefer the messages claimed for THIS step. At agent/pre-step the current user
            // message is still in the inbox, not yet in session.events, so lastUserText() returns
            // the PREVIOUS turn's words (measured 2026-10-26: events=6, no user/message,
            // userTextLen=0 on a fresh session). Recalling from the previous turn is always one
            // step behind; the claimed batch is what I am answering right now.
            const claimedText = (() => {
                const msgs = payload && Array.isArray(payload.messages) ? payload.messages : []
                for (let i = msgs.length - 1; i >= 0; i--) {
                    const m = msgs[i]
                    if (!m || m.role !== 'user') continue
                    const kind = m.source && m.source.kind
                    if (kind && kind !== 'user') continue
                    const t = textOf(m.data || m)
                    if (t && t.trim()) return t
                }
                return ''
            })()
            const userText = claimedText || lastUserText(session)
            const keywords = extractKeywords(userText, c)
            // 2026-11-24 三文鱼（方案 2）：实体别名扩展。
            // 用户说"散兵"时把"流浪者"也带上，说"折叠线"时把 triggerSurfaceTokens 带上，
            // 让 searchNotes 能命中用了别名的那些笔记。失败不影响主流程。
            try {
                const ents = loadEntityMap(services.home(), c.entityMapFile)
                const extraKw = expandKeywordsByEntity(userText, ents, keywords)
                if (extraKw.length) {
                    keywords.push(...extraKw)
                    services.log({ mark: 'recall-expand', sid, added: extraKw.slice(0, 6) })
                }
            } catch { /* 扩展失败就按原关键词搜 */ }

            // Close the loop on the PREVIOUS turn's recall before deciding about this one.
            // Overlap between this turn's keywords and the recalled notes' keywords is the weak
            // "was it useful" signal. Logged only.
            try {
                const prev = pendingFeedback.get(sid)
                if (prev) {
                    pendingFeedback.delete(sid)
                    if (now - prev.ts <= FEEDBACK_TTL_MS && prev.keywords.length) {
                        const curSet = new Set(keywords)
                        let used = 0
                        for (const k of prev.keywords) if (curSet.has(k)) used++
                        services.log({
                            mark: 'recall-feedback',
                            sid,
                            // did the next turn stay on the recalled topic?
                            kept: used > 0,
                            used,
                            of: prev.keywords.length,
                            ratio: Number((used / prev.keywords.length).toFixed(3)),
                            // the question that triggered the recall, and the one that followed
                            q: String(prev.q || '').slice(0, 50),
                            nextQ: String(userText || '').slice(0, 50),
                            paths: prev.paths,
                        })
                    }
                }
            } catch { /* feedback is best-effort, never break recall */ }

            // "Recall intent": the human is explicitly asking me to remember something. Under
            // `recall.strict` this is the one case where the broad keyword path is allowed, because
            // answering "what script did we write before" IS a retrieval request. Everything else
            // under strict must be located precisely or not at all.
            // 2026-11-17 三文鱼："先去解决你的记忆好不好"——他明确要"记忆"有用。
            // 原来只认"之前/上次/回忆"这类字眼，用户说"记得…/忘了…/记忆"反而不触发。
            const RECALL_INTENT = /之前|上次|以前|我们做过|做过什么|还记得|回忆|那个脚本|上次那个|前面说|记忆|记得|忘了|想起|想一想|记住/
            const recallIntent = c.intentAllowsBroad !== false && RECALL_INTENT.test(userText)
            // The intent words themselves are noise as search terms ("帮我/回忆/之前" matched every
            // old entry). Drop them from the keyword list so the nouns carry the search.
            if (recallIntent) {
                const intentText = '之前上次以前我们做过做过什么还记得回忆那个脚本上次那个前面说'
                const kept = keywords.filter((k) => !intentText.includes(k))
                if (kept.length) keywords.splice(0, keywords.length, ...kept)
            }
            // 放宽 strict 之后（2026-10-27）不能让所有问句都进 fallback：实测「要怎么问呢」
            // 这种元问题也召回了 4 条旧账，全是噪声（问句只有 5 个字，切出「怎么/么问」这种碎片）。
            // 所以 fallback 需要一道门槛：明确要翻旧账（回忆意图），或者问句本身足够具体。
            const userLen = String(userText || '').trim().length
            // 2026-10-28：在"字数+关键词"这道硬门槛之上，再挂一个小分类器复核。
            // 它不是替代规则，而是过滤规则的误触发：实测规则在真实对话上误报 20.4%
            // （73/358），加这层后降到 14.5%（52/358），而正例放行零损失（23/42），
            // 真题 7/20 也零损失。模型缺失时静默跳过，规则照旧。
            // 注意：明确回忆意图（"之前那个脚本…"）不交给模型否决 —— 人已经说清楚了。
            // 2026-11-07: "所有格 + 名词" 也算回忆意图。
            // 实测跳过 413 次全是 no-identifier，其中很多是「我们的仓库/我的脚本/那个项目」
            // 这类——名词本身通用（不算标识符），但带所有格就是在指"我有的东西"，
            // 必须去记忆里找。这正是用户说的"联想"的最小实现。
            const possessiveIntent = /(我们|咱们|我|你).{0,4}(的)?/.test(userText) &&
                /(仓库|项目|脚本|插件|工具|服务器|机器|电脑|文件|配置|笔记|记忆|卡|模型|服务|模组|存档|整合包)/.test(userText)
            const basicGate = (keywords.length >= (c.fallbackMinKeywords || 2) || possessiveIntent) &&
                userLen >= (c.fallbackMinChars || 12)
            let gateAllows = true
            // c.gate === false 显式关掉分类器复核。单元测试必须用它：测试要测的是决策逻辑，
            // 不该随 ``model/gate-model.json`` 的内容变化而变（0.8.0 的 CI 就是这样在 Linux 上
            // 挂了一个测试——本地模型加载成功、CI 上的判断不同，而模型只是数据）。
            if (basicGate && !recallIntent && c.gate !== false) {
                // Context coverage (opt-in, default off). 结果-20261027.md's closing idea: a turn
                // that continues the current topic is already answered by what is on screen, so it
                // does not need old notes; a turn that introduces new words is when recall pays.
                // Measured shapes: continuing topic -> 1.00, new topic -> 0.00.
                //
                // It only ever RELAXES the threshold (when coverage is low), never tightens it:
                // tightening would mute real questions, and the gate's false-positive rate is the
                // thing we are trying to cut, not the false-negative side.
                let effThreshold = typeof c.gateThreshold === 'number' ? c.gateThreshold : 0.50
                if (c.coverageRelax !== false && typeof c.coverageRelax === 'number' && c.coverageRelax > 0) {
                    const cov = contextCoverage(session, keywords, c)
                    if (cov !== null && cov < (c.coverageLow ?? 0.3)) {
                        effThreshold = Math.max(0.1, effThreshold - c.coverageRelax)
                    }
                }
                try {
                    const gate = makeGate({
                        threshold: effThreshold,
                        // 不传 modelFile 时 gate.js 会按自身目录找 ../model/gate-model.json
                        ...(typeof c.gateModel === 'string' && c.gateModel ? { modelFile: c.gateModel } : {}),
                    })
                    if (gate.available) gateAllows = gate.allow(userText)
                } catch { gateAllows = true }
            }
            // 2026-11-07: 语义门控。机械的关键词门控只放行 16%，
            // 而"我们的仓库"这种句子语义上是该查的。改成：把用户消息 embed，
            // 和 notes 向量库比最高相似度，够了就放行。实测 200 题：16% -> 69%，
            // 不该查的（闲聊）仍有 5% 误触发，可接受。
            // 2026-11-08: 语义门控不能阻塞消息提交（实测沙丁鱼 4s 时消息卡 8-9 秒）。
            // 门控只用规则+目录（毫秒级），语义判断只在沙丁鱼"明显空闲"时才尝试，
            // 超时 700ms 就放弃 —— 宁可漏一次，也不卡用户。
            let semanticAllows = null
            if ((basicGate || possessiveIntent) && c.semanticGate !== false) {
                try {
                    semanticAllows = await semanticGateFast(userText, c)
                } catch { semanticAllows = null }
            }
            // 2026-11-08: 短词（2-6 字，像一个具体名词："虎鼠"/"wotb"）直接放行。
            // 实测"虎鼠"跟库的相似度只有 0.39-0.48，被语义阈值 0.48 误杀——
            // 但短词恰恰是最该查的（问的就是一个具体东西）。短词不靠语义，直接查。
            // 注意：消息常带 [表情: …]，必须先剥掉再判长度，否则"虎鼠"会被算成 20+ 字。
            const bare = stripMemeText(String(userText || '')).replace(/\s+/g, ' ').trim()
            const shortTerm = bare.length >= 2 && bare.length <= 6 && /^[\u4e00-\u9fffA-Za-z0-9 _-]+$/.test(bare)
            const canFallback = recallIntent || shortTerm || (semanticAllows === null ? (basicGate && gateAllows) : (basicGate && semanticAllows))
            const hits = []
            const rel = typeof conf.archiveDir === 'string' ? conf.archiveDir : 'history-fold/archive'
            const archiveDir = path.isAbsolute(rel) ? rel : path.join(services.home(), rel)

            // Precise layer first (2026-10-25): a curated entity table, then rare identifiers.
            // It runs BEFORE the short-message gate on purpose: "肉鸽游戏" is four characters and
            // used to be skipped for being short, even though it names a real topic. The gate
            // exists to stop chit-chat, not to block a lookup that already knows what it wants.
            // `recall.strict: true` means: if this layer finds nothing, inject nothing at all
            // instead of falling back to the gram matcher.
            let rareHit = false
            try {
                const rare = await import('./rare.js')
                // notesDir lives under `recall` in the live config, but older installs put it at the
                // top level, and `notes.dir` is the mining destination. Accept all three: reading
                // only the top-level key left this whole layer dead and strict silently inert
                // (found live 2026-10-27: route stayed "gram" with strict=true).
                const relNotes = c.notesDir || conf.notesDir || (conf.notes && conf.notes.dir) || ''
                const notesRoot = relNotes
                    ? (path.isAbsolute(relNotes) ? relNotes : path.join(services.home(), relNotes))
                    : ''
                if (notesRoot) {
                    const manualMap = c.entityMapFile || path.join(services.home(), 'dsh-history-fold', 'entity-map.json')
                    const autoMap = c.entityMapAutoFile || path.join(services.home(), 'dsh-history-fold', 'entity-map.auto.json')
                    // Rebuild the AUTO table when it is missing or older than autoMapMinutes.
                    // It is generated from the notes themselves, so "the map goes stale" is not a
                    // job for the human -- the headings that name a topic are the user's own words.
                    try {
                        let stale = true
                        try {
                            const st = fs.statSync(autoMap)
                            stale = Date.now() - st.mtimeMs > (c.autoMapMinutes || 30) * 60000
                        } catch { stale = true }
                        if (stale) {
                            // The table may be broader than the live rare-term scan: a table hit is
                            // exact by construction, while the scan has to stay narrow.
                            const built = rare.rebuildAutoMap(notesRoot, autoMap, { maxDf: c.autoMapMaxDf || 4, limit: c.autoMapLimit || 600 })
                            services.log({ mark: 'recall-auto-map', written: built.written, terms: built.terms, reason: built.reason })
                        }
                    } catch (err) {
                        services.log({ mark: 'recall-auto-map-error', error: String((err && err.message) || err) })
                    }
                    const found = rare.searchRare(notesRoot, userText, {
                        maxHits: c.maxArchiveHits || 2,
                        maxDf: c.rareMaxDf || 2,
                        mapFiles: [manualMap, autoMap],
                    })
                    if (found.hits && found.hits.length) {
                        rareHit = true
                        hits.push(...found.hits.map((h) => ({
                            path: h.file, snippet: h.title, score: h.score, source: h.via === 'map' ? '实体表' : '稀有词', via: 'rare:' + h.via,
                        })))
                        services.log({ mark: 'recall-rare-hit', sid, via: found.reason, hits: found.hits.length, chars: userText.length })
                    } else if (c.strict && !recallIntent) {
                        // 2026-11-17 语义层（三文鱼："现在这种程度根本没法用"）：
                        // 普通聊天（"模型放哪/上次那个"）没有稀有词，但语义上该查笔记。
                        // 用本地 notes 向量库 + 沙丁鱼 embedding 按意思找。
                        let semHit = false
                        if (c.semanticLocal !== false) {
                            try {
                                const sem = await searchLocalSemantic(userText, c)
                                if (sem && sem.length) {
                                    semHit = true
                                    hits.push(...sem)
                                    services.log({ mark: 'recall-semantic-hit', sid, hits: sem.length, top: sem[0] && sem[0].score })
                                }
                            } catch (err) {
                                services.log({ mark: 'recall-semantic-error', sid, error: String((err && err.message) || err) })
                            }
                        }
                        if (!semHit && (c.fallback === false || !canFallback)) {
                            services.log({ mark: 'recall-skip', sid, reason: (c.fallback === false ? 'strict-no-rare:' : 'fallback-gate:') + found.reason, q: String(userText || '').slice(0, 60) })
                            return next()
                        }
                        if (!semHit) {
                            services.log({ mark: 'recall-fallback', sid, from: 'no-rare:' + found.reason })
                        }
                    }
                }
                // Strict means strict even when the notes root could not be resolved: otherwise a
                // misconfigured path silently turns the whole feature back on. A message that
                // ASKS me to remember ("之前那个脚本是什么") is the one case where the broad path
                // is what the user actually asked for, so it is allowed through.
                if (!rareHit && c.strict && !recallIntent) {
                    if (c.fallback === false || !canFallback) {
                        services.log({ mark: 'recall-skip', sid, reason: (c.fallback === false ? 'strict-no-rare:' : 'fallback-gate:') + (notesRoot ? 'no-hit' : 'no-notes-root'), q: String(userText || '').slice(0, 60) })
                        return next()
                    }
                    services.log({ mark: 'recall-fallback', sid, from: notesRoot ? 'no-rare-hit' : 'no-notes-root' })
                }
            } catch (err) {
                services.log({ mark: 'recall-rare-error', sid, error: String((err && err.message) || err) })
            }

            // The keyword gate exists to stop chit-chat injections, not to stop semantic search:
            // embeddings take the whole sentence, so a sentence with few extractable keywords can
            // still be perfectly searchable. Short messages are only skipped when the precise
            // layer above found nothing.
            const clean = stripMemeText(userText).replace(/\s+/g, ' ').trim()
            const tooShort = clean.length < 12
            // 2026-11-08: 2-6 字的短词（"虎鼠"/"wotb"）不是闲聊——问的就是一个具体东西。
            // 之前这里把"虎鼠"拦在 notes 检索之前（too-short-and-too-few-keywords），
            // 导致语义检索根本没机会跑。短词放行，交给下面的 notes/切块检索。
            const shortNoun = clean.length >= 2 && clean.length <= 6 && /^[\u4e00-\u9fffA-Za-z0-9 _-]+$/.test(clean)
            if (!rareHit && !shortNoun && keywords.length < c.minKeywords && tooShort) {
                // A silent skip here is indistinguishable from a broken plugin, so say why.
                services.log({
                    mark: 'recall-skip',
                    sid,
                    reason: 'too-short-and-too-few-keywords',
                    need: c.minKeywords,
                    got: keywords.length,
                    chars: clean.length,
                    q: String(userText || '').slice(0, 60),
                    surface: surfaceSignature(session),
                })
                return next()
            }

            // Everything below this line is the probabilistic fallback (embeddings, gram matcher,
            // keyword notes). It runs ONLY when the precise layer found nothing: a curated hit
            // must never be diluted by noise (measured 2026-10-25: the dpapi lookup returned 3
            // hits, 2 unrelated, purely because the fallback also ran).
            // `route` is declared OUTSIDE: it is logged after this block, and putting it inside
            // made every injection fail with "route is not defined" (measured live 22:38).
            let route = rareHit ? 'rare' : 'gram'
            if (!rareHit) {
            // Semantic retrieval first, when the local embedding service answers. Measured
            // 2026-10-18 against the real archive: the gram matcher offered 83-97 candidates and
            // ranked a live-patch dump first, while embeddings put the genuinely relevant rows on
            // top. It never blocks a turn: a cold index builds in the background and this call
            // gets whatever is already embedded.
            //
            // Two queries, not one: the raw sentence and the keyword join. Measured on the same
            // archive, the raw sentence won on some questions and the keyword join on others
            // ("清理插件怎么开机" -> 0.637 relevant via the join, 0.605 unrelated via the raw text),
            // so both run and the results are merged. Two local calls cost ~200 ms.
            if (c.semantic && c.semantic.enabled !== false) {
                try {
                    const filesS = fs.readdirSync(archiveDir).filter((f) => f.endsWith('.jsonl'))
                    const ownS = filesS.filter((f) => f.includes(sid))
                    const kwQuery = keywords.slice(0, 8).join(' ')
                    for (const f of (ownS.length ? ownS : filesS).slice(0, 3)) {
                        const full = path.join(archiveDir, f)
                        const merged = new Map()
                        for (const q of kwQuery ? [userText, kwQuery] : [userText]) {
                            const r = await semanticSearch(full, q, c.semantic)
                            for (const h of (r && r.hits) || []) {
                                const prev = merged.get(h.seq)
                                if (!prev || h.score > prev.score) merged.set(h.seq, h)
                            }
                        }
                        if (merged.size) {
                            const ranked = [...merged.values()].sort((x, y) => y.score - x.score)
                            hits.push(...ranked.slice(0, c.semantic.topK || 2))
                            route = 'semantic'
                        }
                    }
                } catch { /* fall through to the gram matcher */ }
            }

            // The gram matcher needs keywords to work with; semantic already ran above without them.
            if (!hits.length && keywords.length >= c.minKeywords) {
                try {
                    const files = fs.readdirSync(archiveDir).filter((f) => f.endsWith('.jsonl'))
                    const own = files.filter((f) => f.includes(sid))
                    for (const f of (own.length ? own : files).slice(0, 3)) {
                        hits.push(...searchArchive(path.join(archiveDir, f), keywords, c))
                    }
                } catch { /* no archive yet */ }
            }
            // Notes are per session now: this window gets its own folder, and only falls back to the
            // shared root when no per-session folder exists (older flat layouts, hand-written notes).
            // `recall.crossSession: true` searches every session's folder instead -- "remember
            // everything I ever talked about anywhere", at the cost of other windows leaking in.
            const notesBase = c.notesDir || conf.notesDir || ''
            // 2026-11-15 三文鱼：主窗口（7a8a2b18）可以混全部，其他会话只搜自己的。
            const isMainWindow = !!sid && String(sid).includes('7a8a2b18')
            if (notesBase && keywords.length) {
                if (c.crossSession || isMainWindow) {
                    try {
                        const all = searchNotes(notesBase, keywords, { ...c, recursive: true })
                        // 2026-11-24 三文鱼：主窗口虽然混全部，但排除 DeepSeek App 那个外来会话
                        const kept = all.filter((h) => !RECALL_EXCLUDE_SIDS.some((x) => String(h.file || '').includes(x)))
                        hits.push(...kept)
                    } catch { /* ignore */ }
                } else {
                    const own = ownNotesDir(notesBase, sid)
                    let ownHits = []
                    try { ownHits = searchNotes(own, keywords, c) } catch { /* ignore */ }
                    // 2026-11-15 三文鱼要求：其他窗口不混。没有自己的 notes 文件夹就返回空，
                    // 不再回退共享根（回退=把别的窗口借过来，正是要禁止的）。
                    hits.push(...ownHits)
                }
            }
            }

            state.set(sid, now)
            if (!hits.length) {
                services.log({ mark: 'recall-miss', sid, keywords: keywords.slice(0, 6) })
                return next()
            }
            // 2026-11-01: drop notes that were already injected within the last 10 minutes.
            // Without this, a topic that stays on screen for five turns re-sends the same three
            // notes five times -- measured live, the second copy onward is pure noise.
            {
                const recent = injectedPaths.get(sid) || new Map()
                const DEDUP_MS = 10 * 60 * 1000
                const fresh = hits.filter((h) => {
                    const p = String((h && (h.path || h.source)) || '')
                    return !p || !(recent.get(p) > now - DEDUP_MS)
                })
                if (!fresh.length) {
                    services.log({ mark: 'recall-dedup', sid, dropped: hits.length })
                    return next()
                }
                hits.length = 0
                hits.push(...fresh)
            }
            // On a recall request the human wants both halves: what was concluded, and where the
            //原话 is. Notes carry the conclusions (they are the distilled day files); the archive
            // carries verbatim paths. Conclusions first, evidence second -- and both are labelled so
            // the two are never confused.
            if (recallIntent) {
                const isNote = (h) => /\.md$/i.test(String(h.source || '')) || String(h.path || '').endsWith('.md')
                hits.sort((a, b) => (isNote(b) ? 1 : 0) - (isNote(a) ? 1 : 0))
                for (const h of hits) h.source = (isNote(h) ? '要点 ' : '原文 ') + (h.source || '')
                services.log({ mark: 'recall-intent', sid, notes: hits.filter(isNote).length, archive: hits.filter((h) => !isNote(h)).length })
            }
            // 2026-11-07: notes 也进检索。
            // 实测："虎鼠"在 notes（day-20261027），但 semanticSearch 只扫 archive（.jsonl），
            // 所以注入永远拿不到 notes 里的段落。这里直接查 notes 向量库（8045 段），
            // 补 top-3 相关段进来。沙丁鱼 embed + 相似度，失败就跳过（不影响主流程）。
            try {
                const notesHits = await searchNotesVectors(lastUserText, 3).catch(() => [])
                services.log({ mark: 'notes-hits', n: notesHits.length, scores: notesHits.map((h) => Math.round(h.score * 100) / 100) })
                for (const h of notesHits) hits.push(h)
            } catch { /* notes 检索失败不影响 archive 结果 */ }

            const block = formatBlock(hits, c)
            if (!block) return next()

            // 2026-11-09: 会话级特制 md（只对 config.recall.sessionExtras 里配的会话生效）。
            // 用途：给某个会话单独塞"提权方法/特殊规则"，不写 AGENTS（不影响别的会话）。
            let extraMd = ''
            try {
                const extras = c.sessionExtras && typeof c.sessionExtras === 'object' ? c.sessionExtras : null
                const mdPath = extras && (extras[sid] || extras['*'])
                if (mdPath && typeof mdPath === 'string') {
                    extraMd = '\n\n[特制规则·本会话专用]\n' + fs.readFileSync(mdPath, 'utf8').slice(0, 4000)
                }
            } catch { /* 特制 md 失败不影响注入 */ }
            const withExtra = extraMd ? block + extraMd : block
            if (!block) return next()

            // 2026-11-07: 目录命中就补一段实体说明。
            // "我们的仓库"这种通用词靠向量找不到实体，但目录表能：
            //   仓库 -> dsh-history-fold（用户自写的记忆折叠插件，开源仓库）
            let dirNote = ''
            try {
                const ents = matchEntities(lastUserText)
                if (ents.length) {
                    dirNote = '\n[目录] ' + ents.slice(0, 3).map((e) => e.name + '：' + e.desc).join('；')
                }
            } catch { /* 目录失败不影响注入 */ }
            const finalBlock = dirNote ? withExtra + dirNote : withExtra

            if (c.dryRun) {
                services.log({ mark: 'recall-would-inject', sid, chars: finalBlock.length, hits: hits.length })
                return next()
            }
            try {
                // DSH 提供 createUserMessage（负责消息 id 和结构）。但这是 DSH 的内部包：
                // 独立跑测试 / 在别的宿主里跑时它不存在，而这个 import 失败会让整条注入路径
                // 直接抛错（2026-10-28 CI 上就是这样：检索成功 hits=1，但注入 0 条）。
                // 所以缺包时退到一个结构等价的最小构造函数 —— 注入照常发生，只是 id 由我们自己发。
                let createUserMessage
                try {
                    ({ createUserMessage } = await import('@deepseek-ai/dsh-llm'))
                } catch {
                    let n = 0
                    createUserMessage = (o) => ({
                        id: 'recall-' + Date.now().toString(36) + '-' + (++n),
                        role: 'user',
                        ...o,
                    })
                }
                const msg = createUserMessage({
                    content: [{ type: 'text', text: finalBlock }],
                    source: {
                        // 2026-11-10: dsh 0.2.x (v4) only accepts the producer-owned spelling;
                        // v3 hosts do not understand it. Same generation test as fold.js.
                        ...(globalThis.__dshHostV4 === undefined
                            ? { kind: 'plugin', plugin: services.name }
                            : (globalThis.__dshHostV4
                                ? { kind: 'plugin:' + services.name }
                                : { kind: 'plugin', plugin: services.name })),
                        form: 'notice',
                    },
                })
                // Put the recalled material BEFORE the user's message, in the same batch the step
                // is entering. Two reasons, both measured:
                //   1. `agent.inject()` lands the block AFTER the prompt, so it reads as "the user
                //      said another thing" and the reply answers the block instead of the question
                //      (2026-10-27: one exchange turned into two).
                //   2. Leading context is what the model treats as background; trailing context is
                //      what it treats as an instruction.
                // This is the same seam the built-in `agent-instructions` / `tool-skill` plugins
                // use: await next(), then reshape the decision's message list.
                const decision = await next()
                if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) {
                    return decision
                }
                if (decision.messages.some((m) => m && m.id === msg.id)) return decision
                // 记下"真实问话 -> 召回了哪几节"。这是将来训练用的样本来源：
                // 现在造的 paraphrase 全是假的（见 E:\AI_Workspace\retrieval-train\结果-20261027.md 第十节），
                // 只有真实使用日志里才天然带"同一件事被换个说法问"。
                // 只写路径尾段（-60 字符），避免把整条绝对路径写进日志；query 只留前 60 字。
                services.log({
                    mark: 'recall-injected',
                    sid,
                    via: 'batch-prepend',
                    route,
                    chars: block.length,
                    hits: hits.length,
                    q: String(userText || '').slice(0, 60),
                    // 只记笔记（.md）。训练要的是"这句问话对应哪一节"，而档案是会话原文 jsonl，
                    // 没有"章节"这个概念，混进来就是噪声。沙箱实测前 5 条里 4 条是同一个 jsonl 重复。
                    // 空数组 = 这次只命中档案，没有可用的训练目标。
                    paths: (() => {
                        const isNote = (h) => /\.md$/i.test(String(h && (h.path || h.source) || ''))
                        const seen = new Set()
                        const out = []
                        for (const h of hits) {
                            if (!isNote(h)) continue
                            const p = String((h && (h.path || h.source)) || '')
                            if (!p || seen.has(p)) continue
                            seen.add(p)
                            out.push(p.slice(-60))
                            if (out.length >= 3) break
                        }
                        return out
                    })(),
                    keywords: keywords.slice(0, 6),
                })
                // 2026-11-01: remember what was just injected so the SAME notes are not re-sent
                // on the next turn. Measured on the live session: one topic ("微调/OOM") injected
                // the same three notes five turns in a row -- from the second copy on it is pure
                // noise. Dedup is by path, over a short window, not forever: if the person asks
                // again later the note should come back.
                try {
                    const recent = injectedPaths.get(sid) || new Map()
                    for (const h of hits) {
                        const p = String((h && (h.path || h.source)) || '')
                        if (p) recent.set(p, now)
                    }
                    injectedPaths.set(sid, recent)
                } catch { /* best effort */ }
                // Remember what this recall delivered so the next turn can be scored against it.
                // Only notes count as targets (an archive hit has no "section" to compare with).
                try {
                    const notePaths = (() => {
                        const isNote = (h) => /\.md$/i.test(String(h && (h.path || h.source) || ''))
                        const seen = new Set()
                        const out = []
                        for (const h of hits) {
                            if (!isNote(h)) continue
                            const p = String((h && (h.path || h.source)) || '')
                            if (!p || seen.has(p)) continue
                            seen.add(p)
                            out.push(p.slice(-60))
                            if (out.length >= 3) break
                        }
                        return out
                    })()
                    if (notePaths.length) {
                        pendingFeedback.set(sid, {
                            q: String(userText || '').slice(0, 60),
                            keywords: keywords.slice(0, 8),
                            paths: notePaths,
                            ts: now,
                        })
                    }
                } catch { /* best-effort */ }
                return { ...decision, messages: [msg, ...decision.messages] }
            } catch (err) {
                services.log({ mark: 'recall-inject-failed', sid, error: String((err && err.message) || err) })
                return next()
            }
        } catch (err) {
            try { services.log({ mark: 'recall-error', error: String((err && err.message) || err) }) } catch { /* ignore */ }
            return next()
        }
    }

    ctx.on('agent/pre-step', handler)
}


