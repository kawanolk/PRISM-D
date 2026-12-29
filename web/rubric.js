// Both the desktop MCP tool and this dialog read the same bundled criteria.
function element(tag, text) {
  const node = document.createElement(tag)
  node.textContent = text
  return node
}

export function setupRubric() {
  const dialog = document.getElementById('rubric')
  const find = selector => dialog.querySelector(selector)
  const copy = find('#rubricCopy')
  const status = find('#rubricStatus')
  const body = find('#rubricBody')
  const profiles = find('#rubricProfiles')
  let instruction = ''

  function render(data) {
    const {pass, checks, report, historical} = data
    const threshold = `各${pass.maximum}点満点で全項目${pass.minimum}点以上、重大な破綻${pass.critical}件、対象範囲の未確認${pass.unchecked}件`
    find('#rubricThreshold').textContent = threshold
    find('#rubricRules').textContent = pass.guidance
    find('#rubricChecks').replaceChildren(...checks.flatMap(({title, detail}) =>
      [element('dt', title), element('dd', detail)]))
    find('#rubricReport').textContent = report
    find('#rubricHistory summary').textContent = historical.title
    find('#rubricHistory p').textContent = historical.guidance
    find('#rubricHistory dl').replaceChildren(...Object.entries(historical.weights).flatMap(([title, points]) =>
      [element('dt', title), element('dd', points + '点')]))

    function select(key) {
      const {title, criteria, guidance} = data.profiles[key]
      for (const button of profiles.children) {
        button.setAttribute('aria-pressed', String(button.dataset.profile === key))
      }
      find('#rubricItems').replaceChildren(...criteria.map(name => element('li', name)))
      find('#rubricGuide').textContent = guidance
      instruction = [
        `PRISM-D で「${title}」の独立審査を行い、対象モデルは変更しないでください。`,
        '採点対象　' + criteria.join('、'), guidance,
        '合格条件　' + threshold + '。' + pass.guidance,
        ...checks.map(({title, detail}, i) => `${i + 1}. ${title}　${detail}`),
        report
      ].join('\n')
      status.textContent = '選択した方式の検査手順と合格条件をコピーできます。'
    }

    profiles.replaceChildren(...Object.entries(data.profiles).map(([key, profile]) => {
      const button = element('button', profile.title)
      button.dataset.profile = key
      button.onclick = () => select(key)
      return button
    }))
    select(data.defaultProfile)
  }

  document.getElementById('reviewCriteria').onclick = async () => {
    dialog.showModal()
    body.scrollTop = 0
    if (instruction) {
      status.textContent = ''
      return
    }
    body.hidden = copy.disabled = true
    status.textContent = '検査基準を読み込み中…'
    try {
      const response = await fetch('/rubric.json')
      if (!response.ok) throw Error(response.statusText)
      render(await response.json())
      body.hidden = copy.disabled = false
    } catch {
      status.textContent = '検査基準を読み込めませんでした。閉じてから再度開いてください。'
    }
  }
  find('#rubricClose').onclick = () => dialog.close()
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(instruction)
      status.textContent = '指示をコピーしました。'
    } catch {
      const text = document.createElement('textarea')
      text.readOnly = true
      text.setAttribute('aria-label', 'コピー用の指示文')
      text.value = instruction
      status.replaceChildren('Ctrl+C または ⌘C でコピーしてください。', text)
      text.select()
    }
  }
}
