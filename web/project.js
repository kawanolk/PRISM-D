// The selected folder belongs to this tab. All reads and writes explicitly
// carry its ID so changing folders in another window cannot redirect a save.
const current='astraCurrentProject'
export const project=sessionStorage.getItem(current)??localStorage.getItem(current)??''
sessionStorage.setItem(current,project)
// The standalone Rust server marks its pages. Its root library persists
// imports like a named project.
export const rust=document.querySelector('meta[name="astra-runtime"]')?.content==='rust'
export const persistent=!!project||rust
export let basePath='',switching=false
export function localPath(rel){
 const sep=basePath.includes('\\')?'\\':'/'
 return basePath.replace(/[\\/]+$/,'')+sep+rel.replaceAll('/',sep)
}
export const pref=key=>project?'astra:'+project+':'+key:key
export const host=location.hostname==='astra.local'&&window.chrome?.webview
const headers=project?{'X-Astra-Project':project}:{}
let requestNumber=crypto.getRandomValues(new Uint32Array(1))[0]&0x3fffffff
const waiting=new Map()
export function onLibraryChange(refresh){
 if(host)host.addEventListener('message',({data})=>{
  if(data.event==='libraryChanged'){refresh();return}
  waiting.get(data.id)?.(data.value)
  waiting.delete(data.id)
 })
}

function desktop(cmd,input,file){
 return new Promise((resolve,reject)=>{
  const id=++requestNumber
  waiting.set(id,resolve)
  const msg={cmd,id,input,project}
  try{
   if(file)host.postMessageWithAdditionalObjects(msg,[file])
   else host.postMessage(msg)
  }catch(e){waiting.delete(id);reject(e)}
 })
}

export async function api(cmd,input=null,file=null){
 if(host)return desktop(cmd,input,file)
 const read=cmd==='library'||cmd==='ping'
 const options={cache:'no-store',headers:{...headers}}
 if(!read){
  options.method='POST'
  options.headers['X-Astra']='1'
  if(file){
   options.headers['X-Astra-File']=encodeURIComponent(file.name)
   options.headers['X-Astra-Model']=encodeURIComponent(input.model)
   options.body=file
  }else if(input!==null){
   options.headers['Content-Type']='application/json'
   options.body=JSON.stringify(input)
  }
 }
 const result=await fetch('/'+cmd,options)
 if(!result.ok)throw Error(cmd)
 return result.json()
}

export async function importFile(file,model=''){
 const result=await api('import',{model},file)
 if(!result?.name)throw Error(result?.error||'コピーに失敗しました。ファイル名と空き容量を確認してください。')
 return result.name
}

function switchTo(id){
 switching=true
 localStorage.setItem(current,id)
 sessionStorage.setItem(current,id)
 location.reload()
}

// The lightweight preview is a property of the page address. Every model on a
// page therefore has the same quality, and a plain start is always full quality.
export const lite=new URLSearchParams(location.search).get('preview')==='1'
export function switchQuality(){
 switching=true
 const url=new URL(location.href)
 if(lite)url.searchParams.delete('preview')
 else url.searchParams.set('preview','1')
 location.replace(url)
}

function suggestedName(){
 const now=new Date()
 const two=n=>String(n).padStart(2,'0')
 return [now.getFullYear(),two(now.getMonth()+1),two(now.getDate())].join('-')+'_'+
        [now.getHours(),now.getMinutes(),now.getSeconds()].map(two).join('')
}

export function setupProjects({$,toast,canSwitch,hasTemporaryFiles}){
 const fresh=$('#freshDialog'),field=$('#projectName'),create=$('#freshConfirm')
 const dialog=$('#folderDialog'),list=$('#projectList'),error=$('#folderError')
 const name=$('#currentProject'),path=$('#folderPath'),status=$('#freshError')
 let unavailable=false
 const allowed=()=>{
  if(unavailable||canSwitch())return true
  toast('保存や取り込みが終わってから作業を切り替えてください')
  return false
 }
 function showNew(){
  if(!allowed())return
  field.value=suggestedName()
  $('#freshTemporary').hidden=!hasTemporaryFiles()
  status.textContent=''
  field.oninput()
  fresh.showModal()
  field.select()
 }
 $('#newWork').onclick=showNew
 field.oninput=()=>{
  status.textContent=''
  $('#folderPreview').textContent=rust&&basePath?localPath('Projects/')+(field.value.trim()||'…'):'AstraViewer / Projects / '+(field.value.trim()||'…')
  create.disabled=!field.value.trim()
 }
 $('#cancelFresh').onclick=()=>fresh.close()
 fresh.oncancel=e=>{if(field.disabled)e.preventDefault()}
 $('#freshForm').onsubmit=async e=>{
  e.preventDefault()
  if(field.disabled||!field.value.trim())return
  create.disabled=field.disabled=$('#cancelFresh').disabled=true
  status.textContent=''
  try{
   const result=await api('workspace',{action:'create',name:field.value.trim()})
   if(result?.id){switchTo(result.id);return}
   status.textContent=result?.error||'フォルダを作成できません。書き込み権限と空き容量を確認してください。'
  }catch{status.textContent='フォルダを作成できません。接続と保存先を確認してください。'}
  create.disabled=field.disabled=$('#cancelFresh').disabled=false
  field.focus()
 }
 function describe(info){
  name.textContent=info.name
  path.textContent=info.path
  if(rust){
   const root=project?info.path.replace(/[\\/]+Projects[\\/]+[^\\/]+[\\/]*$/,''):info.path
   if(!project||root!==info.path)basePath=root
  }
  $('#switchWork').title=info.path+'　作業フォルダを切り替え'
  document.title=info.name+' · PRISM-D'
 }
 async function showFolders(message=''){
  if(!unavailable&&!allowed())return
  error.textContent=message
  $('#folderLocation').hidden=true
  $('#folderTemporary').hidden=!hasTemporaryFiles()
  $('#closeFolder').hidden=unavailable
  list.textContent='読み込み中…'
  dialog.showModal()
  try{
   const rows=await api('workspace',{action:'list'})
   if(!Array.isArray(rows))throw Error()
   list.replaceChildren()
   for(const row of rows){
    const button=document.createElement('button')
    const label=document.createElement('span')
    label.textContent=row.name
    button.title=row.path
    button.append(label)
    if(row.id===project&&!unavailable){
     button.setAttribute('aria-current','true')
     button.append('使用中')
     button.onclick=()=>dialog.close()
     describe(row)
     $('#folderLocation').hidden=false
    }else button.onclick=()=>switchTo(row.id)
    list.append(button)
   }
  }catch{
   const base=document.createElement('button')
   base.textContent='標準ライブラリを開く'
   base.onclick=()=>switchTo('')
   list.replaceChildren(base)
   error.textContent='フォルダ一覧を読み込めませんでした。保存先を確認してください。'
  }
 }
 $('#switchWork').onclick=()=>showFolders()
 $('#closeFolder').onclick=()=>dialog.close()
 dialog.oncancel=e=>{if(unavailable)e.preventDefault()}
 $('#folderNew').onclick=showNew
 $('#openFolder').hidden=!host
 $('#openFolder').onclick=async()=>{
  try{if(await api('folder'))return}catch{}
  error.textContent='フォルダを開けませんでした。保存先を確認してください。'
 }
 $('#copyFolder').onclick=async()=>{
  try{
   await navigator.clipboard.writeText(path.textContent)
   $('#copyFolder').textContent='コピーしました'
   setTimeout(()=>$('#copyFolder').textContent='パスをコピー',1800)
  }catch{error.textContent='表示されたパスを選択してコピーしてください。'}
 }
 return async()=>{
  if(!project&&!rust)return true
  try{
   const info=await api('workspace',{action:'info'})
   if(!info?.path)throw Error(info?.error||'作業フォルダを開けませんでした。')
   describe(info)
   return true
  }catch(e){
   unavailable=true
   name.textContent='保存先を確認'
   await showFolders(e.message+' 別の作業を選んでください。')
   return false
  }
 }
}
