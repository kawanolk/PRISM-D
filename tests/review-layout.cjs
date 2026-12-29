'use strict'

// node --test tests/review-layout.cjs. Chromium renders real CSS geometry and
// canvas pixels. All requests are fixtures, without a server or GPU models.
const {test}=require('node:test')
const assert=require('node:assert/strict')
const path=require('node:path')
const fs=require('node:fs')
const {chromium}=require('playwright-core')

async function reviewPage(t){
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined})
 t.after(()=>browser.close())
 const page=await browser.newPage()
 const source=rel=>fs.readFileSync(path.join(__dirname,'..',rel),'utf8')
 const resources={
  '/review.js':source('web/review.js')+'\nexport {snapshot,locate}',
  '/review-edges.js':source('web/review-edges.js'),
  '/project.js':source('web/project.js'),
  '/three.module.js':source('node_modules/three/build/three.module.js'),
  '/three.core.js':source('node_modules/three/build/three.core.js')
 }
 await page.route('**/*',route=>{
  const url=new URL(route.request().url())
  if(url.pathname!=='/')return route.fulfill({contentType:'text/javascript',body:resources[url.pathname]||''})
  return route.fulfill({contentType:'text/html',body:`
   <!doctype html><script type="importmap">{"imports":{"three":"/three.module.js"}}</script>
   <style>
    #views{display:flex;overflow:auto;gap:1px;width:100%;height:420px}
    section{flex:1;min-width:180px;min-height:200px}
    .stage{height:calc(100% - 64px)}
    img{width:100%;height:100%;object-fit:contain}
    #views.split{display:grid;grid-template-columns:repeat(3,1fr)}
    #views.split .drawing{grid-column:1/-1}
    #views.quad{display:grid;grid-template-columns:repeat(2,1fr);grid-auto-rows:300px}
    @media(max-width:640px){#views.strip{flex-direction:column}}
   </style><div id="views"></div>`})
 })
 await page.goto('http://prism.test/')
 return page
}

test('red pen follows rows, full-width drawings, and scrolled panels',async t=>{
 const page=await reviewPage(t)
 await page.evaluate(async()=>{
  const {snapshot,locate}=await import('/review.js')
  const {Group,OrthographicCamera,Vector3}=await import('three')
  const views=document.querySelector('#views')
  window.capture=async({layout,letters,empty,scroll})=>{
   views.className=layout
   views.replaceChildren()
   const panes=[]
   for(const [i,letter] of [...letters].entries()){
    const el=document.createElement('section')
    el.innerHTML='<div class="heading"><b></b></div><div class="stage"></div>'
    el.style.order=i
    // Deliberately supply the panes in reverse DOM order.
    views.prepend(el)
    const stage=el.querySelector('.stage')
    const canvas=document.createElement('canvas')
    const ctx=canvas.getContext('2d')
    ctx.fillStyle='rgb('+(i+1)*20+',50,60)'
    ctx.fillRect(0,0,canvas.width,canvas.height)
    const p={el,stage,letter,a:letter===empty?null:{id:letter}}
    if(letter==='R'){
     p.reference=true
     el.className='drawing'
     const img=new Image()
     img.src=canvas.toDataURL()
     stage.append(img)
     await img.decode()
    }else Object.assign(p,{cam:new OrthographicCamera(),root:new Group(),orbit:{target:new Vector3()},
     r:{domElement:canvas,render(){}},buttons:[],toonRig:{visible:false}})
    panes.unshift(p)
   }
   views.scrollTop=scroll?views.scrollHeight:0
   views.scrollLeft=scroll?views.scrollWidth:0
   const {plate,frames}=snapshot(panes,a=>a.id)
   return {width:plate.width,height:plate.height,scroll:views.scrollTop+views.scrollLeft,
    cells:frames.map(({info:{letter,rect}})=>{
     const [x,y,w,h]=rect,center=[x+w/2,y+h/2]
     const color=plate.getContext('2d').getImageData(...center,1,1).data[0]
     const hit=locate({points:[center]},frames)?.panel
     return {letter,x,y,w,h,color,hit}
    })}
  }
 })
 async function check(layout,letters,empty,scroll=false){
  const result=await page.evaluate(args=>window.capture(args),{layout,letters,empty,scroll})
  const {width,height,cells}=result
  assert.ok(width<=3000&&height<=3000&&width*height<=4200000)
  assert.equal(cells.map(c=>c.letter).join(''),letters.replace(empty||'',''))
  if(scroll)assert.ok(result.scroll>0)
  for(const {letter,x,y,w,h,color,hit} of cells){
   assert.ok(x>=0&&y>=0&&w>0&&h>0&&x+w<=width&&y+h<=height)
   assert.equal(hit,letter)
   assert.equal(color,(letters.indexOf(letter)+1)*20)
  }
  return cells
 }
 const row=await check('strip','ARBC')
 assert.ok(row.every(c=>c.y===row[0].y))
 const [a,b,c,r]=await check('split','ABCR')
 assert.ok(a.y===b.y&&a.y===c.y&&r.y>a.y+a.h&&r.x===a.x&&r.w>a.w+b.w)
 const grid=await check('quad','ARBC')
 assert.ok(grid[0].y===grid[1].y&&grid[2].y===grid[3].y&&grid[2].y>grid[0].y)
 assert.equal(grid[1].x,grid[3].x)
 const partial=await check('quad','ARBC','B')
 assert.equal(partial[1].x,partial[2].x,'an empty slot does not shift the following column')
 await page.setViewportSize({width:2400,height:1600})
 for(const letters of ['ABCDR','ABCDER','ABCDEFR']){
  const cells=await check('quad',letters)
  assert.deepEqual(await check('quad',letters,null,true),cells)
 }
 await page.setViewportSize({width:780,height:844})
 const strip=await check('strip','ABCDEFR')
 assert.deepEqual(await check('strip','ABCDEFR',null,true),strip)
 await page.setViewportSize({width:390,height:844})
 const column=await check('strip','ABCDEF',null,true)
 assert.ok(column.every((cell,i)=>cell.x===0&&(!i||cell.y>column[i-1].y)))
})

test('red pen saves sharp and UV instructions, including repeated clicks and undo',async t=>{
 const page=await reviewPage(t)
 page.setDefaultTimeout(10000)
 await page.evaluate(()=>{
  document.querySelector('style').remove()
  document.body.innerHTML='<button id="redPen">赤ペン</button><button id="noteHistory">履歴</button><div id="views" style="display:flex;width:641px;height:320px"></div>'
 })
 for(const name of ['style','review','theme'])await page.addStyleTag({path:path.join(__dirname,'../web',name+'.css')})
 await page.evaluate(async()=>{
  const {setupReview}=await import('/review.js')
  const T=await import('three')
  const $=selector=>document.querySelector(selector)
  const panels=['A','B'].map(letter=>{
   const el=document.createElement('section')
   el.innerHTML='<div class="stage"></div><div class="heading" hidden><b>Fixture</b></div>'
   $('#views').append(el)
   const geometry=new T.BufferGeometry()
   geometry.setAttribute('position',new T.Float32BufferAttribute([-.8,-.8,0,.8,-.8,0,0,.8,0],3))
   geometry.setAttribute('uv1',new T.Float32BufferAttribute([0,0,1,0,0,1],2))
   const mesh=new T.Mesh(geometry,new T.MeshBasicMaterial())
   mesh.name='Collar'
   const root=new T.Group(),cam=new T.OrthographicCamera(-1,1,1,-1,.01,100)
   cam.position.z=2;cam.updateMatrixWorld()
   root.add(mesh);root.updateMatrixWorld()
   const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d')
   ctx.fillStyle=letter==='A'?'#f0f0f0':'#ccddee';ctx.fillRect(0,0,300,150)
   const uv=letter==='B'?{canvas,channel:'uv1',origin:[.1,.9],scale:[.8,-.8]}:null
   return {el,letter,stage:el.firstChild,a:{id:letter},root,cam,display:{uv},
    r:{domElement:canvas,render(){if(uv)throw Error('incorrect 3D rendering in UV view')}},
    buttons:[],toonRig:{visible:false},orbit:{target:new T.Vector3()}}
  })
  setupReview({$,panels,title:a=>a.id,toast:m=>{throw Error(m)},request:async data=>{
   if(data.action==='list')return []
   window.saved=data
   return {id:'test'}
  }})
 })
 await page.click('#redPen')
 const click=async(x,y)=>{
  const rect=await page.locator('#ink').boundingBox()
  await page.mouse.click(rect.x+x*rect.width/643,rect.y+(34+y)*rect.height/354)
  await page.waitForFunction(()=>!document.querySelector('#inkStatus').textContent.includes('確認中'))
 }
 await page.click('[data-ink=sharp]')
 await click(160,270)
 assert.match(await page.innerText('#inkStatus'),/Collar.*追加/)
 await click(160,270)
 assert.match(await page.innerText('#inkStatus'),/解除/)
 assert.ok(await page.isDisabled('#inkSave'))
 await page.click('#inkUndo')
 assert.ok(await page.isEnabled('#inkSave'))
 await page.click('#inkRedo')
 assert.ok(await page.isDisabled('#inkSave'))
 await page.click('#inkUndo')
 await page.click('[data-ink=seam]')
 await click(355,160)
 assert.match(await page.innerText('#inkStatus'),/Collar.*追加/)
 await page.fill('#inkComment','襟の確認')
 await page.click('#inkSave')
 const result=await page.evaluate(()=>window.saved)
 assert.deepEqual(result.marks.map(m=>[m.anchor.panel,m.edge.action,m.edge.vertices]),[
  ['A','markSharp',[0,1]],['B','markSeam',[2,0]]
 ])
 assert.equal(result.panels[1].uvLayout.channel,'uv1')
 assert.match(result.comment,/襟の確認\nA.*シャープ.*\nB.*UV分割/)
 assert.match(result.image,/^data:image\/png;base64,/)
})
