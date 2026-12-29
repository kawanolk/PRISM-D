'use strict';

// node --test tests/proposal.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const source = readFileSync(require.resolve('../web/proposal.js'));
const proposal = import('data:text/javascript;base64,'+source.toString('base64'));
const model = (id, extra) => ({type:'local', id, url:'Projects/private/Models/'+id, ...extra});

test('common prefixes use existing spelling and other files use their format', async () => {
  const {proposeLibrary, proposalTree} = await proposal;
  const items = [
    model('SampleV2_T01_01_Bodice_R.glb'), model('samplev2-01.fbx'),
    model('SampleV2/v2/test.vrm'), model('素体.VRM')
  ];
  const input = structuredClone(items);
  const {rows} = proposeLibrary(items);
  assert.deepEqual(Object.fromEntries(rows.map(r=>[r.from,r.to])), {
    'SampleV2_T01_01_Bodice_R.glb':'SampleV2/SampleV2_T01_01_Bodice_R.glb',
    'samplev2-01.fbx':'SampleV2/samplev2-01.fbx',
    'SampleV2/v2/test.vrm':'SampleV2/v2/test.vrm',
    '素体.VRM':'VRM/素体.VRM'
  });
  const byFormat = proposeLibrary(items,'format');
  assert.ok(byFormat.rows.some(r=>r.to==='FBX/samplev2-01.fbx'));
  assert.deepEqual(items,input);
  assert.equal(proposalTree(['a.glb','v2/sub/b.glb','v2/c.fbx']),
    'Models/\n├─ v2/\n│  ├─ sub/\n│  │  └─ b.glb\n│  └─ c.fbx\n└─ a.glb');
});

test('protect linked, adopted and nested items, including folder and filename conflicts', async () => {
  const {proposeLibrary} = await proposal;
  const {rows} = proposeLibrary([
    model('saved.glb',{adopted:true}), model('linked.vrm',{referenceFile:'drawing.png'}),
    model('body.GLB'), model('GLB/Body.glb'), model('part.GLB'), model('GLB/PART.glb/x.glb'),
    model('root.fbx'), model('FBX/test.fbx'), model('fbx/other.fbx'),
    model('が.glb'), model('GLB/か\u3099.glb')
  ],'format');
  assert.equal(rows.length,11);
  assert.ok(rows.every(r=>r.from===r.to));
});

test('prompt includes only library-relative paths, the request and safeguards', async () => {
  const {proposeLibrary,proposalPrompt} = await proposal;
  const plan = proposeLibrary([
    model('画面用.vrm',{referenceFile:'secret.png'}),model('temp.glb',{file:{}}),
    model('gone.glb',{missing:true}),model('cache.glb',{type:'texture'}),model('empty.glb',{url:null}),
    model('C:/unsafe.vrm'),model('/absolute.glb'),model('..\\parent.glb'),model('a/../alias.glb'),
    model('line\nbreak.glb'),model('a\u202E.glb'),model('comp.png')
  ]);
  assert.deepEqual(plan.rows,[{from:'画面用.vrm',to:'画面用.vrm'}]);
  const prompt = proposalPrompt(plan);
  assert.match(prompt,/画面用\.vrm/);
  assert.match(prompt,/設定画の関連付け/);
  assert.match(prompt,/実行しない/);
  assert.doesNotMatch(prompt,/secret|Projects|private/);
});

test('when references lock all rows, suggest where to save future revisions',async()=>{
  const {libraryPlan}=await proposal
  const plan=libraryPlan([model('A_01.glb',{adopted:true}),model('A_02.vrm',{referenceFile:'ref.png'})],{request:'版ごとに分ける'})
  assert.deepEqual(plan.future,['A/次版/モデル名.拡張子'])
  assert.ok(plan.rows.every(row=>row.from===row.to))
  assert.match(plan.prompt,/版ごとに分ける/)
  assert.match(plan.prompt,/A\/次版/)
  assert.throws(()=>libraryPlan([],{method:'run'}))
  assert.throws(()=>libraryPlan([],{path:'C:/'}))
})

test('direct workspaces do not suggest an extra Models folder',async()=>{
  const {libraryPlan}=await proposal
  const answer=libraryPlan([model('試作.glb')],{},true)
  assert.match(answer.prompt,/作業フォルダ/)
  assert.doesNotMatch(answer.prompt,/Models/)
})

test('reserved Windows stems use a format folder, empty libraries get a starter tree', async () => {
  const {proposeLibrary,proposalPrompt} = await proposal;
  const plan = proposeLibrary([model('CON_1.glb'),model('CON_2.glb')]);
  assert.ok(plan.rows.every(r=>r.to.startsWith('GLB/')));
  const prompt = proposalPrompt(proposeLibrary([]));
  for(const type of ['GLB/', 'VRM/', 'FBX/'])assert.ok(prompt.includes(type));
});
