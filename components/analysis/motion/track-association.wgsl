struct TrackingConfig {
  capacity:u32, stride:u32, frameCount:u32, conditional:u32,
  roi:vec4f
}
struct Detection {
  box:vec4f, group:u32, source:u32, trackId:u32, eligible:u32,
  confidence:f32, pad0:u32, pad1:u32, pad2:u32
}
struct Frame {stamp:vec2u, first:u32, count:u32, raw:f32, foreground:f32, pad:vec2u}
struct Track {
  position:vec4f, velocity:vec4f, box:vec4f,
  updated:vec2u, lost:vec2u, group:u32, sequence:u32, flags:u32, quiet:u32,
  coasting:u32, occupied:u32, pad:vec2u
}
struct Header {nActive:u32,nDormant:u32,sequence:u32,over:u32}
@group(0) @binding(0) var<uniform> cfg:TrackingConfig;
@group(0) @binding(1) var<storage,read_write> detections:array<Detection>;
@group(0) @binding(2) var<storage,read_write> header:Header;
@group(0) @binding(3) var<storage,read_write> tracks:array<Track>;
@group(0) @binding(4) var<storage,read_write> mem:array<u32>;
@group(0) @binding(5) var<storage,read> frames:array<Frame>;
const BIG:f32=1000000.0;
const DARK:u32=0xffffffffu;
fn atWord(col:u32,i:u32)->u32 {return mem[col*cfg.stride+i];}
fn put(col:u32,i:u32,v:u32){mem[col*cfg.stride+i]=v;}
fn val(col:u32,i:u32)->f32{return bitcast<f32>(atWord(col,i));}
fn assign(col:u32,i:u32,v:f32){put(col,i,bitcast<u32>(v));}
fn position(box:vec4f)->vec4f {return vec4f(box.xy+box.zw*.5,max(vec2f(.004),box.zw));}
fn predict(t:Track,time:vec2u,damp:bool)->vec4f{
  let dt=clamp(secondsBetween(time,t.updated),0.,3.5);let rate=select(1.,exp(-.55*dt),damp);
  var center=t.position.xy;var wh=t.position.zw;
  if(dt>0.){center=clamp(center+t.velocity.xy*dt*rate,vec2f(0),vec2f(1));
    wh=clamp(wh+t.velocity.zw*dt*.4*rate,vec2f(.004),vec2f(1));}
  return vec4f(clamp(center-wh*.5,vec2f(0.),vec2f(1.)-wh),wh);
}
fn attach(slot:u32,det:u32,time:vec2u){
  let t=tracks[slot];let d=detections[det];let dt=clamp(secondsBetween(time,t.updated),.04,3.5);
  let old=position(predict(t,time,false));let residual=position(d.box)-old;
  let revised=old+.68*residual;tracks[slot].position=vec4f(revised.xy,clamp(revised.zw,vec2f(.004),vec2f(1.)));
  tracks[slot].velocity=clamp(t.velocity+vec4f(.35,.35,.175,.175)*residual/dt,vec4f(-2.5),vec4f(2.5));
  tracks[slot].updated=time;tracks[slot].box=d.box;tracks[slot].coasting=0u;
  if(t.group==DARK && d.source!=3u){tracks[slot].group=d.group;}
  tracks[slot].flags|=1u<<d.source;put(2u,slot,1u);detections[det].trackId=t.sequence;
}
fn spawn(det:u32,time:vec2u){
  var slot=0u;while(slot<cfg.capacity && tracks[slot].occupied!=0u){slot++;}
  if(slot==cfg.capacity){header.over=1u;return;}
  let d=detections[det];header.sequence++;
  tracks[slot]=Track(position(d.box),vec4f(0.),d.box,time,time,d.group,header.sequence,1u<<d.source,0u,0u,1u,vec2u(0));
  put(0u,header.nActive,slot);header.nActive++;put(2u,slot,1u);detections[det].trackId=header.sequence;
}
fn cost(slot:u32,det:u32,time:vec2u,stage:u32)->f32 {
  let t=tracks[slot];let d=detections[det];let low=stage==1u;
  if(!(t.group==d.group || (t.group==DARK && !low) || (d.group==DARK && (t.flags&1u)==0u))){return BIG;}
  let predicted=predict(t,time,t.coasting!=0u);
  let ratio=max(1.e-6,d.box.z*d.box.w)/max(1.e-6,predicted.z*predicted.w);
  let night=(t.flags&4u)!=0u || d.source==2u;
  if(ratio<select(.30,.15,night) || ratio>select(3.3,6.5,night)){return BIG;}
  let iou=max(boxIoU(predicted,d.box),boxIoU(t.box,d.box)*.92);
  let dc=d.box.xy+d.box.zw*.5;
  let distance=length(dc-(predicted.xy+predicted.zw*.5))/max(.025,length(predicted.zw));
  let gap=max(0.,secondsBetween(time,t.updated));
  if(length(t.velocity.xy)>=.06 && gap>=.45 && iou<.08 && dot(dc-(t.box.xy+t.box.zw*.5),t.velocity.xy)<-.02){return BIG;}
  if(low){if(!(iou>=.18 || (distance<=.55 && gap<=1.2))){return BIG;}}
  else if(!(iou>=.1 || (distance<=.85 && gap<=1.25) || (night && gap<=2.5 && (iou>=.04 || distance<=1.1)))){return BIG;}
  let weight=select(.35,.65,iou>=.05);
  return weight*(1.-iou)+(1.-weight)*min(1.,distance/1.15);
}
fn canReturn(slot:u32,det:u32,fr:Frame)->bool{
  let t=tracks[slot];let d=detections[det];let gap=secondsBetween(fr.stamp,t.updated);
  if(t.group!=d.group || gap<0. || gap>12.){return false;}
  let ratio=max(1.e-6,d.box.z*d.box.w)/max(1.e-6,t.box.z*t.box.w);
  if(ratio<.62 || ratio>1.62){return false;}
  let speed=length(t.velocity.xy);
  if(speed>=.05 && dot(d.box.xy+d.box.zw*.5-(t.box.xy+t.box.zw*.5),t.velocity.xy)<-.015){return false;}
  if(t.quiet>=2u && (speed>=.045 || all(t.box.zw>=cfg.roi.zw*.65))){return false;}
  let overlap=boxIoU(t.box,d.box);
  return (gap<=4.5 && overlap>=.55) || (overlap>=.65 && speed<.045 && t.quiet<2u);
}
// The Hungarian cost is evaluated on demand so scratch storage grows linearly with the
// largest frame. Track / column lists retain canonical input order for equal costs.
fn associate(fr:Frame,stage:u32){
  var rows=0u;var cols=0u;
  for(var i=0u;i<header.nActive;i++){let slot=atWord(0u,i);
    if(atWord(2u,slot)==0u && (stage!=3u || tracks[slot].group==DARK)){put(3u,rows,slot);rows++;}}
  for(var i=0u;i<fr.count;i++){let j=fr.first+i;let d=detections[j];
    if((stage==0u && (d.source==0u || d.source==2u)) || (d.source==stage && stage!=0u && d.eligible!=0u)){
      put(4u,cols,j);cols++;}}
  if(rows==0u||cols==0u){return;}
  let n=max(rows,cols);for(var j=0u;j<=n;j++){assign(5u,j,0.);assign(6u,j,0.);put(7u,j,0u);put(8u,j,0u);}
  for(var i=1u;i<=n;i++){
    put(7u,0u,i);var j0=0u;for(var j=0u;j<=n;j++){assign(9u,j,1.e20);put(10u,j,0u);}
    loop{
      put(10u,j0,1u);let i0=atWord(7u,j0);var delta=1.e20;var j1=0u;
      for(var j=1u;j<=n;j++){if(atWord(10u,j)!=0u){continue;}var c=BIG*.5;
        if(i0<=rows && j<=cols){c=cost(atWord(3u,i0-1u),atWord(4u,j-1u),fr.stamp,stage);}
        let v=c-val(5u,i0)-val(6u,j);if(v<val(9u,j)){assign(9u,j,v);put(8u,j,j0);}
        if(val(9u,j)<delta){delta=val(9u,j);j1=j;}}
      for(var j=0u;j<=n;j++){if(atWord(10u,j)!=0u){
        let k=atWord(7u,j);assign(5u,k,val(5u,k)+delta);assign(6u,j,val(6u,j)-delta);
      }else{assign(9u,j,val(9u,j)-delta);}}j0=j1;if(atWord(7u,j0)==0u){break;}
    }
    loop{let j1=atWord(8u,j0);put(7u,j0,atWord(7u,j1));j0=j1;if(j0==0u){break;}}
  }
  let limit=select(select(.86,.72,stage==1u),.85,stage==3u);
  for(var j=1u;j<=cols;j++){let row=atWord(7u,j);if(row>0u && row<=rows){
    let slot=atWord(3u,row-1u);let det=atWord(4u,j-1u);
    if(cost(slot,det,fr.stamp,stage)<=limit){attach(slot,det,fr.stamp);}}}
}
@compute @workgroup_size(1)
fn advance(){
  if(header.over!=0u){return;}
  for(var f=0u;f<cfg.frameCount;f++){
    let fr=frames[f];var visible=0u;
    for(var j=0u;j<header.nActive;j++){put(2u,atWord(0u,j),0u);}
    for(var i=0u;i<fr.count;i++){let idx=fr.first+i;detections[idx].trackId=0u;
      detections[idx].eligible=u32(detections[idx].source!=3u);visible+=detections[idx].eligible;}
    associate(fr,0u);associate(fr,1u);
    for(var i=0u;i<fr.count;i++){let j=fr.first+i;let det=detections[j];
      if((det.source!=0u && det.source!=2u) || det.trackId!=0u){continue;}
      var best=header.nDormant;var bestIoU=0.;
      for(var q=0u;q<header.nDormant;q++){let s=atWord(1u,q);
        if(canReturn(s,j,fr)){let v=boxIoU(tracks[s].box,det.box);if(v>bestIoU){bestIoU=v;best=q;}}}
      if(best<header.nDormant){let slot=atWord(1u,best);
        for(var q=best+1u;q<header.nDormant;q++){put(1u,q-1u,atWord(1u,q));}header.nDormant--;
        attach(slot,j,fr.stamp);put(0u,header.nActive,slot);header.nActive++;
      }else{spawn(j,fr.stamp);if(header.over!=0u){return;}}}
    if(cfg.conditional==0u && fr.foreground>=.08){
      for(var i=0u;i<fr.count;i++){let j=fr.first+i;let d=detections[j];if(d.source!=3u){continue;}
        if(d.box.z*d.box.w<cfg.roi.z*cfg.roi.w*.015){continue;}var overlaps=false;
        for(var q=0u;q<header.nActive;q++){let slot=atWord(0u,q);
          if(atWord(2u,slot)!=0u && boxIoU(tracks[slot].box,d.box)>=.2){overlaps=true;break;}}
        if(!overlaps){detections[j].eligible=1u;detections[j].confidence=min(.75,floor((.45+fr.foreground)*1000.+.5)/1000.);}}
      associate(fr,3u);
      for(var i=0u;i<fr.count;i++){let j=fr.first+i;let d=detections[j];if(d.source==3u&&d.eligible!=0u&&d.trackId==0u){
        spawn(j,fr.stamp);if(header.over!=0u){return;}}}
    }
    var remaining=0u;
    for(var i=0u;i<header.nActive;i++){let slot=atWord(0u,i);
      if(atWord(2u,slot)==0u){
        if(tracks[slot].coasting==0u){tracks[slot].lost=fr.stamp;tracks[slot].coasting=1u;}
        if(secondsBetween(fr.stamp,tracks[slot].lost)>select(2.5,3.,(tracks[slot].flags&4u)!=0u)){
          put(1u,header.nDormant,slot);header.nDormant++;tracks[slot].quiet=0u;continue;}}
      put(0u,remaining,slot);remaining++;}
    header.nActive=remaining;remaining=0u;
    for(var i=0u;i<header.nDormant;i++){let slot=atWord(1u,i);
      if(secondsBetween(fr.stamp,tracks[slot].updated)>12.){tracks[slot].occupied=0u;continue;}
      if(visible==0u && fr.raw<.008 && fr.foreground<.015){tracks[slot].quiet++;}
      put(1u,remaining,slot);remaining++;}
    header.nDormant=remaining;
  }
}
