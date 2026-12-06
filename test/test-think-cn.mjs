// 测试：中文问题的 think 命中（改 searchRare 前后对比）
import { analyze } from '../lib/think.js'
const cfg = { enabled: true, minScore: 0.5, minMargin: 0.12, maxHits: 3, thinkChars: 3000 }
const cases = [
    ['记忆插件的命中率怎么样', '思考记忆插件的命中率问题'],
    ['坦克模型的解包工具', '坦克模型解包需要工具'],
    ['屏幕取字工具怎么用', '屏幕取字快捷键'],
    ['Unity 启动 H0007 怎么修', 'Unity Sentinel 许可证'],
]
for (const [q, t] of cases) {
    const r = await analyze(q, t, cfg)
    console.log('Q:', q)
    console.log('  reason:', r.reason, '| keywords:', (r.keywords || []).slice(0, 6).join(','))
    console.log('  hits:', r.hits.length)
    for (const h of r.hits.slice(0, 2)) console.log('   -', h.file, '|', String(h.snippet).slice(0, 80))
}
