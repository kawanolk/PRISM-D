// Keep all seven positions, including temporarily closed or detached panes.
// Reordering CSS boxes preserves their WebGL contexts and camera controls.
const slots = [...'ABCDEF', '設定画']
const modes = ['strip', 'split', 'quad']

function readLayout(key) {
  let saved
  try { saved = JSON.parse(localStorage.getItem(key)) } catch {}
  const order = saved?.order
  return {
    mode: modes.includes(saved?.mode) ? saved.mode : 'strip',
    bottom: slots.includes(saved?.bottom) ? saved.bottom : '設定画',
    height: Number.isInteger(saved?.height) && saved.height >= 30 && saved.height <= 70 ? saved.height : 60,
    order: Array.isArray(order) && order.length === slots.length && slots.every(s => order.includes(s))
      ? order : [...slots],
  }
}

function displayOrder(visible, state) {
  const byName = new Map(visible.map(p => [p.letter, p]))
  const panes = state.order.map(letter => byName.get(letter)).filter(Boolean)
  if (state.mode === 'split' && byName.has(state.bottom)) {
    const bottom = byName.get(state.bottom)
    panes.splice(panes.indexOf(bottom), 1)
    panes.push(bottom)
  }
  return panes
}

function movePane(panes, state, from, to) {
  const letters = panes.map(p => p.letter)
  const visible = new Set(letters)
  letters.splice(to, 0, ...letters.splice(from, 1))
  if (state.mode === 'split') state.bottom = letters.at(-1)
  let i = 0
  state.order = state.order.map(name => visible.has(name) ? letters[i++] : name)
}

export function setupLayout({views, bar, pref, visiblePanels, detach, addPane, toast}) {
  const key = pref('viewLayout')
  const state = readLayout(key)
  const moveArt = views.querySelector('#moveArt')
  const switches = bar.querySelector('#viewSwitches')
  const controls = document.createElement('div')
  controls.id = 'viewLayout'
  controls.innerHTML = `
    <button type="button" id="layoutToggle" aria-label="レイアウト" aria-haspopup="dialog"
      aria-controls="layoutMenu" aria-expanded="false">
      <i data-lucide="panels-top-left"></i><span></span><i data-lucide="chevron-down"></i>
    </button>
    <div id="layoutMenu" role="dialog" aria-labelledby="layoutHeading" hidden>
      <div class="layoutLine">
        <strong id="layoutHeading">画面の配置</strong>
        <button id="layoutClose" aria-label="レイアウトを閉じる"><i data-lucide="x"></i></button>
      </div>
      <div class="layoutModes" role="group" aria-label="表示形式">
        <button data-layout-mode="strip"><i data-lucide="columns-3"></i>短冊</button>
        <button data-layout-mode="split"><i data-lucide="layout-panel-top"></i>短冊と下</button>
        <button data-layout-mode="quad"><i data-lucide="grid-2x2"></i>4面</button>
      </div>
      <div class="layoutLine" id="layoutLower">
        <label for="layoutBottom">下段の画面</label><select id="layoutBottom"></select>
      </div>
      <div class="layoutLine" id="layoutRatio">
        <label for="layoutHeight">下段の高さ</label>
        <input id="layoutHeight" type="range" min="30" max="70" step="1">
        <output for="layoutHeight" id="layoutPercent"></output>
      </div>
      <div class="layoutLine">
        <label for="layoutTarget">操作する画面</label><select id="layoutTarget"></select>
      </div>
      <div class="layoutActions">
        <button id="layoutEarlier"><i data-lucide="arrow-left"></i>前へ</button>
        <button id="layoutLater">後へ<i data-lucide="arrow-right"></i></button>
        <button id="layoutDetach"><i data-lucide="external-link"></i>別画面</button>
      </div>
    </div>`
  switches.before(controls)
  controls.prepend(switches)
  lucide.createIcons({root:controls})
  const find = id => controls.querySelector('#layout' + id)
  const toggle = find('Toggle'), menu = find('Menu')
  const target = find('Target'), bottom = find('Bottom')
  const height = find('Height'), percent = find('Percent')
  const earlier = find('Earlier'), later = find('Later'), separate = find('Detach')
  const choices = [...menu.querySelectorAll('[data-layout-mode]')]
  const ordered = () => displayOrder(visiblePanels(), state)
  const vacancies = []
  const divider = document.createElement('div')
  divider.id = 'splitDivider'
  divider.setAttribute('role', 'separator')
  divider.setAttribute('aria-label', '上下段の高さ')
  divider.setAttribute('aria-orientation', 'horizontal')
  divider.setAttribute('aria-valuemin', height.min)
  divider.setAttribute('aria-valuemax', height.max)
  divider.title = '上下にドラッグして高さを調整'
  divider.tabIndex = 0
  views.append(divider)
  let drag
  const adjust = value => {
    state.height = Math.round(Math.max(Number(height.min), Math.min(Number(height.max), value)))
    height.value = state.height
    resizeRows()
  }
  divider.onpointerdown = event => {
    if (event.button !== 0 || drag) return
    event.preventDefault()
    divider.setPointerCapture(event.pointerId)
    drag = {id:event.pointerId, y:event.clientY, height:state.height, span:Math.max(1,views.clientHeight-1)}
    divider.classList.add('dragging')
  }
  divider.onpointermove = event => {
    if (drag?.id === event.pointerId) adjust(drag.height - 100 * (event.clientY - drag.y) / drag.span)
  }
  divider.onlostpointercapture = () => {
    if (!drag) return
    drag = null
    divider.classList.remove('dragging')
    commit()
  }
  divider.ondblclick = () => { adjust(50); commit() }
  divider.onkeydown = event => {
    if (!['ArrowUp','ArrowDown','Home','End'].includes(event.key)) return
    event.preventDefault()
    const step = event.shiftKey ? 5 : 1
    adjust(({Home:70,End:30,ArrowUp:state.height+step,ArrowDown:state.height-step})[event.key])
    commit()
  }

  function placeMenu() {
    if (menu.hidden) return
    const anchor = toggle.getBoundingClientRect()
    const left = Math.min(anchor.left, innerWidth - menu.offsetWidth - 8)
    menu.style.left = Math.max(8, left) + 'px'
    menu.style.top = Math.max(8, Math.min(anchor.bottom + 5, innerHeight - menu.offsetHeight - 8)) + 'px'
  }
  function close(restore = false) {
    menu.hidden = true
    toggle.setAttribute('aria-expanded', 'false')
    if (restore) toggle.focus()
  }
  function selectPane(panes) {
    const i = panes.findIndex(p => p.letter === target.value)
    earlier.disabled = i <= 0
    later.disabled = i < 0 || i === panes.length - 1
    separate.disabled = i < 0
  }
  function options(select, panes, value) {
    select.replaceChildren(...panes.map(p => {
      const title = p.el.querySelector('.heading b')?.textContent
      const name = !p.reference && p.a && title ? p.letter + '　' + title : p.letter
      return new Option(name, p.letter)
    }))
    select.disabled = !panes.length
    if (value) select.value = value
  }
  function resizeRows() {
    const ratio = state.height / 100
    views.style.setProperty('--lower-share', ratio)
    views.style.setProperty('--smaller-share', Math.min(ratio, 1 - ratio))
    percent.textContent = state.height + '%'
    divider.setAttribute('aria-valuenow', String(state.height))
    divider.setAttribute('aria-valuetext', '下段 ' + percent.textContent)
    height.setAttribute('aria-valuetext', percent.textContent)
  }
  function fillGrid(count) {
    const needed = state.mode === 'quad' && count ? Math.max(0, 4 - count) : 0
    while (vacancies.length > needed) vacancies.pop().remove()
    while (vacancies.length < needed) {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'addLayoutPane'
      button.innerHTML = '<span><i data-lucide="plus"></i>画面を追加</span>'
      button.onclick = () => addPane()
      lucide.createIcons({root:button})
      vacancies.push(button)
      views.append(button)
    }
  }
  function refresh() {
    const panes = ordered()
    const split = state.mode === 'split' && panes.length > 1
    views.dataset.layout = state.mode
    views.dataset.count = panes.length
    divider.hidden = !split
    fillGrid(panes.length)
    views.style.setProperty('--top-count', Math.max(1, panes.length - 1))
    panes.forEach((p, i) => {
      p.el.style.order = String(i)
      p.el.toggleAttribute('data-lower', split && i === panes.length - 1)
    })
    const art = panes.findIndex(p => p.reference)
    moveArt.hidden = art < 0 || panes.length < 2
    moveArt.title = art === panes.length - 1 ? '設定画を先頭に移動' : '設定画を次の位置に移動'
    for (const button of choices) {
      const selected = button.dataset.layoutMode === state.mode
      button.setAttribute('aria-pressed', String(selected))
      if (selected) {
        toggle.querySelector('span').textContent = button.textContent
        toggle.title = 'レイアウトを変更（' + button.textContent + '）'
      }
    }
    find('Lower').hidden = find('Ratio').hidden = !split
    height.value = state.height
    resizeRows()
    const current = panes.find(p => p.letter === target.value) || panes.find(p => p.el.classList.contains('active')) || panes[0]
    options(target, panes, current?.letter)
    options(bottom, panes, panes.at(-1)?.letter)
    selectPane(panes)
    placeMenu()
  }
  function commit() {
    try { localStorage.setItem(key, JSON.stringify(state)) }
    catch { toast('この作業のレイアウトを保存できませんでした') }
    refresh()
  }
  function move(letter, direction) {
    const panes = ordered(), i = panes.findIndex(p => p.letter === letter)
    if (i < 0 || panes.length < 2) return
    const next = (i + direction + panes.length) % panes.length
    movePane(panes, state, i, next)
    commit()
    panes[i].el.scrollIntoView({block:'nearest', inline:'nearest'})
  }

  toggle.onclick = () => {
    if (!menu.hidden) return close()
    menu.hidden = false
    toggle.setAttribute('aria-expanded', 'true')
    refresh()
    choices.find(b => b.dataset.layoutMode === state.mode).focus({preventScroll:true})
  }
  find('Close').onclick = () => close(true)
  controls.addEventListener('keydown', event => {
    if (menu.hidden || event.key !== 'Escape') return
    event.stopPropagation()
    close(true)
  })
  const outside = e => {
    if (!menu.hidden && !menu.contains(e.target) && !toggle.contains(e.target)) close()
  }
  document.addEventListener('pointerdown', outside, true)
  document.addEventListener('focusin', outside)
  window.addEventListener('resize', placeMenu)
  for (const button of choices) button.onclick = () => {
    state.mode = button.dataset.layoutMode
    views.scrollLeft = views.scrollTop = 0
    commit()
  }
  bottom.onchange = () => { state.bottom = bottom.value; commit() }
  height.oninput = () => { state.height = Number(height.value); resizeRows() }
  height.onchange = commit
  target.onchange = () => selectPane(ordered())
  earlier.onclick = () => move(target.value, -1)
  later.onclick = () => move(target.value, 1)
  moveArt.onclick = () => move('設定画', 1)
  separate.onclick = () => {
    const panel = ordered().find(p => p.letter === target.value)
    if (!panel) return
    close(true)
    detach(panel)
  }
  refresh()
  function snapshot(){return {...state,order:[...state.order]}}
  function apply(next){
    if(modes.includes(next?.mode))state.mode=next.mode
    if(slots.includes(next?.bottom))state.bottom=next.bottom
    if(Number.isInteger(next?.height)&&next.height>=30&&next.height<=70)state.height=next.height
    if(Array.isArray(next?.order)&&next.order.every(s=>slots.includes(s)))state.order=[...new Set([...next.order,...slots])]
    commit()
  }
  return {refresh,snapshot,apply}
}
