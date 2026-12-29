'use strict'
// node --test tests/desktop-bridge.cjs
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {randomUUID} = require('node:crypto')
const source = fs.readFileSync(path.join(__dirname, '..', 'web', 'desktop.js'))
const desktop = import('data:text/javascript;base64,' + source.toString('base64'))
const limit = 8 * 1024 * 1024

async function bridge(t, api, project = '') {
  const {setupDesktop} = await desktop
  const messages = []
  const ipc = {postMessage(text) {
    assert.equal(typeof text, 'string')
    assert(Buffer.byteLength(text) <= limit)
    messages.push(JSON.parse(text))
  }}
  global.window = {ipc}
  t.after(() => {delete global.window})
  setupDesktop({project, api})
  assert.deepEqual(messages.shift(), {event: 'ready', project, version: 1})
  return {messages, dispatch: req => window.__prismDispatch({...req, project: req?.project ?? project})}
}

test('registration examples use the actual executable and escape PowerShell arguments', async () => {
  const {connectionText} = await desktop
  const config = {command: "D:/It's here/Prism-D.exe", directory: 'D:/作業 X'}
  assert.match(connectionText(config, 'codex'), /It''s here/)
  assert.match(connectionText(config, 'claude'), /^claude mcp add --transport stdio --scope user prism-d -- /)
  const target = JSON.parse(connectionText(config, 'json', 'project-1')).mcpServers['prism-d']
  const isolated = JSON.parse(connectionText({...config, blender:'unused'},'json','project-1',true)).mcpServers['prism-d-reviewer']
  assert.deepEqual(isolated.args, ['--mcp','--data-dir',config.directory,'--project','project-1','--reviewer'])
  assert.deepEqual(target, {command: config.command, args: ['--mcp','--data-dir',config.directory,'--project','project-1']})
})

test('only explicit DCC choices are included in the MCP registration',async()=>{
 const {connectionText}=await desktop
 const config={command:'D:/PRISM-D.exe',directory:'D:/workspace',angelo:'D:/Apps/Angelo.exe',blender:'D:/Apps/blender.exe'}
 const server=JSON.parse(connectionText(config,'json','work')).mcpServers['prism-d']
 assert.deepEqual(server.args.slice(-4),['--blender-exe',config.blender,'--angelo-exe',config.angelo])
})

test('a browser session or a subframe has no desktop bridge', async t => {
  const {setupDesktop} = await desktop
  t.after(() => {delete global.window})
  for (const browser of [{}, {ipc: {}}, {ipc: {postMessage: assert.fail}, top: {}}]) {
    global.window = browser
    setupDesktop({project: '', api: {}})
    assert.equal(window.__prismDispatch, undefined)
  }
})

test('only registered desktop commands are routed and JSON stays data', async t => {
  const methods = ['proposeLibrary', 'loadModel', 'listParts', 'getCamera', 'setCamera',
    'submit', 'getResults', 'cancel', 'inspect','getLiveEdges','listBundles','selectParts','getSelectedParts','getLayout','setLayout','captureView','getMemory','setDisplay','compareChanges']
  const api = Object.fromEntries(methods.map(method => [method, async input => ({method, input})]))
  let unexpected = 0
  api.exportReport = api.listModels = () => {unexpected++}
  const {messages, dispatch} = await bridge(t, api, '作業 1')
  const {setupDesktop} = await desktop
  setupDesktop({project: '', api: {}})
  assert.equal(messages.length, 0)
  assert.throws(() => {window.__prismDispatch = () => {}}, TypeError)
  for (const method of methods) {
    const input = {id: '衣装/テスト\"\n.glb', request: '");window.unknown();("'}
    const id = randomUUID()
    await dispatch({id, method, input})
    assert.deepEqual(messages.shift(), {event: 'reply', id, result: {method, input}})
  }
  for (const method of ['status', 'listModels', 'modelInfo', 'exportReport', 'toString',
    'constructor', '__proto__', 'getCamera()', ['getCamera']]) {
    const id = randomUUID()
    await dispatch({id, method})
    const rejected = messages.shift()
    assert.equal(rejected.id, id)
    assert.equal(rejected.event, 'reply')
    assert.equal(typeof rejected.error, 'string')
    assert(!('result' in rejected))
  }
  await dispatch({id: randomUUID(), method: 'getCamera', project: '切替後'})
  assert.match(messages.shift().error, /作業/)
  assert.equal(unexpected, 0)
})

test('invalid envelopes are not routed, replies and failures preserve the request ID', async t => {
  let calls = 0, finish
  const {messages, dispatch} = await bridge(t, {
    loadModel: () => new Promise(resolve => {calls++; finish = resolve}),
    cancel: async () => {throw Error('検査が見つかりません')},
    getCamera: input => input,
  })
  for (const id of [null, {}, false, [], '', 'not-a-uuid']) await dispatch({id, method: 'loadModel'})
  assert.equal(calls, 0)
  assert.equal(messages.length, 0)
  for (const input of [null, 'javascript:noop()', 0, []]) {
    await dispatch({id: randomUUID(), method: 'loadModel', input})
    assert.match(messages.shift().error, /JSON/)
  }
  const id = randomUUID(), second = randomUUID()
  const request = {id, method: 'loadModel'}
  const pending = dispatch(request)
  await dispatch(request)
  assert.equal(calls, 1)
  await dispatch({id: second, method: 'cancel'})
  assert.deepEqual(messages.shift(), {event: 'reply', id: second, error: '検査が見つかりません'})
  finish({slot: 'a'})
  await pending
  assert.deepEqual(messages.shift(), {event: 'reply', id, result: {slot: 'a'}})
  await dispatch({id: randomUUID(), method: 'getCamera'})
  assert.deepEqual(messages.shift().result, {})
})

test('skip embedded images, preserve progress and summarize oversized UTF-8 replies', async t => {
  const huge = '画'.repeat(Math.ceil(limit / 3))
  const entry = {
    step: {kind: 'layers', label: '質感'}, warnings: ['警告'], rows: [['項目', 10]],
    images: [{label: 'カラー', url: 'data:image/png;base64,' + 'A'.repeat(limit)}],
    data: {count: 10},
  }
  const report = {id: 'inspection', steps: [entry]}
  const progress = {id: report.id, state: 'completed', done: 1, total: 1}
  const {messages, dispatch} = await bridge(t, {
    inspect: () => report,
    getResults: () => ({...progress, report}),
    proposeLibrary: () => ({prompt: huge}),
  })
  await dispatch({id: randomUUID(), method: 'inspect'})
  assert.deepEqual(messages.shift().result, {
    id: report.id, imagesOmitted: true, steps: [{...entry, images: [{label: 'カラー'}]}],
  })
  assert(entry.images[0].url.length > limit, 'the source report is still exportable')
  entry.data = {large: huge}
  await dispatch({id: randomUUID(), method: 'getResults', input: {id: report.id}})
  assert.deepEqual(messages.shift().result, {
    ...progress, report: {
      id: report.id, imagesOmitted: true, summaryOnly: true,
      steps: [{step: entry.step, warnings: entry.warnings, rowCount: 1, imageCount: 1}],
    },
  })
  await dispatch({id: randomUUID(), method: 'proposeLibrary'})
  assert.match(messages.shift().error, /8 MiB/)
})
