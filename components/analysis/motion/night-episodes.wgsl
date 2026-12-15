struct NightConfig { count:u32, base:u32, last:u32, forceNight:u32, vehicles:u32, pad:u32, pad2:u32, pad3:u32 }
struct LightFrame {
  stamp:vec2u, weather:u32, lowVehicle:u32,
  mean:f32, white:f32, saturation:f32, dark:f32,
  quadrants:vec4f, raw:f32, foreground:f32, pad:vec2u
}
struct EpisodeState {
  ambient:f32, white:f32, id:u32, flags:u32, quadrants:vec4f,
  previous:vec2u, onset:vec2u, end:vec2u, lastActive:vec2u,
  peakMean:f32, peakWhite:f32, firstQuad:u32, peakIndex:u32,
  endIndex:u32, lastBoxIndex:u32, unused:vec2u
}
struct LightResult {
  owner:u32, copies:u32, commit:u32, flags:u32,
  peak:u32, end:u32, confidence:f32, delta:f32
}
@group(0) @binding(0) var<uniform> cfg:NightConfig;
@group(0) @binding(1) var<storage,read> source:array<LightFrame>;
@group(0) @binding(2) var<storage,read_write> state:EpisodeState;
@group(0) @binding(3) var<storage,read> vehicleTimes:array<vec2u>;
@group(0) @binding(4) var<storage,read_write> results:array<LightResult>;
fn covered()->bool {
  var low=0u;var high=cfg.vehicles;
  while(low<high){
    let mid=(low+high)/2u;
    if(secondsBetween(vehicleTimes[mid],state.onset)<-0.6){low=mid+1u;}else{high=mid;}
  }
  return low<cfg.vehicles && secondsBetween(vehicleTimes[low],state.end)<=0.6;
}
fn commit(row:u32,redim:bool){
  let dur=secondsBetween(state.end,state.onset);let motion=(state.flags&1u)!=0u;
  let qualified=motion || (redim && dur>=0.2 && ((state.flags&4u)!=0u || state.peakMean>=9. || state.peakWhite>=0.04));
  if((dur<=25. || motion) && qualified && !covered()){
    results[row].commit=state.id;results[row].flags=u32(motion)|(u32(redim)<<1u);
    results[row].end=state.endIndex;results[row].peak=state.peakIndex;
    results[row].confidence=min(.88,floor((select(.58,.68,motion)+min(.18,state.peakMean/120.))*1000.+.5)/1000.);
    results[row].delta=floor(state.peakMean*10.+.5)/10.;
  }
}
fn baseline(f:LightFrame){state.ambient=f.mean;state.white=f.white;state.quadrants=f.quadrants;}
fn emitMember(i:u32,id:u32){results[i].owner=state.id;results[i].copies++;state.lastBoxIndex=id;}
@compute @workgroup_size(1)
fn episodes(){
  for(var i=0u;i<cfg.count;i++){
    let f=source[i];let id=cfg.base+i;
    results[i]=LightResult(0u,0u,0u,0u,0u,0u,0.,0.);
    if(id==0u){baseline(f);state.previous=f.stamp;}
    let dt=secondsBetween(f.stamp,state.previous);state.previous=f.stamp;
    if(dt>6.){if(state.id!=0u && (state.flags&1u)!=0u){commit(i,false);}state.id=0u;baseline(f);continue;}
    if(f.weather!=0u && state.id==0u){baseline(f);continue;}
    let mean=f.mean-state.ambient;let white=f.white-state.white;let q=f.quadrants-state.quadrants;
    let maxQ=max(max(q.x,q.y),max(q.z,q.w));let minQ=min(min(q.x,q.y),min(q.z,q.w));
    var qIndex=0u;for(var j=1u;j<4u;j++){if(q[j]>q[qIndex]){qIndex=j;}}
    let on=vec4u(q>=vec4f(5.));let activeQuads=on.x+on.y+on.z+on.w;
    let chroma=f.saturation<=.65 && !(state.ambient<2. && activeQuads<=1u && white<.06) &&
      (white>=.02 || (f.saturation<=.48 && (mean>=7. || maxQ>=13.)));
    let rising=(cfg.forceNight!=0u || state.ambient<145.) && chroma && (mean>=7. || maxQ>=13. || white>=.035);
    let dip=state.ambient-f.mean>=15. && f.dark>=.22;
    let motion=f.raw>=.018 || f.foreground>=.08 || f.lowVehicle!=0u || dip;
    if(state.id==0u){
      if(rising){
        state.id=id+1u;state.flags=u32(motion)|(u32(maxQ-minQ>=8.)<<2u);state.onset=f.stamp;state.end=f.stamp;
        state.lastActive=f.stamp;state.peakMean=max(mean,maxQ*.6);state.peakWhite=max(0.,white);
        state.firstQuad=qIndex;state.peakIndex=id;state.endIndex=id;emitMember(i,id);
      }else{
        let alpha=select(.015,.08,f.raw<.015 && f.foreground<.04 && abs(mean)<6.);
        state.ambient=mix(state.ambient,f.mean,alpha);state.white=mix(state.white,f.white,alpha);
        state.quadrants=mix(state.quadrants,f.quadrants,vec4f(alpha));
      }
      continue;
    }
    let elapsed=secondsBetween(f.stamp,state.onset);let effective=max(mean,maxQ*.6);
    if(effective>state.peakMean){state.peakMean=effective;state.peakIndex=id;}
    state.peakWhite=max(state.peakWhite,white);
    if(qIndex!=state.firstQuad || maxQ-minQ>=8.){state.flags|=4u;}
    if(motion && elapsed<=12.){
      state.flags|=1u;state.lastActive=f.stamp;state.end=f.stamp;state.endIndex=id;emitMember(i,id);
    }
    let bright=mean>=4.5 || maxQ>=9. || white>=.022;
    let redim=!bright && (mean<=3.5 || effective<=state.peakMean*.45);
    if(bright){
      state.end=f.stamp;state.endIndex=id;state.lastActive=f.stamp;
      if(!motion){emitMember(i,id);}
      if(elapsed>25. && (state.flags&1u)==0u){baseline(f);state.id=0u;}
      continue;
    }
    if(dip || motion){
      state.flags|=3u;state.end=f.stamp;state.endIndex=id;state.lastActive=f.stamp;emitMember(i,id);continue;
    }
    if(redim){
      state.flags|=2u;state.end=f.stamp;state.endIndex=id;
      if(secondsBetween(f.stamp,state.lastActive)>=.8 || (state.flags&1u)==0u){commit(i,true);state.id=0u;}
    }
  }
  if(cfg.last!=0u && state.id!=0u){commit(cfg.count-1u,(state.flags&2u)!=0u);state.id=0u;}
}
