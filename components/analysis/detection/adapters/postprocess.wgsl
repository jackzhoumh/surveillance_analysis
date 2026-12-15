// Decode supported detector layouts and perform stable class-aware greedy NMS.
struct Config {
  shape:vec4u,headFlags:vec4u,inputs:vec4u,params:vec4f,mapping:vec4f
}
struct Box {xy:vec4f,score:f32,cl:u32,idx:u32,pad:u32}
@group(0) @binding(0) var<uniform> p:Config;
@group(0) @binding(1) var<storage,read> raw:array<f32>;
@group(0) @binding(2) var<storage,read_write> candidates:array<Box>;
@group(0) @binding(3) var<storage,read_write> hits:array<Box>;
@group(0) @binding(4) var<storage,read_write> found:array<u32>;
fn at(i:u32,c:u32,channels:u32)->f32{
 return raw[p.inputs.x+select(i*channels+c,c*p.shape.y+i,p.headFlags.y!=0u)];
}
@compute @workgroup_size(64) fn decode(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;let count=p.shape.y;if(i>=count){return;}
 let index=p.shape.z+i;let classes=p.shape.w;let kind=p.shape.x;
 var category=0u;var score=-1.;var xy=vec4f(0);
 if(kind==0u || kind==1u || kind==2u) {
   let start=select(4u,5u,kind!=0u);let channels=classes+start;
   score=at(i,start,channels);
   for(var c=1u;c<classes;c++){let val=at(i,start+c,channels);if(val>score){score=val;category=c;}}
   if(start==5u){score*=at(i,4u,channels);}
   if(score>=p.params.y){
     var center=vec2f(at(i,0u,channels),at(i,1u,channels));
     var length=vec2f(at(i,2u,channels),at(i,3u,channels));
     if(kind==2u){let grid=p.headFlags.x;center=(center+vec2f(f32(i%grid),f32(i/grid)))*p.params.z;length=exp(length)*p.params.z;}
     xy=vec4f(center-.5*length,center+.5*length);
   }
 }else if(kind==3u){
   for(var c=0u;c<classes;c++){let val=raw[p.inputs.x+i*classes+c];if(val>score){score=val;category=c;}}
   if(score>=p.params.y){
     var distance=vec4f(0);
     for(var k=0u;k<4u;k++){
       let offset=p.inputs.y+32u*i+8u*k;var peak=-3.402823e38;
       for(var j=0u;j<8u;j++){peak=max(peak,raw[offset+j]);}
       var sum=0.;var weight=0.;
       for(var j=0u;j<8u;j++){let v=exp(raw[offset+j]-peak);weight+=v;sum+=f32(j)*v;}
       distance[k]=p.params.z*sum/weight;
     }
     let grid=p.headFlags.x;let center=vec2f(f32(i%grid),f32(i/grid))*p.params.z+.5*(p.params.z-1.);
     xy=vec4f(center-distance.xy,center+distance.zw);
   }
 }else if(kind==4u || kind==5u){
   let base=p.inputs.x+i*select(4u,6u,kind==4u);
   xy=vec4f(raw[base],raw[base+1u],raw[base+2u],raw[base+3u]);
   var label:f32;
   if(kind==4u){score=raw[base+4u];label=raw[base+5u];}
   else {score=raw[p.inputs.y+i];label=raw[p.inputs.z+i];}
   if(label<0. || label>=f32(classes) || label!=floor(label)){score=-1.;}else{category=u32(label);}
   if(p.headFlags.z!=0u){xy=xy.yxwz;}
 }else {
   let box=i/classes;category=i%classes;let base=p.inputs.y+4u*box;
   score=1./(1.+exp(-raw[p.inputs.x+i]));
   let center=vec2f(raw[base],raw[base+1u])*p.params.x;
   let length=vec2f(raw[base+2u],raw[base+3u])*p.params.x;
   xy=vec4f(center-.5*length,center+.5*length);
 }
 if(!(score>=p.params.y && score<=3.402823e38 && all(abs(xy)<=vec4f(3.402823e38)) &&
      all(xy.zw>xy.xy) && raw[category]>0.)){score=-1.;}
 candidates[index]=Box(xy,score,category,index,0u);
}
fn mapped(b:Box)->Box {
  let lo=clamp((b.xy.xy*p.params.w-p.mapping.xy)/p.mapping.zw,vec2f(0),vec2f(1));
  let hi=clamp((b.xy.zw*p.params.w-p.mapping.xy)/p.mapping.zw,vec2f(0),vec2f(1));
  return Box(vec4f(lo,hi-lo),b.score,b.cl,b.idx,0u);
}
fn overlap(a:Box,b:Box)->bool{
  if(a.cl!=b.cl){return false;}
  let ext=max(vec2f(0),min(a.xy.zw,b.xy.zw)-max(a.xy.xy,b.xy.xy));
  let intersection=ext.x*ext.y;
  let x=a.xy.zw-a.xy.xy;let y=b.xy.zw-b.xy.xy;
  return intersection>.6*(x.x*x.y+y.x*y.y-intersection);
}
var<workgroup> winner:array<u32,64>;
var<workgroup> scores:array<f32,64>;
var<workgroup> selected:u32;
@compute @workgroup_size(64) fn selectDetections(@builtin(local_invocation_index) lane:u32){
  let n=arrayLength(&candidates);let kind=p.shape.x;
  if(kind==4u){
    if(lane==0u){var count=0u;for(var i=0u;i<n;i++){if(candidates[i].score<0.){continue;}
      let box=mapped(candidates[i]);if(all(box.xy.zw>vec2f(0))){hits[count]=box;count++;}}found[0]=count;}
    return;
  }
  for(var k=0u;k<arrayLength(&hits);k++){
    var score=-1.;var best=0xffffffffu;
    for(var i=lane;i<n;i+=64u){let v=candidates[i].score;if(v>=0. && (v>score || (v==score && i<best))){best=i;score=v;}}
    scores[lane]=score;winner[lane]=best;workgroupBarrier();
    for(var stride=32u;stride>0u;stride>>=1u){
      if(lane<stride){let j=lane+stride;if(scores[j]>scores[lane] || (scores[j]==scores[lane] && winner[j]<winner[lane])){
        scores[lane]=scores[j];winner[lane]=winner[j];}}
      workgroupBarrier();
    }
    if(lane==0u){selected=winner[0];}
    let pick=workgroupUniformLoad(&selected);if(pick==0xffffffffu){break;}
    let b=candidates[pick];storageBarrier();
    if(lane==0u){
      let box=mapped(b);if(all(box.xy.zw>vec2f(0))){hits[found[0]]=box;found[0]++;}
    }
    for(var i=lane;i<n;i+=64u){if(i==pick || (kind!=6u && overlap(b,candidates[i]))){candidates[i].score=-1.;}}
    storageBarrier();workgroupBarrier();
  }
}
