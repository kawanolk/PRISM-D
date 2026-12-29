// The camera is on +X for the model's left side. All presets keep the same
// distance. A small Z component avoids the OrbitControls pole singularity.
const diagonal=5/Math.sqrt(2)
export const views=[
 ['front','正面',[0,0,5]],
 ['left','左',[5,0,0]],
 ['right','右',[-5,0,0]],
 ['back','背面',[0,0,-5]],
 ['top','上',[0,5,.0001]],
 ['bottom','下',[0,-5,.0001]],
 ['frontLeft','左斜め',[diagonal,0,diagonal]],
 ['frontRight','右斜め',[-diagonal,0,diagonal]],
 ['backRight','背面右斜め',[-diagonal,0,-diagonal]],
 ['backLeft','背面左斜め',[diagonal,0,-diagonal]],
].map(([key,name,position])=>({key,name,position}))

export function setupViewpoints({angles,heading,onChange}){
 const select=document.createElement('select')
 select.id='artDirection'
 select.setAttribute('aria-label','設定画の方向')
 select.title='設定画の方向を切り替えます。✓ は画像が登録された方向です'
 heading.querySelector('.push').before(select)
 const buttons=views.map(({key,name},index)=>{
  const b=document.createElement('button')
  b.type='button'
  b.textContent=name
  b.dataset.view=key
  b.onclick=()=>onChange(index)
  angles.append(b)
  select.add(new Option(name,key))
  return b
 })
 select.onchange=()=>onChange(select.selectedIndex)
 return function show(current,assigned){
  select.value=current
  for(const [i,b] of buttons.entries()){
   const {key,name}=views[i],loaded=assigned.has(key)
   const pressed=current===key
   const text=(loaded?'✓　':'')+name
   if(select.options[i].text!==text)select.options[i].text=text
   b.setAttribute('aria-pressed',String(pressed))
   b.classList.toggle('on',pressed)
   b.classList.toggle('hasDrawing',loaded)
   b.title=name+(loaded?'（設定画あり）':'')
  }
 }
}
