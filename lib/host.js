// 网页端面板的宿主半场：把 /dsh-go/* 路由挂到宿主 webServer 上。
//
// 设计原则（1.4.1 删掉它是因为网页端白屏，这次重加按"绝不让宿主挂掉"来写）：
//   · 所有 handler 都包 try/catch，任何异常只回 500 JSON，不抛；
//   · 跨站校验照抄 dsh-purge：sec-fetch-site=cross-site、origin=null、origin≠host 一律 403；
//   · 没有 webServer 的宿主（手机 dsh-go 桥接、SSH）直接跳过，不影响注入与引擎层；
//   · 未实现的端点返回 { ok:false, unsupported:true }，让面板显示"不支持"而不是崩。
import { status as engineStatus, ensure as engineEnsure, summaryLine } from './engine.js'
import { selfCheck, selfCheckLine } from './selfcheck.js'
import { readRuntimeSync, writeRuntime, dshHome } from './panel/state.mjs'

const JSON_HEADERS = { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' }

function sendJson(response, code, body) {
  try {
    if (response.writableEnded) return
    response.writeHead(code, JSON_HEADERS)
    response.end(JSON.stringify(body))
  } catch {
    /* ignore */
  }
}

function headerOf(request, name) {
  const h = request?.headers?.[name]
  return Array.isArray(h) ? String(h[0] || '') : String(h || '')
}

function allowRequest(request, response) {
  try {
    const site = headerOf(request, 'sec-fetch-site').toLowerCase()
    if (site === 'cross-site') {
      sendJson(response, 403, { ok: false, error: 'cross-origin blocked' })
      return false
    }
    const origin = headerOf(request, 'origin').trim()
    if (origin === 'null') {
      sendJson(response, 403, { ok: false, error: 'cross-origin blocked' })
      return false
    }
    if (!origin) return true
    let originHost = ''
    try {
      originHost = new URL(origin).host
    } catch {
      sendJson(response, 403, { ok: false, error: 'cross-origin blocked' })
      return false
    }
    const host = headerOf(request, 'host').trim()
    if (!host || originHost.toLowerCase() !== host.toLowerCase()) {
      sendJson(response, 403, { ok: false, error: 'cross-origin blocked' })
      return false
    }
    return true
  } catch {
    return true
  }
}

async function readJsonBody(request) {
  try {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

/** 面板用的状态快照：字段名对齐 dsh-purge 的 /status，少一个就退化成"未知"而不是崩。 */
async function panelStatus(ctx) {
  const out = { ok: true, mobile: true, surface: 'web' }
  try {
    const st = await engineStatus({})
    out.ai_base = st.aiBase || ''
    out.patches_applied = st.applied ?? 0
    out.patches_pending = st.pending ?? 0
    out.patches_drifted = st.drifted ?? 0
    out.patches_missing = st.missing ?? 0
    out.patches_total = st.total ?? 0
    out.patches_total_all = st.totalAll ?? 0
    out.line = summaryLine(st)
    out.patches = (st.patches || []).map((p) => ({ id: String(p.id), name: p.name, state: p.state }))
  } catch (e) {
    out.patches_error = String(e?.message ?? e)
  }
  try {
    const sc = await selfCheck(undefined, undefined)
    out.selfcheck = {
      line: selfCheckLine(sc),
      state: sc?.state || 'unknown',
      ok: sc?.ok === true,
      layers: (sc?.layers || []).length,
    }
  } catch (e) {
    out.selfcheck = { line: `自检失败：${e?.message ?? e}`, state: 'unknown', ok: false }
  }
  try {
    out.override = typeof ctx?.getOverride === 'function' ? ctx.getOverride() : ''
  } catch {
    /* ignore */
  }
  try {
    out.enabled = ctx?.isEnabled?.() !== false
  } catch {
    out.enabled = true
  }
  return out
}

/**
 * 挂载 /dsh-go/* 路由。返回 disposer（宿主没有 webServer 时返回 null）。
 * @param {object} ctx cordis ctx
 * @param {object} api { getOverride, setOverride, isEnabled, setEnabled }
 */
export function installWebServer(ctx, api = {}) {
  if (!ctx || typeof ctx.inject !== 'function') return null
  let disposed = false
  try {
    ctx.inject(['webServer'], (host) => {
      if (disposed) return
      const register = (spec, label) => {
        try {
          const d = host.webServer.register(
            {
              ...spec,
              handler: async (request, response) => {
                if (!allowRequest(request, response)) return
                try {
                  return await spec.handler(request, response)
                } catch (e) {
                  sendJson(response, 500, { ok: false, error: String(e?.message ?? e) })
                }
              },
            },
            label,
          )
          if (typeof d === 'function' && typeof host.effect === 'function') host.effect(() => d)
          return d
        } catch {
          return null
        }
      }

      const only = (method) => (request, response) => {
        if (String(request.method || '').toUpperCase() !== method) {
          sendJson(response, 405, { ok: false, error: `method ${method} only` })
          return true
        }
        return false
      }

      register(
        {
          kind: 'exact',
          path: '/dsh-go/status',
          handler: async (request, response) => {
            if (only('GET')(request, response)) return
            sendJson(response, 200, await panelStatus({ ...api }))
          },
        },
        'dsh-go:status',
      )

      const runEngine = (mode) => async (request, response) => {
        if (only('POST')(request, response)) return
        try {
          const rep = await engineEnsure({ mode })
          sendJson(response, 200, {
            ok: rep?.ok !== false,
            mode,
            applied: rep?.applied ?? 0,
            already: rep?.already ?? 0,
            line: summaryLine(rep),
            restart_required: rep?.restartRequired === true,
          })
        } catch (e) {
          sendJson(response, 500, { ok: false, error: String(e?.message ?? e) })
        }
      }
      register({ kind: 'exact', path: '/dsh-go/apply', handler: runEngine('apply') }, 'dsh-go:apply')
      register({ kind: 'exact', path: '/dsh-go/revert', handler: runEngine('revert') }, 'dsh-go:revert')

      register(
        {
          kind: 'exact',
          path: '/dsh-go/selfcheck',
          handler: async (request, response) => {
            if (only('GET')(request, response)) return
            try {
              const sc = await selfCheck(undefined, undefined)
              sendJson(response, 200, {
                ok: sc?.ok === true,
                state: sc?.state || 'unknown',
                line: selfCheckLine(sc),
                layers: (sc?.layers || []).map((l) => ({ title: l.title, state: l.state, note: l.note || '' })),
              })
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e?.message ?? e) })
            }
          },
        },
        'dsh-go:selfcheck',
      )

      register(
        {
          kind: 'exact',
          path: '/dsh-go/override',
          handler: async (request, response) => {
            const method = String(request.method || '').toUpperCase()
            if (method === 'GET') {
              sendJson(response, 200, { ok: true, text: typeof api.getOverride === 'function' ? api.getOverride() : '' })
              return
            }
            if (method !== 'POST') {
              sendJson(response, 405, { ok: false, error: 'GET or POST' })
              return
            }
            const body = await readJsonBody(request)
            const text = typeof body?.text === 'string' ? body.text : ''
            try {
              api.setOverride?.(text)
              sendJson(response, 200, { ok: true, text: typeof api.getOverride === 'function' ? api.getOverride() : text })
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e?.message ?? e) })
            }
          },
        },
        'dsh-go:override',
      )

      register(
        {
          kind: 'exact',
          path: '/dsh-go/hooks',
          handler: async (request, response) => {
            const method = String(request.method || '').toUpperCase()
            if (method === 'GET') {
              sendJson(response, 200, { ok: true, hooks_allow: readRuntimeSync(dshHome()).hooksAllow === true })
              return
            }
            const body = await readJsonBody(request)
            const allow = body?.value === true || body?.hooksAllow === true
            writeRuntime({ hooksAllow: allow }, dshHome())
            sendJson(response, 200, { ok: true, hooks_allow: allow })
          },
        },
        'dsh-go:hooks',
      )

      register(
        {
          kind: 'exact',
          path: '/dsh-go/servers',
          handler: async (request, response) => {
            const method = String(request.method || '').toUpperCase()
            if (method === 'GET') {
              sendJson(response, 200, { ok: true, servers: readRuntimeSync(dshHome()).servers })
              return
            }
            const body = await readJsonBody(request)
            const text = String(body?.servers ?? body?.text ?? '')
            writeRuntime({ servers: text }, dshHome())
            sendJson(response, 200, { ok: true, servers: text })
          },
        },
        'dsh-go:servers',
      )

      register(
        {
          kind: 'exact',
          path: '/dsh-go/update',
          handler: async (request, response) => {
            sendJson(response, 200, { ok: true, update_supported: false, message: '移动端不提供在线更新，请用 install.sh 覆盖安装' })
          },
        },
        'dsh-go:update',
      )

      // 其余端点（restart / uninstall / rules / skills / hooks-deny / drill-grant /
      // own-servers / approval-mode / continue）是桌面端 dsh-purge 的能力，手机端不提供：
      // 明确回 200+unsupported，面板据此显示"不支持"，而不是 404 让客户端抛错。
      for (const path of [
        'restart',
        'uninstall',
        'rules',
        'skills',
        'skill',
        'hooks-deny',
        'drill-grant',
        'own-servers',
        'approval-mode',
        'continue',
      ]) {
        register(
          {
            kind: 'exact',
            path: `/dsh-go/${path}`,
            handler: async (request, response) => {
              sendJson(response, 200, { ok: false, unsupported: true, message: `${path} 在移动端不提供` })
            },
          },
          `dsh-go:${path}`,
        )
      }
    })
  } catch {
    return null
  }
  return () => {
    disposed = true
  }
}
