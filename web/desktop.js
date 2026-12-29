// The host supplies paths for display only. Never run the registration command.
export function connectionText({command, directory, blender, angelo}, client, project, reviewer = false) {
  const args = ['--mcp', '--data-dir', directory]
  if (project) args.push('--project', project)
  if (reviewer) args.push('--reviewer')
  if (!reviewer && blender) args.push('--blender-exe',blender)
  if (!reviewer && angelo) args.push('--angelo-exe',angelo)
  const name = reviewer ? 'prism-d-reviewer' : 'prism-d'
  if (client === 'json') return JSON.stringify({mcpServers: {[name]: {command, args}}}, null, 2)
  const prefix = (client === 'codex' ? 'codex mcp add ' : 'claude mcp add --transport stdio --scope user ') + name + ' -- '
  return prefix + [command, ...args].map(s => "'" + s.replaceAll("'", "''") + "'").join(' ')
}

function setupConnection(original, project, chooseEngine) {
  const config={...original}
  const open = document.getElementById('aiConnect')
  const dlg = document.createElement('dialog')
  dlg.className = 'workDialog'
  dlg.id = 'connection'
  dlg.setAttribute('aria-labelledby', 'connectionTitle')
  dlg.innerHTML = `
    <h3 id="connectionTitle"><i data-lucide="plug"></i>AI 接続</h3>
    <div class="group" role="group" aria-label="接続先">
      <button data-client="codex">Codex</button><button data-client="claude">Claude Code</button><button data-client="json">JSON</button>
    </div>
    <p id="connectHelp"></p>
    <label id="projectChoice"><input type="checkbox">現在の作業だけに接続する</label>
    <label id="reviewerChoice"><input type="checkbox">審査AI専用にする（採点のみ）</label>
    <details class="engines">
      <summary>Blender・Angelo と連携する（任意）</summary>
      <p>信頼できる制作アプリを指定してください。AI が作業内の .blend を開き、確認用 GLB や修正済みのコピーを作成できるようになります。</p>
      <button data-engine="blender">Blender を選択</button>
      <button data-engine="angelo">Angelo を選択</button>
    </details>
    <textarea readonly spellcheck="false" aria-label="MCP 登録用の設定"></textarea>
    <p id="connectStatus" role="status"></p>
    <div class="workActions"><button id="closeConnection">閉じる</button>
      <button id="copyConnection" class="workPrimary"><i data-lucide="copy"></i>コピー</button>
    </div>`
  document.body.append(dlg)
  const field = dlg.querySelector('textarea'), choice = dlg.querySelector('input')
  const status = dlg.querySelector('#connectStatus')
  const reviewer = dlg.querySelector('#reviewerChoice input')
  let client = 'codex'
  dlg.querySelector('#projectChoice').hidden = !project
  const buttons = dlg.querySelectorAll('[data-client]')
  function refresh() {
    for (const button of buttons) {
      const selected = client === button.dataset.client
      button.classList.toggle('on', selected)
      button.setAttribute('aria-pressed', String(selected))
    }
    dlg.querySelector('#connectHelp').textContent = client === 'json'
      ? 'お使いの MCP クライアントの設定に prism-d を追加してください。既存の接続は残してください。'
      : '対応する CLI が入った PowerShell で次のコマンドを一度実行し、新しいセッションで prism_status を呼び出します。'
    dlg.querySelector('.engines').hidden = reviewer.checked
    field.value = connectionText(config, client, choice.checked ? project : '', reviewer.checked)
    status.textContent = reviewer.checked
      ? '審査担当のセッションでは prism-d-reviewer だけを有効にしてください。合格基準・判定・赤ペン履歴・制作連携は使えません。'
      : '接続した AI はモデル情報の取得、表示切替、検査、審査項目の設定、合否判定ができます。'
    if (reviewer.checked) dlg.querySelector('#connectHelp').textContent = '独立審査用の接続です。新しいセッションで prism_review_brief を呼び出します。'
  }
  for(const button of dlg.querySelectorAll('[data-engine]')){
    const engine=button.dataset.engine, originalText=button.textContent
    const update=()=>{
      button.textContent=config[engine] ? (engine==='angelo'?'Angelo':'Blender')+' の指定を外す' : originalText
      button.title=config[engine]||originalText
    }
    update()
    button.onclick=async()=>{
      try{
        config[engine]=config[engine]?null:await chooseEngine(engine)
        update()
        refresh()
      }catch(e){status.textContent=e.message}
    }
  }
  for (const button of buttons) button.onclick = () => { client = button.dataset.client; refresh() }
  choice.onchange = refresh
  reviewer.onchange = refresh
  dlg.querySelector('#copyConnection').onclick = async () => {
    try {
      await navigator.clipboard.writeText(field.value)
      status.textContent = 'コピーしました。'
    } catch {
      field.select()
      status.textContent = 'Ctrl+C でコピーしてください。'
    }
  }
  dlg.querySelector('#closeConnection').onclick = () => dlg.close()
  open.hidden = false
  open.onclick = () => {refresh(); dlg.showModal()}
  lucide.createIcons({root: dlg})
}

// The Windows host supplies a request UUID. A job's input.id is a separate,
// longer-lived inspection ID. Browser and CLI sessions have no IPC endpoint.
const methods = new Set([
  'setReviewCharacter',
  'proposeLibrary', 'loadModel', 'listParts', 'getCamera', 'setCamera',
  'submit', 'getResults', 'cancel', 'inspect',
  'getLiveEdges','listBundles','selectParts','getSelectedParts','getLayout','setLayout',
  'captureView','getMemory','setDisplay','compareChanges',
])
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const maxBytes = 8 * 1024 * 1024

// Keep rendered PNGs in the app. Never stringify a full image report merely
// to check its size. Preserve the regular API's copy for the UI and exports.
function compactReport(report, summaryOnly) {
  if (!Array.isArray(report?.steps)) return report
  const imagesOmitted = report.steps.some(entry => entry.images?.length)
  const steps = report.steps.map(entry => {
    const {step, rows, warnings, images} = entry
    if (summaryOnly) return {
      step: {kind: step.kind, label: step.label},
      warnings,
      rowCount: rows.length,
      imageCount: images.length,
    }
    return images.length ? {...entry, images: images.map(({label}) => ({label}))} : entry
  })
  return {...report, steps, ...(imagesOmitted && {imagesOmitted: true}), ...(summaryOnly && {summaryOnly: true})}
}

function reply(id, method, value) {
  const report = method === 'inspect' ? value : method === 'getResults' ? value?.report : null
  for (const summaryOnly of [false, true]) {
    const compact = report && compactReport(report, summaryOnly)
    const result = !report ? value : method === 'inspect' ? compact : {...value, report: compact}
    const text = JSON.stringify({event: 'reply', id, result: result ?? null})
    // UTF-8 uses at most three bytes per UTF-16 code unit.
    if (text.length <= maxBytes / 3 ||
        (text.length <= maxBytes && new TextEncoder().encode(text).byteLength <= maxBytes)) return text
    if (!report) break
  }
  throw Error('応答が 8 MiB を超えました。対象や検査の工程数を減らしてください。')
}

export function setupDesktop({project, api, chooseEngine}) {
  const ipc = window.ipc
  if (typeof ipc?.postMessage !== 'function' || (window.top && window.top !== window)) return
  if (Object.hasOwn(window, '__prismDispatch')) return
  const active = new Set()
  async function dispatch(request) {
    const id = request?.id
    if (typeof id !== 'string' || !uuid.test(id) || active.has(id)) return
    active.add(id)
    try {
      if (request.project !== project) throw Error('作業が切り替わりました。接続先を再確認してください。')
      const {method, input = {}} = request
      if (!methods.has(method) || !Object.hasOwn(api, method)) throw Error('この操作には対応していません。')
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('引数は JSON オブジェクトで指定してください。')
      // Each public method validates its own fields and allowed references.
      const value = await api[method](input)
      ipc.postMessage(reply(id, method, value))
    } catch (error) {
      const message = String(error?.message ?? error).slice(0, 1000)
      ipc.postMessage(JSON.stringify({event: 'reply', id, error: message}))
    } finally {
      active.delete(id)
    }
  }
  Object.defineProperty(window, '__prismDispatch', {value: dispatch})
  if (window.__prismConnection) setupConnection(window.__prismConnection, project, chooseEngine)
  ipc.postMessage(JSON.stringify({event: 'ready', project, version: 1, connection: window.__prismConnection && true}))
}
