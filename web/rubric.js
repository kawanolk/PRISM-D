import {reviewRequest} from './review-api.js'

function element(tag, text) {
  const node = document.createElement(tag)
  node.textContent = text
  return node
}

export function setupRubric() {
  const dialog = document.getElementById('rubric')
  const find = selector => dialog.querySelector(selector)
  const body = find('#rubricBody')
  const profiles = find('#rubricProfiles')
  const character = find('#rubricCharacter')
  const editor = find('#rubricEditor')
  const name = find('#rubricName')
  const criteria = find('#rubricCriteria')
  const remove = find('#rubricRemove')
  const editorStatus = find('#rubricEditorStatus')
  const status = find('#rubricStatus')
  const input = find('#rubricInput')
  const result = find('#rubricResult')
  const template = find('#rubricTemplate')
  const list = (selector, items) => find(selector).replaceChildren(...items.map(item => element('li', item)))
  const pairs = (selector, rows) => find(selector).replaceChildren(...rows.flatMap(([key, value]) =>
    [element('dt', key), element('dd', value)]))
  const hint = '審査AIには合格点を伏せ、別のAIに判定を依頼します。'
  let rubric, characters, stage, confirming, pending, sequence = 0
  const selection = () => ({stage, character: character.value})
  const selected = () => characters.find(item => item.name === character.value)

  function lock(busy) {
    pending = busy
    const blocked = busy || body.hidden || !editor.hidden
    for (const control of dialog.querySelectorAll('#rubricProfiles button, .rubricSelect :is(button,select), .rubricBottom button')) {
      control.disabled = blocked
    }
    find('#rubricEdit').disabled = blocked || !character.value
    for (const control of editor.elements) control.disabled = busy
    find('#rubricEvaluate').disabled = input.readOnly = busy
    template.disabled = busy || !!input.value.trim()
  }

  // Ignore late responses after closing or reopening the dialog.
  async function request(action, options, receive, failure) {
    if (pending) return
    const id = ++sequence
    lock(true)
    try {
      const response = await reviewRequest(action, options)
      if (sequence === id) await receive(response, id)
    } catch (error) {
      if (sequence === id) failure.textContent = error.message || '検査基準を取得できませんでした。'
    } finally {
      if (sequence === id) lock(false)
    }
  }

  function leaveEditor() {
    editor.hidden = true
    find('#rubricSheet').hidden = false
    status.textContent = hint
    lock(false)
    body.scrollTop = 0
  }

  function showSheet() {
    const {criteria: items, guidance} = rubric.stages[stage]
    const extra = (selected()?.criteria || []).filter(item => !items.includes(item))
    for (const button of profiles.children) button.setAttribute('aria-pressed', String(button.dataset.stage === stage))
    find('#rubricGuide').textContent = guidance
    find('#rubricCount').textContent = (items.length + extra.length) + '項目'
    list('#rubricItems', items)
    list('#rubricExtra', extra)
    find('#rubricAdditional').hidden = !extra.length
    // Each report belongs to one character and stage only.
    input.value = ''
    result.replaceChildren()
    find('#rubricDecision').open = false
    leaveEditor()
  }

  function showCharacters(entries, current) {
    characters = entries
    character.replaceChildren(new Option('共通項目のみ', ''), ...entries.map(item => new Option(item.name, item.name)))
    character.value = entries.some(item => item.name === current) ? current : ''
    showSheet()
  }

  function render(data) {
    rubric = data.rubric
    const {pass, historical, stages, scale, severity} = rubric
    list('#rubricViews', rubric.requiredViews)
    find('#rubricSupplemental').textContent = rubric.supplementalViews.join('・') + 'も確認し、各方向の根拠を記録します。'
    pairs('#rubricThreshold', [
      [`全項目（各${pass.maximum}点満点）`, pass.minimum + '点以上'],
      ['S0〜S2 の指摘', pass.critical + '件'],
      ['範囲内の未確認', pass.unchecked + '件']
    ])
    find('#rubricRules').textContent = '平均点での相殺はできません。S3 は記録して次の工程に進めます。'
    pairs('#rubricScale', Object.entries(scale).sort(([a], [b]) => b - a).map(([n, label]) => [n + '点', label]))
    pairs('#rubricSeverity', Object.entries(severity))
    pairs('#rubricChecks', rubric.checks.map(check => [check.title, check.detail]))
    find('#rubricReport').textContent = rubric.report
    find('#rubricHistory summary').textContent = historical.title
    find('#rubricHistory p').textContent = historical.guidance
    pairs('#rubricHistory dl', Object.entries(historical.weights).map(([label, points]) => [label, points + '点']))
    // Rust serializes object keys alphabetically. Keep the workflow in production order.
    const order = ['character', 'base', 'shape', 'texture', 'optimize', 'rig', 'vrm']
    profiles.replaceChildren(...order.map(key => {
      const button = element('button', stages[key].title)
      button.dataset.stage = key
      button.onclick = () => {
        if (stage === key) return
        stage = key
        showSheet()
      }
      return button
    }))
    if (!Object.hasOwn(stages, stage)) stage = rubric.defaultStage
    body.hidden = false
    showCharacters(data.characters, character.value)
  }

  function resetEditor() {
    confirming = false
    remove.textContent = '登録を削除'
    editorStatus.textContent = ''
  }

  function edit(entry) {
    resetEditor()
    name.value = entry?.name || ''
    criteria.value = entry?.criteria.join('\n') || ''
    name.readOnly = !!entry
    remove.hidden = !entry
    find('#rubricSheet').hidden = true
    editor.hidden = false
    status.textContent = '保存すると、審査用の指示に反映されます。'
    lock(false)
    const field = entry ? criteria : name
    field.focus()
  }

  character.onchange = showSheet
  find('#rubricNew').onclick = () => edit(null)
  find('#rubricEdit').onclick = () => edit(selected())
  find('#rubricCancel').onclick = leaveEditor
  editor.oninput = resetEditor
  editor.onsubmit = event => {
    event.preventDefault()
    resetEditor()
    const key = name.value.trim().normalize()
    const rows = criteria.value.split('\n').map(row => row.trim().normalize()).filter(Boolean)
    if (!key || [...key].length > 48) editorStatus.textContent = 'キャラクター名を1〜48文字で入力してください。'
    else if (!name.readOnly && characters.some(item => item.name === key)) editorStatus.textContent = '登録済みの名前です。既存の項目は「編集」で変更できます。'
    else if (!rows.length || rows.length > 24 || rows.some(row => [...row].length > 80)) editorStatus.textContent = '各80文字以内の項目を1〜24件入力してください。'
    else if (new Set(rows).size !== rows.length) editorStatus.textContent = '同じ項目が複数あります。1つにまとめてください。'
    else request('save', {character: key, criteria: rows}, data => {
      showCharacters(data.characters, key)
      status.textContent = '個別の採点項目を保存しました。'
    }, editorStatus)
  }
  remove.onclick = () => {
    if (!confirming) {
      confirming = true
      remove.textContent = '削除を確定'
      editorStatus.textContent = 'このキャラクターの個別項目をすべて削除します。モデルは残ります。'
      return
    }
    request('remove', {character: character.value}, data => {
      showCharacters(data.characters, '')
      status.textContent = '個別の採点項目を削除しました。'
    }, editorStatus)
  }

  function copy(role) {
    const label = role === 'reviewer' ? '審査AI' : '判定AI'
    status.textContent = label + '用の指示を取得しています…'
    request('brief', {...selection(), role}, async ({instruction}, id) => {
      try {
        await navigator.clipboard.writeText(instruction)
        if (sequence === id) status.textContent = label + '用の指示をコピーしました。'
      } catch {
        if (sequence !== id) return
        const text = document.createElement('textarea')
        text.readOnly = true
        text.setAttribute('aria-label', label + '用の指示文')
        text.value = instruction
        status.replaceChildren('Ctrl+C または ⌘C でコピーしてください。', text)
        text.select()
      }
    }, status)
  }
  find('#rubricCopy').onclick = () => copy('reviewer')
  find('#rubricJudgeCopy').onclick = () => copy('judge')

  input.oninput = () => {
    result.replaceChildren()
    result.removeAttribute('data-passed')
    template.disabled = !!input.value.trim()
  }
  template.onclick = () => request('brief', {...selection(), role: 'reviewer'}, data => {
    input.value = JSON.stringify(data.template, null, 2)
    result.replaceChildren()
    input.focus()
  }, result)
  find('#rubricEvaluate').onclick = () => {
    let report
    result.removeAttribute('data-passed')
    try {
      report = JSON.parse(input.value)
    } catch {
      result.textContent = '審査報告を正しいJSON形式で入力してください。'
      return
    }
    result.textContent = '確認しています…'
    request('judge', {...selection(), report}, ({passed, reasons, counts, version}) => {
      result.dataset.passed = String(passed)
      result.replaceChildren(element('strong', passed ? '合格' : '差し戻し'))
      if (typeof version === 'string' && version.trim()) result.append(element('span', '　' + version))
      result.append(element('div', Object.entries(counts).map(([severity, count]) => severity + ' ' + count + '件').join('　')))
      if (reasons.length) {
        const ul = document.createElement('ul')
        ul.append(...reasons.map(reason => element('li', reason)))
        result.append(ul)
      }
      result.scrollIntoView({block: 'nearest'})
    }, result)
  }

  document.getElementById('reviewCriteria').onclick = () => {
    dialog.showModal()
    body.hidden = true
    status.textContent = '検査基準を読み込み中…'
    request('catalog', {}, render, status)
  }
  dialog.oncancel = event => {
    if (!editor.hidden && !body.hidden && !pending) {
      event.preventDefault()
      leaveEditor()
    }
  }
  dialog.onclose = () => {
    sequence++
    pending = false
    status.replaceChildren()
    input.value = ''
  }
  find('#rubricClose').onclick = () => dialog.close()
}
