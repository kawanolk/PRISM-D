'use strict'

// Run with node --test tests/library.cjs. All responses are local fixtures.
const {test}=require('node:test')
const assert=require('node:assert/strict')
const path=require('node:path')
const {chromium}=require('playwright-core')

test('library browsing, retained search and bounded row count',async t=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined})
 t.after(()=>browser.close())
 const page=await browser.newPage()
 const errors=[]
 page.on('pageerror',e=>errors.push(e.message))
 await page.route('**/*',route=>route.fulfill({
  contentType:'text/html',body:'<input type="search"><div id="list" style="width:300px;height:384px"></div>'
 }))
 await page.goto('http://prism.test/')
 const source=rel=>path.join(__dirname,'..',rel)
 await page.addStyleTag({path:source('web/style.css')})
 await page.addStyleTag({path:source('web/library.css')})
 await page.addScriptTag({path:source('node_modules/lucide/dist/umd/lucide.min.js')})
 await page.addScriptTag({type:'module',content:require('node:fs').readFileSync(source('web/library.js'),'utf8')+
  '\nwindow.libraryTree=libraryTree'})
 await page.waitForFunction(()=>window.libraryTree)
 await page.evaluate(()=>{
  const search=document.querySelector('input'),list=document.querySelector('#list')
  const model=id=>({id,type:'local'})
  const item=a=>{
   const el=document.createElement('button')
   el.className='item'
   el.textContent=a.id
   return el
  }
  window.rows=['ガラ/v2/main.glb','ガラ/v1/main.glb','root.vrm'].map(model)
  window.selected=[null,undefined]
  window.init=project=>{
   const tree=window.libraryTree({list,search,pref:k=>project+':'+k,refresh:()=>refresh()})
   const refresh=()=>tree.render(window.rows.filter(a=>tree.matches(a,search.value)),item,'empty',window.selected)
   window.refresh=refresh
   refresh()
  }
  init('one')
 })
 const files=page.locator('.item'),folders=page.locator('.libraryFolder'),search=page.locator('input')
 assert.deepEqual(await files.allTextContents(),['root.vrm'])
 assert.equal(await folders.count(),1)
 await folders.first().click()
 assert.equal(await folders.count(),3)
 await folders.nth(1).focus()
 await page.keyboard.press('Enter')
 assert.deepEqual(await files.allTextContents(),['ガラ/v1/main.glb','root.vrm'])
 await folders.first().click()
 assert.equal(await files.count(),1)
 await search.fill('els')
 assert.equal(await files.count(),0)
 assert.equal(await page.locator('.empty').textContent(),'empty')
 const query='Models\\カ\u3099ラ\\V2'
 await search.fill(query)
 assert.deepEqual(await files.allTextContents(),['ガラ/v2/main.glb'])
 assert.equal(await folders.count(),2)
 await page.evaluate(()=>init('two'))
 assert.equal(await search.inputValue(),'')
 await page.evaluate(()=>init('one'))
 assert.equal(await search.inputValue(),query)
 await search.fill('')
 assert.equal(await files.count(),1)
 await page.evaluate(()=>{window.selected=['ガラ/v2/main.glb'];refresh()})
 assert.deepEqual(await files.allTextContents(),['ガラ/v2/main.glb','root.vrm'])
 await page.evaluate(()=>{
  window.rows=Array.from({length:10000},(_,i)=>({id:i+'.glb',type:'local'}))
  refresh()
  const list=document.querySelector('#list')
  list.scrollTop=list.scrollHeight
 })
 await page.getByText('9999.glb',{exact:true}).waitFor({state:'visible'})
 assert.ok(await files.count()<24)
 await page.evaluate(()=>{document.querySelector('#list').scrollTop=320000})
 await page.getByText('5000.glb',{exact:true}).waitFor({state:'visible'})
 const texts=await files.allTextContents()
 assert.ok(texts.length<24)
 assert.deepEqual(texts,texts.slice().sort((a,b)=>parseInt(a)-parseInt(b)))
 assert.deepEqual(errors,[])
})
