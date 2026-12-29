// The selected folder belongs to this tab. All reads and writes explicitly
// carry its ID so changing folders in another window cannot redirect a save.
const current='astraCurrentProject'
export const project=sessionStorage.getItem(current)??window.__prismConnection?.lastProject??localStorage.getItem(current)??''
sessionStorage.setItem(current,project)
// The standalone Rust server marks its pages. Its root library persists
// imports like a named project.
export const rust=document.querySelector('meta[name="astra-runtime"]')?.content==='rust'
export const persistent=!!project||rust
export let basePath='',switching=false,directModels=false
let externalPath=''
const nativePicker=!!(window.__prismConnection&&window.ipc?.postMessage)
let folderRequest
if(nativePicker)Object.defineProperty(window,'__prismFolderReply',{value:response=>{
 if(!folderRequest||response.id!==folderRequest.id)return
 const pending=folderRequest
 folderRequest=null
 if(response.error)pending.reject(Error(response.error))
 else pending.resolve(response.value)
}})
export function workspaceDialog(action,params={}){
 if(folderRequest)return Promise.reject(Error('フォルダの選択を完了してください。'))
 return new Promise((resolve,reject)=>{
  const id=crypto.randomUUID()
  folderRequest={resolve,reject,id}
  try{window.ipc.postMessage(JSON.stringify({event:'workspace',id,action,...params}))}
  catch(e){folderRequest=null;reject(e)}
 })
}
function joinFolder(folder,rel){
 const sep=folder.includes('\\')?'\\':'/'
 return folder.replace(/[\\/]+$/,'')+sep+rel.replaceAll('/',sep)
}
export function localPath(rel){
 const prefix='Work/'+project+'/'
 if(externalPath&&rel.startsWith(prefix)){
  const path=rel.slice(prefix.length)
  return joinFolder(externalPath,directModels&&path.startsWith('Models/')?path.slice(7):path)
 }
 if(directModels&&project&&rel.startsWith('Projects/')){
  const parts=rel.split('/')
  if(parts[2]==='Models')parts.splice(2,1)
  return joinFolder(basePath,parts.join('/'))
 }
 return joinFolder(basePath,rel)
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
   if(input.model)options.headers['X-Astra-View']=input.view||'front'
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

export async function importFile(file,model='',view='front'){
 const result=await api('import',{model,view},file)
 if(!result?.name)throw Error(result?.error||'コピーに失敗しました。ファイル名と空き容量を確認してください。')
 return result.name
}

function loadProject(id){
 localStorage.setItem(current,id)
 sessionStorage.setItem(current,id)
 location.reload()
}
async function switchTo(id){
 switching=true
 await window.__prismFlush?.()
 loadProject(id)
}

// The lightweight preview is a property of the page address. Every model on a
// page therefore has the same quality, and a plain start is always full quality.
export const lite=new URLSearchParams(location.search).get('preview')==='1'
export async function switchQuality(){
 switching=true
 await window.__prismFlush?.()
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
 const forget=$('#forgetDialog'),confirm=$('#forgetConfirm'),cancel=$('#forgetCancel')
 const removed=$('#removedProjectList'),restoreFolders=$('#restoreFolders')
 const name=$('#currentProject'),path=$('#folderPath'),status=$('#freshError')
 let unavailable=false,parent=null,selected=null
 const attach=$('#attachDialog'),direct=$('#directModels')
 $('#parentControls').hidden=$('#pickWork').hidden=!nativePicker
 $('#pickParent').onclick=async()=>{
  if(!allowed())return
  try{
   const picked=await workspaceDialog('pick',{parent:true})
   if(!picked||!fresh.open)return
   parent=picked
   $('#resetParent').hidden=false
   field.oninput()
  }catch(e){status.textContent=e.message}
 }
 $('#resetParent').onclick=()=>{parent=null;$('#resetParent').hidden=true;field.oninput()}
 $('#pickWork').onclick=async()=>{
  if(!allowed())return
  try{
   const picked=await workspaceDialog('pick',{parent:false})
   if(!picked||!dialog.open)return
   selected=picked
   $('#attachPath').textContent=picked.path
   $('#attachError').textContent=''
   $('#directChoice').hidden=!!(picked.hasProject||picked.hasModels)
   direct.checked=!$('#directChoice').hidden&&picked.hasContents
   direct.onchange()
   attach.showModal()
  }catch(e){error.textContent=e.message}
 }
 direct.onchange=()=>{
  $('#attachDetails').textContent=selected.hasProject?'保存済みの作業設定で開きます。':
   (direct.checked?'既存のモデルは移動せず、この場所をライブラリにします。':'この場所の Models フォルダをライブラリにします。')+
   ' 作業情報、設定画、赤ペンの保存に必要なファイルとフォルダを作成します。'
 }
 $('#attachCancel').onclick=()=>attach.close()
 attach.oncancel=e=>{if($('#attachConfirm').disabled)e.preventDefault()}
 $('#attachConfirm').onclick=async()=>{
  if(!selected||!allowed())return
  $('#attachConfirm').disabled=$('#attachCancel').disabled=true
  try{
   const result=await workspaceDialog('attach',{token:selected.token,direct:direct.checked})
   if(typeof result?.id!=='string')throw Error(result?.error||'フォルダを開けませんでした。')
   if(result.id===project&&!unavailable){attach.close();dialog.close();return}
   switchTo(result.id)
  }catch(e){$('#attachError').textContent=e.message}
  finally{$('#attachConfirm').disabled=$('#attachCancel').disabled=false}
 }
 const allowed=()=>{
  if(unavailable||canSwitch())return true
  toast('保存や取り込みが終わってから作業を切り替えてください')
  return false
 }
 function showNew(){
  if(!allowed())return
  parent=null
  $('#resetParent').hidden=true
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
  $('#folderPreview').textContent=parent?joinFolder(parent.path,field.value.trim()||'…'):rust&&basePath?localPath('Projects/')+(field.value.trim()||'…'):'AstraViewer / Projects / '+(field.value.trim()||'…')
  create.disabled=!field.value.trim()
 }
 $('#cancelFresh').onclick=()=>fresh.close()
 fresh.oncancel=e=>{if(field.disabled)e.preventDefault()}
 $('#freshForm').onsubmit=async e=>{
  e.preventDefault()
  if(field.disabled||!field.value.trim())return
  create.disabled=field.disabled=$('#cancelFresh').disabled=$('#pickParent').disabled=$('#resetParent').disabled=true
  status.textContent=''
  try{
   const result=parent?await workspaceDialog('create',{name:field.value.trim(),token:parent.token}):await api('workspace',{action:'create',name:field.value.trim()})
   if(result?.id){switchTo(result.id);return}
   status.textContent=result?.error||'フォルダを作成できません。書き込み権限と空き容量を確認してください。'
  }catch(e){status.textContent=parent?e.message:'フォルダを作成できません。接続と保存先を確認してください。'}
  create.disabled=field.disabled=$('#cancelFresh').disabled=$('#pickParent').disabled=$('#resetParent').disabled=false
  field.focus()
 }
 function describe(info){
  name.textContent=info.name
  path.textContent=info.path
  directModels=!!info.direct
  externalPath=info.external?info.path:''
  if(info.external)basePath=window.__prismConnection?.directory||info.basePath||basePath
  else if(rust){
   const root=project?info.path.replace(/[\\/]+Projects[\\/]+[^\\/]+[\\/]*$/,''):info.path
   if(!project||root!==info.path)basePath=root
  }
  $('#switchWork').title=info.path+'　作業フォルダを切り替え'
  document.title=info.name+' · PRISM-D'
 }
 // External folders require a fresh native picker grant after removal.
 // Internal projects can be shown again by ID even in the browser.
 function askToForget(row){
  if(!allowed())return
  const active=row.id===project
  const hint=row.external?'再登録するにはデスクトップ版で「任意のフォルダを指定」から同じ場所を選んでください。':
   '「一覧から外した作業を戻す」から再表示できます。'
  $('#forgetPath').textContent=row.path
  $('#forgetHint').textContent=(active?'標準ライブラリに切り替えます。':'')+hint
  $('#forgetError').textContent=''
  confirm.onclick=async()=>{
   if(!allowed()||confirm.disabled)return
   cancel.disabled=confirm.disabled=true
   try{
    // Flush while the workspace ID is still valid. Never redirect a late
    // save for the removed project into the default library.
    if(active){
     switching=true
     await window.__prismFlush?.()
    }
    const result=await api('workspace',{action:'forget',id:row.id})
    if(result!==true)throw Error(result?.error||'一覧から外せませんでした。')
    if(active){loadProject('');return}
    forget.close()
    await showFolders()
    toast('「'+row.name+'」を一覧から外しました')
   }catch(e){
    if(active)switching=false
    $('#forgetError').textContent=e.message==='workspace'?'一覧から外せませんでした。保存先を確認してください。':e.message
   }finally{cancel.disabled=confirm.disabled=false}
  }
  forget.showModal()
 }
 cancel.onclick=()=>forget.close()
 forget.oncancel=e=>{if(confirm.disabled)e.preventDefault()}
 function addRestore(row,entry,label){
  const button=document.createElement('button')
  button.className='restoreWork'
  button.textContent='一覧に戻す'
  button.setAttribute('aria-label',row.name+' を一覧に戻す')
  button.onclick=async()=>{
   if(!allowed())return
   button.disabled=true
   try{
    const result=await api('workspace',{action:'restore',id:row.id})
    if(result!==true)throw Error(result?.error||'一覧に戻せませんでした。')
    if(!dialog.open)return
    await showFolders()
    list.querySelector('.projectRow[data-work-id="'+row.id+'"] button')?.focus()
    toast('「'+row.name+'」を一覧に戻しました')
   }catch(e){error.textContent=e.message==='workspace'?'一覧に戻せませんでした。保存先を確認してください。':e.message}
   finally{button.disabled=false}
  }
  entry.append(label,button)
  removed.append(entry)
  restoreFolders.hidden=false
 }
 async function showFolders(message=''){
  if(!unavailable&&!allowed())return
  error.textContent=message
  $('#folderLocation').hidden=true
  $('#folderTemporary').hidden=!hasTemporaryFiles()
  $('#closeFolder').hidden=unavailable
  list.textContent='読み込み中…'
  removed.replaceChildren()
  restoreFolders.hidden=true
  if(!dialog.open){restoreFolders.open=false;dialog.showModal()}
  try{
   const rows=await api('workspace',{action:'list',manage:true})
   if(!Array.isArray(rows))throw Error()
   list.replaceChildren()
   if(!basePath)basePath=rows.find(row=>row.id==='')?.path||''
   for(const row of rows){
    const entry=document.createElement('div')
    entry.className='projectRow'
    entry.dataset.workId=row.id
    const button=document.createElement('button')
    const label=document.createElement('span')
    label.textContent=row.name
    if(row.removed){addRestore(row,entry,label);continue}
    button.title=row.path
    if(row.external){
     const detail=document.createElement('small')
     detail.textContent=row.path
     label.append(detail)
    }
    button.append(label)
    if(row.unavailable){
     button.disabled=true
     button.append('未接続')
    }else if(row.id===project&&!unavailable){
     button.setAttribute('aria-current','true')
     button.append('使用中')
     button.onclick=()=>dialog.close()
     describe(row)
     $('#folderLocation').hidden=false
    }else button.onclick=()=>switchTo(row.id)
    entry.append(button)
    if(rust&&row.id){
     const remove=document.createElement('button')
     remove.className='forgetWork'
     remove.textContent='一覧から外す'
     remove.setAttribute('aria-label',row.name+' を一覧から外す')
     remove.setAttribute('aria-haspopup','dialog')
     remove.onclick=()=>askToForget(row)
     entry.append(remove)
    }
    list.append(entry)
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
   if(info.external&&!window.__prismConnection)basePath=(await api('workspace',{action:'list'})).find(row=>row.id==='')?.path||''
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
