// Regenerates assets/screenshots/panel-{dark,light}.png (1600x1000).
// The panel content is the REAL element tree that `orca plugin check` renders from
// src/panel.tsx using the synthetic Contoso scenarios in src/panel.check.ts; this
// script only maps those elements onto Orca-style CSS and screenshots them with
// headless Edge/Chrome. No Orca window is touched. Requires: orca CLI, Edge or Chrome.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = join(ROOT, 'assets', 'screenshots')
const W = 1600
const H = 1000

const BROWSERS = [
  process.env.BROWSER_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/microsoft-edge',
  '/usr/bin/google-chrome'
].filter(Boolean)
const browser = BROWSERS.find((p) => existsSync(p))
if (!browser) throw new Error('No Edge/Chrome found; set BROWSER_PATH')

const check = JSON.parse(
  execFileSync('orca', ['plugin', 'check', ROOT, '--json'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    shell: process.platform === 'win32'
  })
)
const trees = Object.fromEntries(check.result.panels.map((p) => [p.scenario, p.tree]))

// [scenario, tab to display, caption]
const SHOWN = [
  ['ready', 'agents', 'Agent discovery'],
  ['ready', 'acp', 'Native ACP setup'],
  ['authNeeded', 'test', 'Auth diagnostics & quick test']
]

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const ICONS = {
  bot: '<rect x="4" y="8" width="16" height="11" rx="3"/><path d="M12 4v4M9 13h.01M15 13h.01"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>',
  play: '<path d="M7 5l12 7-12 7z"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  delete: '<path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/>',
  terminal: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 10l3 2-3 2M12 15h5"/>',
  plug: '<path d="M9 3v5M15 3v5M6 8h12v4a6 6 0 0 1-12 0zM12 18v3"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5h.01"/>',
  warning: '<path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18h.01"/>',
  error: '<circle cx="12" cy="12" r="9"/><path d="M12 7v6M12 16.5h.01"/>',
  cloud: '<path d="M7 18a4.5 4.5 0 0 1-.5-9A6 6 0 0 1 18 9.5 4 4 0 0 1 17.5 18z"/>'
}
const icon = (name, size = 14) =>
  name && ICONS[name]
    ? `<svg class="ic" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`
    : ''

function kids(node, ctx) {
  return (node.children || []).map((c) => render(c, ctx)).join('')
}

function render(node, ctx) {
  if (typeof node === 'string') return node === '' ? '' : esc(node)
  const p = node.props || {}
  switch (node.type) {
    case 'Stack':
      return `<div class="stack gap-${p.gap || 'md'}">${kids(node, ctx)}</div>`
    case 'Row':
      return `<div class="row gap-${p.gap || 'md'} j-${p.justify || 'start'} a-${p.align || 'center'}${p.wrap ? ' wrap' : ''}">${kids(node, ctx)}</div>`
    case 'Heading':
      return `<div class="h h${p.level || 2}">${kids(node, ctx)}</div>`
    case 'Text':
      return `<div class="text${p.muted ? ' muted' : ''} s-${p.size || 'sm'}${p.truncate ? ' trunc' : ''}">${kids(node, ctx)}</div>`
    case 'Badge':
      return `<span class="badge t-${p.tone || 'neutral'}">${kids(node, ctx)}</span>`
    case 'Button':
      return `<span class="btn v-${p.variant || 'solid'} sz-${p.size || 'md'}${p.tone ? ` t-${p.tone}` : ''}">${icon(p.icon, p.size === 'xs' ? 12 : 14)}${kids(node, ctx)}</span>`
    case 'Callout':
      return `<div class="callout t-${p.tone || 'neutral'}">${icon(p.icon, 16)}<div class="stack gap-xs"><div class="ctitle">${esc(p.title || '')}</div>${kids(node, ctx)}</div></div>`
    case 'Tabs': {
      const tabs = node.children.filter((c) => c.type === 'Tab')
      const active = ctx.tab && tabs.some((t) => t.props.value === ctx.tab) ? ctx.tab : p.value
      const bar = tabs
        .map((t) => `<span class="tab${t.props.value === active ? ' on' : ''}">${icon(t.props.icon, 13)}${esc(t.props.label)}</span>`)
        .join('')
      const body = tabs.find((t) => t.props.value === active)
      return `<div class="stack gap-md"><div class="tabbar">${bar}</div>${body ? kids(body, ctx) : ''}</div>`
    }
    case 'List':
      return `<div class="list">${kids(node, ctx)}</div>`
    case 'ListItem':
      return `<div class="li${p.current ? ' cur' : ''}"><div class="lirow">${icon(p.icon, 16)}<div class="stack gap-none"><div class="lititle">${esc(p.title || '')}</div><div class="text muted s-xs">${esc(p.description || '')}</div></div></div><div class="liact">${kids(node, ctx)}</div></div>`
    case 'EmptyState':
      return `<div class="empty">${icon(p.icon, 28)}<div class="ctitle">${esc(p.title || '')}</div><div class="text muted s-xs">${esc(p.description || '')}</div>${kids(node, ctx)}</div>`
    case 'Card':
      return `<div class="card"><div class="cardhead"><div class="ctitle">${esc(p.title || '')}</div>${p.description ? `<div class="text muted s-xs">${esc(p.description)}</div>` : ''}</div>${kids(node, ctx)}</div>`
    case 'Select': {
      const sel = (p.options || []).find((o) => o.value === p.value)
      return `<div class="field"><div class="flabel">${esc(p.label || '')}</div><div class="input sel">${esc(sel ? sel.label : '')}<span class="chev">⌄</span></div></div>`
    }
    case 'Textarea':
      return `<div class="field"><div class="flabel">${esc(p.label || '')}</div><div class="input ta">${p.value ? esc(p.value) : `<span class="ph">${esc(p.placeholder || '')}</span>`}</div></div>`
    case 'Separator':
      return '<div class="sep"></div>'
    case 'KeyValue':
      return `<div class="kv"><div class="flabel">${esc(p.label || '')}</div>${(p.items || [])
        .map(
          (i) =>
            `<div class="kvrow"><span class="text muted s-xs">${esc(i.label)}</span><span class="${i.code ? 'code ' : ''}kvval${i.tone ? ` t-${i.tone}` : ''}">${esc(i.value)}</span></div>`
        )
        .join('')}</div>`
    case 'CodeView':
      return `<div class="field"><div class="flabel">${esc(p.label || '')}</div><pre class="codeview">${esc(p.code || '')}</pre></div>`
    case 'RelativeTime':
      return 'just now'
    default:
      throw new Error(`Unmapped component: ${node.type}`)
  }
}

const THEMES = {
  dark: {
    bg: '#0f1013', bg2: '#16181d', panel: '#1b1c20', card: '#222328', border: '#34363d', fg: '#ececef',
    muted: '#9a9ca6', accent: '#6ea8ff', success: '#4ade80', warning: '#fbbf24', danger: '#f87171',
    input: '#17181c', shadow: '0 24px 60px rgba(0,0,0,.55)', cur: 'rgba(110,168,255,.10)'
  },
  light: {
    bg: '#eef0f4', bg2: '#f8f9fb', panel: '#ffffff', card: '#f6f7f9', border: '#dcdfe5', fg: '#1b1d22',
    muted: '#6a6e79', accent: '#2563eb', success: '#15803d', warning: '#b45309', danger: '#b91c1c',
    input: '#ffffff', shadow: '0 24px 60px rgba(20,30,60,.16)', cur: 'rgba(37,99,235,.07)'
  }
}

function css(t) {
  return `
*{box-sizing:border-box;margin:0;padding:0}
body{width:${W}px;height:${H}px;overflow:hidden;font-family:"Segoe UI",Inter,system-ui,-apple-system,sans-serif;color:${t.fg};background:linear-gradient(160deg,${t.bg2},${t.bg});}
.top{position:absolute;left:56px;right:56px;top:32px;display:flex;justify-content:space-between;align-items:flex-end}
.top .k{font-size:13px;letter-spacing:.14em;text-transform:uppercase;color:${t.accent};font-weight:700}
.top .n{font-size:34px;font-weight:700;margin-top:4px}
.top .r{font-size:14px;color:${t.muted};text-align:right;line-height:1.5}
.cols{position:absolute;left:56px;right:56px;top:122px;bottom:56px;display:flex;gap:28px}
.col{flex:1;display:flex;flex-direction:column;min-width:0}
.cap{font-size:14px;font-weight:600;color:${t.muted};margin-bottom:12px;letter-spacing:.02em}
.frame{flex:1;background:${t.panel};border:1px solid ${t.border};border-radius:14px;box-shadow:${t.shadow};padding:14px 16px;overflow:hidden}
.foot{position:absolute;left:56px;right:56px;bottom:20px;font-size:12.5px;color:${t.muted}}
.ic{flex:none;vertical-align:-2px;margin-right:5px}
.stack{display:flex;flex-direction:column;min-width:0}.row{display:flex;min-width:0}.wrap{flex-wrap:wrap}
.gap-none{gap:0}.gap-xs{gap:5px}.gap-sm{gap:9px}.gap-md{gap:11px}
.j-between{justify-content:space-between}.a-center{align-items:center}
.h{font-weight:700}.h2{font-size:17px}.h3{font-size:14px}
.text{line-height:1.45}.muted{color:${t.muted}}.s-xs{font-size:12px}.s-sm{font-size:13px}
.trunc{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.row>.stack{flex:1}
.badge{font-size:11px;font-weight:600;padding:2px 8px;border-radius:999px;border:1px solid currentColor;white-space:nowrap}
.t-success{color:${t.success}}.t-warning{color:${t.warning}}.t-danger{color:${t.danger}}.t-accent{color:${t.accent}}.t-neutral{color:${t.muted}}
.btn{display:inline-flex;align-items:center;font-size:13px;padding:6px 12px;border-radius:7px;font-weight:600;white-space:nowrap;color:${t.fg};background:${t.accent};color:#fff}
.btn.sz-xs{font-size:11.5px;padding:3px 9px;border-radius:6px}
.btn.v-outline{background:transparent;border:1px solid ${t.border};color:${t.fg}}
.btn.v-outline.t-warning{color:${t.warning};border-color:${t.warning}}
.btn.v-ghost{background:transparent;color:${t.fg}}
.callout{display:flex;gap:8px;padding:10px 12px;border-radius:9px;border:1px solid currentColor;background:${t.card}}
.callout .ctitle{font-weight:600;font-size:13px;color:${t.fg}}.callout .text{color:${t.fg}}
.callout.t-accent .ic,.callout.t-warning .ic{margin-top:2px}
.tabbar{display:flex;gap:4px;border-bottom:1px solid ${t.border}}
.tab{font-size:12.5px;font-weight:600;color:${t.muted};padding:7px 9px;border-bottom:2px solid transparent;margin-bottom:-1px;white-space:nowrap}
.tab.on{color:${t.fg};border-color:${t.accent}}
.list{display:flex;flex-direction:column;gap:8px}
.li{border:1px solid ${t.border};background:${t.card};border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:9px}
.li.cur{border-color:${t.accent};background:${t.cur}}
.lirow{display:flex;gap:8px;align-items:flex-start}.lirow .ic{margin-top:2px;color:${t.muted}}
.lititle{font-weight:600;font-size:13.5px}.liact .row{gap:6px}
.empty{display:flex;flex-direction:column;align-items:center;text-align:center;gap:8px;padding:26px 14px;color:${t.muted}}
.empty .ctitle{color:${t.fg};font-size:14.5px;font-weight:600}
.card{border:1px solid ${t.border};background:${t.card};border-radius:10px;padding:12px;display:flex;flex-direction:column;gap:10px}
.ctitle{font-weight:600}
.field{display:flex;flex-direction:column;gap:5px}.flabel{font-size:12px;font-weight:600;color:${t.muted}}
.input{border:1px solid ${t.border};background:${t.input};border-radius:7px;padding:7px 10px;font-size:12.5px;display:flex;justify-content:space-between}
.input.ta{min-height:64px}.ph{color:${t.muted};opacity:.8}.chev{color:${t.muted}}
.sep{height:1px;background:${t.border}}
.kv{border:1px solid ${t.border};border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:7px;background:${t.card}}
.kvrow{display:flex;justify-content:space-between;gap:12px;align-items:center}
.kvval{font-size:12.5px;font-weight:600;text-align:right}
.code{font-family:Consolas,"SF Mono",monospace;font-size:12px}
.codeview{font-family:Consolas,"SF Mono",monospace;font-size:11px;line-height:1.5;background:${t.input};border:1px solid ${t.border};border-radius:7px;padding:9px 10px;white-space:pre-wrap;word-break:break-all;color:${t.fg}}
`
}

function page(theme) {
  const t = THEMES[theme]
  const cols = SHOWN.map(([scenario, tab, cap]) => {
    const tree = trees[scenario]
    if (!tree) throw new Error(`Missing scenario ${scenario}`)
    return `<div class="col"><div class="cap">${esc(cap)}</div><div class="frame">${render(tree, { tab })}</div></div>`
  }).join('')
  return `<!doctype html><html><head><meta charset="utf-8"><style>${css(t)}</style></head><body>
<div class="top"><div><div class="k">Orca community plugin</div><div class="n">Foundry Hosted Agents (Unofficial)</div></div>
<div class="r">Sidebar panel · sanitized demo data (Contoso)<br>${theme === 'dark' ? 'Dark' : 'Light'} theme</div></div>
<div class="cols">${cols}</div>
<div class="foot">Independent, unofficial plugin by haxudev. Not affiliated with, endorsed by, or sponsored by Microsoft Corporation. Illustrative rendering of the plugin's panel component tree with synthetic data.</div>
</body></html>`
}

mkdirSync(OUT, { recursive: true })
const tmp = mkdtempSync(join(tmpdir(), 'foundry-shots-'))
try {
  for (const theme of ['dark', 'light']) {
    const html = join(tmp, `${theme}.html`)
    writeFileSync(html, page(theme))
    execFileSync(
      browser,
      [
        '--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
        `--user-data-dir=${join(tmp, 'profile-' + theme)}`,
        `--window-size=${W},${H}`,
        `--screenshot=${join(OUT, `panel-${theme}.png`)}`,
        pathToFileURL(html).href
      ],
      { stdio: 'ignore' }
    )
    console.log(`wrote assets/screenshots/panel-${theme}.png`)
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
