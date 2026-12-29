// Loaded only for edge annotations. No adjacency graph, mesh copies or
// persistent geometry cache. Array indices refer to the displayed export.
import {Matrix4, Raycaster, Vector2, Vector3} from 'three'

function meshesFor(frame){
 const meshes=[]
 let cost=0
 const uv=frame.info.uvLayout
 frame.root.traverseVisible(mesh=>{
  if(!mesh.isMesh)return
  const g=mesh.geometry
  if(uv&&!g.getAttribute(uv.channel))return
  if(frame.faceVisible?!frame.faceVisible(mesh):!uv&&!frame.hiddenEdge&&mesh.material?.visible===false)return
  const triangles=(g.index||g.attributes.position).count/3
  cost+=triangles*(uv?1:(mesh.isInstancedMesh?mesh.count:1)*(mesh.isSkinnedMesh?4:1))
  if(cost>500000)throw Error('面数が多いため辺を選べません。矢印とメモで指定してください。')
  meshes.push(mesh)
 })
 return meshes
}

function distanceSq(x,y,ax,ay,bx,by){
 const dx=bx-ax,dy=by-ay,len=dx*dx+dy*dy
 if(len<1e-8)return Infinity
 const t=Math.min(1,Math.max(0,((x-ax)*dx+(y-ay)*dy)/len))
 return (x-ax-dx*t)**2+(y-ay-dy*t)**2
}

// A zoomed face can cover the whole pane with all its edges off screen.
// Choose only visible segments and keep saved ink inside its panel.
function visibleSegment(a,b,rect){
 let start=0,end=1
 for(let i=0;i<2;i++){
  const d=b[i]-a[i],lo=rect[i],hi=lo+rect[i+2]
  if(!d){
   if(a[i]<lo||a[i]>hi)return
   continue
  }
  const t0=(lo-a[i])/d,t1=(hi-a[i])/d
  start=Math.max(start,Math.min(t0,t1))
  end=Math.min(end,Math.max(t0,t1))
  if(end<=start)return
 }
 return [start,end].map(t=>a.map((v,i)=>v+(b[i]-v)*t))
}

function modelEdge(frame,meshes,[x,y],u,v){
 const {cam,info:{rect:[left,top,w,h]}}=frame
 const ray=new Raycaster()
 ray.setFromCamera(new Vector2(u*2-1,1-v*2),cam)
 ray.near=cam.near
 ray.far=cam.far
 const hit=ray.intersectObjects(meshes,false).find(({object,face,faceIndex})=>{
  const mat=Array.isArray(object.material)?object.material[face.materialIndex]:object.material
  return !mat?.isOutline&&(frame.faceVisible?.(object,faceIndex)??(frame.hiddenEdge||mat?.visible!==false))
 })
 if(!hit)throw Error('モデルの面をクリックしてください。')
 const {object:mesh,face,faceIndex:triangle,instanceId}=hit
 const indices=[face.a,face.b,face.c]
 const matrix=mesh.matrixWorld.clone()
 if(instanceId!=null){
  const local=new Matrix4()
  mesh.getMatrixAt(instanceId,local)
  matrix.multiply(local)
 }
 const screen=indices.map(i=>{
  const p=mesh.getVertexPosition(i,new Vector3()).applyMatrix4(matrix).project(cam)
  return [left+(1+p.x)*w/2,top+(1-p.y)*h/2]
 })
 // In estimated-quad mode the shared diagonal is intentionally not drawn.
 const hidden=frame.hiddenEdge?.(mesh,triangle)
 let best=Infinity,selected
 for(let i=0;i<3;i++){
  if(i===hidden)continue
  const j=(i+1)%3,points=visibleSegment(screen[i],screen[j],frame.info.rect)
  if(!points)continue
  const dist=distanceSq(x,y,...points[0],...points[1])
  if(dist<best){
   best=dist
   selected={mesh,triangle,instanceId,materialIndex:face.materialIndex,
    vertices:[indices[i],indices[j]],points}
  }
 }
 return selected
}

// Scan just the selected UV channel in screen space. The UV canvas and the
// saved frame use the same normalized transform, including vertical reversal.
function uvEdge(frame,meshes,[x,y],radius){
 const {uvLayout:{channel,origin,scale},rect:[left,top,w,h]}=frame.info
 const ox=left+w*origin[0],oy=top+h*origin[1],sx=w*scale[0],sy=h*scale[1]
 let best=radius*radius,selected
 for(const mesh of meshes){
  const g=mesh.geometry,uv=g.getAttribute(channel),index=g.index,n=(index||uv).count
  for(let i=0;i+2<n;i+=3){
   if(frame.faceVisible?.(mesh,i/3)===false)continue
   let a=index?index.getX(i+2):i+2,ax=ox+uv.getX(a)*sx,ay=oy+uv.getY(a)*sy
   for(let j=i;j<i+3;j++){
    const b=index?index.getX(j):j,bx=ox+uv.getX(b)*sx,by=oy+uv.getY(b)*sy
    if(x+radius>=Math.min(ax,bx)&&x-radius<=Math.max(ax,bx)&&y+radius>=Math.min(ay,by)&&y-radius<=Math.max(ay,by)){
     const dist=distanceSq(x,y,ax,ay,bx,by)
     if(dist<best){
      const points=visibleSegment([ax,ay],[bx,by],frame.info.rect)
      if(points){
       best=dist
       selected={mesh,triangle:i/3,vertices:[a,b],points}
      }
     }
    }
    a=b;ax=bx;ay=by
   }
  }
 }
 return selected
}

export function pickEdge(frames,point,tool,pixelScale){
 const [x,y]=point
 const frame=frames.find(({info:{rect:[l,t,w,h]}})=>x>=l&&x<l+w&&y>=t&&y<t+h)
 if(frame?.info.type!=='model'||!frame.root)throw Error('3Dモデルまたは UV 表示の辺を選んでください。')
 const {info:{letter:panel,uvLayout,rect:[l,t,w,h]}}=frame
 const anchor={panel,u:(x-l)/w,v:(y-t)/h}
 const meshes=meshesFor(frame)
 const hit=uvLayout?uvEdge(frame,meshes,point,10*pixelScale):modelEdge(frame,meshes,point,anchor.u,anchor.v)
 if(!hit)throw Error('選びたい辺の近くをクリックしてください。')
 const {mesh,vertices,triangle,instanceId,points}=hit
 const g=mesh.geometry,channel=uvLayout?.channel||'uv',uv=g.getAttribute(channel)
 const original=mesh.userData.original||mesh.material
 const materialIndex=hit.materialIndex??g.groups.find(group=>triangle*3>=group.start&&triangle*3<group.start+group.count)?.materialIndex
 const material=Array.isArray(original)?original[materialIndex]:original
 // Names are not unique. Keep the child indices relative to this model root.
 const path=[]
 for(let node=mesh;node!==frame.root&&node.parent;node=node.parent)path.unshift(node.parent.children.indexOf(node))
 const edge={
  action:tool==='sharp'?'markSharp':'markSeam',mesh:mesh.name,path,material:material?.name,
  triangle,vertices,instanceId,
  positions:vertices.map(i=>new Vector3().fromBufferAttribute(g.attributes.position,i).toArray()),
  ...(uv&&{channel,uv:vertices.map(i=>[uv.getX(i),uv.getY(i)])})
 }
 // The source map is provided by the dedicated Blender / Angelo export.
 const prism=mesh.userData?.prism
 const attr=name=>g.getAttribute('_prism_'+name)
 if(prism?.version===1&&['vertex','face','edge','next'].every(k=>attr(k))){
  const [u,v]=vertices
  const start=attr('next').getX(u)===v?u:attr('next').getX(v)===u?v:null
  edge.source={objectId:prism.objectId,sourceSha256:prism.sourceSha256,
    vertices:vertices.map(i=>attr('vertex').getX(i)),face:attr('face').getX(u),
    edge:start==null?null:attr('edge').getX(start)}
  if(start==null)throw Error('元の面を分割する対角線です。外周の辺を選んでください。')
 }
 return {tool,anchor,edge,points}
}

export function sameEdge(a,b){
 if(!a.edge||a.tool!==b.tool||a.anchor.panel!==b.anchor.panel)return false
 const [i,j]=a.edge.vertices,[u,v]=b.edge.vertices
 return a.edge.instanceId===b.edge.instanceId&&a.edge.path.join('/')===b.edge.path.join('/')&&
  ((i===u&&j===v)||(i===v&&j===u))
}

// Keep the user's memo intact; the complete edge list is always in marks.
export function edgeComment(memo,marks){
 const lines=[]
 for(const {edge,tool,anchor} of marks){
  if(!edge)continue
  const action=tool==='sharp'?'シャープ指定（青）':'UV分割・シーム指定（橙）'
  const name=edge.mesh.replace(/\s+/g,' ').trim()||'メッシュ '+edge.path.join('/')
  lines.push(anchor.panel+'　'+action+'　'+name+'　頂点 '+edge.vertices.join('–'))
 }
 if(!lines.length)return memo
 const tail='（全 '+lines.length+' 辺。詳細は Note.json）'
 let result=memo
 for(let i=0;i<lines.length;i++){
  const next=result+(result?'\n':'')+lines[i]
  if(next.length+(i+1<lines.length?tail.length+1:0)>1000){
   return result.length+tail.length+1<=1000?result+'\n'+tail:result
  }
  result=next
 }
 return result
}
